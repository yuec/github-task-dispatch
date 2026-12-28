import path from 'node:path';
import { normalizeRepoSlug } from '../config.mjs';
import { listChannelInboxItems } from '../db/channel-inbox.mjs';
import {
  clearChannelCursorError,
  getChannelCursor,
  getChannelMessage,
  getChannelThreadReplyCounts,
  listChannelMessagePage,
  listChannelMessages,
  listChannelUsers,
  listPendingQuickReplyThreads,
  upsertChannelCursor,
  upsertChannelMessages,
} from '../db/channels.mjs';
import { getKv, setKv } from '../db/coordination.mjs';
import { getRepoItem, listIssueDependencies, listRepoItems } from '../db/layer1-repos.mjs';
import { listActiveOccupancy } from '../db/layer2-subscriptions.mjs';
import {
  deleteTaskChannelThread,
  getTaskByChannelThread,
  getTaskChannelThread,
  listTaskChannelThreads,
  listTasksAnchoredToThread,
  upsertTaskChannelThread,
} from '../db/task-threads.mjs';
import { redactSensitiveText } from '../github-projects-helpers.mjs';
import { fetchSlackAvatarDataUrl, isAllowedSlackAvatarUrl, readCachedAvatarDataUrl } from './avatar-cache.mjs';
import { readControlChannelHistory } from './engine/messaging.mjs';
import { normalizeQuickReplies } from './engine/decision-options.mjs';
import { getChannelProvider } from './registry.mjs';
import { getChannelSecret } from './secret-store.mjs';
import { computeSlackScopeGap, getSafeSlackUserAuthSummary, slackTeamId } from './slack-app-factory.mjs';

/**
 * Project sanitized Slack user-auth metadata (zero tokens) scoped to the active channel accounts.
 */
export function projectScopedSlackUserAuth(configPath = '', channelAccounts = [], cleanScopeKey = '') {
  const cleanCfgPath = String(configPath || '').trim();
  const secretsPath = cleanCfgPath ? path.join(path.dirname(path.resolve(cleanCfgPath)), 'channel-secrets.json') : '';
  try {
    const rawUserAuth = getSafeSlackUserAuthSummary(secretsPath);
    let scoped = rawUserAuth;
    if (cleanScopeKey) {
      const allowedTeams = new Set(
        (Array.isArray(channelAccounts) ? channelAccounts : []).map((a) => slackTeamId(a?.workspaceId)).filter(Boolean)
      );
      scoped = allowedTeams.size > 0
        ? Object.fromEntries(Object.entries(rawUserAuth).filter(([tid]) => allowedTeams.has(tid)))
        : {};
    }
    return Object.keys(scoped).length > 0 ? { slack: scoped } : null;
  } catch {
    return null;
  }
}

const SHARED_CHANNEL_ERROR_CODES = new Set([
  'channel_not_found',
  'is_archived',
  'channel_not_in_workspace',
  'missing_channel',
]);
const SHARED_CHANNEL_ERROR_MSG_RE =
  /\b(channel_not_found|is_archived|channel_not_in_workspace|missing_channel)\b|未找到目标 Slack 频道|目标 Slack 频道已归档/i;

/**
 * Determine whether a Slack error indicates a channel-level failure (missing/archived channel).
 */
export function isSharedChannelLevelError(err, slackErrCode = '') {
  const code = String(slackErrCode || err?.slackError || '')
    .trim()
    .toLowerCase();
  if (code && SHARED_CHANNEL_ERROR_CODES.has(code)) {
    return true;
  }
  const msg = String(err?.message || err || '').trim();
  return SHARED_CHANNEL_ERROR_MSG_RE.test(msg);
}

/**
 * Create a DispatchDb-compatible facade around a raw SQLite connection when `db` is absent.
 */
