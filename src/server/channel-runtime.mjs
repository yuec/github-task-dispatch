import { randomUUID } from 'node:crypto';
import {
  SLACK_PENDING_APP_PREFIX,
  SLACK_PENDING_BY_NAME_PREFIX,
  createSlackOAuthSessionManager,
  deleteChannelSecret,
  fetchSlackAvatarDataUrl,
  fetchSlackBotAvatarUrl,
  getChannelProvider,
  getChannelSecret,
  isAllowedSlackAvatarUrl,
  isChannelScopedSlackError,
  maskSecret,
  readCachedAvatarDataUrl,
  setChannelSecret,
  slackTeamId,
  slackUserSecretKey,
  syncSlackWorkspaceUsers,
} from '../shared/channels/index.mjs';
import {
  findMatchingChannelAccount,
  loadConfig,
  saveConfig,
  upsertChannelAccount,
  withConfigLock,
} from '../shared/config.mjs';
import { getSharedDb } from '../shared/db.mjs';
import { redactSensitiveText } from '../shared/github-projects.mjs';
import { parseScopeKey, resolveSubscriptionScopeKey } from '../shared/scope-key.mjs';

const AVATAR_WARM_TTL_MS = 5 * 60_000;
const avatarWarmAttemptAt = new Map();

const ACCOUNT_LIVE_FATAL_ERR_RE =
  /account_inactive|token_revoked|invalid_auth|not_authed|missing_scope/i;

export async function resolveFactoryTarget(cfg, { teamId, accountId, subscriptionId } = {}) {
  const requested = slackTeamId(teamId);
  const boundId = cfg.subscriptions?.find((s) => s.id === subscriptionId)?.humanChannel?.accountId;
  const account = cfg.channelAccounts?.find(
    (a) => a.provider === 'slack' && a.id === (accountId || boundId)
  );
  if ((accountId || boundId) && !account) throw new Error('找不到指定的 Slack Bot');
  let boundTeam = slackTeamId(account?.workspaceId);
  // Very old bot records can lack a workspace. Verify their own bot token
  // before using a configuration credential, even if only one is saved.
  if (account && !boundTeam) {
    const secret = getChannelSecret(account.id);
    if (secret?.botToken) {
      const verified = await getChannelProvider('slack').verifyCredentials(secret);
      boundTeam = slackTeamId(verified.workspaceId);
    }
    if (!boundTeam) throw new Error('无法确认 Slack Bot 所属工作区，请重新验证 Bot');
  }
  if (boundTeam && requested && boundTeam !== requested) {
    throw new Error('所选工作区与已绑定的 Slack Bot 不符');
  }
  return boundTeam || requested;
}

export function purgePendingSlackBotSecrets({ appId = '', botNames = [], teamId = '' } = {}) {
  const cleanAppId = String(appId || '').trim();
  if (cleanAppId) {
    deleteChannelSecret(`${SLACK_PENDING_APP_PREFIX}${cleanAppId}`);
  }
  const cleanTeamId = String(teamId || '').trim().toLowerCase();
  const nameKeys = new Set(
    (Array.isArray(botNames) ? botNames : [])
      .map((n) => String(n || '').trim().toLowerCase())
      .filter(Boolean)
  );
  for (const nameKey of nameKeys) {
    deleteChannelSecret(`${SLACK_PENDING_BY_NAME_PREFIX}${nameKey}`);
    if (cleanTeamId) {
      deleteChannelSecret(`${SLACK_PENDING_BY_NAME_PREFIX}${cleanTeamId}:${nameKey}`);
    }
  }
}

