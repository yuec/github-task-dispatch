import crypto from 'node:crypto';
import { buildSlackAppManifest } from '../adapters/slack-adapter.mjs';
import { getChannelSecret, setChannelSecret } from '../secret-store.mjs';
import {
  SLACK_API_BASE,
  SLACK_PENDING_APP_PREFIX,
  SLACK_PENDING_BY_NAME_PREFIX,
  defaultSleep,
  isSlackAccountUnhealthy,
  slackTeamId,
  storedTeamId,
} from './errors.mjs';
import { validateHttpsRedirectUri } from './oauth.mjs';
import { readFactories, resolveFactoryTeam, slackConfigTokenCall } from './config-token.mjs';

const RESERVED_BOT_NAMES = new Set(['slack', 'slackbot', 'channel', 'here', 'everyone']);

export function validateSlackBotName(raw = '') {
  const trimmed = String(raw || '')
    .trim()
    .replace(/^@+/, '');
  if (!trimmed) {
    return { ok: false, name: '', error: '请输入 Bot 英文名称（例如 Control、DevLead）' };
  }
  if (trimmed.length < 2 || trimmed.length > 35) {
    return { ok: false, name: trimmed, error: 'Bot 名称长度需在 2 到 35 个字符之间' };
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]*[A-Za-z0-9]$/.test(trimmed)) {
    return {
      ok: false,
      name: trimmed,
      error: '仅支持英文字母、数字、空格、-、_ 和 .，且首尾必须为字母或数字',
    };
  }
  if (!/[A-Za-z]/.test(trimmed)) {
    return { ok: false, name: trimmed, error: 'Bot 名称至少包含 1 个英文字母' };
  }
  const normalizedHandle = trimmed.toLowerCase().replace(/[^a-z0-9._-]/g, '');
  const compact = trimmed.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (RESERVED_BOT_NAMES.has(normalizedHandle) || RESERVED_BOT_NAMES.has(compact)) {
    return { ok: false, name: trimmed, error: `「${trimmed}」为 Slack 保留名称，请更换英文名` };
  }
  return { ok: true, name: trimmed, error: '' };
}

export function findDuplicateSlackAccount(cfg = null, botName = '', options = {}) {
  const targetKey = String(botName || '')
    .trim()
    .replace(/^@+/, '')
    .toLowerCase();
  if (!targetKey) return null;
  const filterWorkspaceId = String(options?.workspaceId || '').trim();
  for (const acct of Array.isArray(cfg?.channelAccounts) ? cfg.channelAccounts : []) {
    if (!acct || acct.provider !== 'slack') continue;
    if (options?.excludeInactive && isSlackAccountUnhealthy(acct.id, options.runtimeStatus)) {
      continue;
    }
    if (filterWorkspaceId && storedTeamId(acct.workspaceId) !== slackTeamId(filterWorkspaceId)) {
      continue;
    }
    const acctNameKey = String(acct.accountName || '')
      .trim()
      .replace(/^@+/, '')
      .toLowerCase();
    const labelKey = String(acct.label || '')
      .trim()
      .replace(/^@+/, '')
      .toLowerCase();
    if ((acctNameKey && acctNameKey === targetKey) || (labelKey && labelKey === targetKey)) {
      return acct;
    }
  }
  return null;
}

