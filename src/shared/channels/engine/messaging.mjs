import { normalizeRepoSlug } from '../../config.mjs';
import { resolveScopeComponents } from '../../scope-key.mjs';
import {
  findCachedAttachment,
  readCachedAttachment,
  writeCachedAttachment,
} from '../attachment-cache.mjs';
import { readOutgoingFiles } from '../outgoing-files.mjs';
import { getChannelProvider } from '../registry.mjs';
import { getChannelSecret } from '../secret-store.mjs';
import { slackTeamId, slackUserSecretKey } from '../slack-app-factory.mjs';
import {
  deleteTaskChannelThreadRow,
  reconcilePendingThreadAnchors,
  resolveTaskThreadAnchor,
} from './anchoring.mjs';
import {
  clearAssistantThreadStatus,
  makeAssistantThreadKey,
  resolveThreadHumanTargetMessageIds,
  trySetReactionState,
} from './assistant-state.mjs';
import { INLINE_IMAGE_MAX_BYTES, inferMimeTypeFromName } from './coordinator.mjs';
import {
  MAX_QUICK_REPLIES,
  MAX_QUICK_REPLY_LENGTH,
  MAX_SLACK_INITIAL_COMMENT_LENGTH,
  appendNumberedOptionsToText,
  assertDecisionOptions,
  normalizeQuickReplies,
} from './decision-options.mjs';

export { MAX_QUICK_REPLIES, MAX_QUICK_REPLY_LENGTH, normalizeQuickReplies };

const DECISION_GATE_EXEMPT_SOURCES = new Set([
  'ui_sent',
  'decision_split_notice',
  'assistant_relay',
  'progress_card',
  'project_sync_warning',
]);

const DECISION_REQUIRED_STAGES = new Set(['stage:human-gate', 'stage:blocked']);

function extractItemDecisionStage(item) {
  if (!item || typeof item !== 'object') return '';
  const directStage = String(item.stage || '').trim();
  if (DECISION_REQUIRED_STAGES.has(directStage)) return directStage;
  const labels = Array.isArray(item.labels) ? item.labels.map((l) => String(l || '').trim()) : [];
  const gateLabel = labels.find((l) => DECISION_REQUIRED_STAGES.has(l));
  return gateLabel || directStage;
}

function assertSubscriptionRepoMatches(sub, explicitRepo) {
  const cleanExplicit = String(explicitRepo || '').trim();
  const normalizedSub = normalizeRepoSlug(sub?.repo || '') || String(sub?.repo || '').trim();
  if (!cleanExplicit) {
    return normalizedSub;
  }
  const normalizedExplicit = normalizeRepoSlug(cleanExplicit);
  if (!normalizedExplicit) {
    throw new Error(`Invalid repository slug: ${cleanExplicit}`);
  }
  if (normalizedSub && normalizedExplicit.toLowerCase() !== normalizedSub.toLowerCase()) {
    throw new Error(
      `Repository mismatch: --repo "${normalizedExplicit}" conflicts with subscription "${sub?.id || ''}" repo "${normalizedSub}"`
    );
  }
  return normalizedSub || normalizedExplicit;
}