export function clearAccountRuntimeErrors(
  db,
  cfg,
  accountId,
  { channelId = '', keepRuntimeEntry = false } = {}
) {
  const cleanId = String(accountId || '').trim();
  if (!cleanId || !db) return;
  const cleanChannel = String(channelId || '').trim();
  for (const sub of cfg?.subscriptions || []) {
    if (sub?.humanChannel?.accountId === cleanId) {
      if (!cleanChannel || !sub.humanChannel?.channelId || sub.humanChannel.channelId === cleanChannel) {
        db.clearChannelCursorError?.(sub.id);
      }
    }
  }
  const rt = db.getKv('channel_runtime_status', {});
  if (rt && typeof rt === 'object' && Object.prototype.hasOwnProperty.call(rt, cleanId)) {
    const entry = rt[cleanId];
    if (keepRuntimeEntry && entry && typeof entry === 'object') {
      if (entry.lastError || entry.status === 'error') {
        const nextStatus =
          entry.status === 'error'
            ? entry.transportMode === 'socket'
              ? 'connected'
              : 'polling'
            : entry.status;
        db.setKv(
          'channel_runtime_status',
          {
            ...rt,
            [cleanId]: {
              ...entry,
              status: nextStatus,
              lastError: '',
              updatedAt: Date.now(),
            },
          },
          Date.now()
        );
      }
    } else {
      const nextRt = { ...rt };
      delete nextRt[cleanId];
      db.setKv('channel_runtime_status', nextRt, Date.now());
    }
  }
}

export function recordLiveSlackError(db, cfg, { sub = null, channelId = '', err = null } = {}) {
  const errMsg = String(err?.message || err || '').trim();
  const slackError = String(err?.slackError || '').trim();
  if (!db || !sub || !errMsg) {
    return { recorded: false, errorScope: '', slackError, errMsg };
  }
  const providerId = sub.humanChannel?.provider || 'slack';
  const targetChannel = String(channelId || sub.humanChannel?.channelId || '').trim();
  const accountId = String(sub.humanChannel?.accountId || '').trim();
  const nowMs = Date.now();
  const isChannelErr = isChannelScopedSlackError(errMsg, slackError);
  const isAccountFatal = ACCOUNT_LIVE_FATAL_ERR_RE.test(`${slackError} ${errMsg}`);

  if (isChannelErr) {
    if (targetChannel) {
      db.upsertChannelCursor(sub.id, providerId, targetChannel, {
        scopeKey: sub.scopeKey || '',
        lastPollAt: nowMs,
        lastError: errMsg,
        nowMs,
      });
    }
    return { recorded: true, errorScope: 'channel', slackError, errMsg };
  }

  if (isAccountFatal) {
    if (targetChannel) {
      db.upsertChannelCursor(sub.id, providerId, targetChannel, {
        scopeKey: sub.scopeKey || '',
        lastPollAt: nowMs,
        lastError: errMsg,
        nowMs,
      });
    }
    if (accountId) {
      const rt = db.getKv('channel_runtime_status', {}) || {};
      const prevEntry = rt[accountId] && typeof rt[accountId] === 'object' ? rt[accountId] : null;
      const acct = (cfg?.channelAccounts || []).find((a) => a.id === accountId) || null;
      const nextEntry = {
        ...(prevEntry || {}),
        accountId,
        provider: prevEntry?.provider || providerId,
        transportMode:
          prevEntry?.transportMode ||
          (acct?.transportMode === 'socket' ? 'socket' : 'polling'),
        status: 'error',
        lastError: errMsg,
        updatedAt: nowMs,
      };
      db.setKv('channel_runtime_status', { ...rt, [accountId]: nextEntry }, nowMs);
    }
    return { recorded: true, errorScope: 'account', slackError, errMsg };
  }

  return { recorded: false, errorScope: '', slackError, errMsg };
}

export async function refreshSlackAccountScopes(cfg, accountId, provider, secret) {
  const cleanId = String(accountId || '').trim();
  if (
    !cleanId ||
    !provider ||
    provider.id !== 'slack' ||
    typeof provider.verifyCredentials !== 'function' ||
    !secret?.botToken
  ) {
    return cfg;
  }
  try {
    const verified = await provider.verifyCredentials(secret);
    const nextScopes = Array.from(
      new Set(
        (Array.isArray(verified?.scopes) ? verified.scopes : [])
          .map((s) => String(s || '').trim())
          .filter(Boolean)
      )
    );
    if (nextScopes.length === 0) {
      return cfg;
    }
    const existingAcct = (cfg?.channelAccounts || []).find((a) => a.id === cleanId);
    if (!existingAcct) return cfg;
    const prevKey = [...(existingAcct.scopes || [])].sort().join(',');
    const nextKey = [...nextScopes].sort().join(',');
    if (prevKey === nextKey) {
      return cfg;
    }
    return await withConfigLock(async () => {
      const latestCfg = loadConfig();
      const latestAcct = (latestCfg.channelAccounts || []).find((a) => a.id === cleanId);
      if (!latestAcct) return latestCfg;
      const latestPrevKey = [...(latestAcct.scopes || [])].sort().join(',');
      if (latestPrevKey === nextKey) return latestCfg;
      const { config: patchedCfg } = upsertChannelAccount(latestCfg, {
        ...latestAcct,
        scopes: nextScopes,
      });
      return saveConfig(patchedCfg);
    });
  } catch {
    return cfg;
  }
}

