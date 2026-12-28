import { z } from 'zod';
import {
  MAX_OUTGOING_FILES,
  decodePanelFiles,
  deleteChannelSecret,
  evaluateControlReplyWindowGate,
  getChannelProvider,
  getChannelSecret,
  isChannelScopedSlackError,
  isSharedChannelLevelError,
  isSlackAccountUnhealthy,
  lacksFileWriteScope,
  listPanelChannelMessages,
  readControlChannelAttachment,
  relayAssistantChannelReply,
  resolveEffectiveChannelThreadTarget,
  resolveReplyAuthTargetFromDb,
  sendControlChannelMessage,
  slackTeamId,
  slackUserSecretKey,
} from '../../shared/channels/index.mjs';
import { loadConfig } from '../../shared/config.mjs';
import { getSharedDb } from '../../shared/db.mjs';
import { isThinClientConfig } from '../client-state.mjs';
import {
  clearAccountRuntimeErrors,
  recordLiveSlackError,
  refreshSlackAccountScopes,
  safeChannelText,
} from '../channel-runtime.mjs';
import { APP_ONLY_META, jsonToolResponse } from '../mcp-utils.mjs';

export function registerChannelMessageActions(registerUiAction, { stateRuntime, hostAdapter = null }) {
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
      const cfg = loadConfig();
      const res = await listPanelChannelMessages(db, cfg, args, {
        sanitizeChannelText: safeChannelText,
        onRefreshError: ({ sub, channelId, err }) => recordLiveSlackError(db, cfg, { sub, channelId, err }),
        refreshScopesFn: refreshSlackAccountScopes,
      });
      return jsonToolResponse(res);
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
      const cleanSubId = String(args.subscriptionId || '').trim();
      const sub = cleanSubId
        ? (cfg.subscriptions || []).find((s) => String(s?.id || '').trim() === cleanSubId) || null
        : null;
      const files = decodePanelFiles(args.files);
      const { convId: callerConvId, identifiedSession } = stateRuntime.resolveCallConversationIdentity(db, extra);
      const workspaceContext = await stateRuntime.detectWorkspaceContext(db, {
        extra,
        conversationId: callerConvId,
        allowGlobalFallback: false,
      });
      const sendSource = extra?._gtdIdentifyNonce ? 'ui_sent' : 'agent_sent';
      let targetThread = null;
      if (sendSource === 'ui_sent') {
        if (isThinClientConfig(cfg)) {
          return jsonToolResponse({
            ok: false,
            code: 'CONTROL_WINDOW_REQUIRED',
            errorCode: 'CONTROL_WINDOW_REQUIRED',
            error: '当前为只读视图，仅 Control 绑定窗口可回复',
            state: await stateRuntime.buildStateForCall(db, cfg, extra, { workspaceContext }),
          });
        }
        targetThread = resolveEffectiveChannelThreadTarget({
          db,
          sub,
          channelId: args.channelId || '',
          threadId: args.threadId || '',
          issueNumber: args.issueNumber ?? null,
          repo: args.repo || '',
        });
        let localConversations = [];
        let livenessProbe =
          String(hostAdapter?.capabilities?.livenessProbe || stateRuntime?.livenessProbe || '')
            .trim()
            .toLowerCase() || 'none';
        if (
          sub &&
          sub.role !== 'control' &&
          targetThread.threadId &&
          livenessProbe === 'api' &&
          typeof stateRuntime?.resolveHostSessionsSnapshot === 'function'
        ) {
          const sessionsSnap = await stateRuntime.resolveHostSessionsSnapshot(db, { forceRefresh: true });
          if (Array.isArray(sessionsSnap)) {
            localConversations = sessionsSnap;
          } else if (sessionsSnap && typeof sessionsSnap === 'object') {
            if (sessionsSnap.available === false) {
              livenessProbe = 'none';
            }
            localConversations = Array.isArray(sessionsSnap.sessions) ? sessionsSnap.sessions : [];
          }
        }
        const authTarget = resolveReplyAuthTargetFromDb({
          db,
          cfg,
          sub,
          channelId: args.channelId || '',
          threadId: targetThread.threadId,
          issueNumber: args.issueNumber ?? null,
          repo: args.repo || '',
          localConversations,
          livenessProbe,
        });
        const localHostId = String(hostAdapter?.id || stateRuntime?.hostAdapterId || '').trim();
        const callerHostId = String(identifiedSession?.host || identifiedSession?.hostId || '').trim();
        const localNodeId = String(db?.getClusterState?.()?.centerNodeId || '').trim();
        const replyGate = evaluateControlReplyWindowGate({
          subFound: authTarget.found,
          requiresControlGate: authTarget.requiresControlGate,
          authSub: authTarget.authSub,
          callerConvId,
          localNodeId,
          localHostId,
          callerHostId,
          isClusterWrite: false,
        });
        if (!replyGate.allowed) {
          return jsonToolResponse({
            ok: false,
            code: replyGate.code || 'CONTROL_WINDOW_REQUIRED',
            errorCode: replyGate.code || 'CONTROL_WINDOW_REQUIRED',
            error: replyGate.error,
            state: await stateRuntime.buildStateForCall(db, cfg, extra, { workspaceContext }),
          });
        }
        if (targetThread.repoMismatch) {
          return jsonToolResponse({
            ok: false,
            code: 'REPOSITORY_MISMATCH',
            errorCode: 'REPOSITORY_MISMATCH',
            error: 'Repository mismatch for target subscription',
            state: await stateRuntime.buildStateForCall(db, cfg, extra, { workspaceContext }),
          });
        }
      }
      let res;
      try {
        const effectiveThreadId = sendSource === 'ui_sent' && targetThread ? targetThread.threadId : args.threadId || '';
        res = await sendControlChannelMessage(db, cfg, {
          subscriptionId: sub ? sub.id : cleanSubId,
          channelId: args.channelId || '',
          threadId: effectiveThreadId,
          ...(sendSource === 'ui_sent' && targetThread?.resolvedFromAnchor
            ? {
                threadFromAnchor: targetThread.threadFromAnchor,
                anchorInherited: targetThread.anchorInherited,
                anchorOwnerNumber: targetThread.anchorOwnerNumber,
              }
            : {}),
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
