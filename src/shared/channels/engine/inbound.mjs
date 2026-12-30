import { resolveScopeComponents } from '../../scope-key.mjs';
import { executeDispatchTarget } from '../../dispatcher.mjs';
import { getPendingRebind } from '../../pending-rebinds-store.mjs';
import { selectDispatchTargets } from '../../pool-scheduler.mjs';
import { getChannelProvider } from '../registry.mjs';
import { getChannelSecret } from '../secret-store.mjs';
import { resolveAnchoredTaskForThread, resolveInboundTargetTask } from './anchoring.mjs';
import {
  clearAssistantThreadStatus,
  makeAssistantThreadKey,
  markAssistantThreadActive,
  tryAddAckReaction,
  trySetAssistantStatus,
} from './assistant-state.mjs';
import {
  CHANNEL_INBOX_RETRY_DELAYS_MS,
  DEFAULT_INBOX_MAX_RETRIES,
  compareChannelCursor,
  defaultDispatchCoordinator,
} from './coordinator.mjs';
import { buildCoalescedControlChannelPrompt, buildControlChannelPrompt } from './prompts.mjs';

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

/**
 * Persist an inbound channel message, evaluate trigger rules, enqueue to durable inbox,
 * and optionally drain the inbox immediately.
 */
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
  env = process.env,
  hostAdapter = null,
  hostRegistry = undefined,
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

  db.upsertChannelMessages(
    subscription.id,
    provider.id,
    targetChannel,
    [
      {
        ...msg,
        channelId: targetChannel,
        direction: 'inbound',
      },
    ],
    { clearPendingEcho: true }
  );

  const persistedMsg =
    typeof db.getChannelMessage === 'function'
      ? db.getChannelMessage({
          subscriptionId: subscription.id,
          provider: provider.id,
          channelId: targetChannel,
          messageId: msg.messageId,
        })
      : null;
  const effectiveMsg = persistedMsg?.raw ? { ...msg, raw: persistedMsg.raw } : msg;

  const subScope = resolveScopeComponents(subscription);
  const subScopeKey = subScope?.scopeKey || '';
  const advanceCursorSafely = () => {
    if (!updateCursor) return false;
    const cursorRow = db.getChannelCursor(subscription.id, provider.id, targetChannel);
    const patch = {
      ...(subScopeKey ? { scopeKey: subScopeKey } : {}),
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

  const effectiveThread = String(effectiveMsg.threadId || effectiveMsg.messageId || '').trim();
  const anchoredTask = resolveInboundTargetTask(db, {
    subscription,
    providerId: provider.id,
    channelId: targetChannel,
    threadId: effectiveThread,
    msg: effectiveMsg,
  });

  const evalRes = evaluateInboundChannelMessage(subscription, account, effectiveMsg, {
    trailingBotCount,
    automatedUserIds,
    automatedBotIds,
    isControlThreadParticipant,
  });
  if (evalRes.blocked) {
    const blockedEventKey = `ch:${provider.id}:${subscription.id}:${targetChannel}:${effectiveMsg.messageId}`;
    const prompt = buildControlChannelPrompt({
      subscription,
      account,
      provider,
      msg: effectiveMsg,
      anchoredTask,
    });
    const ins = db.enqueueChannelInbox(
      {
        eventKey: blockedEventKey,
        subscriptionId: subscription.id,
        ...(subScopeKey ? { scopeKey: subScopeKey } : {}),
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
    msg: effectiveMsg,
    anchoredTask,
  });

  const ins = db.enqueueChannelInbox(
    {
      eventKey,
      subscriptionId: subscription.id,
      ...(subScopeKey ? { scopeKey: subScopeKey } : {}),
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
    env,
    hostAdapter,
    hostRegistry,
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

/**
 * Claim due durable inbox messages, coalesce per thread, and dispatch them to target host panes.
 */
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
    env = process.env,
    hostAdapter = null,
    hostRegistry = undefined,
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

    if (typeof db?.getKv === 'function' && getPendingRebind(db, { subscriptionId: sub.id, memberId: '' })) {
      deferredCount += group.length;
      continue;
    }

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

    let anchoredTask = null;
    let coalescedReplyToId = '';
    if (claimedRows.length > 1) {
      for (let i = claimedRows.length - 1; i >= 0; i -= 1) {
        const row = claimedRows[i];
        const persisted =
          typeof db.getChannelMessage === 'function'
            ? db.getChannelMessage({
                subscriptionId: sub.id,
                provider: provider.id,
                channelId: row.channel_id || first.channel_id,
                messageId: row.message_id,
              })
            : null;
        if (persisted?.raw?.replyToMessageId && !coalescedReplyToId) {
          coalescedReplyToId = String(persisted.raw.replyToMessageId).trim();
        }
        const candidateTask = resolveInboundTargetTask(db, {
          subscription: sub,
          providerId: provider.id,
          channelId: row.channel_id || first.channel_id,
          threadId: String(row.thread_id || row.message_id || '').trim(),
          msg: persisted || {
            channelId: row.channel_id || first.channel_id,
            threadId: row.thread_id,
            messageId: row.message_id,
            raw: {},
          },
          fallbackToThreadAnchor: false,
        });
        if (candidateTask) {
          anchoredTask = candidateTask;
          break;
        }
      }
      if (!anchoredTask) {
        anchoredTask = resolveAnchoredTaskForThread(db, {
          subscriptionId: sub.id,
          providerId: provider.id,
          channelId: first.channel_id,
          threadId: String(primaryRow.thread_id || primaryRow.message_id || '').trim(),
        });
      }
    }

    const combinedPrompt =
      claimedRows.length === 1
        ? primaryRow.prompt
        : buildCoalescedControlChannelPrompt({
            subscription: sub,
            provider,
            items: claimedRows,
            anchoredTask,
            replyToMessageId: anchoredTask?.replyToMessageId || coalescedReplyToId || '',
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
            env,
            hostAdapter,
            ...(hostRegistry ? { hostRegistry } : {}),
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
              const extraScope = resolveScopeComponents(sub);
              db.claimDispatchEvent({
                eventKey: extra.event_key,
                subscriptionId: sub.id,
                scopeKey: extraScope.scopeKey,
                gitHost: extraScope.gitHost,
                accountId: extraScope.accountId,
                repo: extraScope.repo,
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