export async function syncSlackAccountAvatar(
  db,
  cfg,
  account,
  botToken,
  { syncedUsers = [] } = {}
) {
  let nextCfg = cfg;
  let nextAcct = account;
  if (!account || account.provider !== 'slack') {
    return { cfg: nextCfg, account: nextAcct, avatarUrl: '' };
  }

  let candidateUrl = '';
  if (Array.isArray(syncedUsers) && syncedUsers.length > 0 && account.accountId) {
    candidateUrl = String(
      syncedUsers.find((u) => u?.id === account.accountId)?.avatar_url || ''
    ).trim();
  }
  if (!candidateUrl && account.accountId && typeof db?.getChannelUser === 'function') {
    candidateUrl = String(db.getChannelUser(account.id, account.accountId)?.avatar_url || '').trim();
  }
  if (!candidateUrl && botToken) {
    candidateUrl = await fetchSlackBotAvatarUrl({
      botToken,
      botId: account.botId,
      userId: account.accountId,
    }).catch(() => '');
  }
  if (!candidateUrl && account.avatarUrl && isAllowedSlackAvatarUrl(account.avatarUrl)) {
    candidateUrl = account.avatarUrl;
  }

  if (candidateUrl && isAllowedSlackAvatarUrl(candidateUrl)) {
    if (candidateUrl !== account.avatarUrl) {
      const updated = await withConfigLock(async () => {
        const latestCfg = loadConfig();
        const latestAcct =
          (latestCfg.channelAccounts || []).find((a) => a.id === account.id) || account;
        const upserted = upsertChannelAccount(latestCfg, {
          ...latestAcct,
          avatarUrl: candidateUrl,
        });
        const persisted = saveConfig(upserted.config);
        return { cfg: persisted, account: upserted.account };
      });
      nextCfg = updated.cfg;
      nextAcct = updated.account;
    }
    await fetchSlackAvatarDataUrl(candidateUrl).catch(() => '');
  }

  return { cfg: nextCfg, account: nextAcct, avatarUrl: candidateUrl || nextAcct?.avatarUrl || '' };
}

export async function ensureSlackAccountAvatarsWarm(db, cfg) {
  let nextCfg = cfg;
  const nowMs = Date.now();
  const accounts = (cfg?.channelAccounts || []).filter((a) => a?.provider === 'slack');
  for (const acct of accounts) {
    const hasCached = acct.avatarUrl && Boolean(readCachedAvatarDataUrl(acct.avatarUrl));
    if (hasCached) continue;
    const lastAttempt = avatarWarmAttemptAt.get(acct.id) || 0;
    if (nowMs - lastAttempt < AVATAR_WARM_TTL_MS) continue;
    avatarWarmAttemptAt.set(acct.id, nowMs);

    const secret = getChannelSecret(acct.id);
    if (!secret?.botToken) continue;
    try {
      const res = await syncSlackAccountAvatar(db, nextCfg, acct, secret.botToken);
      nextCfg = res.cfg;
    } catch {
      // non-fatal best-effort warmup
    }
  }
  return nextCfg;
}

// The board only needs a short local preview for its own bound channel.
// Keep files, private Slack links and unredacted message payloads out of state.
export function safeChannelText(text) {
  return redactSensitiveText(text).replace(
    /https?:\/\/(?:files|downloads)\.slack\.com\/[^\s>|]*/gi,
    '[附件]'
  );
}

