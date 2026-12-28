import { z } from 'zod';
import {
  MAX_OUTGOING_FILES,
  computeSlackScopeGap,
  decodePanelFiles,
  deleteChannelSecret,
  fetchSlackAvatarDataUrl,
  getChannelProvider,
  getChannelSecret,
  isAllowedSlackAvatarUrl,
  isChannelScopedSlackError,
  isSlackAccountUnhealthy,
  lacksFileWriteScope,
  normalizeQuickReplies,
  readCachedAvatarDataUrl,
  readControlChannelAttachment,
  readControlChannelHistory,
  relayAssistantChannelReply,
  sendControlChannelMessage,
  slackTeamId,
  slackUserSecretKey,
} from '../../shared/channels/index.mjs';
import { loadConfig, normalizeRepoSlug } from '../../shared/config.mjs';
import { getSharedDb } from '../../shared/db.mjs';
import { isThinClientConfig } from '../client-state.mjs';
import {
  clearAccountRuntimeErrors,
  recordLiveSlackError,
  refreshSlackAccountScopes,
  safeChannelText,
} from '../channel-runtime.mjs';
import { APP_ONLY_META, jsonToolResponse } from '../mcp-utils.mjs';

const SHARED_CHANNEL_ERROR_CODES = new Set([
  'channel_not_found',
  'is_archived',
  'channel_not_in_workspace',
  'missing_channel',
]);
const SHARED_CHANNEL_ERROR_MSG_RE =
  /\b(channel_not_found|is_archived|channel_not_in_workspace|missing_channel)\b|未找到目标 Slack 频道|目标 Slack 频道已归档/i;

function isSharedChannelLevelError(err, slackErrCode = '') {
  const code = String(slackErrCode || err?.slackError || '')
    .trim()
    .toLowerCase();
  if (code && SHARED_CHANNEL_ERROR_CODES.has(code)) {
    return true;
  }
  const msg = String(err?.message || err || '').trim();
  return SHARED_CHANNEL_ERROR_MSG_RE.test(msg);
}

function checkControlReplyWindowGate(db, cfg, sub, callerConvId) {
  if (isThinClientConfig(cfg)) {
    return { allowed: false, hint: '当前为只读视图，仅 Control 绑定窗口可回复' };
  }
  if (!sub || sub.role !== 'control') return { allowed: true, hint: '' };
  const cleanCallerConvId = String(callerConvId || '').trim();
  const boundConvId = String(sub.conversationId || '').trim();
  const localNodeId = String(db?.getClusterState?.()?.centerNodeId || '').trim();
  const subNodeId = String(sub.boundNodeId || sub.nodeId || '').trim();
  const hostLabel = String(sub.boundHostId || sub.hostId || '').trim();
  const otherHint = hostLabel
    ? `当前为只读视图，仅 ${hostLabel} 的 Control 绑定窗口可回复`
    : '当前为只读视图，仅 Control 绑定窗口可回复';
  if (subNodeId && (!localNodeId || subNodeId !== localNodeId)) return { allowed: false, hint: otherHint };
  if (!boundConvId) return { allowed: false, hint: 'Control 尚未绑定窗口，请先绑定 Control 窗口后再回复' };
  if (!cleanCallerConvId || boundConvId !== cleanCallerConvId) return { allowed: false, hint: otherHint };
  return { allowed: true, hint: '' };
}

