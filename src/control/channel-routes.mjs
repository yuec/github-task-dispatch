import path from 'node:path';
import {
  createChannelDbFacade,
  decodePanelFiles,
  deleteChannelSecret,
  evaluateControlReplyWindowGate,
  getChannelSecret,
  isChannelScopedSlackError,
  isSharedChannelLevelError,
  lacksFileWriteScope,
  listPanelChannelMessages,
  normalizeGateHostId,
  resolveEffectiveChannelThreadTarget,
  resolveReplyAuthTargetFromDb,
  sendControlChannelMessage,
  slackTeamId,
  slackUserSecretKey,
} from '../shared/channels/index.mjs';
import { normalizeConversationId } from '../shared/config.mjs';
import { getIdentifyNonceResult, normalizeIdentifyNonce } from '../shared/operations/handshake-store.mjs';
import { resolveSubscriptionScopeKey } from '../shared/scope-key.mjs';
import {
  buildScopeAndDirectory,
  createKvTarget,
  failRoute,
  isPlainObject,
  loadControlConfigStrict,
  makeHttpError,
} from './mutation-helpers.mjs';
import { resolveCenterOwnedConvScopes, selectCenterLocalConversations } from './session-liveness.mjs';
import {
  collectProjectionPathPrefixes,
  safeChannelText,
  sanitizeProjectionText,
} from './state-projection.mjs';

function resolveControlPaths(configPath) {
  const cleanConfigPath = String(configPath || '').trim();
  const dataDir = cleanConfigPath ? path.dirname(path.resolve(cleanConfigPath)) : '';
  const secretsPath = dataDir ? path.join(dataDir, 'channel-secrets.json') : '';
  return { dataDir, secretsPath };
}

function recordControlChannelError(dbFacade, sub, channelId, err) {
  const msg = String(err?.message || err || '').trim();
  const slackError = String(err?.slackError || '').trim();
  if (!dbFacade || !sub || !msg) return { recorded: false, slackError, errMsg: msg };
  const targetChannel = String(channelId || sub.humanChannel?.channelId || '').trim();
  const providerId = sub.humanChannel?.provider || 'slack';
  if (isChannelScopedSlackError(msg, slackError) && targetChannel) {
    dbFacade.upsertChannelCursor(sub.id, providerId, targetChannel, {
      scopeKey: sub.scopeKey || '',
      lastPollAt: Date.now(),
      lastError: msg,
      nowMs: Date.now(),
    });
    return { recorded: true, errorScope: 'channel', slackError, errMsg: msg };
  }
  return { recorded: false, errorScope: '', slackError, errMsg: msg };
}

/**
 * Register Center Control Plane `proto: 1` endpoints for Thin Client channel reads
 * (`POST /v1/channels/messages`) and authorized Control window writes (`POST /v1/channels/send`).
 */