export function getDeskPreview(db, cfg, repoOrScope) {
  if (!repoOrScope) return null;
  const parsedScope = parseScopeKey(repoOrScope);
  const targetScopeKey = parsedScope?.scopeKey || '';
  const targetRepo = parsedScope?.repo || repoOrScope;
  const ready = cfg.subscriptions.filter(
    (s) =>
      (targetScopeKey
        ? (s.scopeKey || resolveSubscriptionScopeKey(s)) === targetScopeKey
        : s.repo === targetRepo) &&
      s.humanChannel?.enabled &&
      s.humanChannel.provider &&
      s.humanChannel.accountId &&
      s.humanChannel.channelId
  );
  const sub = ready.find((s) => s.role === 'control') || ready[0];
  if (!sub) return null;
  const { provider, accountId, channelId } = sub.humanChannel;
  const [row] = db.listChannelMessages({ subscriptionId: sub.id, provider, channelId, limit: 1 });
  if (!row) return null;
  const snippet = (value) =>
    safeChannelText(value).replace(/https?:\/\/\S+/gi, '[链接]').replace(/\s+/g, ' ').trim();
  return {
    repo: sub.repo || targetRepo,
    ...(sub.scopeKey || targetScopeKey ? { scopeKey: sub.scopeKey || targetScopeKey } : {}),
    subscriptionId: sub.id,
    accountId,
    channelId,
    sender: snippet(row.sender_name).slice(0, 36),
    text: snippet(row.text).slice(0, 100) || (row.attachments?.length ? '[附件]' : ''),
    isReply: Boolean(row.thread_id && row.thread_id !== row.message_id),
    createdAtMs: row.created_at_ms,
  };
}