export function createChannelDbFacade(conn, db = null) {
  if (
    db &&
    typeof db.listChannelMessagePage === 'function' &&
    typeof db.getChannelCursor === 'function' &&
    typeof db.upsertChannelMessages === 'function'
  ) {
    return db;
  }
  const targetConn = db?.conn || conn;
  return {
    conn: targetConn,
    getKv: (k, fb = null) => getKv(targetConn, k, fb),
    setKv: (k, v, ts) => setKv(targetConn, k, v, ts),
    getRepoItem: (sk, n) => getRepoItem(targetConn, sk, n),
    listRepoItems: (opts) => listRepoItems(targetConn, opts),
    listIssueDependencies: (opts) => listIssueDependencies(targetConn, opts),
    listActiveOccupancy: (opts) => listActiveOccupancy(targetConn, opts),
    listPendingQuickReplyThreads: (opts) => listPendingQuickReplyThreads(targetConn, opts),
    getChannelCursor: (subId, prov, chId) => getChannelCursor(targetConn, subId, prov, chId),
    upsertChannelCursor: (subId, prov, chId, patch) =>
      upsertChannelCursor(targetConn, subId, prov, chId, patch),
    clearChannelCursorError: (subId, prov = '', chId = '') =>
      clearChannelCursorError(targetConn, subId, prov, chId),
    getChannelMessage: (opts) => getChannelMessage(targetConn, opts),
    listChannelMessages: (opts) => listChannelMessages(targetConn, opts),
    listChannelMessagePage: (opts) => listChannelMessagePage(targetConn, opts),
    getChannelThreadReplyCounts: (subId, prov, chId) =>
      getChannelThreadReplyCounts(targetConn, subId, prov, chId),
    upsertChannelMessages: (subId, prov, chId, msgs) =>
      upsertChannelMessages(targetConn, subId, prov, chId, msgs),
    listChannelUsers: (acctId, opts) => listChannelUsers(targetConn, acctId, opts),
    listChannelInboxItems: (opts) => listChannelInboxItems(targetConn, opts),
    getTaskChannelThread: (opts) => getTaskChannelThread(targetConn, opts),
    getTaskByChannelThread: (opts) => getTaskByChannelThread(targetConn, opts),
    listTaskChannelThreads: (opts) => listTaskChannelThreads(targetConn, opts),
    listTasksAnchoredToThread: (opts) => listTasksAnchoredToThread(targetConn, opts),
    upsertTaskChannelThread: (opts) => upsertTaskChannelThread(targetConn, opts),
    deleteTaskChannelThread: (opts) => deleteTaskChannelThread(targetConn, opts),
  };
}

function defaultSafeChannelText(text) {
  return redactSensitiveText(String(text ?? '')).replace(
    /https?:\/\/(?:files|downloads)\.slack\.com\/[^\s>|]*/gi,
    '[附件]'
  );
}

/**
 * Resolve and sanitize cached (or optionally refreshed) channel/thread messages for panel views.
 */
