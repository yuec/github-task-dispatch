import crypto from 'node:crypto';
import path from 'node:path';
import { normalizeRepoSlug, selectActiveControlChannelSubs } from '../config.mjs';
import { executeDispatchTarget } from '../dispatcher.mjs';
import { extractItemSignals } from '../factory-protocol.mjs';
import { selectDispatchTargets } from '../pool-scheduler.mjs';
import { compareSlackTs } from './adapters/slack-adapter.mjs';
import {
  findCachedAttachment,
  readCachedAttachment,
  writeCachedAttachment,
} from './attachment-cache.mjs';
import { getChannelProvider } from './registry.mjs';
import { getChannelSecret } from './secret-store.mjs';
import { isChannelScopedSlackError, isRateLimitSlackError } from './slack-app-factory.mjs';
import { readOutgoingFiles } from './outgoing-files.mjs';

export const INLINE_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
export const CHANNEL_INBOX_RETRY_DELAYS_MS = [5_000, 15_000, 45_000];
export const DEFAULT_INBOX_MAX_RETRIES = 3;
export const SLACK_ACTIVE_ASSISTANT_THREADS_KV = 'slack_active_assistant_threads';
export const PROGRESS_CARD_STAGES = new Set([
  'stage:plan',
  'stage:sensor',
  'stage:work',
  'stage:judge',
  'stage:human-gate',
  'stage:blocked',
  'stage:done',
]);

export function createChannelDispatchCoordinator({ onBusyReleased = null } = {}) {
  const activeEntries = new Map();
  const busyKeys = new Set();
  let nextRunId = 1;

  function isBusy(busyKey) {
    const clean = String(busyKey || '').trim();
    return Boolean(clean && busyKeys.has(clean));
  }

  function begin({ ids = [], eventKeys = [], busyKey = '', db = null } = {}) {
    const cleanBusyKey = String(busyKey || '').trim();
    const runId = nextRunId++;
    const entry = {
      runId,
      ids: Array.isArray(ids) ? [...ids] : [],
      eventKeys: Array.isArray(eventKeys) ? [...eventKeys] : [],
      busyKey: cleanBusyKey,
      db,
      released: false,
      heartbeatTimer: null,
      promise: null,
    };
    activeEntries.set(runId, entry);
    if (cleanBusyKey) {
      busyKeys.add(cleanBusyKey);
    }
    return entry;
  }

  function setHeartbeat(entry, timer) {
    if (!entry) return;
    if (entry.released) {
      if (timer) clearInterval(timer);
      return;
    }
    entry.heartbeatTimer = timer || null;
  }

  function attachPromise(entry, promise) {
    if (!entry) return;
    entry.promise = promise || null;
  }

  function end(entry) {
    if (!entry) return;
    if (entry.heartbeatTimer) {
      clearInterval(entry.heartbeatTimer);
      entry.heartbeatTimer = null;
    }
    activeEntries.delete(entry.runId);
    if (entry.busyKey) {
      let stillBusy = false;
      for (const other of activeEntries.values()) {
        if (other.busyKey === entry.busyKey) {
          stillBusy = true;
          break;
        }
      }
      if (!stillBusy && busyKeys.delete(entry.busyKey)) {
        if (typeof onBusyReleased === 'function') {
          try {
            onBusyReleased(entry.busyKey, entry);
          } catch {
            // ignore hook error
          }
        }
      }
    }
  }

  function activeCount() {
    return activeEntries.size;
  }

  function activeItemIds() {
    const ids = new Set();
    for (const entry of activeEntries.values()) {
      for (const id of entry.ids || []) {
        ids.add(id);
      }
    }
    return Array.from(ids);
  }

  function releaseAll(dbOverride = null, nowMs = Date.now()) {
    const snapshot = Array.from(activeEntries.values());
    if (snapshot.length === 0) return 0;

    const byDb = new Map();
    for (const entry of snapshot) {
      entry.released = true;
      if (entry.heartbeatTimer) {
        clearInterval(entry.heartbeatTimer);
        entry.heartbeatTimer = null;
      }
      const targetDb = dbOverride || entry.db;
      if (!targetDb) continue;
      let bucket = byDb.get(targetDb);
      if (!bucket) {
        bucket = { ids: [], eventKeys: [] };
        byDb.set(targetDb, bucket);
      }
      if (Array.isArray(entry.ids)) {
        for (const id of entry.ids) {
          bucket.ids.push(id);
        }
      }
      if (Array.isArray(entry.eventKeys)) {
        for (const ek of entry.eventKeys) {
          if (ek) bucket.eventKeys.push(ek);
        }
      }
    }
    activeEntries.clear();
    busyKeys.clear();

    let totalReleased = 0;
    for (const [targetDb, bucket] of byDb.entries()) {
      if (bucket.ids.length > 0 && typeof targetDb.releaseChannelInboxClaims === 'function') {
        totalReleased += Number(targetDb.releaseChannelInboxClaims(bucket.ids, nowMs) || 0);
      }
      if (bucket.eventKeys.length > 0 && typeof targetDb.releaseClaimedDispatches === 'function') {
        targetDb.releaseClaimedDispatches(bucket.eventKeys, nowMs);
      }
    }
    return totalReleased;
  }

  async function waitForIdle() {
    const pending = Array.from(activeEntries.values())
      .map((e) => e.promise)
      .filter(Boolean);
    if (pending.length === 0) return;
    await Promise.allSettled(pending);
  }

  return {
    isBusy,
    begin,
    setHeartbeat,
    attachPromise,
    end,
    activeCount,
    activeItemIds,
    releaseAll,
    waitForIdle,
  };
}

const defaultDispatchCoordinator = createChannelDispatchCoordinator();

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasMentionHandle(text, handle) {
  const clean = String(handle || '').trim();
  if (!clean) return false;
  const escaped = escapeRegExp(clean);
  const left = `(?:^|[\\s(\\[{\\u3000-\\u303f\\uff00-\\uffef，。！？：；、])`;
  const right = /^[A-Za-z0-9._-]+$/.test(clean)
    ? `(?=$|[^A-Za-z0-9._-])`
    : `(?=$|[\\s.,!?:;)\\]\\u3000-\\u303f\\uff00-\\uffef，。！？：；、])`;
  const re = new RegExp(`${left}@${escaped}${right}`, 'i');
  return re.test(text);
}

function compareChannelCursor(providerId, candidate, current) {
  const a = String(candidate || '').trim();
  const b = String(current || '').trim();
  if (!a) return -1;
  if (!b) return 1;
  if (a === b) return 0;
  if (providerId === 'slack' || (/^\d+(\.\d+)?$/.test(a) && /^\d+(\.\d+)?$/.test(b))) {
    return compareSlackTs(a, b);
  }
  return a > b ? 1 : -1;
}

function inferMimeTypeFromName(name = '') {
  const ext = path.extname(String(name || '')).toLowerCase();
  switch (ext) {
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.gif':
      return 'image/gif';
    case '.webp':
      return 'image/webp';
    case '.svg':
      return 'image/svg+xml';
    case '.bmp':
      return 'image/bmp';
    case '.pdf':
      return 'application/pdf';
    case '.json':
      return 'application/json';
    case '.md':
      return 'text/markdown';
    case '.txt':
    case '.log':
      return 'text/plain';
    case '.csv':
      return 'text/csv';
    default:
      return 'application/octet-stream';
  }
}

/**
 * Evaluate whether an inbound normalized message from an external human channel
 * should wake a Control subscription, enforcing anti-self-loop and bot hop guardrails.
 */
export function evaluateInboundChannelMessage(
  subscription,
  account,
  msg,
  {
    trailingBotCount = 0,
    automatedUserIds = new Set(),
    automatedBotIds = new Set(),
    isControlThreadParticipant = false,
  } = {}
) {
  const ch = subscription?.humanChannel;
  if (!subscription?.enabled || !ch?.enabled) {
    return { matched: false, reason: 'disabled' };
  }
  const hasText = Boolean(String(msg?.text || '').trim());
  const hasAttachments = Array.isArray(msg?.attachments) && msg.attachments.length > 0;
  if (!msg || !msg.channelId || !msg.messageId || (!hasText && !hasAttachments)) {
    return { matched: false, reason: 'empty_or_invalid' };
  }

  // Strictly prevent self-authored echo loops
  if (account?.accountId && msg.senderId && msg.senderId === account.accountId) {
    return { matched: false, reason: 'self_message' };
  }
  if (account?.botId && msg.botId && msg.botId === account.botId) {
    return { matched: false, reason: 'self_bot_message' };
  }

  const isAutomated =
    Boolean(msg.isBot) ||
    Boolean(msg.botId) ||
    Boolean(msg.senderId && automatedUserIds.has(String(msg.senderId))) ||
    Boolean(msg.botId && automatedBotIds.has(String(msg.botId)));

  const text = String(msg.text || '');
  const rawText = String(msg.raw?.text || '');
  const lower = text.toLowerCase();
  const mode = ch.triggerMode || 'mention';

  const handles = Array.from(
    new Set(
      [account?.accountName, account?.label, subscription.unit, subscription.name, 'control']
        .map((s) => String(s || '').trim())
        .filter(Boolean)
    )
  );
  const uidToken = account?.accountId ? `<@${account.accountId}>` : '';
  const hasUidMention = Boolean(
    uidToken && (text.includes(uidToken) || rawText.includes(uidToken))
  );
  const isMentioned =
    hasUidMention ||
    handles.some((h) => hasMentionHandle(text, h)) ||
    Boolean(msg.isDirectMessage);

  const canThreadContinue =
    !isAutomated &&
    Boolean(String(msg.threadId || '').trim()) &&
    Boolean(isControlThreadParticipant);

  let matchedReason = '';
  if (mode === 'all') {
    matchedReason = 'all_messages';
  } else if (mode === 'keyword') {
    if (isMentioned) {
      matchedReason = hasUidMention ? `mention:<@${account.accountId}>` : 'mention';
    } else {
      for (const kw of ch.triggerKeywords || []) {
        const cleanKw = String(kw || '').trim().toLowerCase();
        if (cleanKw && lower.includes(cleanKw)) {
          matchedReason = `keyword:${kw}`;
          break;
        }
      }
      if (!matchedReason) {
        if (canThreadContinue) {
          matchedReason = 'thread_continuation';
        } else {
          return { matched: false, reason: 'no_keyword_or_mention' };
        }
      }
    }
  } else {
    if (isMentioned) {
      matchedReason = hasUidMention ? `mention:<@${account.accountId}>` : 'mention';
    } else if (canThreadContinue) {
      matchedReason = 'thread_continuation';
    } else {
      return { matched: false, reason: 'no_mention' };
    }
  }

  // Thread-scoped bot ping-pong circuit breaker after rule match
  const maxHops = Math.max(1, Number(ch.maxAutomatedHops ?? 8));
  if (isAutomated && trailingBotCount >= maxHops) {
    return {
      matched: false,
      blocked: true,
      reason: 'max_automated_hops_exceeded',
      hop: trailingBotCount + 1,
      maxHops,
    };
  }

  return {
    matched: true,
    reason: matchedReason,
    isAutomated,
    hop: isAutomated ? trailingBotCount : 0,
    maxHops,
  };
}

function formatAnchoredTaskLines(anchoredTask, fallbackThreadId = '') {
  if (!anchoredTask || !anchoredTask.repo || !Number(anchoredTask.number)) {
    return [];
  }
  const parts = [
    `${anchoredTask.repo} #${Number(anchoredTask.number)}`,
    anchoredTask.stage ? `[${anchoredTask.stage}]` : '',
    anchoredTask.title ? `- ${anchoredTask.title}` : '',
    anchoredTask.html_url ? `(${anchoredTask.html_url})` : '',
  ].filter(Boolean);
  const threadVal = String(anchoredTask.threadId || fallbackThreadId || '').trim();
  return [
    `Anchored Task: ${parts.join(' ')}`,
    ...(threadVal ? [`Anchored Thread: ${threadVal}`] : []),
  ];
}

function formatAttachmentLines(attachments = []) {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return [];
  }
  const lines = ['Attachments:'];
  for (const att of attachments) {
    const fileId = String(att?.id || '').trim();
    const name = String(att?.name || fileId || 'attachment').trim();
    const mime = String(att?.mimeType || 'application/octet-stream').trim();
    const size = Number(att?.size || 0);
    const type = att?.isImage ? 'image' : 'file';
    lines.push(`- file_id=${fileId} name="${name}" mime=${mime} size=${size} type=${type}`);
  }
  return lines;
}

function formatTaskRefSuffix(anchoredTask) {
  if (!anchoredTask || !anchoredTask.repo || !Number(anchoredTask.number)) {
    return '';
  }
  return ` task=${anchoredTask.repo}#${Number(anchoredTask.number)}`;
}

