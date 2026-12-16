import { executeDispatchTarget } from '../dispatcher.mjs';
import { selectDispatchTargets } from '../pool-scheduler.mjs';
import { getChannelProvider } from './registry.mjs';
import { getChannelSecret } from './secret-store.mjs';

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
  if (!msg || !msg.channelId || !msg.messageId || !String(msg.text || '').trim()) {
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
  const lines = [
    `[GitHub Task Dispatch Channel -> ${subscription.unit}] (${provider.name} / ${channelLabel})`,
    `Repo: ${subscription.repo}`,
    `From: ${msg.senderName || msg.senderId || 'human'}`,
    `Message: ${String(msg.text || '').trim()}`,
    '',
    'Instructions:',
    `1. Read recent channel or thread context if needed via gh_dispatch_channel_read(subscriptionId="${subscription.id}", channelId="${msg.channelId}", threadId="${effectiveThread}", refresh=true).`,
    `2. Decide whether and what to respond based on repository context and rules. Confirm with the user before posting irreversible or broad channel announcements.`,
    `3. To reply directly into this conversation thread, call gh_dispatch_channel_send(subscriptionId="${subscription.id}", channelId="${msg.channelId}", threadId="${effectiveThread}", text="...").`,
    '',
    `ref: provider=${provider.id} sub=${subscription.id} repo=${subscription.repo} channel=${msg.channelId} thread=${effectiveThread} msg=${msg.messageId}`,
  ];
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

export async function pollControlChannels(
  db,
  cfg,
  { nowMs = Date.now(), fetchFn, execFn = null, notifyFn = null, secretsPath = '' } = {}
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
      results.push({ subscriptionId: sub.id, provider: ch.provider, error: `Unknown provider: ${ch.provider}` });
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
      results.push({ subscriptionId: sub.id, provider: provider.id, error: errMsg });
      continue;
    }

    try {
      const cursorRow = db.getChannelCursor(sub.id, provider.id, ch.channelId);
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

      // Cold start: seed cursor from current tip without replaying old channel history!
      if (isColdStart) {
        db.upsertChannelCursor(sub.id, provider.id, ch.channelId, {
          cursor: nextCursor,
          lastPollAt: nowMs,
          lastError: '',
          nowMs,
        });
        results.push({
          subscriptionId: sub.id,
          provider: provider.id,
          channelId: ch.channelId,
          coldStartSeeded: true,
          cachedCount: msgs.length,
          dispatchedCount: 0,
        });
        continue;
      }

      let dispatchedCount = 0;
      const trailingBotCount = countTrailingBotMessages(db, sub.id, provider.id, ch.channelId);

      for (const msg of msgs) {
        const evalRes = evaluateInboundChannelMessage(sub, account, msg, { trailingBotCount });
        if (!evalRes.matched) continue;

        if (cfg.dispatchEnabled !== true) {
          continue;
        }

        const synthItem = {
          repo: sub.repo,
          number: 0,
          kind: 'issue',
          title: `[${provider.name}] ${ch.channelName ? `#${ch.channelName}` : ch.channelId}: ${msg.senderName}`,
          html_url: '',
          labels: [],
        };

        const { targets } = selectDispatchTargets(db, sub, synthItem, {}, { nowMs, force: true });
        const target = targets[0];
        if (!target) continue;

        const eventKey = `ch:${provider.id}:${sub.id}:${ch.channelId}:${msg.messageId}`;
        const promptOverride = buildControlChannelPrompt({
          subscription: sub,
          account,
          provider,
          msg,
        });

        const dispatchRes = await executeDispatchTarget(db, cfg, {
          subscription: sub,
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

        if (dispatchRes?.dispatched) {
          dispatchedCount++;
        }
      }

      db.upsertChannelCursor(sub.id, provider.id, ch.channelId, {
        cursor: nextCursor,
        lastPollAt: nowMs,
        lastError: '',
        nowMs,
      });

      results.push({
        subscriptionId: sub.id,
        provider: provider.id,
        channelId: ch.channelId,
        fetchedCount: msgs.length,
        dispatchedCount,
      });
    } catch (err) {
      const errMsg = String(err?.message || err || 'Channel poll failed').trim();
      db.upsertChannelCursor(sub.id, provider.id, ch.channelId, {
        lastPollAt: nowMs,
        lastError: errMsg,
        nowMs,
      });
      results.push({
        subscriptionId: sub.id,
        provider: provider.id,
        channelId: ch.channelId,
        error: errMsg,
      });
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