export const slackOAuthManager = createSlackOAuthSessionManager({
  onAuthorized: async ({
    authKind = 'bot',
    accessToken,
    botUserId,
    installerUserId,
    authedUser,
    appId,
    clientId,
    clientSecret,
    teamId,
    teamName,
    scope,
    botName,
    label,
    existingAccountRecordId,
  }) => {
    const provider = getChannelProvider('slack');
    if (!provider) {
      throw new Error('Slack 渠道适配器未注册');
    }

    if (authKind === 'user') {
      const userToken = String(authedUser?.accessToken || '').trim();
      if (!userToken) {
        throw new Error('Slack OAuth 未返回个人 User Token');
      }
      const verifiedUser = await provider.verifyUserCredentials({ userToken });
      const resolvedTeamId = slackTeamId(verifiedUser.teamId || teamId);
      if (!resolvedTeamId) {
        throw new Error('Slack auth.test 未返回工作区 ID');
      }
      if (teamId && slackTeamId(teamId) !== resolvedTeamId) {
        throw new Error('Slack 个人授权工作区与目标工作区不符');
      }
      const db = getSharedDb();
      const cleanExistingId = String(existingAccountRecordId || '').trim();
      const cachedUser =
        cleanExistingId && typeof db?.getChannelUser === 'function'
          ? db.getChannelUser(cleanExistingId, verifiedUser.userId)
          : null;
      const displayName = String(
        cachedUser?.display_name ||
          cachedUser?.real_name ||
          verifiedUser.displayName ||
          verifiedUser.userName ||
          verifiedUser.userId
      ).trim();
      const grantedScopes =
        Array.isArray(verifiedUser.scopes) && verifiedUser.scopes.length > 0
          ? verifiedUser.scopes
          : Array.isArray(authedUser?.scope)
            ? authedUser.scope
            : [];
      const resolvedTeamName = String(verifiedUser.teamName || teamName || '').trim();
      const cleanAppId = String(appId || '').trim();

      setChannelSecret(slackUserSecretKey(resolvedTeamId), {
        userToken,
        userId: verifiedUser.userId,
        userName: verifiedUser.userName,
        displayName,
        teamId: resolvedTeamId,
        teamName: resolvedTeamName,
        scopes: grantedScopes,
        ...(cleanAppId ? { appId: cleanAppId } : {}),
      });

      return {
        authKind: 'user',
        teamId: resolvedTeamId,
        workspaceName: resolvedTeamName,
        userId: verifiedUser.userId,
        userName: verifiedUser.userName,
        displayName,
        appId: cleanAppId,
      };
    }

    const verified = await provider.verifyCredentials({ botToken: accessToken });
    if (teamId && slackTeamId(verified.workspaceId) !== slackTeamId(teamId)) {
      throw new Error('Slack Bot 工作区与授权工作区不符，已保留原绑定');
    }
    const cleanExistingId = String(existingAccountRecordId || '').trim();
    const cleanIncomingAppId = String(appId || '').trim();
    const { savedCfg, savedAccount, recordId } = await withConfigLock(async () => {
      const cfg = loadConfig();
      const existingAccount = findMatchingChannelAccount(cfg, {
        provider: 'slack',
        id: cleanExistingId,
        workspaceId: verified.workspaceId || teamId || '',
        botId: verified.botId || '',
        appId: cleanIncomingAppId,
      });
      if (
        existingAccount?.workspaceId &&
        slackTeamId(existingAccount.workspaceId) !== slackTeamId(verified.workspaceId || teamId)
      ) {
        throw new Error('无法用其他工作区的授权覆盖现有 Bot');
      }
      const acctRecordId = existingAccount?.id || `chacct:slack:${randomUUID().slice(0, 8)}`;
      const existingSecret = existingAccount ? getChannelSecret(acctRecordId) || {} : {};
      const cleanAppId =
        cleanIncomingAppId || String(existingAccount?.appId || existingSecret.appId || '').trim();

      const nextSecret = {
        ...existingSecret,
        botToken: accessToken,
        ...(cleanAppId ? { appId: cleanAppId } : {}),
        ...(clientId ? { clientId } : {}),
        ...(clientSecret ? { clientSecret } : {}),
      };
      setChannelSecret(acctRecordId, nextSecret);

      purgePendingSlackBotSecrets({
        appId: cleanAppId,
        botNames: [botName, existingAccount?.accountName, verified.accountName],
        teamId: verified.workspaceId || teamId || '',
      });

      const effectiveAppToken = String(nextSecret.appToken || '').trim();
      const { config: nextCfg, account: upsertedAccount } = upsertChannelAccount(cfg, {
        id: acctRecordId,
        provider: 'slack',
        label:
          String(label || '').trim() ||
          existingAccount?.label ||
          [verified.workspaceName || teamName, verified.accountName || botName]
            .filter(Boolean)
            .join(' / ') ||
          'Slack Bot',
        appId: cleanAppId,
        workspaceId: verified.workspaceId || teamId || existingAccount?.workspaceId || '',
        workspaceName: verified.workspaceName || teamName || existingAccount?.workspaceName || '',
        accountId: verified.accountId || botUserId || existingAccount?.accountId || '',
        botId: verified.botId || existingAccount?.botId || '',
        accountName: verified.accountName || botName || existingAccount?.accountName || '',
        installerUserId: String(installerUserId || existingAccount?.installerUserId || '').trim(),
        scopes: verified.scopes?.length
          ? verified.scopes
          : Array.isArray(scope) && scope.length
            ? scope
            : existingAccount?.scopes || [],
        tokenMask: maskSecret(accessToken),
        transportMode: existingAccount?.transportMode || (effectiveAppToken ? 'socket' : 'polling'),
        hasAppToken: Boolean(effectiveAppToken),
        appTokenMask: effectiveAppToken ? maskSecret(effectiveAppToken) : '',
      });
      const persistedCfg = saveConfig(nextCfg);
      return { savedCfg: persistedCfg, savedAccount: upsertedAccount, recordId: acctRecordId };
    });

    try {
      const db = getSharedDb();
      clearAccountRuntimeErrors(db, savedCfg, recordId);
      let syncedUsers = [];
      try {
        syncedUsers = await syncSlackWorkspaceUsers({ botToken: accessToken });
        if (Array.isArray(syncedUsers) && syncedUsers.length > 0) {
          db.upsertChannelUsers(recordId, syncedUsers);
        }
      } catch {
        // non-fatal; daemon or message polling retries user sync
      }
      await syncSlackAccountAvatar(db, savedCfg, savedAccount, accessToken, { syncedUsers });
    } catch {
      // non-fatal
    }

    return {
      accountRecordId: recordId,
      accountName: verified.accountName || botName || '',
      workspaceName: verified.workspaceName || teamName || '',
      installerUserId: String(installerUserId || savedAccount?.installerUserId || '').trim(),
      appId: savedAccount?.appId || '',
    };
  },
});
