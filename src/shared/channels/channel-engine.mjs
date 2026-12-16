import path from 'node:path';
import { executeDispatchTarget } from '../dispatcher.mjs';
import { selectDispatchTargets } from '../pool-scheduler.mjs';
import { compareSlackTs } from './adapters/slack-adapter.mjs';
import {
  findCachedAttachment,
  readCachedAttachment,
  writeCachedAttachment,
} from './attachment-cache.mjs';
import { getChannelProvider } from './registry.mjs';
import { getChannelSecret } from './secret-store.mjs';

export const INLINE_IMAGE_MAX_BYTES = 4 * 1024 * 1024;

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasMentionHandle(text, handle) {
  const clean = String(handle || '').trim();
  if (!clean) return false;
  const escaped = escapeRegExp(clean);
  const re = new RegExp(`(?:^|[\\s(\\[{])@${escaped}(?=$|[\\s.,!?:;)\\]\\u3000-\\u303f\\uff00-\\uffef])`, 'i');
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
  { trailingBotCount = 0 } = {}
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

  // Bot ping-pong circuit breaker
  const maxHops = Math.max(1, Number(ch.maxAutomatedHops ?? 8));
  if (msg.isBot && trailingBotCount >= maxHops) {
    return { matched: false, reason: 'max_automated_hops_exceeded' };
  }

  const text = String(msg.text || '');
  const lower = text.toLowerCase();
  const mode = ch.triggerMode || 'mention';

  const handles = Array.from(
    new Set(
      [account?.accountName, subscription.unit, 'control']
        .map((s) => String(s || '').trim())
        .filter(Boolean)
    )
  );
  const hasUidMention = Boolean(account?.accountId && text.includes(`<@${account.accountId}>`));
  const isMentioned =
    hasUidMention ||
    handles.some((h) => hasMentionHandle(text, h)) ||
    Boolean(msg.isDirectMessage);

  if (mode === 'all') {
    return { matched: true, reason: 'all_messages' };
  }

  if (mode === 'keyword') {
    if (isMentioned) {
      return { matched: true, reason: 'mention' };
    }
    for (const kw of ch.triggerKeywords || []) {
      const cleanKw = String(kw || '').trim().toLowerCase();
      if (cleanKw && lower.includes(cleanKw)) {
        return { matched: true, reason: `keyword:${kw}` };
      }
    }
    return { matched: false, reason: 'no_keyword_or_mention' };
  }

  // Default: 'mention'
  if (isMentioned) {
    return { matched: true, reason: hasUidMention ? `mention:<@${account.accountId}>` : 'mention' };
  }
  return { matched: false, reason: 'no_mention' };
}