export async function listPanelChannelMessages(
  db,
  cfg,
  args = {},
  {
    secretsPath = '',
    dataDir = '',
    sanitizeText = null,
    sanitizeChannelText = null,
    onRefreshError = null,
    refreshScopesFn = null,
  } = {}
) {
  const cleanText =
    typeof sanitizeText === 'function' ? sanitizeText : (val) => redactSensitiveText(String(val ?? ''));
  const cleanChText =
    typeof sanitizeChannelText === 'function'
      ? sanitizeChannelText
      : (val) => defaultSafeChannelText(val);

  const cleanSubId = String(args.subscriptionId || '').trim();
  const sub = (cfg?.subscriptions || []).find((s) => String(s?.id || '').trim() === cleanSubId) || null;
  if (!sub) {
    const err = new Error(`未找到角色订阅：${args.subscriptionId}`);
    err.code = 'SUBSCRIPTION_NOT_FOUND';
    err.status = 404;
    throw err;
  }
  const ch = sub.humanChannel;
  if (!ch?.enabled || !ch.provider || !ch.accountId) {
    const err = new Error(`角色「${sub.name}」尚未启用外部沟通渠道`);
    err.code = 'CHANNEL_NOT_ENABLED';
    err.status = 400;
    throw err;
  }

  let nextCfg = cfg;
  let account = (nextCfg.channelAccounts || []).find((a) => a.id === ch.accountId) || null;
  const targetChannel = String(args.channelId || ch.channelId || '').trim();
  const threadId = String(args.threadId || '').trim();
  const query = String(args.query || '').trim();
  const limit = Math.max(1, Math.min(200, Number(args.limit) || 60));

  let syncWarning = '';
  if (args.refresh === true && targetChannel) {
    try {
      await readControlChannelHistory(db, nextCfg, {
        subscriptionId: sub.id,
        channelId: targetChannel,
        threadId,
        limit,
        refresh: true,
        secretsPath,
      });
      const prevCursor = db.getChannelCursor(sub.id, ch.provider, targetChannel);
      if (
        prevCursor?.last_error &&
        !/is_archived|目标 Slack 频道已归档/i.test(prevCursor.last_error)
      ) {
        db.clearChannelCursorError?.(sub.id);
      }
    } catch (err) {
      syncWarning = cleanText(err?.message || String(err));
      if (typeof onRefreshError === 'function') {
        onRefreshError({ sub, channelId: targetChannel, err });
      }
    }
    if (typeof refreshScopesFn === 'function') {
      const provider = getChannelProvider(ch.provider);
      const secret = getChannelSecret(ch.accountId, secretsPath);
      if (provider && secret) {
        const refreshedCfg = await refreshScopesFn(nextCfg, ch.accountId, provider, secret);
        if (refreshedCfg) {
          nextCfg = refreshedCfg;
          account = (nextCfg.channelAccounts || []).find((a) => a.id === ch.accountId) || account;
        }
      }
    }
  }

  const { messages: rows, hasMore } = targetChannel
    ? db.listChannelMessagePage({
        subscriptionId: sub.id,
        provider: ch.provider,
        channelId: targetChannel,
        threadId,
        limit,
        topLevelOnly: !threadId,
        query,
        before: args.before,
      })
    : { messages: [], hasMore: false };

  const replyCounts =
    !threadId && targetChannel
      ? db.getChannelThreadReplyCounts(sub.id, ch.provider, targetChannel)
      : {};

  const threadTaskMap = new Map();
  for (const anchor of db.listTaskChannelThreads({ subscriptionId: sub.id, limit: 500 })) {
    const key = `${anchor.channel_id}::${anchor.thread_id}`;
    if (!threadTaskMap.has(key)) {
      threadTaskMap.set(key, anchor);
    }
  }

  const inboxMap = new Map();
  for (const item of db.listChannelInboxItems({ subscriptionId: sub.id, limit: 200 })) {
    const key = `${item.channel_id}::${item.message_id}`;
    if (!inboxMap.has(key)) {
      inboxMap.set(key, item);
    }
  }

  const repoItemCache = new Map();
  const subScopeKey = sub.scopeKey || '';
  const getCachedRepoItem = (repoSlug, num) => {
    const cacheTarget = subScopeKey || repoSlug;
    const key = `${cacheTarget}#${num}`;
    if (!repoItemCache.has(key)) {
      repoItemCache.set(key, db.getRepoItem(cacheTarget, num));
    }
    return repoItemCache.get(key);
  };

  const channelUsers = db.listChannelUsers(ch.accountId, { includeBots: true });
  const userAvatarUrlMap = new Map();
  for (const u of channelUsers) {
    const uid = String(u.user_id || '').trim();
    const rawUrl = String(u.avatar_url || '').trim();
    if (uid && rawUrl) {
      userAvatarUrlMap.set(uid, rawUrl);
    }
  }

  const rowSelfFlag = (row) =>
    Boolean(
      row.direction === 'outbound' ||
        (account?.accountId && row.sender_id === account.accountId) ||
        (account?.botId && row.bot_id === account.botId)
    );

  const resolveSenderRawAvatarUrl = (row, isSelfBot) => {
    if (isSelfBot) {
      return (
        account?.avatarUrl ||
        (account?.accountId ? userAvatarUrlMap.get(account.accountId) : '') ||
        (row.sender_id ? userAvatarUrlMap.get(row.sender_id) : '') ||
        ''
      );
    }
    return row.sender_id ? userAvatarUrlMap.get(row.sender_id) || '' : '';
  };

  const candidateAvatarUrls = new Set();
  if (account?.avatarUrl && isAllowedSlackAvatarUrl(account.avatarUrl)) {
    candidateAvatarUrls.add(account.avatarUrl);
  }
  for (const row of rows) {
    const rawUrl = resolveSenderRawAvatarUrl(row, rowSelfFlag(row));
    if (rawUrl && isAllowedSlackAvatarUrl(rawUrl)) {
      candidateAvatarUrls.add(rawUrl);
    }
  }

  const avatarOpts = dataDir ? { dataDir } : undefined;
  const avatarDataByUrl = new Map();
  await Promise.all(
    Array.from(candidateAvatarUrls)
      .slice(0, 20)
      .map(async (u) => {
        const dataUrl =
          readCachedAvatarDataUrl(u, avatarOpts) ||
          (await fetchSlackAvatarDataUrl(u, avatarOpts).catch(() => ''));
        if (dataUrl) {
          avatarDataByUrl.set(u, dataUrl);
        }
      })
  );

  const msgById = new Map();
  for (const r of rows) {
    if (r?.message_id) {
      msgById.set(r.message_id, r);
    }
  }

  const subRepo = String(sub.repo || '').trim();
  const normalizedSubRepo = (normalizeRepoSlug(subRepo) || subRepo).toLowerCase();

  const resolveRowExplicitIssue = (r) => {
    const raw = r?.raw && typeof r.raw === 'object' ? r.raw : {};
    const rawRepo = String(raw.repo || '').trim();
    const normalizedRawRepo = (normalizeRepoSlug(rawRepo) || rawRepo).toLowerCase();
    const isSameRepo = !normalizedRawRepo || !normalizedSubRepo || normalizedRawRepo === normalizedSubRepo;
    if (!isSameRepo) {
      return { explicitTargetNum: 0, explicitIssueNum: 0, explicitNum: 0 };
    }
    const rawTargetNum = Number(raw.targetIssueNumber);
    const rawIssueNum = Number(raw.issueNumber);
    const explicitTargetNum =
      Number.isFinite(rawTargetNum) && rawTargetNum > 0 ? Math.trunc(rawTargetNum) : 0;
    const explicitIssueNum =
      Number.isFinite(rawIssueNum) && rawIssueNum > 0 ? Math.trunc(rawIssueNum) : 0;
    return {
      explicitTargetNum,
      explicitIssueNum,
      explicitNum: explicitTargetNum || explicitIssueNum,
    };
  };

  const messages = rows.map((row) => {
    const effectiveThreadKey = row.thread_id || row.message_id;
    const replyMeta = !row.thread_id ? replyCounts[row.message_id] || null : null;
    const { explicitTargetNum, explicitIssueNum, explicitNum } = resolveRowExplicitIssue(row);
    let linkedTask = null;
    if (explicitNum > 0 && subRepo) {
      const item = getCachedRepoItem(subRepo, explicitNum);
      linkedTask = {
        repo: subRepo,
        number: explicitNum,
        kind: item?.kind || 'issue',
        title: item?.title ? cleanText(item.title) : '',
        state: item?.state || '',
      };
    } else {
      const anchor = threadTaskMap.get(`${row.channel_id}::${effectiveThreadKey}`) || null;
      if (anchor) {
        const item = getCachedRepoItem(anchor.repo, anchor.number);
        linkedTask = {
          repo: anchor.repo,
          number: Number(anchor.number),
          kind: item?.kind || 'issue',
          title: item?.title ? cleanText(item.title) : '',
          state: item?.state || '',
        };
      }
    }
    const replyToMessageId = String(row.raw?.replyToMessageId || '').trim();
    let replyTo = null;
    if (replyToMessageId) {
      const parentRow =
        msgById.get(replyToMessageId) ||
        (typeof db.getChannelMessage === 'function'
          ? db.getChannelMessage({
              subscriptionId: sub.id,
              provider: ch.provider,
              channelId: row.channel_id,
              messageId: replyToMessageId,
            })
          : null);
      if (parentRow) {
        const parentIssue = resolveRowExplicitIssue(parentRow).explicitNum;
        const parentPreview = cleanChText(parentRow.text).replace(/\s+/g, ' ').trim();
        replyTo = {
          messageId: replyToMessageId,
          senderName: cleanChText(parentRow.sender_name || parentRow.sender_id || 'unknown'),
          textPreview:
            parentPreview.length > 80 ? `${parentPreview.slice(0, 80)}...` : parentPreview,
          ...(parentIssue > 0 ? { issueNumber: parentIssue } : {}),
        };
      }
    }
    const inboxItem = inboxMap.get(`${row.channel_id}::${row.message_id}`) || null;
    const attachments = Array.isArray(row.attachments)
      ? row.attachments
          .map((a) => ({
            id: String(a?.id || a?.fileId || '').trim(),
            name: cleanText(String(a?.name || a?.title || a?.id || 'attachment').trim()),
            title: cleanText(String(a?.title || a?.name || '').trim()),
            mimeType: String(a?.mimeType || a?.mimetype || 'application/octet-stream').trim(),
            filetype: String(a?.filetype || '').trim(),
            size: Math.max(0, Number(a?.size || 0) || 0),
            isImage: Boolean(a?.isImage),
          }))
          .filter((a) => a.id)
      : [];

    const isSelfBot = rowSelfFlag(row);
    const rawAvatar = resolveSenderRawAvatarUrl(row, isSelfBot);
    const senderAvatarDataUrl = (rawAvatar && avatarDataByUrl.get(rawAvatar)) || '';
    const quickReplies =
      row.is_bot && Array.isArray(row.raw?.quickReplies)
        ? normalizeQuickReplies(row.raw.quickReplies.map((opt) => cleanChText(opt)))
        : [];
    const source = String(row.raw?.source || '').trim();
    const originThreadId = String(row.raw?.originThreadId || '').trim();

    return {
      subscription_id: row.subscription_id,
      provider: row.provider,
      channel_id: row.channel_id,
      message_id: row.message_id,
      thread_id: row.thread_id || '',
      sender_id: row.sender_id || '',
      sender_name: cleanChText(row.sender_name || row.sender_id || 'unknown'),
      senderAvatarDataUrl,
      bot_id: row.bot_id || '',
      is_bot: Boolean(row.is_bot),
      isSelfBot,
      direction: row.direction || 'inbound',
      text: cleanChText(row.text),
      created_at_ms: Number(row.created_at_ms || 0),
      replyCount: Number(replyMeta?.count || 0),
      latestReplyAtMs: Number(replyMeta?.latestAtMs || 0),
      linkedTask,
      inboxStatus: inboxItem?.status || '',
      inboxId: inboxItem ? Number(inboxItem.id) : null,
      inboxError: inboxItem?.last_error ? cleanChText(inboxItem.last_error) : '',
      attachments,
      ...(quickReplies.length > 0 ? { quickReplies } : {}),
      ...(row.raw?.noDecision === true ? { noDecision: true } : {}),
      ...(source ? { source } : {}),
      ...(originThreadId ? { originThreadId } : {}),
      ...(explicitIssueNum > 0 ? { issueNumber: explicitIssueNum } : {}),
      ...(explicitTargetNum > 0 ? { targetIssueNumber: explicitTargetNum } : {}),
      ...(replyToMessageId ? { replyToMessageId } : {}),
      ...(replyTo ? { replyTo } : {}),
    };
  });

  const knownUsers = channelUsers.map((u) => {
    const uid = String(u.user_id || '').trim();
    const rawBotId = String(u.bot_id || '').trim();
    const isSelfBot = Boolean(
      (account?.accountId && uid === account.accountId) ||
        (account?.botId && rawBotId && rawBotId === account.botId)
    );
    const resolvedBotId = rawBotId || (isSelfBot ? String(account?.botId || '').trim() : '');
    const rawAvatar =
      String(u.avatar_url || '').trim() ||
      (isSelfBot ? String(account?.avatarUrl || '').trim() : '');
    return {
      id: uid,
      name: cleanText(String(u.name || '').trim()),
      displayName: cleanText(String(u.display_name || u.real_name || u.name || uid || '').trim()),
      realName: cleanText(String(u.real_name || '').trim()),
      botId: resolvedBotId,
      isSelfBot,
      avatarDataUrl:
        (rawAvatar && (avatarDataByUrl.get(rawAvatar) || readCachedAvatarDataUrl(rawAvatar, avatarOpts))) || '',
      isBot: Boolean(u.is_bot || isSelfBot),
    };
  });

  if (account?.accountId && !knownUsers.some((u) => u.id === account.accountId || u.isSelfBot)) {
    const selfAvatarUrl = String(account.avatarUrl || '').trim();
    const selfAvatarDataUrl =
      (selfAvatarUrl &&
        (avatarDataByUrl.get(selfAvatarUrl) || readCachedAvatarDataUrl(selfAvatarUrl, avatarOpts))) ||
      '';
    knownUsers.unshift({
      id: String(account.accountId).trim(),
      name: cleanText(String(account.accountName || 'control').trim()),
      displayName: cleanText(String(account.accountName || 'Control').trim()),
      realName: cleanText(String(account.accountName || 'Control').trim()),
      botId: String(account.botId || '').trim(),
      isSelfBot: true,
      avatarDataUrl: selfAvatarDataUrl,
      isBot: true,
    });
  }

  const rawCursor = targetChannel ? db.getChannelCursor(sub.id, ch.provider, targetChannel) || null : null;
  const channelCursor = rawCursor
    ? {
        ...rawCursor,
        last_error: rawCursor.last_error ? cleanText(rawCursor.last_error) : '',
      }
    : null;
  const rtMap = db.getKv('channel_runtime_status', {}) || {};
  const rawRuntime =
    ch.accountId && rtMap && typeof rtMap === 'object' ? rtMap[ch.accountId] || null : null;
  const accountRuntime = rawRuntime
    ? {
        ...rawRuntime,
        ...(rawRuntime.lastError ? { lastError: cleanText(rawRuntime.lastError) } : {}),
      }
    : null;

  return {
    subscriptionId: sub.id,
    provider: ch.provider,
    channelId: targetChannel,
    channelName: cleanText(ch.channelName || targetChannel),
    threadId,
    messages,
    hasMore,
    knownUsers,
    scopeGap: ch.provider === 'slack' ? computeSlackScopeGap(account?.scopes || []) : null,
    channelCursor,
    accountRuntime,
    syncWarning,
  };
}