export function registerChannelMessageActions(registerUiAction, { stateRuntime }) {
  registerUiAction(
    'ui_channel_list_messages',
    {
      title: 'UI List Control Channel Messages',
      description:
        'App-only helper returning enriched cached (or optionally refreshed) channel or thread messages, reply counts, linked GitHub tasks, inbox statuses, and workspace user directory.',
      inputSchema: {
        subscriptionId: z.string().min(1),
        channelId: z.string().optional(),
        threadId: z.string().optional(),
        query: z.string().optional(),
        before: z
          .object({ createdAtMs: z.number().int().nonnegative(), messageId: z.string().min(1).max(256) })
          .optional(),
        limit: z.number().int().min(1).max(200).optional(),
        refresh: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const db = getSharedDb();
      let cfg = loadConfig();
      const sub = (cfg.subscriptions || []).find((s) => s.id === String(args.subscriptionId || '').trim());
      if (!sub) {
        throw new Error(`未找到角色订阅：${args.subscriptionId}`);
      }
      const ch = sub.humanChannel;
      if (!ch?.enabled || !ch.provider || !ch.accountId) {
        throw new Error(`角色「${sub.name}」尚未启用外部沟通渠道`);
      }

      let account = (cfg.channelAccounts || []).find((a) => a.id === ch.accountId) || null;
      const targetChannel = String(args.channelId || ch.channelId || '').trim();
      const threadId = String(args.threadId || '').trim();
      const query = String(args.query || '').trim();
      const limit = Math.max(1, Math.min(200, Number(args.limit) || 60));

      let syncWarning = '';
      if (args.refresh === true && targetChannel) {
        try {
          await readControlChannelHistory(db, cfg, {
            subscriptionId: sub.id,
            channelId: targetChannel,
            threadId,
            limit,
            refresh: true,
          });
          const prevCursor = db.getChannelCursor(sub.id, ch.provider, targetChannel);
          if (
            prevCursor?.last_error &&
            !/is_archived|目标 Slack 频道已归档/i.test(prevCursor.last_error)
          ) {
            db.clearChannelCursorError?.(sub.id);
          }
        } catch (err) {
          syncWarning = err?.message || String(err);
          recordLiveSlackError(db, cfg, { sub, channelId: targetChannel, err });
        }
        const provider = getChannelProvider(ch.provider);
        const secret = getChannelSecret(ch.accountId);
        if (provider && secret) {
          const refreshedCfg = await refreshSlackAccountScopes(cfg, ch.accountId, provider, secret);
          if (refreshedCfg) {
            cfg = refreshedCfg;
            account = (cfg.channelAccounts || []).find((a) => a.id === ch.accountId) || account;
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

      const avatarDataByUrl = new Map();
      await Promise.all(
        Array.from(candidateAvatarUrls)
          .slice(0, 20)
          .map(async (u) => {
            const dataUrl =
              readCachedAvatarDataUrl(u) || (await fetchSlackAvatarDataUrl(u).catch(() => ''));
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
            title: item?.title || '',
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
              title: item?.title || '',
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
            const parentPreview = safeChannelText(parentRow.text).replace(/\s+/g, ' ').trim();
            replyTo = {
              messageId: replyToMessageId,
              senderName: safeChannelText(parentRow.sender_name || parentRow.sender_id || 'unknown'),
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
                name: String(a?.name || a?.title || a?.id || 'attachment').trim(),
                title: String(a?.title || a?.name || '').trim(),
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
            ? normalizeQuickReplies(row.raw.quickReplies.map((opt) => safeChannelText(opt)))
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
          sender_name: safeChannelText(row.sender_name || row.sender_id || 'unknown'),
          senderAvatarDataUrl,
          bot_id: row.bot_id || '',
          is_bot: Boolean(row.is_bot),
          isSelfBot,
          direction: row.direction || 'inbound',
          text: safeChannelText(row.text),
          created_at_ms: Number(row.created_at_ms || 0),
          replyCount: Number(replyMeta?.count || 0),
          latestReplyAtMs: Number(replyMeta?.latestAtMs || 0),
          linkedTask,
          inboxStatus: inboxItem?.status || '',
          inboxId: inboxItem ? Number(inboxItem.id) : null,
          inboxError: inboxItem?.last_error || '',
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
          name: String(u.name || '').trim(),
          displayName: String(u.display_name || u.real_name || u.name || uid || '').trim(),
          realName: String(u.real_name || '').trim(),
          botId: resolvedBotId,
          isSelfBot,
          avatarDataUrl:
            (rawAvatar && (avatarDataByUrl.get(rawAvatar) || readCachedAvatarDataUrl(rawAvatar))) || '',
          isBot: Boolean(u.is_bot || isSelfBot),
        };
      });

      if (account?.accountId && !knownUsers.some((u) => u.id === account.accountId || u.isSelfBot)) {
        const selfAvatarUrl = String(account.avatarUrl || '').trim();
        const selfAvatarDataUrl =
          (selfAvatarUrl &&
            (avatarDataByUrl.get(selfAvatarUrl) || readCachedAvatarDataUrl(selfAvatarUrl))) ||
          '';
        knownUsers.unshift({
          id: String(account.accountId).trim(),
          name: String(account.accountName || 'control').trim(),
          displayName: String(account.accountName || 'Control').trim(),
          realName: String(account.accountName || 'Control').trim(),
          botId: String(account.botId || '').trim(),
          isSelfBot: true,
          avatarDataUrl: selfAvatarDataUrl,
          isBot: true,
        });
      }

      const channelCursor = targetChannel
        ? db.getChannelCursor(sub.id, ch.provider, targetChannel) || null
        : null;
      const rtMap = db.getKv('channel_runtime_status', {}) || {};
      const accountRuntime =
        ch.accountId && rtMap && typeof rtMap === 'object' ? rtMap[ch.accountId] || null : null;

      return jsonToolResponse({
        subscriptionId: sub.id,
        provider: ch.provider,
        channelId: targetChannel,
        channelName: ch.channelName || targetChannel,
        threadId,
        messages,
        hasMore,
        knownUsers,
        scopeGap: ch.provider === 'slack' ? computeSlackScopeGap(account?.scopes || []) : null,
        channelCursor,
        accountRuntime,
        syncWarning,
      });
    }
  );

  registerUiAction(
    'ui_channel_send_message',
    {
      title: 'UI Send Control Channel Message',
      description:
        'App-only helper to send a message, thread reply, or up to 10 file attachments via the Control communication channel and return updated UI state.',
      inputSchema: {
        subscriptionId: z.string().min(1),
        channelId: z.string().optional(),
        threadId: z.string().optional(),
        text: z.string().optional(),
        repo: z.string().optional(),
        issueNumber: z.number().int().positive().optional(),
        replyToMessageId: z.string().optional(),
        targetIssueNumber: z.number().int().positive().optional(),
        files: z
          .array(z.object({ name: z.string(), data: z.string() }))
          .max(MAX_OUTGOING_FILES)
          .optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const sub = (cfg.subscriptions || []).find((s) => s.id === args.subscriptionId) || null;
      const files = decodePanelFiles(args.files);
      const { convId: callerConvId } = stateRuntime.resolveCallConversationIdentity(db, extra);
      const workspaceContext = await stateRuntime.detectWorkspaceContext(db, {
        extra,
        conversationId: callerConvId,
        allowGlobalFallback: false,
      });
      const sendSource = extra?._gtdIdentifyNonce ? 'ui_sent' : 'agent_sent';
      if (sendSource === 'ui_sent') {
        const replyGate = checkControlReplyWindowGate(db, cfg, sub, callerConvId);
        if (!replyGate.allowed) {
          return jsonToolResponse({
            ok: false,
            code: 'CONTROL_WINDOW_REQUIRED',
            errorCode: 'CONTROL_WINDOW_REQUIRED',
            error: replyGate.hint,
            state: await stateRuntime.buildStateForCall(db, cfg, extra, { workspaceContext }),
          });
        }
      }
      let res;
      try {
        res = await sendControlChannelMessage(db, cfg, {
          subscriptionId: args.subscriptionId,
          channelId: args.channelId || '',
          threadId: args.threadId || '',
          text: args.text || '',
          repo: args.repo || '',
          issueNumber: args.issueNumber ?? null,
          replyToMessageId: args.replyToMessageId || '',
          targetIssueNumber: args.targetIssueNumber ?? null,
          files,
          // Calls from the rendered panel carry the pane identify nonce and are
          // human UI sends. A host assistant invoking this app-only workflow has
          // no pane nonce and must use the shared assistant completion path.
          source: sendSource,
        });
      } catch (err) {
        if (sendSource === 'ui_sent') {
          const slackErrCode = String(err?.slackError || '').trim();
          const isTerminalUserTokenErr = [
            'invalid_auth',
            'token_revoked',
            'not_authed',
            'account_inactive',
          ].includes(slackErrCode);
          if (err?.needsUserAuth || isTerminalUserTokenErr || slackErrCode === 'missing_scope') {
            if (isTerminalUserTokenErr) {
              const acct = (cfg.channelAccounts || []).find(
                (a) => a.id === sub?.humanChannel?.accountId
              );
              const botSecret = sub?.humanChannel?.accountId
                ? getChannelSecret(sub.humanChannel.accountId)
                : null;
              const tid = slackTeamId(acct?.workspaceId || botSecret?.teamId || '');
              if (tid) {
                deleteChannelSecret(slackUserSecretKey(tid));
              }
            }
            const latestCfg = loadConfig();
            return jsonToolResponse({
              ok: false,
              needsUserAuth: true,
              ...(slackErrCode ? { slackError: slackErrCode } : {}),
              error:
                slackErrCode === 'missing_scope'
                  ? '个人 Slack 授权缺少 chat:write 或 files:write 权限，请重新授权个人 Slack 账号'
                  : err?.needsUserAuth
                    ? err.message
                    : '个人 Slack 授权已失效或被撤销，请重新授权个人 Slack 账号',
              state: await stateRuntime.buildStateForCall(db, latestCfg, extra, { workspaceContext }),
            });
          }
          if (isChannelScopedSlackError(err, slackErrCode) && isSharedChannelLevelError(err, slackErrCode)) {
            const rec = recordLiveSlackError(db, cfg, {
              sub,
              channelId: args.channelId || sub?.humanChannel?.channelId || '',
              err,
            });
            const latestCfg = loadConfig();
            return jsonToolResponse({
              ok: false,
              slackError: rec.slackError || slackErrCode,
              errorScope: 'channel',
              error: rec.errMsg || err?.message || String(err),
              state: await stateRuntime.buildStateForCall(db, latestCfg, extra, { workspaceContext }),
            });
          }
          const latestCfg = loadConfig();
          return jsonToolResponse({
            ok: false,
            ...(slackErrCode ? { slackError: slackErrCode } : {}),
            error: err?.message || String(err),
            state: await stateRuntime.buildStateForCall(db, latestCfg, extra, { workspaceContext }),
          });
        }
        if (lacksFileWriteScope(files, err)) {
          const latestCfg = loadConfig();
          return jsonToolResponse({
            ok: false,
            missingScope: true,
            neededScope: 'files:write',
            error: '当前 Bot 缺少 files:write 权限，附件和文字未发出。请前往渠道设置一键补齐权限。',
            state: await stateRuntime.buildStateForCall(db, latestCfg, extra, { workspaceContext }),
          });
        }
        const rec = recordLiveSlackError(db, cfg, {
          sub,
          channelId: args.channelId || sub?.humanChannel?.channelId || '',
          err,
        });
        if (rec.recorded) {
          const latestCfg = loadConfig();
          return jsonToolResponse({
            ok: false,
            slackError: rec.slackError,
            errorScope: rec.errorScope,
            error: rec.errMsg,
            state: await stateRuntime.buildStateForCall(db, latestCfg, extra, { workspaceContext }),
          });
        }
        throw err;
      }

      if (res && res.ok === false) {
        const latestCfg = loadConfig();
        return jsonToolResponse({
          ...res,
          ok: false,
          state: await stateRuntime.buildStateForCall(db, latestCfg, extra, { workspaceContext }),
        });
      }

      const acctId = sub?.humanChannel?.accountId || '';
      if (acctId && sendSource !== 'ui_sent') {
        const rt = db.getKv('channel_runtime_status', {});
        const chId = res?.channelId || args.channelId || sub?.humanChannel?.channelId || '';
        if (!isSlackAccountUnhealthy(acctId, rt)) {
          clearAccountRuntimeErrors(db, cfg, acctId, {
            channelId: chId,
            keepRuntimeEntry: true,
          });
        } else if (sub) {
          db.clearChannelCursorError?.(sub.id);
        }
      }

      const latestCfg = loadConfig();
      return jsonToolResponse({
        ok: true,
        pending: Boolean(res.pending),
        sent: res,
        state: await stateRuntime.buildStateForCall(db, latestCfg, extra, { workspaceContext }),
      });
    }
  );

  registerUiAction(
    'ui_channel_relay_assistant',
    {
      title: 'UI Relay Assistant Reply to Control Channel',
      description: 'App-only idempotent relay of a host assistant answer into the originating Control channel thread.',
      inputSchema: {
        subscriptionId: z.string().min(1),
        provider: z.string().optional(),
        channelId: z.string().min(1),
        threadId: z.string().min(1),
        messageId: z.string().optional(),
        text: z.string().min(1),
        replyKey: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const res = await relayAssistantChannelReply(db, cfg, {
        subscriptionId: args.subscriptionId,
        provider: args.provider || '',
        channelId: args.channelId,
        threadId: args.threadId,
        messageId: args.messageId || '',
        text: args.text,
        replyKey: args.replyKey || '',
      });
      return jsonToolResponse({
        ok: true,
        ...res,
        state: await stateRuntime.buildStateForCall(db, loadConfig(), extra),
      });
    }
  );

  registerUiAction(
    'ui_channel_read_attachment',
    {
      title: 'UI Read Control Channel Attachment',
      description:
        'App-only helper to download/cache a Slack attachment and return its localPath and inline image dataUrl when within size limits.',
      inputSchema: {
        subscriptionId: z.string().min(1),
        fileId: z.string().min(1),
        channelId: z.string().optional(),
        messageId: z.string().optional(),
        refresh: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      try {
        const res = await readControlChannelAttachment(db, cfg, {
          subscriptionId: args.subscriptionId,
          fileId: args.fileId,
          channelId: args.channelId || '',
          messageId: args.messageId || '',
          refresh: Boolean(args.refresh),
        });
        const localPath = res.localPath || res.filePath || '';
        const dataUrl =
          res.inlineImage && res.base64Data
            ? `data:${res.mimeType || 'image/png'};base64,${res.base64Data}`
            : '';
        return jsonToolResponse({
          ok: true,
          fileId: res.fileId,
          name: res.name,
          mimeType: res.mimeType,
          size: res.size,
          isImage: Boolean(res.isImage),
          cached: Boolean(res.cached),
          localPath,
          inlineImage: Boolean(res.inlineImage),
          dataUrl,
        });
      } catch (err) {
        if (err?.slackError === 'missing_scope') {
          return jsonToolResponse({
            ok: false,
            missingScope: true,
            neededScope: 'files:read',
            error: err.message,
          });
        }
        throw err;
      }
    }
  );

  registerUiAction(
    'ui_channel_get_permalink',
    {
      title: 'UI Get Control Channel Message Permalink',
      description:
        'App-only helper to resolve a native Slack permalink URL for a channel thread or message via chat.getPermalink.',
      inputSchema: {
        subscriptionId: z.string().min(1),
        channelId: z.string().optional(),
        messageId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const cfg = loadConfig();
      const sub = (cfg.subscriptions || []).find((s) => s.id === String(args.subscriptionId || '').trim());
      if (!sub) {
        return jsonToolResponse({ ok: false, error: `未找到角色订阅：${args.subscriptionId}` });
      }
      const ch = sub.humanChannel;
      if (!ch?.enabled || !ch.provider || !ch.accountId) {
        return jsonToolResponse({ ok: false, error: `角色「${sub.name}」尚未启用外部沟通渠道` });
      }
      const targetChannel = String(args.channelId || ch.channelId || '').trim();
      const targetMessageId = String(args.messageId || '').trim();
      const account = (cfg.channelAccounts || []).find((a) => a.id === ch.accountId) || null;
      const provider = getChannelProvider(ch.provider);
      const secret = getChannelSecret(ch.accountId);
      if (!targetChannel) {
        return jsonToolResponse({ ok: false, error: '目标频道 ID 为空' });
      }
      if (!targetMessageId) {
        const teamId = slackTeamId(account?.workspaceId || '');
        if (!teamId) {
          return jsonToolResponse({ ok: false, error: '缺少线程 ID 或工作区标识，无法生成 Slack 外链' });
        }
        return jsonToolResponse({
          ok: true,
          channelId: targetChannel,
          messageId: '',
          permalink: `https://app.slack.com/client/${encodeURIComponent(teamId)}/${encodeURIComponent(targetChannel)}`,
        });
      }
      if (!provider || typeof provider.getMessagePermalink !== 'function' || !secret?.botToken) {
        return jsonToolResponse({ ok: false, error: '当前渠道不支持获取原生消息外链或缺少 Bot 凭证' });
      }
      try {
        const res = await provider.getMessagePermalink(secret, {
          channelId: targetChannel,
          messageId: targetMessageId,
        });
        return jsonToolResponse({
          ok: true,
          channelId: res.channelId,
          messageId: res.messageId,
          permalink: res.permalink,
        });
      } catch (err) {
        return jsonToolResponse({
          ok: false,
          slackError: String(err?.slackError || '').trim(),
          error: err?.message || String(err),
        });
      }
    }
  );
}