export function buildControlChannelPrompt({ subscription, provider, msg }) {
  const ch = subscription.humanChannel || {};
  const channelLabel = ch.channelName ? `#${ch.channelName}` : msg.channelId;
  const effectiveThread = msg.threadId || msg.messageId;
  const attachments = Array.isArray(msg.attachments) ? msg.attachments : [];
  const trimmedText = String(msg.text || '').trim();
  const messageLine =
    !trimmedText && attachments.length > 0
      ? 'Message: (no text; see attachments)'
      : `Message: ${trimmedText}`;

  const lines = [
    `[GitHub Task Dispatch Channel -> ${subscription.unit}] (${provider.name} / ${channelLabel})`,
    `Repo: ${subscription.repo}`,
    `From: ${msg.senderName || msg.senderId || 'human'}`,
    messageLine,
  ];

  if (attachments.length > 0) {
    lines.push('Attachments:');
    for (const att of attachments) {
      const fileId = String(att?.id || '').trim();
      const name = String(att?.name || fileId || 'attachment').trim();
      const mime = String(att?.mimeType || 'application/octet-stream').trim();
      const size = Number(att?.size || 0);
      const type = att?.isImage ? 'image' : 'file';
      lines.push(`- file_id=${fileId} name="${name}" mime=${mime} size=${size} type=${type}`);
    }
  }

  lines.push(
    '',
    'Instructions:',
    `1. Read recent channel or thread context if needed via gh_dispatch_channel_read(subscriptionId="${subscription.id}", channelId="${msg.channelId}", threadId="${effectiveThread}", refresh=true).`,
    `2. Decide whether and what to respond based on repository context and rules. Confirm with the user before posting irreversible or broad channel announcements.`,
    `3. To reply directly into this conversation thread, call gh_dispatch_channel_send(subscriptionId="${subscription.id}", channelId="${msg.channelId}", threadId="${effectiveThread}", text="...").`
  );

  if (attachments.length > 0) {
    lines.push(
      `4. To inspect or download an attached file or image, call gh_dispatch_channel_read_attachment(subscriptionId="${subscription.id}", fileId="<file_id>", channelId="${msg.channelId}", messageId="${msg.messageId}").`
    );
  }

  lines.push(
    '',
    `ref: provider=${provider.id} sub=${subscription.id} repo=${subscription.repo} channel=${msg.channelId} thread=${effectiveThread} msg=${msg.messageId}`
  );

  return lines.join('\n');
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
  nowMs = Date.now(),
  execFn = null,
  notifyFn = null,
}) {
  const ch = subscription?.humanChannel || {};
  const targetChannel = String(msg?.channelId || ch.channelId || '').trim();
  if (!subscription || !provider || !targetChannel || !msg?.messageId) {
    return {
      persisted: false,
      matched: false,
      reason: 'invalid_input',
      dispatched: false,
      dispatchResult: null,
      cursorUpdated: false,
    };
  }

  const trailingBotCount = countTrailingBotMessages(db, subscription.id, provider.id, targetChannel);

  db.upsertChannelMessages(subscription.id, provider.id, targetChannel, [
    {
      ...msg,
      channelId: targetChannel,
      direction: 'inbound',
    },
  ]);

  let cursorUpdated = false;
  if (updateCursor) {
    const cursorRow = db.getChannelCursor(subscription.id, provider.id, targetChannel);
    if (!cursorRow?.cursor || compareChannelCursor(provider.id, msg.messageId, cursorRow.cursor) > 0) {
      db.upsertChannelCursor(subscription.id, provider.id, targetChannel, {
        cursor: String(msg.messageId),
        lastPollAt: nowMs,
        lastError: '',
        nowMs,
      });
      cursorUpdated = true;
    }
  }

  const evalRes = evaluateInboundChannelMessage(subscription, account, msg, { trailingBotCount });
  if (!evalRes.matched) {
    return {
      persisted: true,
      matched: false,
      reason: evalRes.reason,
      dispatched: false,
      dispatchResult: null,
      cursorUpdated,
    };
  }

  if (cfg?.dispatchEnabled !== true) {
    return {
      persisted: true,
      matched: true,
      reason: 'dispatch_disabled',
      dispatched: false,
      dispatchResult: null,
      cursorUpdated,
    };
  }

  const synthItem = {
    repo: subscription.repo,
    number: 0,
    kind: 'issue',
    title: `[${provider.name}] ${ch.channelName ? `#${ch.channelName}` : targetChannel}: ${msg.senderName}`,
    html_url: '',
    labels: [],
  };

  const { targets } = selectDispatchTargets(db, subscription, synthItem, {}, { nowMs, force: true });
  const target = targets[0];
  if (!target) {
    return {
      persisted: true,
      matched: true,
      reason: 'no_target',
      dispatched: false,
      dispatchResult: null,
      cursorUpdated,
    };
  }

  const eventKey = `ch:${provider.id}:${subscription.id}:${targetChannel}:${msg.messageId}`;
  const promptOverride = buildControlChannelPrompt({
    subscription,
    account,
    provider,
    msg,
  });

  const dispatchResult = await executeDispatchTarget(db, cfg, {
    subscription,
    target: { ...target, slot: 'channel' },
    item: synthItem,
    signals: {},
    triggerReason: `channel:${provider.id}:${evalRes.reason}`,
    eventKey,
    promptOverride,
    ignoreCooldown: true,
    trackOccupancy: false,
    nowMs,
    execFn,
    notifyFn,
  });

  return {
    persisted: true,
    matched: true,
    reason: evalRes.reason,
    dispatched: Boolean(dispatchResult?.dispatched),
    dispatchResult,
    cursorUpdated,
  };
}