/**
 * Send a message (and optional files) to a Control channel or task-anchored thread.
 */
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
    targetIssueNumber = null,
    replyToMessageId = '',
    item = null,
    anchorInherited = false,
    anchorOwnerNumber = null,
    threadFromAnchor = false,
    ignoreExistingAnchor = false,
    updateAnchor = true,
    originThreadId = '',
    stage = '',
    decisionRequest = false,
    noDecision = false,
    checkIssueNumbers = [],
    nowMs = Date.now(),
    files = [],
    filePaths = [],
    options = [],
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

  const subRepo = assertSubscriptionRepoMatches(sub, repo);
  const parsedNum = Number(issueNumber);
  const num = Number.isFinite(parsedNum) && parsedNum > 0 ? Math.trunc(parsedNum) : 0;
  const parsedTargetNum = Number(targetIssueNumber);
  const targetNum =
    Number.isFinite(parsedTargetNum) && parsedTargetNum > 0 ? Math.trunc(parsedTargetNum) : 0;
  const cleanReplyToMessageId = String(replyToMessageId || '').trim();
  const resolvedRepo = num > 0 || targetNum > 0 ? subRepo : '';
  const targetTag = targetNum > 0 ? `[#${targetNum}]` : '';
  const taggedText =
    targetNum > 0 && cleanText
      ? cleanText.startsWith(targetTag)
        ? cleanText
        : `${targetTag} ${cleanText}`
      : cleanText;

  let effectiveThreadId = String(threadId || '').trim();
  let threadFromExistingAnchor = Boolean(threadFromAnchor && effectiveThreadId);
  let isInheritedAnchor = Boolean(anchorInherited && effectiveThreadId);
  let anchorSourceNumber =
    Number(anchorOwnerNumber) > 0 ? Math.trunc(Number(anchorOwnerNumber)) : num;

  const subScope =
    resolveScopeComponents(sub) ||
    resolveScopeComponents(item) ||
    resolveScopeComponents({ repo: resolvedRepo });
  const resolvedScopeKey = subScope?.scopeKey || '';
  if (
    num > 0 &&
    !effectiveThreadId &&
    !ignoreExistingAnchor &&
    db &&
    typeof db.getTaskChannelThread === 'function'
  ) {
    const existingAnchor = resolveTaskThreadAnchor(db, {
      item,
      scopeKey: resolvedScopeKey,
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

  const account = (cfg.channelAccounts || []).find((a) => a.id === ch.accountId);
  const cleanSource = String(source || 'agent_sent').trim();
  const isUiHumanSend = cleanSource === 'ui_sent';
  const isNoDecision = Boolean(noDecision);
  const quickReplies = isUiHumanSend || isNoDecision ? [] : normalizeQuickReplies(options);

  if (isNoDecision && Boolean(decisionRequest)) {
    throw new Error('Parameter conflict: --no-decision cannot be combined with --decision or --approval');
  }
  if (isNoDecision && !isUiHumanSend && normalizeQuickReplies(options).length > 0) {
    throw new Error('Parameter conflict: --no-decision cannot be combined with --option');
  }

  const cleanOriginThreadId = String(originThreadId || '').trim();
  const effectiveNowMs = Number(nowMs) || Date.now();
  const explicitStage = String(stage || '').trim();
  const itemStage = extractItemDecisionStage(item);
  let resolvedStage = explicitStage || itemStage;
  let gateStage = DECISION_REQUIRED_STAGES.has(explicitStage)
    ? explicitStage
    : DECISION_REQUIRED_STAGES.has(itemStage)
      ? itemStage
      : '';
  let gateIssueNumber = gateStage ? num || targetNum : 0;

  const numbersToCheck = [];
  const seenCheckNums = new Set();
  for (const rawN of [num, targetNum, ...(Array.isArray(checkIssueNumbers) ? checkIssueNumbers : [])]) {
    const parsed = Number(rawN);
    if (Number.isFinite(parsed) && parsed > 0) {
      const cleanN = Math.trunc(parsed);
      if (!seenCheckNums.has(cleanN)) {
        seenCheckNums.add(cleanN);
        numbersToCheck.push(cleanN);
      }
    }
  }
  const lookupScope = resolvedScopeKey || resolvedRepo || subRepo;
  if (lookupScope && db && typeof db.getRepoItem === 'function') {
    for (const checkNum of numbersToCheck) {
      const cachedItem = db.getRepoItem(lookupScope, checkNum);
      const cachedStage = extractItemDecisionStage(cachedItem);
      if (!resolvedStage && (checkNum === num || (num === 0 && checkNum === targetNum))) {
        resolvedStage = cachedStage;
      }
      if (!gateStage && DECISION_REQUIRED_STAGES.has(cachedStage)) {
        gateStage = cachedStage;
        gateIssueNumber = checkNum;
      }
    }
  }

  const isExemptSource = DECISION_GATE_EXEMPT_SOURCES.has(cleanSource);
  if (!isExemptSource && !isNoDecision && (Boolean(decisionRequest) || Boolean(gateStage))) {
    assertDecisionOptions(options, {
      stage: gateStage || resolvedStage,
      issueNumber: gateIssueNumber || num || targetNum,
      decisionRequest: Boolean(decisionRequest),
      source: cleanSource,
    });
  }

  const outboundText =
    !isUiHumanSend && !isNoDecision && quickReplies.length > 0
      ? appendNumberedOptionsToText(taggedText, quickReplies, {
          maxLength: outgoingFiles.length > 0 ? MAX_SLACK_INITIAL_COMMENT_LENGTH : 0,
        })
      : taggedText;

  const isExplicitDecisionBaseline =
    !isNoDecision &&
    num > 0 &&
    updateAnchor !== false &&
    !isUiHumanSend &&
    ((cleanSource === 'escalation_push' && resolvedStage === 'stage:human-gate') ||
      Boolean(decisionRequest) ||
      (quickReplies.length > 0 && resolvedStage === 'stage:human-gate') ||
      (Boolean(cleanOriginThreadId) && resolvedStage === 'stage:human-gate'));
  let userAuth = null;
  if (isUiHumanSend && provider.id === 'slack') {
    const teamId = slackTeamId(account?.workspaceId || secret?.teamId || '');
    userAuth = teamId ? getChannelSecret(slackUserSecretKey(teamId), secretsPath) : null;
    if (!userAuth?.userToken || !userAuth?.userId) {
      return {
        ok: false,
        needsUserAuth: true,
        provider: provider.id,
        ...(subRepo ? { repo: subRepo } : {}),
        channelId: targetChannel,
        threadId: effectiveThreadId,
        error: '尚未授权个人 Slack 身份，请先授权个人 Slack 账号或前往 Slack 回复',
      };
    }
  }

  if (dryRun) {
    return {
      dryRun: true,
      provider: provider.id,
      ...(subRepo ? { repo: subRepo } : {}),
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
      ...(targetNum > 0 ? { repo: resolvedRepo, targetIssueNumber: targetNum } : {}),
      ...(cleanReplyToMessageId ? { replyToMessageId: cleanReplyToMessageId } : {}),
      ...(quickReplies.length > 0 ? { quickReplies } : {}),
      ...(Boolean(decisionRequest) ? { decisionRequest: true } : {}),
      ...(isNoDecision ? { noDecision: true } : {}),
      text: outboundText,
    };
  }

  const knownUsers =
    typeof db?.listChannelUsers === 'function'
      ? db.listChannelUsers(ch.accountId, { includeBots: true })
      : [];

  const sendCredentials =
    isUiHumanSend && provider.id === 'slack'
      ? { ...secret, userToken: userAuth.userToken }
      : secret;

  let sent;
  try {
    sent = await provider.sendMessage(sendCredentials, {
      channelId: targetChannel,
      text: outboundText,
      threadId: effectiveThreadId,
      knownUsers,
      files: outgoingFiles,
      ...(isUiHumanSend ? { asUser: true } : {}),
      pollDelaysMs,
      allowLocalTestServer,
      allowedHosts,
      fetchFn,
      sleepFn,
    });
  } catch (err) {
    if (threadFromExistingAnchor && err?.slackError === 'thread_not_found') {
      deleteTaskChannelThreadRow(db, {
        ...(resolvedScopeKey ? { scopeKey: resolvedScopeKey } : {}),
        repo: resolvedRepo,
        number: anchorSourceNumber,
        subscriptionId: sub.id,
      });
      effectiveThreadId = '';
      threadFromExistingAnchor = false;
      isInheritedAnchor = false;
      anchorSourceNumber = num;
      sent = await provider.sendMessage(sendCredentials, {
        channelId: targetChannel,
        text: outboundText,
        threadId: '',
        knownUsers,
        files: outgoingFiles,
        ...(isUiHumanSend ? { asUser: true } : {}),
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

  if (db && sent?.messageId) {
    const senderId = isUiHumanSend
      ? String(userAuth?.userId || '').trim()
      : account?.accountId || 'bot';
    const senderName = isUiHumanSend
      ? String(userAuth?.displayName || userAuth?.userName || userAuth?.userId || '我').trim()
      : account?.accountName || sub.unit;
    const botId = isUiHumanSend ? '' : account?.botId || '';
    db.upsertChannelMessages(sub.id, provider.id, resolvedChannel, [
      {
        messageId: sent.messageId,
        threadId: resolvedThreadId,
        channelId: resolvedChannel,
        senderId,
        senderName,
        botId,
        isBot: !isUiHumanSend,
        direction: isUiHumanSend ? 'inbound' : 'outbound',
        text: outboundText,
        attachments: resolvedAttachments,
        createdAtMs: effectiveNowMs,
        raw: {
          source: cleanSource,
          ...(isUiHumanSend ? { pendingEcho: true } : {}),
          ...(String(replyKey || '').trim() ? { replyKey: String(replyKey).trim() } : {}),
          ...(quickReplies.length > 0 ? { quickReplies } : {}),
          ...(subRepo ? { repo: subRepo } : {}),
          ...(num > 0 ? { issueNumber: num } : {}),
          ...(targetNum > 0 ? { targetIssueNumber: targetNum } : {}),
          ...(cleanReplyToMessageId ? { replyToMessageId: cleanReplyToMessageId } : {}),
          ...(cleanOriginThreadId ? { originThreadId: cleanOriginThreadId } : {}),
          ...(resolvedStage ? { stage: resolvedStage } : {}),
          ...(decisionRequest ? { decisionRequest: true } : {}),
          ...(isNoDecision ? { noDecision: true } : {}),
        },
      },
    ]);

    if (
      updateAnchor !== false &&
      num > 0 &&
      anchorThreadId &&
      !isInheritedAnchor &&
      typeof db.upsertTaskChannelThread === 'function'
    ) {
      db.upsertTaskChannelThread(
        {
          ...(resolvedScopeKey ? { scopeKey: resolvedScopeKey, gitHost: subScope.gitHost, accountId: subScope.accountId } : {}),
          repo: resolvedRepo,
          number: num,
          subscriptionId: sub.id,
          provider: provider.id,
          channelId: resolvedChannel,
          threadId: anchorThreadId,
          ...(isExplicitDecisionBaseline ? { decisionBaselineAt: effectiveNowMs } : {}),
        },
        effectiveNowMs
      );
    }
  } else if (db && sent?.ok && sent?.pending && num > 0) {
    if (
      updateAnchor !== false &&
      effectiveThreadId &&
      !isInheritedAnchor &&
      typeof db.upsertTaskChannelThread === 'function'
    ) {
      db.upsertTaskChannelThread(
        {
          ...(resolvedScopeKey ? { scopeKey: resolvedScopeKey, gitHost: subScope.gitHost, accountId: subScope.accountId } : {}),
          repo: resolvedRepo,
          number: num,
          subscriptionId: sub.id,
          provider: provider.id,
          channelId: resolvedChannel,
          threadId: effectiveThreadId,
          ...(isExplicitDecisionBaseline ? { decisionBaselineAt: effectiveNowMs } : {}),
        },
        effectiveNowMs
      );
    } else if (!effectiveThreadId && updateAnchor !== false && typeof db.getKv === 'function' && typeof db.setKv === 'function') {
      const fileIds = resolvedAttachments.map((a) => String(a?.id || '').trim()).filter(Boolean);
      if (fileIds.length > 0) {
        const existingPending = db.getKv('pending_thread_anchors', []);
        const list = Array.isArray(existingPending) ? [...existingPending] : [];
        list.push({
          ...(resolvedScopeKey ? { scopeKey: resolvedScopeKey, gitHost: subScope.gitHost, accountId: subScope.accountId } : {}),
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
  const isAgentReply = ['agent_sent', 'assistant_relay'].includes(String(source || 'agent_sent'));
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
    ...(subRepo ? { repo: subRepo } : {}),
    channelId: resolvedChannel,
    messageId: sent.messageId || '',
    threadId: resolvedThreadId,
    attachments: resolvedAttachments,
    ...(quickReplies.length > 0 ? { quickReplies } : {}),
    ...(isNoDecision ? { noDecision: true } : {}),
    ...(cleanReplyToMessageId ? { replyToMessageId: cleanReplyToMessageId } : {}),
    ...(cleanOriginThreadId ? { originThreadId: cleanOriginThreadId } : {}),
    ...(targetNum > 0 ? { repo: resolvedRepo, targetIssueNumber: targetNum } : {}),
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
    repo = '',
    issueNumber = null,
    targetIssueNumber = null,
    replyToMessageId = '',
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
        ['agent_sent', 'assistant_relay'].includes(String(item?.raw?.source || ''))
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
    repo: repo || '',
    issueNumber: issueNumber ?? null,
    targetIssueNumber: targetIssueNumber ?? null,
    replyToMessageId: replyToMessageId || '',
    text: cleanText,
    source: 'assistant_relay',
    replyKey,
    fetchFn,
    sleepFn,
    secretsPath,
  });
  return { ...sent, duplicate: false };
}

/**
 * Fetch or query cached Control channel or thread message history.
 */
export async function readControlChannelHistory(
  db,
  cfg,
  {
    subscriptionId,
    repo = '',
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
  const subRepo = assertSubscriptionRepoMatches(sub, repo);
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
        ...(subRepo ? { repo: subRepo } : {}),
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
      ...(subRepo ? { repo: subRepo } : {}),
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
    ...(subRepo ? { repo: subRepo } : {}),
    channelId: targetChannel,
    threadId: String(threadId || ''),
    messages: cached,
  };
}

/**
 * Download or read a cached Control channel attachment safely by fileId.
 */
export async function readControlChannelAttachment(
  db,
  cfg,
  {
    subscriptionId,
    fileId,
    repo = '',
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
  const subRepo = assertSubscriptionRepoMatches(sub, repo);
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
          ...(subRepo ? { repo: subRepo } : {}),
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
    ...(subRepo ? { repo: subRepo } : {}),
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