export async function discoverSlackBotAppIdResult({
  botToken,
  botId = '',
  appId = '',
  fetchFn = globalThis.fetch,
  timeoutMs = 8_000,
} = {}) {
  const existingAppId = String(appId || '').trim();
  if (existingAppId) return { appId: existingAppId };
  const cleanToken = String(botToken || '').trim();
  const cleanBotId = String(botId || '').trim();
  if (!cleanToken || !cleanBotId || typeof fetchFn !== 'function') {
    return { appId: '' };
  }
  const url = `${SLACK_API_BASE}/bots.info?bot=${encodeURIComponent(cleanBotId)}`;
  try {
    const res = await fetchFn(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${cleanToken}`,
      },
      signal: timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined,
    });
    if (!res.ok) {
      return {
        appId: '',
        errorCode: res.status === 429 ? 'ratelimited' : `http_${res.status}`,
        errorMessage: `Slack HTTP ${res.status} on bots.info`,
      };
    }
    const data = await res.json();
    if (!data?.ok) {
      const errorCode = String(data?.error || 'unknown_error');
      return {
        appId: '',
        errorCode,
        needed: String(data?.needed || ''),
        errorMessage: `Slack bots.info 失败: ${errorCode}`,
      };
    }
    return { appId: String(data?.bot?.app_id || '').trim() };
  } catch (err) {
    return {
      appId: '',
      errorCode: String(err?.slackError || 'network_error'),
      needed: String(err?.needed || ''),
      errorMessage: err?.message || String(err),
    };
  }
}

export async function discoverSlackBotAppId(opts = {}) {
  const res = await discoverSlackBotAppIdResult(opts);
  return res.appId || '';
}

export async function createSlackBotApp({
  db = null,
  botName,
  displayName = '',
  description = 'GitHub Task Dispatch Control channel bridge',
  socketMode = false,
  redirectUri = '',
  allowDuplicate = false,
  teamId = '',
  bypassPendingCache = false,
  secretsPath = '',
  fetchFn = globalThis.fetch,
  sleepFn = defaultSleep,
  timeoutMs = 10_000,
} = {}) {
  const nameCheck = validateSlackBotName(botName);
  if (!nameCheck.ok) {
    throw new Error(nameCheck.error);
  }
  const validatedRedirect = validateHttpsRedirectUri(redirectUri);
  const cleanRedirectUri = validatedRedirect === 'manual' ? '' : validatedRedirect;
  const manifest = buildSlackAppManifest({
    appName: nameCheck.name,
    displayName: String(displayName || nameCheck.name).trim() || nameCheck.name,
    description,
    socketMode: Boolean(socketMode),
    redirectUri: cleanRedirectUri,
  });

  const normalizedKey = nameCheck.name.toLowerCase();
  const rawTeamId = resolveFactoryTeam(teamId, readFactories(db, secretsPath));
  const cleanTeamId = rawTeamId.toLowerCase();
  const byNameSecretKey = cleanTeamId
    ? `${SLACK_PENDING_BY_NAME_PREFIX}${cleanTeamId}:${normalizedKey}`
    : `${SLACK_PENDING_BY_NAME_PREFIX}${normalizedKey}`;
  const lockKey = `slack_create_app:${cleanTeamId}:${normalizedKey}`;
  const hasLock = Boolean(
    db && typeof db.tryAcquireLock === 'function' && typeof db.releaseLock === 'function'
  );
  const lockOwner = `${process.pid}-${crypto.randomUUID()}`;
  if (hasLock) {
    const acquired = db.tryAcquireLock(lockKey, lockOwner, 60_000);
    if (!acquired) {
      throw new Error('该 Bot 正在创建中，请稍后重试');
    }
  }

  try {
    if (!allowDuplicate && !bypassPendingCache) {
      const cached = getChannelSecret(byNameSecretKey, secretsPath);
      const ageMs = Date.now() - Number(cached?.createdAt || 0);
      if (
        cached?.appId &&
        storedTeamId(cached.teamId) === rawTeamId &&
        cached?.clientId &&
        cached?.clientSecret &&
        Boolean(cached.socketMode) === Boolean(socketMode) &&
        String(cached.redirectUri || '') === cleanRedirectUri &&
        ageMs >= 0 &&
        ageMs < 24 * 3600 * 1000
      ) {
        return {
          appId: cached.appId,
          clientId: cached.clientId,
          clientSecret: cached.clientSecret,
          oauthAuthorizeUrl: String(cached.oauthAuthorizeUrl || ''),
          installPageUrl: `https://api.slack.com/apps/${cached.appId}/oauth`,
          socketTokenPageUrl: `https://api.slack.com/apps/${cached.appId}/general`,
          botName: cached.botName || nameCheck.name,
          socketMode: Boolean(socketMode),
          reusedPending: true,
          manifest,
        };
      }
    }

    const data = await slackConfigTokenCall({
      db,
      teamId: rawTeamId,
      method: 'apps.manifest.create',
      body: { manifest: JSON.stringify(manifest) },
      secretsPath,
      fetchFn,
      sleepFn,
      timeoutMs,
    });

    const appId = String(data?.app_id || '').trim();
    const clientId = String(data?.credentials?.client_id || '').trim();
    const clientSecret = String(data?.credentials?.client_secret || '').trim();
    if (!appId || !clientId || !clientSecret) {
      throw new Error('Slack apps.manifest.create 未返回完整的 app_id / client_id / client_secret');
    }

    const pendingRecord = {
      appId,
      clientId,
      clientSecret,
      botName: nameCheck.name,
      ...(rawTeamId ? { teamId: rawTeamId } : {}),
      socketMode: Boolean(socketMode),
      redirectUri: cleanRedirectUri,
      oauthAuthorizeUrl: String(data?.oauth_authorize_url || '').trim(),
      createdAt: Date.now(),
    };

    setChannelSecret(`${SLACK_PENDING_APP_PREFIX}${appId}`, pendingRecord, secretsPath);
    setChannelSecret(byNameSecretKey, pendingRecord, secretsPath);

    return {
      appId,
      clientId,
      clientSecret,
      oauthAuthorizeUrl: pendingRecord.oauthAuthorizeUrl,
      installPageUrl: `https://api.slack.com/apps/${appId}/oauth`,
      socketTokenPageUrl: `https://api.slack.com/apps/${appId}/general`,
      botName: nameCheck.name,
      socketMode: Boolean(socketMode),
      reusedPending: false,
      manifest,
    };
  } finally {
    if (hasLock) {
      try {
        db.releaseLock(lockKey, lockOwner);
      } catch {
        // ignore unlock failure
      }
    }
  }
}