function resolveAnchoredTaskForThread(db, { subscriptionId, providerId, channelId, threadId }) {
  const cleanThread = String(threadId || '').trim();
  if (!db || !cleanThread || typeof db.getTaskByChannelThread !== 'function') {
    return null;
  }
  const anchor = db.getTaskByChannelThread({
    subscriptionId,
    provider: providerId,
    channelId,
    threadId: cleanThread,
  });
  if (!anchor) return null;
  const item =
    typeof db.getRepoItem === 'function' ? db.getRepoItem(anchor.repo, anchor.number) : null;
  return {
    repo: anchor.repo,
    number: anchor.number,
    title: item?.title || '',
    stage: item?.stage || '',
    html_url: item?.html_url || '',
    threadId: anchor.thread_id || cleanThread,
  };
}

export function buildControlChannelPrompt({
  subscription,
  provider,
  msg,
  anchoredTask = null,
}) {
  const ch = subscription.humanChannel || {};
  const channelLabel = ch.channelName ? `#${ch.channelName}` : msg.channelId;
  const effectiveThread = msg.threadId || msg.messageId;
  const attachments = Array.isArray(msg.attachments) ? msg.attachments : [];
  const trimmedText = String(msg.text || '').trim();
  const messageLine =
    !trimmedText && attachments.length > 0
      ? 'Message: (no text; see attachments)'
      : `Message: ${trimmedText}`;

  const senderLabel = msg.senderName || msg.senderId || 'human';
  const lines = [
    `[GitHub Task Dispatch Channel -> ${subscription.unit}] (${provider.name} / ${channelLabel}) | ${senderLabel}`,
    ...formatAnchoredTaskLines(anchoredTask, effectiveThread),
    messageLine,
    ...formatAttachmentLines(attachments),
  ];

  const taskRef = formatTaskRefSuffix(anchoredTask);
  lines.push(
    '',
    `ref: provider=${provider.id} sub=${subscription.id} repo=${subscription.repo} channel=${msg.channelId} thread=${effectiveThread} msg=${msg.messageId}${taskRef}`
  );

  return lines.join('\n');
}

export function buildCoalescedControlChannelPrompt({
  subscription,
  provider,
  items = [],
  anchoredTask = null,
}) {
  if (!Array.isArray(items) || items.length === 0) {
    return '';
  }
  if (items.length === 1) {
    return String(items[0].prompt || '');
  }

  const last = items[items.length - 1];
  const ch = subscription?.humanChannel || {};
  const channelLabel = ch.channelName ? `#${ch.channelName}` : last.channel_id;
  const effectiveThread = last.thread_id || last.message_id;

  const attachmentMap = new Map();
  for (const it of items) {
    for (const att of Array.isArray(it.attachments) ? it.attachments : []) {
      const fileId = String(att?.id || '').trim();
      const key = fileId || `${att?.name || 'attachment'}:${att?.size || 0}`;
      if (!attachmentMap.has(key)) {
        attachmentMap.set(key, att);
      }
    }
  }
  const mergedAttachments = Array.from(attachmentMap.values());

  const lines = [
    `[GitHub Task Dispatch Channel -> ${subscription.unit}] (${provider?.name || last.provider} / ${channelLabel}) | ${items.length} messages (coalesced)`,
    ...formatAnchoredTaskLines(anchoredTask, effectiveThread),
  ];

  items.forEach((it, idx) => {
    const preview = String(it.text_preview || '').trim();
    const hasAtts = Array.isArray(it.attachments) && it.attachments.length > 0;
    const msgLine = !preview && hasAtts ? '(no text; see attachments)' : preview;
    lines.push(
      `[${idx + 1}] ${it.sender_name || it.sender_id || 'human'} (msg=${it.message_id}): ${msgLine}`
    );
  });

  lines.push(...formatAttachmentLines(mergedAttachments));

  const taskRef = formatTaskRefSuffix(anchoredTask);
  lines.push(
    '',
    `ref: provider=${provider?.id || last.provider} sub=${subscription.id} repo=${subscription.repo} channel=${last.channel_id} thread=${effectiveThread} msg=${last.message_id}${taskRef}`
  );

  return lines.join('\n');
}

function mergeWatermarks(...maps) {
  const merged = {};
  for (const map of maps) {
    if (!map || typeof map !== 'object') continue;
    const entries = map instanceof Map ? Array.from(map.entries()) : Object.entries(map);
    for (const [k, v] of entries) {
      const key = String(k || '').trim();
      const val = String(v || '').trim();
      if (!key || !val) continue;
      if (!merged[key] || compareChannelCursor('slack', val, merged[key]) > 0) {
        merged[key] = val;
      }
    }
  }
  return merged;
}