export function registerControlChannelRoutes(
  routeTable,
  {
    conn,
    db = null,
    events,
    configPath = '',
    instanceBootId,
    centerHostId = '',
    getLivenessSnapshot = null,
    getLivenessSnapshotFresh = null,
  }
) {
  routeTable.set('POST /v1/channels/messages', {
    authMode: 'envelope',
    handler: async (ctx) => {
      try {
        const payload = ctx.json;
        if (!isPlainObject(payload)) {
          throw makeHttpError(400, 'INVALID_CHANNEL_QUERY', 'Channel query payload must be a JSON object');
        }
        const subscriptionId = typeof payload.subscriptionId === 'string' ? payload.subscriptionId.trim() : '';
        if (!subscriptionId) {
          throw makeHttpError(400, 'INVALID_SUBSCRIPTION_ID', 'subscriptionId is required');
        }
        if (payload.before !== undefined) {
          if (
            !isPlainObject(payload.before) ||
            typeof payload.before.createdAtMs !== 'number' ||
            !Number.isInteger(payload.before.createdAtMs) ||
            payload.before.createdAtMs < 0 ||
            typeof payload.before.messageId !== 'string' ||
            !payload.before.messageId.trim()
          ) {
            throw makeHttpError(400, 'INVALID_BEFORE_CURSOR', 'before must have non-negative integer createdAtMs and messageId');
          }
        }
        const cfg = loadControlConfigStrict(configPath);
        const { dataDir, secretsPath } = resolveControlPaths(configPath);
        const extraPrefixes = collectProjectionPathPrefixes(conn, configPath, cfg);
        const dbFacade = createChannelDbFacade(conn, db);
        const result = await listPanelChannelMessages(
          dbFacade,
          cfg,
          {
            subscriptionId,
            channelId: typeof payload.channelId === 'string' ? payload.channelId : '',
            threadId: typeof payload.threadId === 'string' ? payload.threadId : '',
            query: typeof payload.query === 'string' ? payload.query : '',
            ...(payload.before ? { before: payload.before } : {}),
            ...(payload.limit !== undefined ? { limit: payload.limit } : {}),
            refresh: Boolean(payload.refresh),
          },
          {
            secretsPath,
            dataDir,
            sanitizeText: (t) => sanitizeProjectionText(t, { extraPrefixes }),
            sanitizeChannelText: (t) => safeChannelText(t, extraPrefixes),
            onRefreshError: ({ sub, channelId, err }) =>
              recordControlChannelError(dbFacade, sub, channelId, err),
          }
        );
        return {
          status: 200,
          body: {
            ok: true,
            proto: 1,
            ...result,
            controlEpoch: ctx.clusterState.controlEpoch,
            saltEpoch: ctx.clusterState.saltEpoch,
            instanceBootId,
          },
        };
      } catch (err) {
        return failRoute(err, configPath);
      }
    },
  });

  routeTable.set('POST /v1/channels/send', {
    authMode: 'envelope',
    handler: async (ctx) => {
      try {
        const payload = ctx.json;
        if (!isPlainObject(payload)) {
          throw makeHttpError(400, 'INVALID_CHANNEL_SEND', 'Channel send payload must be a JSON object');
        }
        const subscriptionId = typeof payload.subscriptionId === 'string' ? payload.subscriptionId.trim() : '';
        if (!subscriptionId) {
          return {
            status: 403,
            body: {
              ok: false,
              code: 'CONTROL_WINDOW_REQUIRED',
              errorCode: 'CONTROL_WINDOW_REQUIRED',
              error: '未找到目标角色订阅，面板发送已拦截',
            },
          };
        }

        const cfg = loadControlConfigStrict(configPath);
        const { secretsPath } = resolveControlPaths(configPath);
        const extraPrefixes = collectProjectionPathPrefixes(conn, configPath, cfg);
        const cleanText = (v) => sanitizeProjectionText(String(v || ''), { extraPrefixes });
        const dbFacade = createChannelDbFacade(conn, db);
        const kvTarget = createKvTarget(conn, db);
        const centerNodeId = ctx.clusterState.centerNodeId;

        const sub = (cfg.subscriptions || []).find((s) => String(s?.id || '').trim() === subscriptionId) || null;
        if (!sub) {
          return {
            status: 403,
            body: {
              ok: false,
              code: 'CONTROL_WINDOW_REQUIRED',
              errorCode: 'CONTROL_WINDOW_REQUIRED',
              error: '未找到目标角色订阅，面板发送已拦截',
            },
          };
        }
        const targetThread = resolveEffectiveChannelThreadTarget({
          db: dbFacade,
          sub,
          channelId: typeof payload.channelId === 'string' ? payload.channelId : '',
          threadId: typeof payload.threadId === 'string' ? payload.threadId : '',
          issueNumber: payload.issueNumber ?? null,
          repo: typeof payload.repo === 'string' ? payload.repo : '',
        });
        if (targetThread.repoMismatch) {
          throw makeHttpError(400, 'REPOSITORY_MISMATCH', 'Repository mismatch for target subscription');
        }
        let livenessProbe = 'none';
        let localConversations = [];
        if (sub.role !== 'control' && targetThread.threadId) {
          const livenessSnap =
            typeof getLivenessSnapshotFresh === 'function'
              ? await getLivenessSnapshotFresh()
              : typeof getLivenessSnapshot === 'function'
                ? await getLivenessSnapshot()
                : null;
          livenessProbe =
            String(livenessSnap?.livenessProbe || '').trim().toLowerCase() === 'api' ? 'api' : 'none';
          const rawLocalConvs = Array.isArray(livenessSnap?.localConversations)
            ? livenessSnap.localConversations
            : [];
          if (livenessProbe === 'api' && rawLocalConvs.length > 0) {
            const scopeForLiveness = resolveSubscriptionScopeKey(sub);
            const activeOccupancies = dbFacade.listActiveOccupancy({
              ...(scopeForLiveness ? { scopeKey: scopeForLiveness } : {}),
              nowMs: Date.now(),
            });
            const { allowedConvIds } = resolveCenterOwnedConvScopes(cfg, {
              centerNodeId,
              centerHostId,
              activeOccupancies,
              scopeKey: scopeForLiveness,
            });
            localConversations = selectCenterLocalConversations(rawLocalConvs, allowedConvIds);
          }
        }
        const authTarget = resolveReplyAuthTargetFromDb({
          db: dbFacade,
          cfg,
          sub,
          channelId: typeof payload.channelId === 'string' ? payload.channelId : '',
          threadId: targetThread.threadId,
          issueNumber: payload.issueNumber ?? null,
          repo: typeof payload.repo === 'string' ? payload.repo : '',
          localConversations,
          livenessProbe,
        });
        if (!authTarget.requiresControlGate) {
          return {
            status: 403,
            body: {
              ok: false,
              code: 'CONTROL_WRITE_PENDING',
              errorCode: 'CONTROL_WRITE_PENDING',
              error: 'Thin Client non-Control channel writes are pending Wave 2.',
            },
          };
        }

        let callerConvId = normalizeConversationId(payload.conversationId);
        let nonceHostId = '';
        const payloadHostId = normalizeGateHostId(typeof payload.hostId === 'string' ? payload.hostId : '');
        const rawNonce = payload.identifyNonce !== undefined && payload.identifyNonce !== null
          ? String(payload.identifyNonce).trim()
          : '';
        if (rawNonce) {
          const cleanNonce = normalizeIdentifyNonce(rawNonce);
          if (!cleanNonce) {
            return {
              status: 403,
              body: {
                ok: false,
                code: 'CONTROL_WINDOW_REQUIRED',
                errorCode: 'CONTROL_WINDOW_REQUIRED',
                error: '无效的面板身份标识',
              },
            };
          }
          const nonceRec = getIdentifyNonceResult(kvTarget, cleanNonce);
          if (nonceRec) {
            const recNode = String(nonceRec.nodeId || '').trim();
            if (recNode && recNode !== ctx.senderNodeId) {
              return {
                status: 403,
                body: {
                  ok: false,
                  code: 'CONTROL_WINDOW_REQUIRED',
                  errorCode: 'CONTROL_WINDOW_REQUIRED',
                  error: '当前为只读视图，仅 Control 绑定窗口可回复',
                },
              };
            }
            nonceHostId = normalizeGateHostId(nonceRec.host || nonceRec.hostId || '');
            if (nonceHostId && payloadHostId && nonceHostId !== payloadHostId) {
              return {
                status: 403,
                body: {
                  ok: false,
                  code: 'CONTROL_WINDOW_REQUIRED',
                  errorCode: 'CONTROL_WINDOW_REQUIRED',
                  error: '当前为只读视图，仅 Control 绑定窗口可回复',
                },
              };
            }
            const recConv = normalizeConversationId(nonceRec.conversationId);
            if (!callerConvId) {
              callerConvId = recConv;
            } else if (recConv && callerConvId !== recConv) {
              return {
                status: 403,
                body: {
                  ok: false,
                  code: 'CONTROL_WINDOW_REQUIRED',
                  errorCode: 'CONTROL_WINDOW_REQUIRED',
                  error: '当前为只读视图，仅 Control 绑定窗口可回复',
                },
              };
            }
          }
        }

        const gate = evaluateControlReplyWindowGate({
          subFound: true,
          requiresControlGate: true,
          authSub: authTarget.authSub,
          callerConvId,
          localNodeId: ctx.senderNodeId,
          localHostId: payloadHostId,
          callerHostId: nonceHostId,
          centerNodeId,
          centerHostId,
          isClusterWrite: true,
        });
        if (!gate.allowed) {
          return {
            status: 403,
            body: {
              ok: false,
              code: gate.code || 'CONTROL_WINDOW_REQUIRED',
              errorCode: gate.code || 'CONTROL_WINDOW_REQUIRED',
              error: gate.error,
            },
          };
        }

        const targetScopeKey = resolveSubscriptionScopeKey(sub);
        const files = decodePanelFiles(payload.files);
        let sendRes;
        let sendErrBody = null;
        try {
          sendRes = await sendControlChannelMessage(dbFacade, cfg, {
            subscriptionId: sub.id,
            channelId: typeof payload.channelId === 'string' ? payload.channelId : '',
            threadId: targetThread.threadId,
            ...(targetThread.resolvedFromAnchor
              ? {
                  threadFromAnchor: targetThread.threadFromAnchor,
                  anchorInherited: targetThread.anchorInherited,
                  anchorOwnerNumber: targetThread.anchorOwnerNumber,
                }
              : {}),
            text: typeof payload.text === 'string' ? payload.text : '',
            repo: typeof payload.repo === 'string' ? payload.repo : '',
            issueNumber: payload.issueNumber ?? null,
            replyToMessageId: typeof payload.replyToMessageId === 'string' ? payload.replyToMessageId : '',
            targetIssueNumber: payload.targetIssueNumber ?? null,
            files,
            source: 'ui_sent',
            secretsPath,
          });
        } catch (err) {
          const slackErrCode = String(err?.slackError || '').trim();
          const isTerminalUserTokenErr = [
            'invalid_auth',
            'token_revoked',
            'not_authed',
            'account_inactive',
          ].includes(slackErrCode);
          if (err?.needsUserAuth || isTerminalUserTokenErr || slackErrCode === 'missing_scope') {
            if (isTerminalUserTokenErr) {
              const acct = (cfg.channelAccounts || []).find((a) => a.id === sub.humanChannel?.accountId);
              const botSecret = sub.humanChannel?.accountId
                ? getChannelSecret(sub.humanChannel.accountId, secretsPath)
                : null;
              const tid = slackTeamId(acct?.workspaceId || botSecret?.teamId || '');
              if (tid) {
                deleteChannelSecret(slackUserSecretKey(tid), secretsPath);
              }
            }
            sendErrBody = {
              ok: false,
              code: slackErrCode || 'SLACK_USER_AUTH_REQUIRED',
              needsUserAuth: true,
              ...(slackErrCode ? { slackError: slackErrCode } : {}),
              error:
                slackErrCode === 'missing_scope'
                  ? '个人 Slack 授权缺少 chat:write 或 files:write 权限，请重新授权个人 Slack 账号'
                  : err?.needsUserAuth
                    ? cleanText(err.message)
                    : '个人 Slack 授权已失效或被撤销，请重新授权个人 Slack 账号',
            };
          } else if (isChannelScopedSlackError(err, slackErrCode) && isSharedChannelLevelError(err, slackErrCode)) {
            const rec = recordControlChannelError(
              dbFacade,
              sub,
              payload.channelId || sub.humanChannel?.channelId || '',
              err
            );
            sendErrBody = {
              ok: false,
              code: rec.slackError || slackErrCode || 'CHANNEL_SEND_FAILED',
              slackError: rec.slackError || slackErrCode,
              errorScope: 'channel',
              error: cleanText(rec.errMsg || err?.message || String(err)),
            };
          } else if (lacksFileWriteScope(files, err)) {
            sendErrBody = {
              ok: false,
              code: 'MISSING_SCOPE',
              missingScope: true,
              neededScope: 'files:write',
              error: '当前 Bot 缺少 files:write 权限，附件和文字未发出。请前往渠道设置一键补齐权限。',
            };
          } else {
            sendErrBody = {
              ok: false,
              code: slackErrCode || err?.code || 'CHANNEL_SEND_FAILED',
              ...(slackErrCode ? { slackError: slackErrCode } : {}),
              error: cleanText(err?.message || String(err)),
            };
          }
        }

        const nowMs = Date.now();
        if (!sendErrBody && (!sendRes || sendRes.ok !== false)) {
          events.publish({ type: 'scope_updated', data: { scopeKey: targetScopeKey, subscriptionId: sub.id } });
        }
        const { directoryHash, scope } = buildScopeAndDirectory(conn, db, configPath, targetScopeKey, {
          senderNodeId: ctx.senderNodeId,
          centerNodeId,
          centerHostId,
          nowMs,
          getLivenessSnapshot,
        });

        if (sendErrBody) {
          return {
            status: 200,
            body: {
              ...sendErrBody,
              proto: 1,
              scopeKey: targetScopeKey,
              directoryHash,
              scope,
              controlEpoch: ctx.clusterState.controlEpoch,
              saltEpoch: ctx.clusterState.saltEpoch,
              instanceBootId,
            },
          };
        }

        if (sendRes && sendRes.ok === false) {
          return {
            status: 200,
            body: {
              ...sendRes,
              ok: false,
              code: sendRes.code || sendRes.slackError || 'CHANNEL_SEND_FAILED',
              proto: 1,
              scopeKey: targetScopeKey,
              directoryHash,
              scope,
              controlEpoch: ctx.clusterState.controlEpoch,
              saltEpoch: ctx.clusterState.saltEpoch,
              instanceBootId,
            },
          };
        }

        return {
          status: 200,
          body: {
            ok: true,
            proto: 1,
            pending: Boolean(sendRes?.pending),
            sent: sendRes,
            scopeKey: targetScopeKey,
            directoryHash,
            scope,
            controlEpoch: ctx.clusterState.controlEpoch,
            saltEpoch: ctx.clusterState.saltEpoch,
            instanceBootId,
          },
        };
      } catch (err) {
        return failRoute(err, configPath);
      }
    },
  });
}