export async function pollControlChannels(
  db,
  cfg,
  {
    nowMs = Date.now(),
    fetchFn,
    execFn = null,
    notifyFn = null,
    secretsPath = '',
    shouldSkipSubscriptionPoll = null,
    onSubscriptionPolled = null,
  } = {}
) {
  const results = [];
  const subs = (cfg?.subscriptions || []).filter(
    (s) =>
      s.enabled !== false &&
      s.role === 'control' &&
      s.humanChannel?.enabled &&
      s.humanChannel.provider &&
      s.humanChannel.accountId &&
      s.humanChannel.channelId
  );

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
      results.push({
        subscriptionId: sub.id,
        provider: provider.id,
        channelId: ch.channelId,
        skipped: true,
        reason: 'socket_active',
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
      const fetched = await provider.fetchMessages(secret, {
        channelId: ch.channelId,
        oldestCursor: isColdStart ? '' : cursorRow.cursor,
        limit: isColdStart ? 10 : 30,
        fetchFn,
      });

      const msgs = Array.isArray(fetched?.messages) ? fetched.messages : [];
      const fallbackCursor = String((nowMs / 1000).toFixed(6));
      const nextCursor = fetched?.nextCursor || cursorRow?.cursor || fallbackCursor;

      // Cold start: seed cursor from current tip without replaying old channel history!
      if (isColdStart) {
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

      let dispatchedCount = 0;
      for (const msg of msgs) {
        const res = await dispatchInboundChannelMessage({
          db,
          cfg,
          subscription: sub,
          account,
          provider,
          msg,
          updateCursor: false,
          nowMs,
          execFn,
          notifyFn,
        });
        if (res?.dispatched) {
          dispatchedCount++;
        }
      }

      const latestRow = db.getChannelCursor(sub.id, provider.id, ch.channelId);
      const effectiveCursor =
        latestRow?.cursor && compareChannelCursor(provider.id, latestRow.cursor, nextCursor) > 0
          ? latestRow.cursor
          : nextCursor;

      db.upsertChannelCursor(sub.id, provider.id, ch.channelId, {
        cursor: effectiveCursor,
        lastPollAt: nowMs,
        lastError: '',
        nowMs,
      });

      const okRes = {
        subscriptionId: sub.id,
        provider: provider.id,
        channelId: ch.channelId,
        fetchedCount: msgs.length,
        dispatchedCount,
      };
      results.push(okRes);
      if (typeof onSubscriptionPolled === 'function') {
        await onSubscriptionPolled(sub, okRes);
      }
    } catch (err) {
      const errMsg = String(err?.message || err || 'Channel poll failed').trim();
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
  { subscriptionId, text, channelId = '', threadId = '', dryRun = false, fetchFn, secretsPath = '' } = {}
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
  const cleanText = String(text || '').trim();
  if (!cleanText) {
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

  if (dryRun) {
    return {
      dryRun: true,
      provider: provider.id,
      channelId: targetChannel,
      threadId: String(threadId || ''),
      text: cleanText,
    };
  }

  const sent = await provider.sendMessage(secret, {
    channelId: targetChannel,
    text: cleanText,
    threadId: String(threadId || ''),
    fetchFn,
  });

  const account = (cfg.channelAccounts || []).find((a) => a.id === ch.accountId);
  if (db && sent?.messageId) {
    db.upsertChannelMessages(sub.id, provider.id, targetChannel, [
      {
        messageId: sent.messageId,
        threadId: sent.threadId || String(threadId || ''),
        channelId: targetChannel,
        senderId: account?.accountId || 'bot',
        senderName: account?.accountName || sub.unit,
        botId: account?.botId || '',
        isBot: true,
        direction: 'outbound',
        text: cleanText,
        createdAtMs: Date.now(),
        raw: { source: 'agent_sent' },
      },
    ]);
  }

  return {
    ok: true,
    provider: provider.id,
    channelId: sent.channelId || targetChannel,
    messageId: sent.messageId || '',
    threadId: sent.threadId || String(threadId || ''),
  };
}

export async function readControlChannelHistory(
  db,
  cfg,
  {
    subscriptionId,
    channelId = '',
    threadId = '',
    limit = 30,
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
      fetchFn,
    });
    const fetched = Array.isArray(res?.messages) ? res.messages : [];
    if (db && fetched.length > 0) {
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
  const targetMessageId = String(messageId || dbMatch?.messageId || '').trim();
  const attachmentMeta = dbMatch?.attachment || null;

  if (!refresh && targetChannel) {
    const cachedPath = findCachedAttachment(cacheDir, {
      provider: provider.id,
      channelId: targetChannel,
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
    channelId: targetChannel || 'unknown',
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