async function tryAddAckReaction({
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

function makeAssistantThreadKey({ subscriptionId, providerId, channelId, threadId }) {
  return `${String(subscriptionId || '').trim()}::${String(providerId || '').trim()}::${String(channelId || '').trim()}::${String(threadId || '').trim()}`;
}

function markAssistantThreadActive(db, threadKey, nowMs = Date.now()) {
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

async function trySetAssistantStatus({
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
async function clearAssistantThreadStatus({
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

async function trySetReactionState({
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

function resolveThreadHumanTargetMessageIds(db, { subscriptionId, providerId, channelId, threadId }) {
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

function countTrailingBotMessages(db, subscriptionId, providerId, channelId) {
  const recent = db.listChannelMessages({
    subscriptionId,
    provider: providerId,
    channelId,
    limit: 20,
  });
  let count = 0;
  for (let i = recent.length - 1; i >= 0; i--) {
    const row = recent[i];
    if (row.direction === 'outbound' || row.is_bot) {
      count++;
    } else {
      break;
    }
  }
  return count;
}

export async function dispatchInboundChannelMessage({
  db,
  cfg,
  subscription,
  account,
  provider,
  msg,
  updateCursor = true,
  drain = true,
  awaitInboxDrain = true,
  dispatchCoordinator = null,
  nowMs = Date.now(),
  execFn = null,
  notifyFn = null,
  fetchFn,
  sleepFn,
  secretsPath = '',
}) {
  const ch = subscription?.humanChannel || {};
  const targetChannel = String(msg?.channelId || ch.channelId || '').trim();
  if (!subscription || !provider || !targetChannel || !msg?.messageId) {
    return {
      persisted: false,
      matched: false,
      reason: 'invalid_input',
      enqueued: false,
      dispatched: false,
      dispatchResult: null,
      cursorUpdated: false,
    };
  }

  const automatedUserIds = new Set();
  const automatedBotIds = new Set();
  for (const acct of Array.isArray(cfg?.channelAccounts) ? cfg.channelAccounts : []) {
    if (acct?.accountId) automatedUserIds.add(String(acct.accountId));
    if (acct?.botId) automatedBotIds.add(String(acct.botId));
  }
  if (account?.id && typeof db.listChannelUsers === 'function') {
    for (const u of db.listChannelUsers(account.id, { includeBots: true })) {
      if (u?.is_bot && u.user_id) {
        automatedUserIds.add(String(u.user_id));
      }
    }
  }

  const trailingBotCount =
    typeof db.countTrailingAutomatedMessages === 'function'
      ? db.countTrailingAutomatedMessages(
          subscription.id,
          provider.id,
          targetChannel,
          msg.threadId || '',
          { automatedUserIds, automatedBotIds }
        )
      : countTrailingBotMessages(db, subscription.id, provider.id, targetChannel);

  const isControlThreadParticipant =
    msg.threadId && typeof db.hasControlBotParticipatedInThread === 'function'
      ? Boolean(
          db.hasControlBotParticipatedInThread(
            subscription.id,
            provider.id,
            targetChannel,
            msg.threadId,
            {
              accountId: account?.accountId || '',
              botId: account?.botId || '',
            }
          )
        )
      : false;

  db.upsertChannelMessages(subscription.id, provider.id, targetChannel, [
    {
      ...msg,
      channelId: targetChannel,
      direction: 'inbound',
    },
  ]);

  const advanceCursorSafely = () => {
    if (!updateCursor) return false;
    const cursorRow = db.getChannelCursor(subscription.id, provider.id, targetChannel);
    const patch = {
      lastPollAt: nowMs,
      lastError: '',
      nowMs,
    };
    let changed = false;
    if (!cursorRow?.cursor || compareChannelCursor(provider.id, msg.messageId, cursorRow.cursor) > 0) {
      patch.cursor = String(msg.messageId);
      changed = true;
    }
    if (msg.threadId) {
      patch.threadWatermarks = { [msg.threadId]: String(msg.messageId) };
      changed = true;
    }
    if (changed) {
      db.upsertChannelCursor(subscription.id, provider.id, targetChannel, patch);
    }
    return changed;
  };

  const effectiveThread = String(msg.threadId || msg.messageId || '').trim();
  const anchoredTask = resolveAnchoredTaskForThread(db, {
    subscriptionId: subscription.id,
    providerId: provider.id,
    channelId: targetChannel,
    threadId: effectiveThread,
  });

  const evalRes = evaluateInboundChannelMessage(subscription, account, msg, {
    trailingBotCount,
    automatedUserIds,
    automatedBotIds,
    isControlThreadParticipant,
  });
  if (evalRes.blocked) {
    const blockedEventKey = `ch:${provider.id}:${subscription.id}:${targetChannel}:${msg.messageId}`;
    const prompt = buildControlChannelPrompt({
      subscription,
      account,
      provider,
      msg,
      anchoredTask,
    });
    const ins = db.enqueueChannelInbox(
      {
        eventKey: blockedEventKey,
        subscriptionId: subscription.id,
        provider: provider.id,
        channelId: targetChannel,
        messageId: String(msg.messageId),
        threadId: String(msg.threadId || ''),
        senderId: String(msg.senderId || ''),
        senderName: String(msg.senderName || ''),
        textPreview: String(msg.text || '').trim().slice(0, 240),
        attachments: Array.isArray(msg.attachments) ? msg.attachments : [],
        matchedReason: evalRes.reason,
        prompt,
        status: 'blocked_hop_limit',
        lastError: `连续自动化消息已达上限 (${evalRes.hop}/${evalRes.maxHops})，等待人工介入重置`,
        maxRetries: DEFAULT_INBOX_MAX_RETRIES,
      },
      nowMs
    );
    const cursorUpdated = advanceCursorSafely();
    return {
      persisted: true,
      matched: false,
      blocked: true,
      reason: evalRes.reason,
      enqueued: ins.inserted,
      dispatched: false,
      dispatchResult: null,
      cursorUpdated,
    };
  }
  if (!evalRes.matched) {
    const cursorUpdated = advanceCursorSafely();
    return {
      persisted: true,
      matched: false,
      reason: evalRes.reason,
      enqueued: false,
      dispatched: false,
      dispatchResult: null,
      cursorUpdated,
    };
  }

  if (cfg?.dispatchEnabled !== true) {
    const cursorUpdated = advanceCursorSafely();
    return {
      persisted: true,
      matched: true,
      reason: 'dispatch_disabled',
      enqueued: false,
      dispatched: false,
      dispatchResult: null,
      cursorUpdated,
    };
  }

  const eventKey = `ch:${provider.id}:${subscription.id}:${targetChannel}:${msg.messageId}`;
  const prevLog = db.getDispatchByEventKey(eventKey);
  if (prevLog && ['sent', 'pending_pane', 'pane_claimed', 'notified', 'claimed', 'queued', 'started', 'unconfirmed'].includes(prevLog.status)) {
    const cursorUpdated = advanceCursorSafely();
    return {
      persisted: true,
      matched: true,
      reason: evalRes.reason,
      enqueued: false,
      dispatched: false,
      dispatchResult: { dispatched: false, status: 'already_processed', eventKey },
      cursorUpdated,
    };
  }

  const prompt = buildControlChannelPrompt({
    subscription,
    account,
    provider,
    msg,
    anchoredTask,
  });

  const ins = db.enqueueChannelInbox(
    {
      eventKey,
      subscriptionId: subscription.id,
      provider: provider.id,
      channelId: targetChannel,
      messageId: String(msg.messageId),
      threadId: String(msg.threadId || ''),
      senderId: String(msg.senderId || ''),
      senderName: String(msg.senderName || ''),
      textPreview: String(msg.text || '').trim().slice(0, 240),
      attachments: Array.isArray(msg.attachments) ? msg.attachments : [],
      matchedReason: evalRes.reason,
      prompt,
      status: 'pending',
      maxRetries: DEFAULT_INBOX_MAX_RETRIES,
    },
    nowMs
  );

  // Advance cursor ONLY after durable SQLite enqueue
  const cursorUpdated = advanceCursorSafely();

  if (!drain) {
    return {
      persisted: true,
      matched: true,
      reason: evalRes.reason,
      enqueued: ins.inserted,
      dispatched: false,
      dispatchResult: null,
      cursorUpdated,
    };
  }

  const drainRes = await drainChannelInbox(db, cfg, {
    subscriptionId: subscription.id,
    nowMs,
    execFn,
    notifyFn,
    fetchFn,
    sleepFn,
    secretsPath,
    awaitCompletion: awaitInboxDrain,
    coordinator: dispatchCoordinator,
  });

  return {
    persisted: true,
    matched: true,
    reason: evalRes.reason,
    enqueued: ins.inserted,
    dispatched: drainRes.dispatchedCount > 0,
    launchedCount: drainRes.launchedCount || 0,
    dispatchResult: drainRes.lastDispatchResult,
    cursorUpdated,
  };
}

export async function drainChannelInbox(
  db,
  cfg,
  {
    subscriptionId = '',
    subscriptionIds = null,
    nowMs = Date.now(),
    execFn = null,
    notifyFn = null,
    fetchFn,
    sleepFn,
    secretsPath = '',
    staleClaimMs = 60_000,
    claimHeartbeatMs = 15_000,
    retryDelaysMs = CHANNEL_INBOX_RETRY_DELAYS_MS,
    awaitCompletion = true,
    coordinator = null,
    onCompleted = null,
  } = {}
) {
  const reclaimedCount = db.reclaimStaleChannelInboxClaims(staleClaimMs, nowMs);
  const dueRows = db.listDueChannelInbox({ subscriptionId, subscriptionIds, nowMs, limit: 50 });

  if (dueRows.length === 0) {
    return {
      reclaimedCount,
      dispatchedCount: 0,
      deliveredMessageCount: 0,
      waitingTargetCount: 0,
      retriedCount: 0,
      failedCount: 0,
      deferredCount: 0,
      launchedCount: 0,
      lastDispatchResult: null,
    };
  }

  const subMap = new Map((cfg?.subscriptions || []).map((s) => [s.id, s]));
  const activeRows = [];
  for (const row of dueRows) {
    const sub = subMap.get(row.subscription_id);
    if (!sub || sub.enabled === false || !sub.humanChannel?.enabled) {
      db.updateChannelInboxStatus(
        row.id,
        'dismissed',
        { lastError: '订阅已停用或渠道监听已关闭' },
        nowMs
      );
      continue;
    }
    activeRows.push(row);
  }

  // Keep pending/waiting rows durably persisted while auto-dispatch is paused
  if (cfg?.dispatchEnabled !== true || activeRows.length === 0) {
    return {
      reclaimedCount,
      dispatchedCount: 0,
      deliveredMessageCount: 0,
      waitingTargetCount: 0,
      retriedCount: 0,
      failedCount: 0,
      deferredCount: 0,
      launchedCount: 0,
      lastDispatchResult: null,
    };
  }

  const groups = new Map();
  for (const row of activeRows) {
    const bucket = row.thread_id || '__root__';
    const key = `${row.subscription_id}::${row.provider}::${row.channel_id}::${bucket}`;
    let grp = groups.get(key);
    if (!grp) {
      grp = [];
      groups.set(key, grp);
    }
    grp.push(row);
  }

  const coord = coordinator || defaultDispatchCoordinator;
  let dispatchedCount = 0;
  let deliveredMessageCount = 0;
  let waitingTargetCount = 0;
  let retriedCount = 0;
  let failedCount = 0;
  let deferredCount = 0;
  let lastDispatchResult = null;
  const launchedPromises = [];

  for (const group of groups.values()) {
    const first = group[0];
    const last = group[group.length - 1];
    const sub = subMap.get(first.subscription_id);
    const provider = getChannelProvider(first.provider);
    if (!sub || !provider) {
      db.updateChannelInboxStatus(
        group.map((r) => r.id),
        'dismissed',
        { lastError: `Unknown provider or subscription (${first.provider})` },
        nowMs
      );
      continue;
    }

    const ch = sub.humanChannel || {};
    const channelLabel = ch.channelName ? `#${ch.channelName}` : first.channel_id;
    const synthItem = {
      repo: sub.repo,
      number: 0,
      kind: 'issue',
      title: `[${provider.name}] ${channelLabel}: ${last.sender_name || last.sender_id || 'human'}`,
      html_url: '',
      labels: [],
    };

    const { targets } = selectDispatchTargets(db, sub, synthItem, {}, { nowMs, force: true });
    const target = targets[0];
    if (!target || target.status === 'unconfigured') {
      db.updateChannelInboxStatus(
        group.map((r) => r.id),
        'waiting_target',
        { lastError: target?.reason || '未绑定 Control 接收窗口' },
        nowMs
      );
      waitingTargetCount += group.length;
      continue;
    }

    const busyKey = target.conversationId ? String(target.conversationId) : '';
    if (busyKey && coord.isBusy(busyKey)) {
      deferredCount += group.length;
      continue;
    }

    const claimedIds = db.claimChannelInboxItems(
      group.map((r) => r.id),
      nowMs
    );
    if (claimedIds.length === 0) continue;
    const claimedSet = new Set(claimedIds);
    const claimedRows = group.filter((r) => claimedSet.has(r.id));
    const primaryRow = claimedRows[claimedRows.length - 1];

    const anchoredTask =
      claimedRows.length > 1
        ? resolveAnchoredTaskForThread(db, {
            subscriptionId: sub.id,
            providerId: provider.id,
            channelId: first.channel_id,
            threadId: String(primaryRow.thread_id || primaryRow.message_id || '').trim(),
          })
        : null;

    const combinedPrompt =
      claimedRows.length === 1
        ? primaryRow.prompt
        : buildCoalescedControlChannelPrompt({
            subscription: sub,
            provider,
            items: claimedRows,
            anchoredTask,
          });

    const maxPrevRetry = Math.max(...claimedRows.map((r) => Number(r.retry_count || 0)));
    const entry = coord.begin({
      ids: claimedIds,
      eventKeys: claimedRows.map((r) => r.event_key).filter(Boolean),
      busyKey,
      db,
    });
    const hbIntervalMs = Math.max(20, Number(claimHeartbeatMs) || 15_000);
    const claimHeartbeat =
      typeof db.touchChannelInboxClaim === 'function'
        ? setInterval(() => {
            if (entry.released) return;
            try {
              db.touchChannelInboxClaim(claimedIds, Date.now());
            } catch {
              // ignore heartbeat error
            }
          }, hbIntervalMs)
        : null;
    claimHeartbeat?.unref?.();
    coord.setHeartbeat(entry, claimHeartbeat);

    const taskPromise = (async () => {
      let dispatchResult = null;
      let execErr = '';
      const account = (cfg.channelAccounts || []).find((a) => a.id === ch.accountId);
      const secret = ch.accountId ? getChannelSecret(ch.accountId, secretsPath) : null;
      const statusThreadId = String(primaryRow.thread_id || primaryRow.message_id || '').trim();
      const statusThreadKey = makeAssistantThreadKey({
        subscriptionId: sub.id,
        providerId: provider.id,
        channelId: first.channel_id,
        threadId: statusThreadId,
      });
      let assistantStatusActivated = false;
      const assistantStatusPromise =
        statusThreadId && !entry.released
          ? trySetAssistantStatus({
              provider,
              secret,
              account,
              channelId: first.channel_id,
              threadId: statusThreadId,
              status: 'processing',
              title: `${sub.repo} | ${sub.unit || 'Control'}`,
              loadingMessages: ['正在理解需求...', '正在准备派发任务...'],
              fetchFn,
              sleepFn,
            }).then((res) => {
              assistantStatusActivated = Boolean(res?.ok);
              if (assistantStatusActivated && !entry.released) {
                markAssistantThreadActive(db, statusThreadKey, nowMs);
              }
              return res;
            })
          : Promise.resolve({ ok: false, skipped: true });

      try {
        try {
          dispatchResult = await executeDispatchTarget(db, cfg, {
            subscription: sub,
            target: { ...target, slot: 'channel' },
            item: synthItem,
            signals: {},
            triggerReason: `channel:${provider.id}:${primaryRow.matched_reason || 'inbound'}`,
            eventKey: primaryRow.event_key,
            promptOverride: combinedPrompt,
            ignoreCooldown: true,
            force: maxPrevRetry > 0,
            scheduleRetry: false,
            reopenClaimed: true,
            trackOccupancy: false,
            nowMs,
            execFn,
            notifyFn,
          });
          lastDispatchResult = dispatchResult;
        } catch (err) {
          execErr = String(err?.message || err || 'Channel dispatch execution failed').trim();
        }

        await assistantStatusPromise;

        if (entry.released) {
          return;
        }

        const finishNowMs = awaitCompletion ? nowMs : Date.now();
        const clearAssistantStatus = async () => {
          if (!assistantStatusActivated || !statusThreadId) return;
          await clearAssistantThreadStatus({
            db,
            threadKey: statusThreadKey,
            provider,
            secret,
            account,
            channelId: first.channel_id,
            threadId: statusThreadId,
            fetchFn,
            sleepFn,
            nowMs: finishNowMs,
          });
        };
        // The host may already have completed while the assistant status was pending.
        const receipt = dispatchResult?.deliveryId ? db.getDispatchByEventKey(primaryRow.event_key) : null;
        const isUnconfirmed =
          dispatchResult?.status === 'unconfirmed' ||
          receipt?.status === 'unconfirmed' ||
          (dispatchResult?.status === 'already_processed' && dispatchResult?.previousStatus === 'unconfirmed');
        if (receipt || isUnconfirmed || dispatchResult?.dispatched || dispatchResult?.status === 'already_processed') {
          if (entry.released) return;
          const inboxStatus = receipt?.status || (isUnconfirmed ? 'unconfirmed' : 'sent');
          const needsReview = inboxStatus === 'failed' || inboxStatus === 'unconfirmed';
          const reviewDetail = receipt?.detail || dispatchResult?.detail || '';
          db.updateChannelInboxStatus(
            claimedIds,
            inboxStatus,
            { lastError: needsReview ? reviewDetail : '', nextRetryAt: 0 },
            finishNowMs
          );

          // Mark secondary coalesced event_keys in dispatch_log so duplicate checks remain consistent
          for (const extra of claimedRows.slice(0, -1)) {
            if (entry.released) return;
            const existingExtra = db.getDispatchByEventKey(extra.event_key);
            if (!existingExtra) {
              db.claimDispatchEvent({
                eventKey: extra.event_key,
                subscriptionId: sub.id,
                repo: sub.repo,
                number: 0,
                unit: sub.unit,
                slot: 'channel',
                routeMode: dispatchResult.routeMode || sub.routeMode || 'per-role',
                modelRequested: sub.model || 'inherit',
                ruleReason: `channel:${provider.id}:coalesced`,
                promptPreview: extra.prompt,
                nowMs: finishNowMs,
              });
            }
            if (entry.released) return;
            db.updateDispatchStatus(
              extra.event_key,
              inboxStatus,
              {
                deliveryId: receipt?.delivery_id || dispatchResult?.deliveryId,
                detail: reviewDetail || `coalesced into ${primaryRow.event_key}`,
                targetConversationId: dispatchResult.conversationId || '',
                nextRetryAt: 0,
              },
              finishNowMs
            );
          }

          if (needsReview) {
            lastDispatchResult = { ...dispatchResult, dispatched: false, status: inboxStatus, detail: reviewDetail };
            failedCount += claimedIds.length;
            await clearAssistantStatus();
            return;
          }

          const toReactIds = claimedRows.filter((r) => !r.ack_reacted).map((r) => r.message_id);
          if (toReactIds.length > 0 && !entry.released) {
            const reacted = await tryAddAckReaction({
              provider,
              secret,
              account,
              subscription: sub,
              channelId: first.channel_id,
              messageIds: toReactIds,
              fetchFn,
              sleepFn,
            });
            if (reacted.length > 0 && !entry.released) {
              const reactedSet = new Set(reacted);
              const reactedInboxIds = claimedRows
                .filter((r) => reactedSet.has(r.message_id))
                .map((r) => r.id);
              if (reactedInboxIds.length > 0 && !entry.released) {
                db.markChannelAckReacted(reactedInboxIds);
              }
            }
          }

          if (dispatchResult?.dispatched) {
            dispatchedCount += 1;
          }
          deliveredMessageCount += claimedIds.length;
          if (typeof onCompleted === 'function') {
            try {
              onCompleted({
                ids: claimedIds,
                subscriptionId: sub.id,
                dispatchedCount: dispatchResult?.dispatched ? 1 : 0,
                dispatchResult,
              });
            } catch {
              // ignore callback error
            }
          }
        } else if (dispatchResult?.status === 'unconfigured') {
          if (entry.released) return;
          await clearAssistantStatus();
          db.updateChannelInboxStatus(
            claimedIds,
            'waiting_target',
            { lastError: dispatchResult.reason || '未绑定 Control 接收窗口' },
            finishNowMs
          );
          waitingTargetCount += claimedIds.length;
        } else {
          if (entry.released) return;
          await clearAssistantStatus();
          const errDetail = execErr || dispatchResult?.detail || dispatchResult?.reason || 'Control 唤醒投递失败';
          const nextRetry = maxPrevRetry + 1;
          const maxRetries = Math.min(...claimedRows.map((r) => Number(r.max_retries ?? DEFAULT_INBOX_MAX_RETRIES)));
          if (nextRetry <= maxRetries) {
            const delayIdx = Math.min(nextRetry - 1, retryDelaysMs.length - 1);
            const delayMs = Math.max(50, Number(retryDelaysMs[delayIdx] || 5_000));
            db.updateChannelInboxStatus(
              claimedIds,
              'pending',
              {
                retryCount: nextRetry,
                nextRetryAt: finishNowMs + delayMs,
                lastError: errDetail,
              },
              finishNowMs
            );
            retriedCount += claimedIds.length;
          } else {
            db.updateChannelInboxStatus(
              claimedIds,
              'failed',
              {
                retryCount: nextRetry,
                nextRetryAt: 0,
                lastError: errDetail,
              },
              finishNowMs
            );
            failedCount += claimedIds.length;
          }
        }
      } catch {
        // Guard against DB writes failing if shutdown raced with post-exec cleanup
      } finally {
        coord.end(entry);
      }
    })();

    coord.attachPromise(entry, taskPromise);
    launchedPromises.push(taskPromise);
    if (awaitCompletion) {
      await taskPromise;
    }
  }

  return {
    reclaimedCount,
    dispatchedCount,
    deliveredMessageCount,
    waitingTargetCount,
    retriedCount,
    failedCount,
    deferredCount,
    launchedCount: launchedPromises.length,
    lastDispatchResult,
  };
}

function deleteTaskChannelThreadRow(db, { repo, number, subscriptionId }) {
  if (!db) return;
  if (typeof db.deleteTaskChannelThread === 'function') {
    db.deleteTaskChannelThread({ repo, number, subscriptionId });
    return;
  }
  try {
    db.conn
      ?.prepare('DELETE FROM task_channel_threads WHERE repo = ? AND number = ? AND subscription_id = ?')
      .run(String(repo || '').trim(), Number(number), String(subscriptionId || '').trim());
  } catch {
    // ignore cleanup error
  }
}

const PR_LINKED_ISSUE_BODY_RE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+#(\d+)/gi;
const PR_LINKED_ISSUE_TITLE_RE = /\(#(\d+)\)/g;

export function extractLinkedIssueNumbers(item) {
  if (!item || item.kind !== 'pr') {
    return [];
  }
  const selfNum = Number(item.number || 0);
  const seen = new Set();
  const out = [];

  const pushMatch = (rawNum) => {
    const num = Number(rawNum);
    if (!Number.isSafeInteger(num) || num <= 0 || num === selfNum || seen.has(num)) {
      return;
    }
    seen.add(num);
    out.push(num);
  };

  const body = String(item.body || '');
  for (const match of body.matchAll(PR_LINKED_ISSUE_BODY_RE)) {
    pushMatch(match[1]);
  }

  if (out.length === 0) {
    const title = String(item.title || '');
    for (const match of title.matchAll(PR_LINKED_ISSUE_TITLE_RE)) {
      pushMatch(match[1]);
    }
  }

  return out;
}

export function resolveTaskThreadAnchor(
  db,
  { item = null, repo = '', number = 0, subscriptionId = '', provider = '', channelId = '' } = {}
) {
  const cleanRepo =
    normalizeRepoSlug(repo || item?.repo || '') || String(repo || item?.repo || '').trim();
  const num = Number(number || item?.number || 0);
  if (!db || typeof db.getTaskChannelThread !== 'function' || !cleanRepo || !Number.isFinite(num) || num <= 0) {
    return null;
  }

  const ownAnchor = db.getTaskChannelThread({
    repo: cleanRepo,
    number: num,
    subscriptionId,
    provider,
    channelId,
  });
  if (ownAnchor?.thread_id) {
    return {
      ...ownAnchor,
      inherited: false,
      inheritedFromNumber: null,
    };
  }

  const resolvedItem =
    item && (!item.number || Number(item.number) === num)
      ? item
      : typeof db.getRepoItem === 'function'
        ? db.getRepoItem(cleanRepo, num)
        : null;
  if (resolvedItem?.kind !== 'pr') {
    return null;
  }

  const linkedNumbers = extractLinkedIssueNumbers({
    ...resolvedItem,
    number: Number(resolvedItem.number || num),
  });
  for (const linkedNum of linkedNumbers) {
    const parentAnchor = db.getTaskChannelThread({
      repo: cleanRepo,
      number: linkedNum,
      subscriptionId,
      provider,
      channelId,
    });
    if (parentAnchor?.thread_id) {
      return {
        ...parentAnchor,
        inherited: true,
        inheritedFromNumber: linkedNum,
      };
    }
  }

  return null;
}

function reconcilePendingThreadAnchors(db, { subscriptionId, providerId, channelId, messages = [] }) {
  if (
    !db ||
    typeof db.getKv !== 'function' ||
    typeof db.setKv !== 'function' ||
    typeof db.upsertTaskChannelThread !== 'function' ||
    !Array.isArray(messages) ||
    messages.length === 0
  ) {
    return 0;
  }
  const raw = db.getKv('pending_thread_anchors', []);
  if (!Array.isArray(raw) || raw.length === 0) return 0;

  const byFileId = new Map();
  for (const m of messages) {
    if (!m?.messageId || !Array.isArray(m.attachments)) continue;
    for (const att of m.attachments) {
      const fid = String(att?.id || '').trim();
      if (fid) {
        byFileId.set(fid, m);
      }
    }
  }
  if (byFileId.size === 0) return 0;

  const now = Date.now();
  const maxAgeMs = 7 * 24 * 3600 * 1000;
  let resolvedCount = 0;
  let changed = false;
  const remaining = [];

  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') {
      changed = true;
      continue;
    }
    if (entry.createdAt && now - Number(entry.createdAt) > maxAgeMs) {
      changed = true;
      continue;
    }
    const matchesScope =
      entry.subscriptionId === subscriptionId &&
      entry.provider === providerId &&
      (!channelId || !entry.channelId || entry.channelId === channelId);
    if (matchesScope) {
      let matchedMsg = null;
      for (const fid of Array.isArray(entry.fileIds) ? entry.fileIds : []) {
        const hit = byFileId.get(String(fid || '').trim());
        if (hit) {
          matchedMsg = hit;
          break;
        }
      }
      if (matchedMsg) {
        const resolvedThread = String(matchedMsg.threadId || matchedMsg.messageId || '').trim();
        if (resolvedThread && Number(entry.number) > 0 && entry.repo) {
          db.upsertTaskChannelThread({
            repo: entry.repo,
            number: Number(entry.number),
            subscriptionId: entry.subscriptionId,
            provider: entry.provider,
            channelId: matchedMsg.channelId || entry.channelId || channelId,
            threadId: resolvedThread,
          });
          resolvedCount += 1;
          changed = true;
          continue;
        }
      }
    }
    remaining.push(entry);
  }

  if (changed) {
    db.setKv('pending_thread_anchors', remaining.length > 0 ? remaining : null, now);
  }
  return resolvedCount;
}

export async function pollControlChannels(
  db,
  cfg,
  {
    nowMs = Date.now(),
    fetchFn,
    sleepFn,
    execFn = null,
    notifyFn = null,
    secretsPath = '',
    shouldSkipSubscriptionPoll = null,
    onSubscriptionPolled = null,
    skipInboxDrain = false,
    awaitInboxDrain = true,
    dispatchCoordinator = null,
  } = {}
) {
  const results = [];
  const subs = selectActiveControlChannelSubs(cfg);
  const rateLimitedAccounts = new Set();

  for (const sub of subs) {
    const ch = sub.humanChannel;
    const provider = getChannelProvider(ch.provider);
    if (!provider) {
      const errRes = { subscriptionId: sub.id, provider: ch.provider, error: `Unknown provider: ${ch.provider}` };
      results.push(errRes);
      continue;
    }

    const cursorRow = db.getChannelCursor(sub.id, provider.id, ch.channelId);
    if (typeof shouldSkipSubscriptionPoll === 'function' && shouldSkipSubscriptionPoll(sub, cursorRow)) {
      if (!skipInboxDrain) {
        await drainChannelInbox(db, cfg, {
          subscriptionId: sub.id,
          nowMs,
          execFn,
          notifyFn,
          fetchFn,
          sleepFn,
          secretsPath,
          awaitCompletion: awaitInboxDrain,
          coordinator: dispatchCoordinator,
        });
      }
      results.push({
        subscriptionId: sub.id,
        provider: provider.id,
        channelId: ch.channelId,
        skipped: true,
        reason: 'socket_active',
      });
      continue;
    }

    if (rateLimitedAccounts.has(ch.accountId)) {
      if (!skipInboxDrain) {
        await drainChannelInbox(db, cfg, {
          subscriptionId: sub.id,
          nowMs,
          execFn,
          notifyFn,
          fetchFn,
          sleepFn,
          secretsPath,
          awaitCompletion: awaitInboxDrain,
          coordinator: dispatchCoordinator,
        });
      }
      results.push({
        subscriptionId: sub.id,
        provider: provider.id,
        channelId: ch.channelId,
        skipped: true,
        reason: 'account_rate_limited',
      });
      continue;
    }

    const account = (cfg.channelAccounts || []).find((a) => a.id === ch.accountId);
    const secret = getChannelSecret(ch.accountId, secretsPath);
    if (!account || !secret) {
      const errMsg = '缺少渠道授权账号或凭证，请重新配置该渠道连接';
      db.upsertChannelCursor(sub.id, provider.id, ch.channelId, {
        lastError: errMsg,
        nowMs,
      });
      const errRes = { subscriptionId: sub.id, provider: provider.id, channelId: ch.channelId, error: errMsg };
      results.push(errRes);
      if (typeof onSubscriptionPolled === 'function') {
        await onSubscriptionPolled(sub, errRes);
      }
      continue;
    }

    try {
      const isColdStart = !cursorRow?.cursor;
      const existingThreadWatermarks = isColdStart
        ? {}
        : mergeWatermarks(
            cursorRow?.thread_watermarks,
            db.getChannelThreadLatestMap(sub.id, provider.id, ch.channelId)
          );

      const catchupKvKey = `channel_catchup:${sub.id}:${provider.id}:${ch.channelId}`;
      const savedCatchup =
        !isColdStart && typeof db.getKv === 'function' ? db.getKv(catchupKvKey, null) : null;

      const runDownwardBackfill = async (initialCeilingTs, oldestBoundCursor) => {
        let ceilingTs = String(initialCeilingTs || '').trim();
        let oldestCoveredTs = ceilingTs;
        let complete = false;
        const extraMsgs = [];
        const extraWatermarks = [];

        for (let roundIdx = 0; roundIdx < 5; roundIdx++) {
          const round = await provider.fetchMessages(secret, {
            channelId: ch.channelId,
            oldestCursor: oldestBoundCursor,
            latestCursor: ceilingTs,
            seededCursor: cursorRow.seeded_cursor || cursorRow.cursor,
            threadWatermarks: existingThreadWatermarks,
            limit: 100,
            maxPages: 10,
            db,
            accountId: account.id,
            fetchFn,
            sleepFn,
          });
          if (Array.isArray(round?.messages) && round.messages.length > 0) {
            extraMsgs.push(...round.messages);
          }
          if (round?.threadWatermarks) {
            extraWatermarks.push(round.threadWatermarks);
          }
          if (!round?.truncated) {
            complete = true;
            break;
          }
          const roundMin = String(round?.minTopLevelTs || '').trim();
          if (!roundMin || compareChannelCursor(provider.id, roundMin, ceilingTs) >= 0) {
            break;
          }
          ceilingTs = roundMin;
          oldestCoveredTs = roundMin;
        }

        return { extraMsgs, extraWatermarks, complete, oldestCoveredTs };
      };

      const mergeFetchedMessages = (lists) => {
        const byId = new Map();
        for (const list of lists) {
          for (const m of Array.isArray(list) ? list : []) {
            const mid = String(m?.messageId || '').trim();
            if (!mid) continue;
            byId.set(mid, m);
          }
        }
        return Array.from(byId.values()).sort((a, b) =>
          compareChannelCursor(provider.id, a.messageId, b.messageId)
        );
      };

      const fallbackCursor = String((nowMs / 1000).toFixed(6));

      // Cold start: seed cursor from current tip without replaying old channel history!
      if (isColdStart) {
        const fetched = await provider.fetchMessages(secret, {
          channelId: ch.channelId,
          oldestCursor: '',
          seededCursor: '',
          threadWatermarks: existingThreadWatermarks,
          limit: 10,
          db,
          accountId: account.id,
          fetchFn,
          sleepFn,
        });
        const msgs = Array.isArray(fetched?.messages) ? fetched.messages : [];
        const nextCursor = fetched?.nextCursor || cursorRow?.cursor || fallbackCursor;
        reconcilePendingThreadAnchors(db, {
          subscriptionId: sub.id,
          providerId: provider.id,
          channelId: ch.channelId,
          messages: msgs,
        });

        if (msgs.length > 0) {
          db.upsertChannelMessages(
            sub.id,
            provider.id,
            ch.channelId,
            msgs.map((m) => ({
              ...m,
              direction: 'inbound',
            }))
          );
        }
        db.upsertChannelCursor(sub.id, provider.id, ch.channelId, {
          cursor: nextCursor,
          seededCursor: nextCursor,
          threadWatermarks: fetched?.threadWatermarks || {},
          lastPollAt: nowMs,
          lastError: '',
          nowMs,
        });
        const coldRes = {
          subscriptionId: sub.id,
          provider: provider.id,
          channelId: ch.channelId,
          coldStartSeeded: true,
          cachedCount: msgs.length,
          dispatchedCount: 0,
        };
        results.push(coldRes);
        if (typeof onSubscriptionPolled === 'function') {
          await onSubscriptionPolled(sub, coldRes);
        }
        continue;
      }

      let msgs = [];
      let fetchedWatermarks = [];
      let nextCursor = cursorRow?.cursor || fallbackCursor;

      if (
        savedCatchup?.catchupCeiling &&
        compareChannelCursor(provider.id, savedCatchup.catchupCeiling, cursorRow.cursor) > 0
      ) {
        const backfill = await runDownwardBackfill(savedCatchup.catchupCeiling, cursorRow.cursor);
        const msgLists = [backfill.extraMsgs];
        fetchedWatermarks.push(...backfill.extraWatermarks);

        let tipCursor = String(
          savedCatchup.targetTip || savedCatchup.catchupCeiling || cursorRow.cursor
        );

        if (backfill.complete) {
          const tipFetch = await provider.fetchMessages(secret, {
            channelId: ch.channelId,
            oldestCursor: tipCursor,
            seededCursor: cursorRow.seeded_cursor || cursorRow.cursor,
            threadWatermarks: existingThreadWatermarks,
            limit: 50,
            db,
            accountId: account.id,
            fetchFn,
            sleepFn,
          });
          if (Array.isArray(tipFetch?.messages)) {
            msgLists.push(tipFetch.messages);
          }
          if (tipFetch?.threadWatermarks) {
            fetchedWatermarks.push(tipFetch.threadWatermarks);
          }
          const newTip = String(tipFetch?.nextCursor || tipCursor);
          if (tipFetch?.truncated && tipFetch?.minTopLevelTs) {
            const tipBackfill = await runDownwardBackfill(tipFetch.minTopLevelTs, tipCursor);
            msgLists.push(tipBackfill.extraMsgs);
            fetchedWatermarks.push(...tipBackfill.extraWatermarks);
            if (
              !tipBackfill.complete &&
              compareChannelCursor(provider.id, tipBackfill.oldestCoveredTs, tipFetch.minTopLevelTs) <
                0
            ) {
              db.setKv?.(
                catchupKvKey,
                {
                  catchupCeiling: tipBackfill.oldestCoveredTs,
                  targetTip: newTip,
                  updatedAt: nowMs,
                },
                nowMs
              );
              nextCursor = tipCursor;
            } else {
              db.setKv?.(catchupKvKey, null, nowMs);
              nextCursor = newTip;
            }
          } else {
            db.setKv?.(catchupKvKey, null, nowMs);
            nextCursor = newTip;
          }
        } else if (
          compareChannelCursor(provider.id, backfill.oldestCoveredTs, savedCatchup.catchupCeiling) < 0
        ) {
          db.setKv?.(
            catchupKvKey,
            {
              catchupCeiling: backfill.oldestCoveredTs,
              targetTip: tipCursor,
              updatedAt: nowMs,
            },
            nowMs
          );
          nextCursor = cursorRow.cursor;
        } else {
          db.setKv?.(catchupKvKey, null, nowMs);
          nextCursor = tipCursor;
        }

        msgs = mergeFetchedMessages(msgLists);
      } else {
        const fetched = await provider.fetchMessages(secret, {
          channelId: ch.channelId,
          oldestCursor: cursorRow.cursor,
          seededCursor: cursorRow.seeded_cursor || cursorRow.cursor,
          threadWatermarks: existingThreadWatermarks,
          limit: 50,
          db,
          accountId: account.id,
          fetchFn,
          sleepFn,
        });
        const msgLists = [Array.isArray(fetched?.messages) ? fetched.messages : []];
        if (fetched?.threadWatermarks) {
          fetchedWatermarks.push(fetched.threadWatermarks);
        }
        nextCursor = fetched?.nextCursor || cursorRow?.cursor || fallbackCursor;

        if (fetched?.truncated && fetched?.minTopLevelTs) {
          const backfill = await runDownwardBackfill(fetched.minTopLevelTs, cursorRow.cursor);
          msgLists.push(backfill.extraMsgs);
          fetchedWatermarks.push(...backfill.extraWatermarks);
          if (
            !backfill.complete &&
            compareChannelCursor(provider.id, backfill.oldestCoveredTs, fetched.minTopLevelTs) < 0
          ) {
            db.setKv?.(
              catchupKvKey,
              {
                catchupCeiling: backfill.oldestCoveredTs,
                targetTip: nextCursor,
                updatedAt: nowMs,
              },
              nowMs
            );
            nextCursor = cursorRow.cursor;
          }
        }

        msgs = mergeFetchedMessages(msgLists);
      }

      reconcilePendingThreadAnchors(db, {
        subscriptionId: sub.id,
        providerId: provider.id,
        channelId: ch.channelId,
        messages: msgs,
      });

      let enqueuedCount = 0;
      const replyWatermarks = {};
      for (const msg of msgs) {
        if (msg.threadId && msg.messageId) {
          if (!replyWatermarks[msg.threadId] || compareChannelCursor(provider.id, msg.messageId, replyWatermarks[msg.threadId]) > 0) {
            replyWatermarks[msg.threadId] = String(msg.messageId);
          }
        }
        const res = await dispatchInboundChannelMessage({
          db,
          cfg,
          subscription: sub,
          account,
          provider,
          msg,
          updateCursor: false,
          drain: false,
          nowMs,
          execFn,
          notifyFn,
          fetchFn,
          sleepFn,
          secretsPath,
        });
        if (res?.enqueued) {
          enqueuedCount++;
        }
      }

      const latestRow = db.getChannelCursor(sub.id, provider.id, ch.channelId);
      const effectiveCursor =
        latestRow?.cursor && compareChannelCursor(provider.id, latestRow.cursor, nextCursor) > 0
          ? latestRow.cursor
          : nextCursor;

      db.upsertChannelCursor(sub.id, provider.id, ch.channelId, {
        cursor: effectiveCursor,
        seededCursor: cursorRow.seeded_cursor || latestRow?.seeded_cursor || cursorRow.cursor,
        threadWatermarks: mergeWatermarks(
          existingThreadWatermarks,
          ...fetchedWatermarks,
          replyWatermarks
        ),
        lastPollAt: nowMs,
        lastError: '',
        nowMs,
      });

      let dispatchedCount = 0;
      let launchedCount = 0;
      if (!skipInboxDrain) {
        const drainRes = await drainChannelInbox(db, cfg, {
          subscriptionId: sub.id,
          nowMs,
          execFn,
          notifyFn,
          fetchFn,
          sleepFn,
          secretsPath,
          awaitCompletion: awaitInboxDrain,
          coordinator: dispatchCoordinator,
        });
        dispatchedCount = drainRes.dispatchedCount;
        launchedCount = drainRes.launchedCount || 0;
      }

      const okRes = {
        subscriptionId: sub.id,
        provider: provider.id,
        channelId: ch.channelId,
        fetchedCount: msgs.length,
        enqueuedCount,
        dispatchedCount,
        launchedCount,
      };
      results.push(okRes);
      if (typeof onSubscriptionPolled === 'function') {
        await onSubscriptionPolled(sub, okRes);
      }
    } catch (err) {
      const errMsg = String(err?.message || err || 'Channel poll failed').trim();
      const slackError = String(err?.slackError || '').trim();
      const errorScope = isChannelScopedSlackError(errMsg, slackError) ? 'channel' : 'account';
      const retryAfterMs = Number(err?.retryAfterMs || 0);
      if (isRateLimitSlackError(errMsg, slackError)) {
        rateLimitedAccounts.add(ch.accountId);
      }
      db.upsertChannelCursor(sub.id, provider.id, ch.channelId, {
        lastPollAt: nowMs,
        lastError: errMsg,
        nowMs,
      });
      const errRes = {
        subscriptionId: sub.id,
        provider: provider.id,
        channelId: ch.channelId,
        error: errMsg,
        slackError,
        errorScope,
        ...(retryAfterMs > 0 ? { retryAfterMs } : {}),
      };
      results.push(errRes);
      if (typeof onSubscriptionPolled === 'function') {
        await onSubscriptionPolled(sub, errRes);
      }
    }
  }

  return results;
}

export async function sendControlChannelMessage(
  db,
  cfg,
  {
    subscriptionId,
    text = '',
    channelId = '',
    threadId = '',
    repo = '',
    issueNumber = null,
    item = null,
    anchorInherited = false,
    anchorOwnerNumber = null,
    threadFromAnchor = false,
    files = [],
    filePaths = [],
    pollDelaysMs,
    allowLocalTestServer = false,
    allowedHosts = [],
    source = 'agent_sent',
    replyKey = '',
    dryRun = false,
    fetchFn,
    sleepFn,
    secretsPath = '',
  } = {}
) {
  const sub = (cfg?.subscriptions || []).find((s) => s.id === String(subscriptionId || '').trim());
  if (!sub) {
    throw new Error(`Subscription not found: ${subscriptionId}`);
  }
  const ch = sub.humanChannel;
  if (!ch?.enabled || !ch.provider || !ch.accountId) {
    throw new Error(`Role "${sub.name}" has no enabled human communication channel`);
  }
  const targetChannel = String(channelId || ch.channelId || '').trim();
  if (!targetChannel) {
    throw new Error('Target channelId is not configured');
  }
  const outgoingFiles =
    Array.isArray(files) && files.length > 0
      ? files
      : Array.isArray(filePaths) && filePaths.length > 0
        ? readOutgoingFiles(filePaths)
        : [];
  const cleanText = String(text || '').trim();
  if (!cleanText && outgoingFiles.length === 0) {
    throw new Error('Message text cannot be empty');
  }

  const provider = getChannelProvider(ch.provider);
  if (!provider) {
    throw new Error(`Channel provider not registered: ${ch.provider}`);
  }
  const secret = getChannelSecret(ch.accountId, secretsPath);
  if (!secret) {
    throw new Error(`Missing credentials for channel account: ${ch.accountId}`);
  }

  const parsedNum = Number(issueNumber);
  const num = Number.isFinite(parsedNum) && parsedNum > 0 ? Math.trunc(parsedNum) : 0;
  const resolvedRepo =
    num > 0 ? normalizeRepoSlug(repo || sub.repo) || String(repo || sub.repo || '').trim() : '';

  let effectiveThreadId = String(threadId || '').trim();
  let threadFromExistingAnchor = Boolean(threadFromAnchor && effectiveThreadId);
  let isInheritedAnchor = Boolean(anchorInherited && effectiveThreadId);
  let anchorSourceNumber =
    Number(anchorOwnerNumber) > 0 ? Math.trunc(Number(anchorOwnerNumber)) : num;

  if (num > 0 && !effectiveThreadId && db && typeof db.getTaskChannelThread === 'function') {
    const existingAnchor = resolveTaskThreadAnchor(db, {
      item,
      repo: resolvedRepo,
      number: num,
      subscriptionId: sub.id,
      provider: provider.id,
      channelId: targetChannel,
    });
    if (existingAnchor?.thread_id) {
      effectiveThreadId = String(existingAnchor.thread_id).trim();
      threadFromExistingAnchor = Boolean(effectiveThreadId);
      isInheritedAnchor = Boolean(existingAnchor.inherited);
      anchorSourceNumber = Number(existingAnchor.inheritedFromNumber || num);
    }
  }

  if (dryRun) {
    return {
      dryRun: true,
      provider: provider.id,
      channelId: targetChannel,
      threadId: effectiveThreadId,
      ...(outgoingFiles.length > 0
        ? {
            files: outgoingFiles.map((f) => ({ name: f.name, size: f.bytes.length })),
          }
        : {}),
      ...(num > 0
        ? {
            repo: resolvedRepo,
            issueNumber: num,
            anchoredThreadId: effectiveThreadId,
          }
        : {}),
      text: cleanText,
    };
  }

  const knownUsers =
    typeof db?.listChannelUsers === 'function'
      ? db.listChannelUsers(ch.accountId, { includeBots: true })
      : [];

  let sent;
  try {
    sent = await provider.sendMessage(secret, {
      channelId: targetChannel,
      text: cleanText,
      threadId: effectiveThreadId,
      knownUsers,
      files: outgoingFiles,
      pollDelaysMs,
      allowLocalTestServer,
      allowedHosts,
      fetchFn,
      sleepFn,
    });
  } catch (err) {
    if (threadFromExistingAnchor && err?.slackError === 'thread_not_found') {
      deleteTaskChannelThreadRow(db, {
        repo: resolvedRepo,
        number: anchorSourceNumber,
        subscriptionId: sub.id,
      });
      effectiveThreadId = '';
      threadFromExistingAnchor = false;
      isInheritedAnchor = false;
      anchorSourceNumber = num;
      sent = await provider.sendMessage(secret, {
        channelId: targetChannel,
        text: cleanText,
        threadId: '',
        knownUsers,
        files: outgoingFiles,
        pollDelaysMs,
        allowLocalTestServer,
        allowedHosts,
        fetchFn,
        sleepFn,
      });
    } else {
      throw err;
    }
  }

  const resolvedChannel = sent.channelId || targetChannel;
  const resolvedThreadId = String(sent.threadId || effectiveThreadId || '').trim();
  const resolvedAttachments = Array.isArray(sent.attachments) ? sent.attachments : [];
  const anchorThreadId =
    num > 0 ? String(sent.threadId || effectiveThreadId || sent.messageId || '').trim() : '';

  const account = (cfg.channelAccounts || []).find((a) => a.id === ch.accountId);
  if (db && sent?.messageId) {
    db.upsertChannelMessages(sub.id, provider.id, resolvedChannel, [
      {
        messageId: sent.messageId,
        threadId: resolvedThreadId,
        channelId: resolvedChannel,
        senderId: account?.accountId || 'bot',
        senderName: account?.accountName || sub.unit,
        botId: account?.botId || '',
        isBot: true,
        direction: 'outbound',
        text: cleanText,
        attachments: resolvedAttachments,
        createdAtMs: Date.now(),
        raw: {
          source: String(source || 'agent_sent'),
          ...(String(replyKey || '').trim() ? { replyKey: String(replyKey).trim() } : {}),
        },
      },
    ]);

    if (num > 0 && anchorThreadId && !isInheritedAnchor && typeof db.upsertTaskChannelThread === 'function') {
      db.upsertTaskChannelThread({
        repo: resolvedRepo,
        number: num,
        subscriptionId: sub.id,
        provider: provider.id,
        channelId: resolvedChannel,
        threadId: anchorThreadId,
      });
    }
  } else if (db && sent?.ok && sent?.pending && num > 0) {
    if (effectiveThreadId && !isInheritedAnchor && typeof db.upsertTaskChannelThread === 'function') {
      db.upsertTaskChannelThread({
        repo: resolvedRepo,
        number: num,
        subscriptionId: sub.id,
        provider: provider.id,
        channelId: resolvedChannel,
        threadId: effectiveThreadId,
      });
    } else if (!effectiveThreadId && typeof db.getKv === 'function' && typeof db.setKv === 'function') {
      const fileIds = resolvedAttachments.map((a) => String(a?.id || '').trim()).filter(Boolean);
      if (fileIds.length > 0) {
        const existingPending = db.getKv('pending_thread_anchors', []);
        const list = Array.isArray(existingPending) ? [...existingPending] : [];
        list.push({
          repo: resolvedRepo,
          number: num,
          subscriptionId: sub.id,
          provider: provider.id,
          channelId: resolvedChannel,
          fileIds,
          createdAt: Date.now(),
        });
        db.setKv('pending_thread_anchors', list.slice(-100));
      }
    }
  }

  const clearThreadId = String(resolvedThreadId || anchorThreadId || effectiveThreadId || '').trim();
  const isAgentReply = ['agent_sent', 'assistant_relay', 'ui_sent'].includes(String(source || 'agent_sent'));
  if (clearThreadId && isAgentReply) {
    const threadKey = makeAssistantThreadKey({
      subscriptionId: sub.id,
      providerId: provider.id,
      channelId: resolvedChannel,
      threadId: clearThreadId,
    });
    await clearAssistantThreadStatus({
      db,
      threadKey,
      provider,
      secret,
      account,
      channelId: resolvedChannel,
      threadId: clearThreadId,
      fetchFn,
      sleepFn,
    });
    const humanTargets = resolveThreadHumanTargetMessageIds(db, {
      subscriptionId: sub.id,
      providerId: provider.id,
      channelId: resolvedChannel,
      threadId: clearThreadId,
    });
    if (humanTargets.length > 0) {
      await trySetReactionState({
        provider,
        secret,
        account,
        subscription: sub,
        channelId: resolvedChannel,
        messageIds: humanTargets,
        removeReaction: 'eyes',
        addReaction: 'white_check_mark',
        fetchFn,
        sleepFn,
      });
    }
  }

  return {
    ok: true,
    pending: Boolean(sent?.pending),
    provider: provider.id,
    channelId: resolvedChannel,
    messageId: sent.messageId || '',
    threadId: resolvedThreadId,
    attachments: resolvedAttachments,
    ...(num > 0
      ? {
          repo: resolvedRepo,
          issueNumber: num,
          anchoredThreadId: anchorThreadId || effectiveThreadId,
        }
      : {}),
  };
}

/**
 * Relay one completed host assistant answer into the originating Control
 * channel thread. Existing assistant-originated bot replies in the same
 * thread win, which makes this safe when a host model already followed the
 * channel Skill and sent its own reply before the native host callback ran.
 */
export async function relayAssistantChannelReply(
  db,
  cfg,
  {
    subscriptionId,
    provider = '',
    channelId = '',
    threadId = '',
    messageId = '',
    text = '',
    replyKey = '',
    fetchFn,
    sleepFn,
    secretsPath = '',
  } = {}
) {
  const sub = (cfg?.subscriptions || []).find((s) => s.id === String(subscriptionId || '').trim());
  if (!sub) throw new Error(`Subscription not found: ${subscriptionId}`);
  const channel = sub.humanChannel || {};
  const configuredProvider = String(channel.provider || '').trim();
  if (provider && configuredProvider !== String(provider).trim()) {
    throw new Error(`Control channel provider mismatch for subscription ${subscriptionId}`);
  }
  const targetChannel = String(channelId || channel.channelId || '').trim();
  const targetThread = String(threadId || messageId || '').trim();
  const cleanText = String(text || '').trim();
  if (!targetChannel || !targetThread) throw new Error('Control channel reply requires channelId and threadId');
  if (!cleanText) throw new Error('Assistant reply text cannot be empty');

  const providerAdapter = getChannelProvider(configuredProvider);
  const account = (cfg.channelAccounts || []).find((item) => item.id === channel.accountId);
  const secret = channel.accountId ? getChannelSecret(channel.accountId, secretsPath) : null;
  const targetThreadKey = makeAssistantThreadKey({
    subscriptionId: sub.id,
    providerId: configuredProvider,
    channelId: targetChannel,
    threadId: targetThread,
  });

  const existing = typeof db?.listChannelMessages === 'function'
    ? db.listChannelMessages({
        subscriptionId: sub.id,
        provider: configuredProvider,
        channelId: targetChannel,
        threadId: targetThread,
        limit: 200,
      }).find((item) =>
        item?.is_bot &&
        item?.direction === 'outbound' &&
        ['agent_sent', 'assistant_relay', 'ui_sent'].includes(String(item?.raw?.source || ''))
      )
    : null;
  if (existing) {
    await clearAssistantThreadStatus({
      db,
      threadKey: targetThreadKey,
      provider: providerAdapter,
      secret,
      account,
      channelId: targetChannel,
      threadId: targetThread,
      fetchFn,
      sleepFn,
      force: true,
    });
    return {
      ok: true,
      duplicate: true,
      provider: configuredProvider,
      channelId: targetChannel,
      threadId: targetThread,
      messageId: String(existing.message_id || ''),
    };
  }

  const sent = await sendControlChannelMessage(db, cfg, {
    subscriptionId: sub.id,
    provider: configuredProvider,
    channelId: targetChannel,
    threadId: targetThread,
    text: cleanText,
    source: 'assistant_relay',
    replyKey,
    fetchFn,
    sleepFn,
    secretsPath,
  });
  return { ...sent, duplicate: false };
}

export const ESCALATION_STAGES = new Set(['stage:human-gate', 'stage:blocked', 'stage:done']);

export function formatControlEscalationMessage(item, signals = {}, events = []) {
  const stage = String(signals?.stage || item?.stage || '').trim();
  const kindLabel = item?.kind === 'pr' ? 'PR' : 'Issue';
  const repoSlug = String(item?.repo || '').trim();
  const num = Number(item?.number || 0);

  let headline = `[状态更新] ${kindLabel} ${repoSlug} #${num}`;
  if (stage === 'stage:human-gate') {
    headline = `[需要人工审批] ${kindLabel} ${repoSlug} #${num}`;
  } else if (stage === 'stage:blocked') {
    headline = `[任务已阻塞] ${kindLabel} ${repoSlug} #${num}`;
  } else if (stage === 'stage:done') {
    headline = `[任务已完成] ${kindLabel} ${repoSlug} #${num}`;
  }

  const title = String(item?.title || '').trim() || `#${num}`;
  const url = String(item?.html_url || (repoSlug && num ? `https://github.com/${repoSlug}/issues/${num}` : '')).trim();

  let reasonText = '';
  if (Array.isArray(events) && events.length > 0) {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const cleaned = String(events[i]?.body || '')
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (cleaned) {
        reasonText = cleaned;
        break;
      }
    }
  }
  if (!reasonText && Array.isArray(signals?.humanOverrides) && signals.humanOverrides.length > 0) {
    reasonText = String(signals.humanOverrides[signals.humanOverrides.length - 1]?.excerpt || '')
      .replace(/\s+/g, ' ')
      .trim();
  }
  if (reasonText.length > 200) {
    reasonText = `${reasonText.slice(0, 197)}...`;
  }

  let nextStep = '可直接在本 Thread 回复处理意见，Control 将自动跟进。';
  if (stage === 'stage:human-gate') {
    nextStep = '请确认审批或合并意见；可直接在本 Thread 回复，Control 将自动跟进。';
  } else if (stage === 'stage:blocked') {
    nextStep = '任务当前受阻需要人工介入；可直接在本 Thread 回复处理指令，Control 将自动跟进。';
  } else if (stage === 'stage:done') {
    nextStep = '任务已完结；如需补充说明或后续操作，可直接在本 Thread 回复。';
  }

  const lines = [headline, `标题: ${title}`];
  if (url) {
    lines.push(`链接: ${url}`);
  }
  if (reasonText) {
    lines.push(`原因/进展: ${reasonText}`);
  }
  lines.push(`下一步: ${nextStep}`);
  return lines.join('\n');
}

export async function pushControlEscalationsForRepo(
  db,
  cfg,
  repoConfig,
  {
    allRepoItems = null,
    eventsByNumber = null,
    signalsByNumber = null,
    nowMs = Date.now(),
    fetchFn,
    secretsPath = '',
  } = {}
) {
  const repo = String(repoConfig?.repo || '').trim();
  if (!db || !repo) return [];

  const controlSubs = selectActiveControlChannelSubs(cfg, { repo }).filter(
    (s) => s.humanChannel?.notifyOnEscalation !== false
  );
  if (controlSubs.length === 0) {
    return [];
  }

  const items = Array.isArray(allRepoItems)
    ? allRepoItems
    : db.listRepoItems({ repo, limit: 300 });
  if (items.length === 0) {
    return [];
  }

  const itemsByRepoNum = new Map();
  for (const item of items) {
    const keyRepo = String(item?.repo || repo).trim();
    const keyNum = Number(item?.number || 0);
    if (keyRepo && Number.isFinite(keyNum) && keyNum > 0) {
      const key = `${keyRepo}#${keyNum}`;
      if (!itemsByRepoNum.has(key)) {
        itemsByRepoNum.set(key, item);
      }
    }
  }

  const results = [];
  for (const sub of controlSubs) {
    for (const item of items) {
      const itemRepo = String(item.repo || repo).trim();
      const num = Number(item.number || 0);
      if (!itemRepo || !Number.isFinite(num) || num <= 0) continue;

      const events =
        eventsByNumber?.get?.(num) ?? db.listRepoEvents(itemRepo, num);
      const signals =
        signalsByNumber?.get?.(num) ?? extractItemSignals(item, events, nowMs);
      const stage = String(signals?.stage || item?.stage || '').trim();

      for (const s of ESCALATION_STAGES) {
        const ruleKey = `escalation:${s}`;
        const eligible = stage === s && (item.state === 'open' || s === 'stage:done');
        const prev = db.getLabelEpoch(sub.id, itemRepo, num, ruleKey);

        if (!eligible) {
          if (prev.is_active) {
            db.setLabelEpoch(
              sub.id,
              itemRepo,
              num,
              ruleKey,
              { isActive: false, epoch: prev.epoch },
              nowMs
            );
          }
          continue;
        }

        if (prev.is_active) {
          continue;
        }

        if (item.kind === 'pr' && s === 'stage:done') {
          const linkedNumbers = extractLinkedIssueNumbers(item);
          const shouldDedupeDone =
            linkedNumbers.length > 0 &&
            linkedNumbers.some((linkedNum) => {
              const linkedItem =
                itemsByRepoNum.get(`${itemRepo}#${linkedNum}`) ??
                (typeof db.getRepoItem === 'function' ? db.getRepoItem(itemRepo, linkedNum) : null);
              if (!linkedItem) return false;
              if (String(linkedItem.state || '').trim().toLowerCase() === 'closed') {
                return true;
              }
              const linkedEvents =
                eventsByNumber?.get?.(linkedNum) ??
                (typeof db.listRepoEvents === 'function' ? db.listRepoEvents(itemRepo, linkedNum) : []);
              const linkedSignals =
                signalsByNumber?.get?.(linkedNum) ??
                extractItemSignals(linkedItem, linkedEvents, nowMs);
              const linkedStage = String(linkedSignals?.stage || linkedItem?.stage || '').trim();
              if (linkedStage === 'stage:done') {
                return true;
              }
              const linkedEpoch =
                typeof db.getLabelEpoch === 'function'
                  ? db.getLabelEpoch(sub.id, itemRepo, linkedNum, 'escalation:stage:done')
                  : null;
              return Boolean(linkedEpoch?.is_active);
            });
          if (shouldDedupeDone) {
            continue;
          }
        }

        const nextEpoch = Number(prev.epoch || 0) + 1;
        const eventMarker = String(item.updated_at_iso || item.updated_at_ms || `e${nextEpoch}`);
        const dedupKey = `esc:${sub.id}:${itemRepo}#${num}:${s}:e${nextEpoch}:${eventMarker}`;

        const claimed = db.claimEscalationPush({
          dedupKey,
          subscriptionId: sub.id,
          repo: itemRepo,
          number: num,
          stage: s,
          eventMarker,
          channelId: sub.humanChannel.channelId,
          nowMs,
        });
        if (!claimed) {
          continue;
        }

        const anchor = resolveTaskThreadAnchor(db, {
          item,
          repo: itemRepo,
          number: num,
          subscriptionId: sub.id,
          provider: sub.humanChannel.provider,
          channelId: sub.humanChannel.channelId,
        });

        try {
          const res = await sendControlChannelMessage(db, cfg, {
            subscriptionId: sub.id,
            channelId: sub.humanChannel.channelId,
            threadId: anchor?.thread_id || '',
            repo: itemRepo,
            issueNumber: num,
            item,
            anchorInherited: Boolean(anchor?.inherited),
            anchorOwnerNumber: anchor?.inheritedFromNumber || num,
            threadFromAnchor: Boolean(anchor?.thread_id),
            source: 'escalation_push',
            text: formatControlEscalationMessage(item, signals, events),
            fetchFn,
            secretsPath,
          });
          const finalThreadId = String(
            res.anchoredThreadId || res.threadId || res.messageId || ''
          ).trim();
          db.updateEscalationPushStatus(
            dedupKey,
            'sent',
            {
              channelId: res.channelId,
              threadId: finalThreadId,
              messageId: res.messageId,
            },
            nowMs
          );
          db.setLabelEpoch(
            sub.id,
            itemRepo,
            num,
            ruleKey,
            { isActive: true, epoch: nextEpoch },
            nowMs
          );
          results.push({
            subscriptionId: sub.id,
            repo: itemRepo,
            number: num,
            stage: s,
            status: 'sent',
            dedupKey,
            channelId: res.channelId,
            threadId: finalThreadId,
            messageId: res.messageId,
          });
        } catch (err) {
          const detail = String(err?.message || err || 'Escalation push failed').trim();
          db.updateEscalationPushStatus(dedupKey, 'failed', { detail }, nowMs);
          results.push({
            subscriptionId: sub.id,
            repo: itemRepo,
            number: num,
            stage: s,
            status: 'failed',
            dedupKey,
            error: detail,
          });
        }
      }
    }
  }

  return results;
}

function isSlackBlockFallbackError(err) {
  const code = String(err?.slackError || '').trim();
  if (
    code === 'invalid_blocks' ||
    code === 'invalid_blocks_format' ||
    code === 'unknown_block_type' ||
    code === 'invalid_arguments'
  ) {
    return true;
  }
  const msg = String(err?.message || '').toLowerCase();
  return msg.includes('invalid_blocks') || msg.includes('block');
}

function getLatestCleanEventExcerpt(events = []) {
  if (!Array.isArray(events) || events.length === 0) return '';
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const cleaned = String(events[i]?.body || '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/\u00b7/g, '|')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned) {
      return cleaned.length > 140 ? `${cleaned.slice(0, 137)}...` : cleaned;
    }
  }
  return '';
}

export function buildTaskProgressCardPayload(item, signals = {}, events = []) {
  const rawStage = String(signals?.stage || item?.stage || '').trim();
  const stage = rawStage || (item?.state === 'closed' ? 'stage:done' : 'stage:plan');
  const kindLabel = item?.kind === 'pr' ? 'PR' : 'Issue';
  const repoSlug = String(item?.repo || '').trim();
  const num = Number(item?.number || 0);
  const rawTitle = String(item?.title || `#${num}`)
    .replace(/\u00b7/g, '|')
    .replace(/\s+/g, ' ')
    .trim();
  const shortTitle = rawTitle.length > 120 ? `${rawTitle.slice(0, 117)}...` : rawTitle;

  const activeLeases = signals?.activeLeases && typeof signals.activeLeases === 'object' ? signals.activeLeases : {};
  const activeUnits = Object.values(activeLeases)
    .map((l) => String(l?.unit || '').trim())
    .filter(Boolean);
  const unitSummary = Array.from(new Set(activeUnits)).join(', ');
  const detailText = getLatestCleanEventExcerpt(events);

  const steps = [
    { id: 'plan', stage: 'stage:plan', label: '方案规划' },
    ...(stage === 'stage:sensor' ? [{ id: 'sensor', stage: 'stage:sensor', label: '巡检分析' }] : []),
    { id: 'work', stage: 'stage:work', label: '研发实现' },
    { id: 'judge', stage: 'stage:judge', label: '审查验收' },
    ...(stage === 'stage:human-gate' ? [{ id: 'human-gate', stage: 'stage:human-gate', label: '人工审批' }] : []),
    ...(stage === 'stage:blocked' ? [{ id: 'blocked', stage: 'stage:blocked', label: '阻塞处理' }] : []),
    { id: 'done', stage: 'stage:done', label: '任务完成' },
  ];

  const activeIndex = Math.max(
    0,
    steps.findIndex((s) => s.stage === stage)
  );
  const stepEntries = steps.map((step, idx) => {
    let status = 'pending';
    if (stage === 'stage:done') {
      status = 'complete';
    } else if (stage === 'stage:blocked') {
      if (step.stage === 'stage:blocked') status = 'error';
      else if (idx < activeIndex) status = 'complete';
      else status = 'pending';
    } else if (idx < activeIndex) {
      status = 'complete';
    } else if (idx === activeIndex) {
      status = 'in_progress';
    }
    return { ...step, status };
  });

  const currentStep = stepEntries[activeIndex] || stepEntries[0];
  const currentCardStatus =
    stage === 'stage:done' ? 'complete' : stage === 'stage:blocked' ? 'error' : 'in_progress';

  const fallbackText = `[任务进度] ${kindLabel} ${repoSlug} #${num} | ${currentStep.label} (${stage}) | ${shortTitle}`;

  const primaryBlocks = [
    {
      type: 'plan',
      title: `${kindLabel} ${repoSlug} #${num}: ${shortTitle}`,
      tasks: stepEntries.map((s) => ({
        task_id: s.id,
        title: s.label,
        status: s.status,
      })),
    },
    {
      type: 'task_card',
      task_id: `current-${currentStep.id}`,
      title: `${currentStep.label} (${stage})${unitSummary ? ` - ${unitSummary}` : ''}`,
      status: currentCardStatus,
      ...(detailText
        ? {
            details: {
              type: 'rich_text',
              elements: [
                {
                  type: 'rich_text_section',
                  elements: [{ type: 'text', text: detailText }],
                },
              ],
            },
          }
        : {}),
    },
  ];

  const statusMarker = (status) => {
    if (status === 'complete') return '[x]';
    if (status === 'error') return '[!]';
    if (status === 'in_progress') return '[>]';
    return '[ ]';
  };

  const fallbackBlocks = [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*${kindLabel} ${repoSlug} #${num}* - ${shortTitle}\n${stepEntries
          .map((s) => `${statusMarker(s.status)} ${s.label}`)
          .join(' | ')}`,
      },
    },
    {
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: [
            `当前阶段: ${currentStep.label} (${stage})`,
            unitSummary ? `执行者: ${unitSummary}` : '',
            detailText ? `进展: ${detailText}` : '',
          ]
            .filter(Boolean)
            .join(' | '),
        },
      ],
    },
  ];

  const stateHash = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        repo: repoSlug,
        number: num,
        stage,
        state: String(item?.state || ''),
        isMerged: Boolean(item?.is_merged),
        title: shortTitle,
        unitSummary,
        detailText,
      })
    )
    .digest('hex')
    .slice(0, 24);

  return {
    stage,
    fallbackText,
    primaryBlocks,
    fallbackBlocks,
    stateHash,
  };
}

export async function syncControlProgressCardsForRepo(
  db,
  cfg,
  repoConfig,
  {
    allRepoItems = null,
    eventsByNumber = null,
    signalsByNumber = null,
    escalations = [],
    nowMs = Date.now(),
    fetchFn,
    secretsPath = '',
  } = {}
) {
  const repo = String(repoConfig?.repo || '').trim();
  if (!db || !repo) return [];

  const controlSubs = selectActiveControlChannelSubs(cfg, { repo });
  if (controlSubs.length === 0) return [];

  const items = Array.isArray(allRepoItems) ? allRepoItems : db.listRepoItems({ repo, limit: 300 });
  if (items.length === 0) return [];

  const newlyEscalatedKeys = new Set(
    (Array.isArray(escalations) ? escalations : [])
      .filter((e) => e && e.status === 'sent')
      .map((e) => `${e.subscriptionId}::${e.repo}#${e.number}`)
  );

  const results = [];
  for (const sub of controlSubs) {
    const ch = sub.humanChannel || {};
    const provider = getChannelProvider(ch.provider);
    const secret = ch.accountId ? getChannelSecret(ch.accountId, secretsPath) : null;
    if (!provider || typeof provider.sendMessage !== 'function' || !secret) {
      continue;
    }
    const account = (cfg.channelAccounts || []).find((a) => a.id === ch.accountId);
    const knownUsers =
      typeof db.listChannelUsers === 'function'
        ? db.listChannelUsers(ch.accountId, { includeBots: true })
        : [];

    for (const item of items) {
      const itemRepo = String(item.repo || repo).trim();
      const num = Number(item.number || 0);
      if (!itemRepo || !Number.isFinite(num) || num <= 0) continue;

      const anchor =
        typeof db.getTaskChannelThread === 'function'
          ? db.getTaskChannelThread({
              repo: itemRepo,
              number: num,
              subscriptionId: sub.id,
              provider: provider.id,
              channelId: ch.channelId,
            })
          : null;
      if (!anchor || !anchor.thread_id) {
        continue;
      }
      if (item.kind === 'pr' && typeof db.getTaskChannelThread === 'function') {
        const linkedNums = extractLinkedIssueNumbers(item);
        const sharesParentThread = linkedNums.some((linkedNum) => {
          const parentAnchor = db.getTaskChannelThread({
            repo: itemRepo,
            number: linkedNum,
            subscriptionId: sub.id,
            provider: provider.id,
            channelId: ch.channelId,
          });
          return Boolean(
            parentAnchor?.thread_id &&
              parentAnchor.thread_id === anchor.thread_id &&
              parentAnchor.channel_id === anchor.channel_id
          );
        });
        if (sharesParentThread) {
          continue;
        }
      }

      const events = eventsByNumber?.get?.(num) ?? db.listRepoEvents(itemRepo, num);
      const signals = signalsByNumber?.get?.(num) ?? extractItemSignals(item, events, nowMs);
      const rawStage = String(signals?.stage || item?.stage || '').trim();
      const effectiveStage =
        rawStage || (item.state === 'closed' && anchor.progress_message_id ? 'stage:done' : '');
      if (!PROGRESS_CARD_STAGES.has(effectiveStage)) {
        continue;
      }

      const existingMsgId = String(anchor.progress_message_id || '').trim();
      const existingHash = String(anchor.progress_state_hash || '').trim();

      if (!existingMsgId) {
        if (newlyEscalatedKeys.has(`${sub.id}::${itemRepo}#${num}`)) {
          continue;
        }
        if (typeof db.listChannelMessages === 'function') {
          const threadMsgs = db.listChannelMessages({
            subscriptionId: sub.id,
            provider: provider.id,
            channelId: anchor.channel_id,
            threadId: anchor.thread_id,
            limit: 20,
          });
          if (
            threadMsgs.length > 0 &&
            threadMsgs.every((m) => m.is_bot && m.raw?.source === 'escalation_push')
          ) {
            continue;
          }
        }
      }

      const card = buildTaskProgressCardPayload(
        item,
        { ...signals, stage: effectiveStage },
        events
      );
      if (existingMsgId && existingHash === card.stateHash) {
        continue;
      }

      if (existingMsgId && typeof provider.updateMessage !== 'function') {
        continue;
      }

      const dispatchCard = async (blocks) => {
        if (existingMsgId) {
          return await provider.updateMessage(secret, {
            channelId: anchor.channel_id,
            messageId: existingMsgId,
            text: card.fallbackText,
            blocks,
            knownUsers,
            fetchFn,
          });
        }
        return await provider.sendMessage(secret, {
          channelId: anchor.channel_id,
          threadId: anchor.thread_id,
          text: card.fallbackText,
          blocks,
          knownUsers,
          fetchFn,
        });
      };

      let res = null;
      let usedFallbackBlocks = false;
      try {
        try {
          res = await dispatchCard(card.primaryBlocks);
        } catch (primaryErr) {
          if (isSlackBlockFallbackError(primaryErr)) {
            usedFallbackBlocks = true;
            res = await dispatchCard(card.fallbackBlocks);
          } else {
            throw primaryErr;
          }
        }
      } catch (err) {
        if (existingMsgId && err?.slackError === 'message_not_found') {
          if (typeof db.clearTaskChannelThreadProgress === 'function') {
            db.clearTaskChannelThreadProgress(
              { repo: itemRepo, number: num, subscriptionId: sub.id },
              nowMs
            );
          }
          results.push({
            subscriptionId: sub.id,
            repo: itemRepo,
            number: num,
            stage: effectiveStage,
            status: 'cleared_missing_message',
          });
          continue;
        }
        results.push({
          subscriptionId: sub.id,
          repo: itemRepo,
          number: num,
          stage: effectiveStage,
          status: 'failed',
          error: String(err?.message || err || 'Progress card sync failed').trim(),
        });
        continue;
      }

      const persistedMsgId = String(res?.messageId || existingMsgId || '').trim();
      if (persistedMsgId && typeof db.updateTaskChannelThreadProgress === 'function') {
        db.updateTaskChannelThreadProgress(
          {
            repo: itemRepo,
            number: num,
            subscriptionId: sub.id,
            progressMessageId: persistedMsgId,
            progressStateHash: card.stateHash,
          },
          nowMs
        );
      }

      if (!existingMsgId && persistedMsgId && typeof db.upsertChannelMessages === 'function') {
        db.upsertChannelMessages(sub.id, provider.id, anchor.channel_id, [
          {
            messageId: persistedMsgId,
            threadId: anchor.thread_id,
            channelId: anchor.channel_id,
            senderId: account?.accountId || 'bot',
            senderName: account?.accountName || sub.unit,
            botId: account?.botId || '',
            isBot: true,
            direction: 'outbound',
            text: card.fallbackText,
            attachments: [],
            createdAtMs: nowMs,
            raw: { source: 'progress_card' },
          },
        ]);
      }

      if (effectiveStage === 'stage:done' || effectiveStage === 'stage:blocked') {
        const targetEmoji = effectiveStage === 'stage:done' ? 'white_check_mark' : 'warning';
        const humanTargets = resolveThreadHumanTargetMessageIds(db, {
          subscriptionId: sub.id,
          providerId: provider.id,
          channelId: anchor.channel_id,
          threadId: anchor.thread_id,
        });
        const reactionTargets =
          humanTargets.length > 0 ? humanTargets : [anchor.thread_id];
        await trySetReactionState({
          provider,
          secret,
          account,
          subscription: sub,
          channelId: anchor.channel_id,
          messageIds: reactionTargets,
          removeReaction: 'eyes',
          addReaction: targetEmoji,
          fetchFn,
        });
      }

      results.push({
        subscriptionId: sub.id,
        repo: itemRepo,
        number: num,
        stage: effectiveStage,
        status: existingMsgId ? 'updated' : 'created',
        channelId: anchor.channel_id,
        threadId: anchor.thread_id,
        messageId: persistedMsgId,
        usedFallbackBlocks,
        stateHash: card.stateHash,
      });
    }
  }

  return results;
}

export async function readControlChannelHistory(
  db,
  cfg,
  {
    subscriptionId,
    channelId = '',
    threadId = '',
    limit = 30,
    topLevelOnly = false,
    query = '',
    refresh = true,
    fetchFn,
    secretsPath = '',
  } = {}
) {
  const sub = (cfg?.subscriptions || []).find((s) => s.id === String(subscriptionId || '').trim());
  if (!sub) {
    throw new Error(`Subscription not found: ${subscriptionId}`);
  }
  const ch = sub.humanChannel;
  if (!ch?.enabled || !ch.provider || !ch.accountId) {
    throw new Error(`Role "${sub.name}" has no enabled human communication channel`);
  }
  const targetChannel = String(channelId || ch.channelId || '').trim();
  const provider = getChannelProvider(ch.provider);
  if (!provider) {
    throw new Error(`Channel provider not registered: ${ch.provider}`);
  }
  const secret = getChannelSecret(ch.accountId, secretsPath);
  if (!secret) {
    throw new Error(`Missing credentials for channel account: ${ch.accountId}`);
  }

  if (refresh) {
    if (threadId && typeof provider.fetchThread === 'function') {
      const threadMsgs = await provider.fetchThread(secret, {
        channelId: targetChannel,
        threadId,
        limit,
        db,
        accountId: ch.accountId,
        fetchFn,
      });
      if (db && threadMsgs.length > 0) {
        db.upsertChannelMessages(sub.id, provider.id, targetChannel, threadMsgs);
      }
      return {
        provider: provider.id,
        channelId: targetChannel,
        threadId,
        messages: threadMsgs,
      };
    }

    const res = await provider.fetchMessages(secret, {
      channelId: targetChannel,
      oldestCursor: '',
      limit,
      db,
      accountId: ch.accountId,
      fetchFn,
    });
    const fetched = Array.isArray(res?.messages) ? res.messages : [];
    if (db && fetched.length > 0) {
      reconcilePendingThreadAnchors(db, {
        subscriptionId: sub.id,
        providerId: provider.id,
        channelId: targetChannel,
        messages: fetched,
      });
      db.upsertChannelMessages(sub.id, provider.id, targetChannel, fetched);
    }
    return {
      provider: provider.id,
      channelId: targetChannel,
      threadId: String(threadId || ''),
      messages: fetched,
    };
  }

  const cached = db
    ? db.listChannelMessages({
        subscriptionId: sub.id,
        provider: provider.id,
        channelId: targetChannel,
        threadId,
        limit,
        topLevelOnly,
        query,
      })
    : [];

  return {
    provider: provider.id,
    channelId: targetChannel,
    threadId: String(threadId || ''),
    messages: cached,
  };
}

export async function readControlChannelAttachment(
  db,
  cfg,
  {
    subscriptionId,
    fileId,
    channelId = '',
    messageId = '',
    refresh = false,
    maxBytes,
    cacheDir = '',
    fetchFn,
    sleepFn,
    secretsPath = '',
    allowLocalTestServer = false,
    allowedHosts = [],
  } = {}
) {
  const sub = (cfg?.subscriptions || []).find((s) => s.id === String(subscriptionId || '').trim());
  if (!sub) {
    throw new Error(`Subscription not found: ${subscriptionId}`);
  }
  const ch = sub.humanChannel;
  if (!ch?.enabled || !ch.provider || !ch.accountId) {
    throw new Error(`Role "${sub.name}" has no enabled human communication channel`);
  }
  const cleanFileId = String(fileId || '').trim();
  if (!cleanFileId) {
    throw new Error('fileId is required');
  }

  const provider = getChannelProvider(ch.provider);
  if (!provider) {
    throw new Error(`Channel provider not registered: ${ch.provider}`);
  }

  const dbMatch =
    db?.findChannelAttachment?.(sub.id, cleanFileId, {
      provider: provider.id,
      channelId: String(channelId || '').trim(),
      messageId: String(messageId || '').trim(),
    }) || null;

  const targetChannel = String(channelId || dbMatch?.channelId || ch.channelId || '').trim();
  const cacheChannelKey = targetChannel || 'unknown';
  const targetMessageId = String(messageId || dbMatch?.messageId || '').trim();
  const attachmentMeta = dbMatch?.attachment || null;

  if (!refresh) {
    const cachedPath = findCachedAttachment(cacheDir, {
      provider: provider.id,
      channelId: cacheChannelKey,
      fileId: cleanFileId,
    });
    if (cachedPath) {
      const cached = readCachedAttachment(cachedPath);
      if (cached) {
        const name = attachmentMeta?.name || cached.name || cleanFileId;
        const mimeType = attachmentMeta?.mimeType || inferMimeTypeFromName(name);
        const isImage = Boolean(
          attachmentMeta?.isImage ?? mimeType.toLowerCase().startsWith('image/')
        );
        const inlineImage = isImage && cached.size <= INLINE_IMAGE_MAX_BYTES;
        return {
          ok: true,
          provider: provider.id,
          subscriptionId: sub.id,
          channelId: targetChannel,
          messageId: targetMessageId,
          fileId: cleanFileId,
          name,
          mimeType,
          size: cached.size,
          isImage,
          sha256: cached.sha256,
          cached: true,
          filePath: cached.filePath,
          inlineImage,
          base64Data: inlineImage ? cached.buffer.toString('base64') : null,
        };
      }
    }
  }

  if (typeof provider.downloadAttachment !== 'function') {
    throw new Error(`Channel provider "${provider.id}" does not support attachment downloads`);
  }

  const secret = getChannelSecret(ch.accountId, secretsPath);
  if (!secret) {
    throw new Error(`Missing credentials for channel account: ${ch.accountId}`);
  }
  const account = (cfg.channelAccounts || []).find((a) => a.id === ch.accountId);

  const downloaded = await provider.downloadAttachment(secret, attachmentMeta || cleanFileId, {
    grantedScopes: refresh ? [] : account?.scopes || [],
    maxBytes,
    fetchFn,
    sleepFn,
    allowLocalTestServer,
    allowedHosts,
  });

  const written = writeCachedAttachment(cacheDir, {
    provider: provider.id,
    channelId: cacheChannelKey,
    fileId: downloaded.id || cleanFileId,
    name: downloaded.name || cleanFileId,
    buffer: downloaded.buffer,
  });

  const isImage = Boolean(
    downloaded.isImage || String(downloaded.mimeType || '').toLowerCase().startsWith('image/')
  );
  const inlineImage = isImage && downloaded.size <= INLINE_IMAGE_MAX_BYTES;

  return {
    ok: true,
    provider: provider.id,
    subscriptionId: sub.id,
    channelId: targetChannel,
    messageId: targetMessageId,
    fileId: downloaded.id || cleanFileId,
    name: downloaded.name,
    mimeType: downloaded.mimeType,
    size: downloaded.size,
    isImage,
    sha256: downloaded.sha256 || written.sha256,
    cached: false,
    filePath: written.filePath,
    inlineImage,
    base64Data: inlineImage ? downloaded.buffer.toString('base64') : null,
  };
}
