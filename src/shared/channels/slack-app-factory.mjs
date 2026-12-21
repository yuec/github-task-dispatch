import crypto from 'node:crypto';
import http from 'node:http';
import { buildSlackAppManifest, SLACK_BOT_SCOPES } from './adapters/slack-adapter.mjs';
import {
  deleteChannelSecret,
  getChannelSecret,
  loadChannelSecrets,
  moveChannelSecret,
  maskSecret,
  setChannelSecret,
} from './secret-store.mjs';

const SLACK_API_BASE = 'https://slack.com/api';

export const DEFAULT_SLACK_OAUTH_REDIRECT_URI =
  'https://yuec.github.io/github-task-dispatch/oauth-callback.html';

export const SLACK_APP_FACTORY_SECRET_KEY = 'provider_factory:slack';
export const SLACK_APP_FACTORY_LOCK_KEY = 'slack_app_factory_refresh_lock';
export const SLACK_APP_FACTORY_ERROR_KV = 'slack_app_factory_error';
export const SLACK_PENDING_APP_PREFIX = 'pending_slack_app:';
export const SLACK_PENDING_BY_NAME_PREFIX = 'pending_slack_app_name:';

export const SLACK_SCOPE_USES = [
  ['读取公开频道列表与消息', ['channels:read', 'channels:history']],
  ['自动加入公开频道', ['channels:join']],
  ['读取私有频道列表与消息', ['groups:read', 'groups:history']],
  ['创建或管理专属私有频道', ['groups:write']],
  ['读取私聊消息', ['im:read', 'im:history']],
  ['接收 @提及事件', ['app_mentions:read']],
  ['发送消息与回复', ['chat:write']],
  ['添加消息回应表情', ['reactions:write']],
  ['识别工作区成员名字', ['users:read']],
  ['读取消息图片与附件', ['files:read']],
  ['发送图片和文件', ['files:write']],
  ['显示轻量思考与处理状态', ['assistant:write']],
];

export const TERMINAL_REFRESH_ERRORS = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_revoked',
  'account_inactive',
  'invalid_auth',
]);

const RESERVED_BOT_NAMES = new Set(['slack', 'slackbot', 'channel', 'here', 'everyone']);

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isDeadConfigTokenError(err) {
  return err?.slackError === 'token_expired' || TERMINAL_REFRESH_ERRORS.has(err?.slackError);
}

export function isTerminalSlackRefreshError(err) {
  const code = String(err?.slackError || '').trim();
  return Boolean(code && (TERMINAL_REFRESH_ERRORS.has(code) || code === 'not_authed'));
}

function formatSlackRotateError(code) {
  switch (code) {
    case 'invalid_refresh_token':
    case 'invalid_grant':
      return 'Slack Refresh Token 无效或已被使用/吊销，请在 api.slack.com/apps 重新生成一对配置令牌';
    case 'token_revoked':
      return 'Slack 配置令牌已被吊销，请重新生成 Refresh Token';
    case 'invalid_auth':
      return 'Slack 配置令牌认证失败，请确认粘贴的是完整的 Refresh Token';
    case 'ratelimited':
      return 'Slack 请求频率受限，请稍后再试';
    default:
      return `Slack tooling.tokens.rotate 失败 (${code || 'unknown_error'})`;
  }
}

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

export function validateHttpsRedirectUri(raw = '') {
  const clean = String(raw || '').trim();
  if (!clean) return '';
  if (clean === 'manual') return 'manual';
  let parsed;
  try {
    parsed = new URL(clean);
  } catch {
    throw new Error('OAuth 回调地址格式无效，请填写完整的 https:// URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('OAuth 回调地址必须使用 https:// 协议（Slack 不允许非本地的 http:// 回调）');
  }
  return parsed.toString();
}

export async function rotateSlackConfigToken({
  refreshToken,
  fetchFn = globalThis.fetch,
  timeoutMs = 10_000,
} = {}) {
  const cleanRefresh = String(refreshToken || '').trim();
  if (!cleanRefresh) {
    throw new Error('请填写 Slack App Configuration Refresh Token (xoxe-1-...)');
  }
  if (/^(xoxb-|xapp-|xoxp-)/i.test(cleanRefresh)) {
    throw new Error(
      '你粘贴的是 Bot / App / User Token，这里需要页面底部的 App Configuration Refresh Token'
    );
  }
  if (typeof fetchFn !== 'function') {
    throw new Error('Runtime fetch is unavailable for Slack tooling.tokens.rotate');
  }

  const body = new URLSearchParams({ refresh_token: cleanRefresh }).toString();
  const res = await fetchFn(`${SLACK_API_BASE}/tooling.tokens.rotate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
    },
    body,
    signal: timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined,
  });

  if (!res.ok) {
    const err = new Error(`Slack HTTP ${res.status} on tooling.tokens.rotate`);
    err.status = res.status;
    if (res.status === 429) err.slackError = 'ratelimited';
    throw err;
  }

  const data = await res.json();
  if (!data?.ok) {
    const code = String(data?.error || 'unknown_error');
    const err = new Error(formatSlackRotateError(code));
    err.slackError = code;
    throw err;
  }

  const configToken = String(data.token || '').trim();
  const nextRefresh = String(data.refresh_token || '').trim();
  if (!configToken || !nextRefresh) {
    throw new Error('Slack tooling.tokens.rotate 未返回完整的配置令牌与新 Refresh Token');
  }

  const expSec = Number(data.exp || 0);
  const expiresAt = expSec > 0 ? expSec * 1000 : Date.now() + 12 * 3600 * 1000;

  return {
    configToken,
    configRefreshToken: nextRefresh,
    expiresAt,
    teamId: String(data.team_id || '').trim(),
    userId: String(data.user_id || '').trim(),
  };
}

export function resolveEffectiveOAuthRedirectUri({
  cfg = null,
  overrideUri,
  manualInstall = false,
} = {}) {
  if (manualInstall === true) return '';
  if (overrideUri !== undefined) {
    const clean = String(overrideUri || '').trim();
    return clean === 'manual' ? '' : clean;
  }
  const fromCfg = String(cfg?.channelFactoryMeta?.slack?.oauthRedirectUri || '').trim();
  if (fromCfg === 'manual') return '';
  if (fromCfg) return fromCfg;
  const fromEnv = String(
    process.env.GTD_SLACK_OAUTH_REDIRECT_URI || process.env.SLACK_OAUTH_REDIRECT_URI || ''
  ).trim();
  if (fromEnv === 'manual') return '';
  if (fromEnv) return fromEnv;
  return DEFAULT_SLACK_OAUTH_REDIRECT_URI;
}

const TERMINAL_BOT_AUTH_ERR_RE = /account_inactive|token_revoked|invalid_auth/i;

export const CHANNEL_SCOPED_SLACK_ERROR_CODES = new Set([
  'channel_not_found',
  'not_in_channel',
  'is_archived',
  'cant_invite',
  'cant_invite_self',
  'channel_not_in_workspace',
  'restricted_action',
  'missing_channel',
  'thread_not_found',
]);

const ACCOUNT_FATAL_OR_SCOPE_ERR_RE =
  /account_inactive|token_revoked|invalid_auth|not_authed|missing_scope/i;
const CHANNEL_SCOPED_ERR_MSG_RE =
  /\b(channel_not_found|not_in_channel|is_archived|cant_invite|cant_invite_self|channel_not_in_workspace|restricted_action|missing_channel|thread_not_found)\b|未找到目标 Slack 频道|尚未加入目标频道|目标 Slack 频道已归档/i;
const RATE_LIMIT_ERR_MSG_RE = /\bratelimited\b|HTTP 429|rate limit/i;

export function isChannelScopedSlackError(errOrMsg = '', slackErrorCode = '') {
  const code = String(slackErrorCode || errOrMsg?.slackError || '')
    .trim()
    .toLowerCase();
  const msg = String(
    typeof errOrMsg === 'string' ? errOrMsg : errOrMsg?.message || ''
  ).trim();
  if (ACCOUNT_FATAL_OR_SCOPE_ERR_RE.test(`${code} ${msg}`)) {
    return false;
  }
  if (code && CHANNEL_SCOPED_SLACK_ERROR_CODES.has(code)) {
    return true;
  }
  return CHANNEL_SCOPED_ERR_MSG_RE.test(msg);
}

export function isRateLimitSlackError(errOrMsg = '', slackErrorCode = '') {
  const code = String(slackErrorCode || errOrMsg?.slackError || '')
    .trim()
    .toLowerCase();
  if (code === 'ratelimited' || Number(errOrMsg?.status) === 429) {
    return true;
  }
  const msg = String(
    typeof errOrMsg === 'string' ? errOrMsg : errOrMsg?.message || ''
  ).trim();
  return RATE_LIMIT_ERR_MSG_RE.test(msg);
}

export function isSlackAccountUnhealthy(accountId = '', runtimeStatus = null) {
  const cleanId = String(accountId || '').trim();
  if (!cleanId || !runtimeStatus || typeof runtimeStatus !== 'object') return false;
  const entry = runtimeStatus[cleanId];
  if (!entry || typeof entry !== 'object') return false;
  return TERMINAL_BOT_AUTH_ERR_RE.test(String(entry.lastError || ''));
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

export function computeSlackScopeGap(
  grantedScopes = [],
  requiredScopes = SLACK_BOT_SCOPES
) {
  if (!Array.isArray(grantedScopes) || grantedScopes.length === 0) return null;
  const grantedSet = new Set(grantedScopes.map((s) => String(s || '').trim()).filter(Boolean));
  const missing = requiredScopes.filter((s) => !grantedSet.has(s));
  if (missing.length === 0) return null;
  const missingSet = new Set(missing);
  const uses = SLACK_SCOPE_USES.filter(([, scopes]) => scopes.some((s) => missingSet.has(s))).map(
    ([use]) => use
  );
  return { missing, uses };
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

// An absent legacy ID and a corrupt one must not be treated alike. Skip damaged
// records when listing teams, but fail closed for user input and Slack replies.
function storedTeamId(value) {
  if (value != null && typeof value !== 'string') return null;
  const id = String(value ?? '').trim().toUpperCase();
  return !id || /^[A-Z0-9_-]{1,100}$/.test(id) ? id : null;
}

export function slackTeamId(value) {
  const id = storedTeamId(value);
  if (id === null) throw new Error('无效的 Slack 工作区 ID');
  return id;
}

export function slackFactoryKeys(teamId) {
  const id = slackTeamId(teamId);
  const suffix = id ? ':' + id : '';
  return {
    secret: SLACK_APP_FACTORY_SECRET_KEY + suffix,
    lock: SLACK_APP_FACTORY_LOCK_KEY + suffix,
    error: SLACK_APP_FACTORY_ERROR_KV + suffix,
  };
}

function readFactories(db, secretsPath) {
  let all = loadChannelSecrets(secretsPath);
  const old = all[SLACK_APP_FACTORY_SECRET_KEY];
  if (storedTeamId(old?.teamId) && (old.configRefreshToken || old.configToken)) {
    const keys = slackFactoryKeys(old.teamId);
    const moved = moveChannelSecret(SLACK_APP_FACTORY_SECRET_KEY, keys.secret, old, secretsPath);
    if (moved && db?.getKv && db?.setKv) {
      const oldError = db.getKv(SLACK_APP_FACTORY_ERROR_KV, null);
      if (oldError && moved === 'moved') db.setKv(keys.error, oldError);
      if (oldError) db.setKv(SLACK_APP_FACTORY_ERROR_KV, null);
    }
    all = loadChannelSecrets(secretsPath);
  }
  const records = new Map();
  for (const [key, record] of Object.entries(all)) {
    if (key !== SLACK_APP_FACTORY_SECRET_KEY && !key.startsWith(SLACK_APP_FACTORY_SECRET_KEY + ':')) continue;
    if (!record?.configRefreshToken && !record?.configToken) continue;
    const team = storedTeamId(record.teamId);
    if (team !== null && key === slackFactoryKeys(team).secret) records.set(team, record);
  }
  return records;
}

export function listSlackFactoryRefreshTargets({ db, secretsPath = '', bufferMs = 0 } = {}) {
  const records = readFactories(db, secretsPath);
  const due = [];
  for (const [team, record] of records) {
    if (!team && records.size > 1) continue;
    if (!record.configRefreshToken) continue;
    if (record.configToken && (!record.expiresAt || Date.now() + bufferMs < record.expiresAt)) continue;
    const error = db?.getKv?.(slackFactoryKeys(team).error, null);
    if (!TERMINAL_REFRESH_ERRORS.has(error?.code)) due.push(team);
  }
  return due;
}

function resolveFactoryTeam(teamId, records) {
  if (teamId) return slackTeamId(teamId);
  const known = [...records.keys()].filter(Boolean);
  if (known.length > 1) throw new Error('已配置多个 Slack 工作区，请先选择工作区');
  return known[0] || '';
}

function assertTeam(expected, actual) {
  if (expected && slackTeamId(actual) !== slackTeamId(expected)) {
    const err = new Error('Slack 返回的工作区与目标工作区不符，请检查选择的工作区及令牌');
    err.code = 'SLACK_WORKSPACE_MISMATCH';
    throw err;
  }
}

function safeFactoryError(db, teamId) {
  const error = db?.getKv?.(slackFactoryKeys(teamId).error, null);
  if (!TERMINAL_REFRESH_ERRORS.has(error?.code)) return null;
  return {
    code: error.code,
    message: formatSlackRotateError(error.code),
    updatedAt: Number(error.updatedAt || 0),
  };
}

export function getSafeSlackAppFactorySummary({
  db = null, cfg = null, secretsPath = '', teamId = '', oauthRedirectUriOverride,
} = {}) {
  const records = readFactories(db, secretsPath);
  const names = new Map();
  for (const account of cfg?.channelAccounts || []) {
    if (account.provider !== 'slack' || !account.workspaceId) continue;
    const id = storedTeamId(account.workspaceId);
    if (!id) continue;
    if (!names.has(id) || account.workspaceName) names.set(id, account.workspaceName || '');
  }
  const oauthRedirectUri = resolveEffectiveOAuthRedirectUri({ cfg, overrideUri: oauthRedirectUriOverride });
  const summary = (id, secret = {}) => ({
    configured: Boolean(secret.configToken || secret.configRefreshToken),
    hasRefreshToken: Boolean(secret.configRefreshToken),
    refreshTokenMask: secret.configRefreshToken ? maskSecret(secret.configRefreshToken) : '',
    tokenMask: secret.configToken ? maskSecret(secret.configToken) : '',
    teamId: id,
    workspaceName: names.get(id) || '',
    userId: String(secret.userId || '').trim(),
    expiresAt: Number(secret.expiresAt || 0),
    oauthRedirectUri,
    authError: secret.configRefreshToken || secret.configToken ? safeFactoryError(db, id) : null,
    updatedAt: Number(secret.updatedAt || 0),
  });
  const ids = new Set([...names.keys(), ...records.keys()].filter(Boolean));
  const workspaces = [...ids].map(id => summary(id, records.get(id)));
  const explicit = slackTeamId(teamId);
  const selected = explicit
    ? workspaces.find(w => w.teamId === explicit) || summary(explicit)
    : workspaces.length === 1 ? workspaces[0]
    : summary('', workspaces.length ? undefined : records.get(''));
  return { ...selected, workspaces };
}

async function acquireFactoryLock(db, lockKey, sleepFn, lockTimeoutMs) {
  if (!db?.tryAcquireLock || !db?.releaseLock) return () => {};
  const owner = process.pid + '-' + crypto.randomUUID();
  const deadline = Date.now() + Math.max(100, Number(lockTimeoutMs) || 6000);
  while (!db.tryAcquireLock(lockKey, owner, 15_000)) {
    if (Date.now() >= deadline) {
      throw Object.assign(new Error('Slack 配置令牌正在刷新中，请稍后重试'), { code: 'LOCK_BUSY' });
    }
    await sleepFn(200);
  }
  return () => db.releaseLock(lockKey, owner);
}

export async function saveSlackAppFactory({
  db = null, cfg = null, teamId = '', configRefreshToken = '', configToken = '',
  oauthRedirectUri, clear = false, secretsPath = '', fetchFn = globalThis.fetch,
  sleepFn = defaultSleep, timeoutMs = 10_000, lockTimeoutMs = 6000,
} = {}) {
  const hasUriUpdate = oauthRedirectUri !== undefined;
  const uri = hasUriUpdate ? validateHttpsRedirectUri(oauthRedirectUri) : undefined;
  const cleanRefresh = String(configRefreshToken || '').trim();
  const cleanToken = String(configToken || '').trim();
  let target = slackTeamId(teamId);
  const records = readFactories(db, secretsPath);
  if (clear || cleanRefresh || cleanToken) {
    if (clear && !target) {
      const catalog = getSafeSlackAppFactorySummary({ db, cfg, secretsPath });
      if (catalog.workspaces.length > 1) throw new Error('请先选择要清除令牌的 Slack 工作区');
      target = catalog.teamId;
    }
    let keys = slackFactoryKeys(target);
    const unlock = await acquireFactoryLock(db, keys.lock, sleepFn, lockTimeoutMs);
    let unlockDiscovered;
    try {
      if (clear) {
        deleteChannelSecret(keys.secret, secretsPath);
      } else if (cleanRefresh) {
        const rotated = await rotateSlackConfigToken({ refreshToken: cleanRefresh, fetchFn, timeoutMs });
        assertTeam(target, rotated.teamId);
        const actual = slackTeamId(rotated.teamId);
        if (!actual) throw new Error('Slack 未返回工作区 ID，无法安全保存令牌');
        if (!target) {
          target = actual;
          keys = slackFactoryKeys(target);
          unlockDiscovered = await acquireFactoryLock(db, keys.lock, sleepFn, lockTimeoutMs);
        }
        setChannelSecret(keys.secret, { ...rotated, teamId: target }, secretsPath);
      } else {
        // Legacy access-only input has no verified workspace. Keep it unscoped.
        if (target || [...records.keys()].some(Boolean)) {
          throw new Error('请使用 Slack Refresh Token 验证工作区');
        }
        const existing = getChannelSecret(keys.secret, secretsPath) || {};
        setChannelSecret(keys.secret, { ...existing, configToken: cleanToken }, secretsPath);
      }
      db?.setKv?.(keys.error, null);
    } finally {
      unlockDiscovered?.();
      unlock();
    }
  } else if (!hasUriUpdate) {
    throw new Error('请填写 Slack App Configuration Refresh Token (xoxe-1-...)');
  }
  const summary = getSafeSlackAppFactorySummary({
    db, cfg, teamId: target, secretsPath, oauthRedirectUriOverride: uri,
  });
  return { cleared: clear, oauthRedirectUri: uri ?? summary.oauthRedirectUri, summary };
}

export async function ensureFreshSlackConfigToken({
  db = null,
  teamId = '',
  force = false,
  bufferMs = 15 * 60 * 1000,
  secretsPath = '',
  fetchFn = globalThis.fetch,
  sleepFn = defaultSleep,
  timeoutMs = 10_000,
  lockTimeoutMs = 6000,
} = {}) {
  const records = readFactories(db, secretsPath);
  const target = resolveFactoryTeam(teamId, records);
  const keys = slackFactoryKeys(target);
  const current = records.get(target);
  if (!current || (!current.configToken && !current.configRefreshToken)) {
    throw new Error('尚未配置 Slack App Configuration Refresh Token，请先完成配置令牌验证');
  }

  const expiresAt = Number(current.expiresAt || 0);
  if (!force && current.configToken && (!expiresAt || Date.now() + bufferMs < expiresAt)) {
    return current;
  }

  if (!current.configRefreshToken) {
    if (current.configToken && !force) return current;
    const err = new Error('配置令牌已过期且缺少 Refresh Token，请重新输入 xoxe-1-... 令牌');
    err.slackError = 'token_expired';
    throw err;
  }

  const hasLock = Boolean(
    db && typeof db.tryAcquireLock === 'function' && typeof db.releaseLock === 'function'
  );
  const ownerId = `${process.pid}-${crypto.randomUUID()}`;
  let acquired = !hasLock;

  if (hasLock) {
    acquired = db.tryAcquireLock(keys.lock, ownerId, 15_000);
    if (!acquired) {
      const deadline = Date.now() + Math.max(50, Number(lockTimeoutMs) || 6000);
      while (Date.now() < deadline) {
        await sleepFn(200);
        const reloaded = getChannelSecret(keys.secret, secretsPath);
        if (
          reloaded &&
          reloaded.configRefreshToken &&
          reloaded.configRefreshToken !== current.configRefreshToken
        ) {
          return reloaded;
        }
        if (db.tryAcquireLock(keys.lock, ownerId, 15_000)) {
          acquired = true;
          break;
        }
      }
      if (!acquired) {
        const latestFallback = getChannelSecret(keys.secret, secretsPath);
        const fallbackExpiresAt = Number(latestFallback?.expiresAt || 0);
        if (
          !force &&
          latestFallback?.configToken &&
          (!fallbackExpiresAt || Date.now() + bufferMs < fallbackExpiresAt)
        ) {
          return latestFallback;
        }
        const busyErr = new Error('Slack 配置令牌正在刷新中，请稍后重试');
        busyErr.code = 'LOCK_BUSY';
        throw busyErr;
      }
    }
  }

  try {
    const latest = getChannelSecret(keys.secret, secretsPath);
    if (!latest || !latest.configRefreshToken) {
      throw new Error('Slack Refresh Token 已不存在，请重新配置');
    }

    const latestExpiresAt = Number(latest.expiresAt || 0);
    if (
      latest.configRefreshToken !== current.configRefreshToken ||
      (!force && latest.configToken && (!latestExpiresAt || Date.now() + bufferMs < latestExpiresAt))
    ) {
      return latest;
    }

    const rotated = await rotateSlackConfigToken({
      refreshToken: latest.configRefreshToken,
      fetchFn,
      timeoutMs,
    });
    assertTeam(target, rotated.teamId);
    if (getChannelSecret(keys.secret, secretsPath)?.configRefreshToken !== latest.configRefreshToken) {
      throw new Error('配置令牌已被更换或清除，请重试');
    }
    setChannelSecret(keys.secret, rotated, secretsPath);
    if (db && typeof db.setKv === 'function') {
      db.setKv(keys.error, null);
    }
    if (!target && rotated.teamId) readFactories(db, secretsPath);
    return rotated;
  } catch (err) {
    const code = err?.slackError || '';
    if (TERMINAL_REFRESH_ERRORS.has(code) && db && typeof db.setKv === 'function') {
      let shouldWriteErrorKv = true;
      try {
        const latestAfterErr = getChannelSecret(keys.secret, secretsPath);
        if (
          !latestAfterErr?.configRefreshToken ||
          latestAfterErr.configRefreshToken !== current.configRefreshToken
        ) {
          shouldWriteErrorKv = false;
        }
      } catch {
        // ignore read error
      }
      if (shouldWriteErrorKv) {
        db.setKv(keys.error, {
          code,
          message: 'Slack 配置 Refresh Token 已失效或被撤销，请重新生成并保存',
          updatedAt: Date.now(),
        });
      }
    }
    throw err;
  } finally {
    if (hasLock && acquired) {
      try {
        db.releaseLock(keys.lock, ownerId);
      } catch {
        // ignore unlock error
      }
    }
  }
}

async function slackConfigTokenCall({
  db = null,
  teamId = '',
  method,
  body = {},
  secretsPath = '',
  fetchFn = globalThis.fetch,
  sleepFn = defaultSleep,
  timeoutMs = 10_000,
} = {}) {
  const runOnce = async (secret) => {
    const token = String(secret?.configToken || '').trim();
    if (!token) {
      throw new Error('缺少有效的 Slack App Configuration Token');
    }
    const maxRetries = 2;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const res = await fetchFn(`${SLACK_API_BASE}/${method}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify(body),
        signal: timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined,
      });
      if (res.status === 429 && attempt < maxRetries) {
        const retryHeader = Number(res.headers?.get?.('retry-after') || 0);
        const waitMs =
          Number.isFinite(retryHeader) && retryHeader > 0
            ? Math.max(200, Math.min(15_000, retryHeader * 1000))
            : 500 * Math.pow(2, attempt);
        await sleepFn(waitMs);
        continue;
      }
      if (!res.ok) {
        const err = new Error(`Slack HTTP ${res.status} on ${method}`);
        err.status = res.status;
        if (res.status === 429) err.slackError = 'ratelimited';
        throw err;
      }
      const data = await res.json();
      if (data?.ok) return data;
      const code = String(data?.error || 'unknown_error');
      if (code === 'ratelimited' && attempt < maxRetries) {
        const retryHeader = Number(res.headers?.get?.('retry-after') || 0);
        const waitMs =
          Number.isFinite(retryHeader) && retryHeader > 0
            ? Math.max(200, Math.min(15_000, retryHeader * 1000))
            : 500 * Math.pow(2, attempt);
        await sleepFn(waitMs);
        continue;
      }
      const details = Array.isArray(data?.errors)
        ? data.errors
            .map((e) => e?.message || JSON.stringify(e))
            .filter(Boolean)
            .join('; ')
        : '';
      const err = new Error(`Slack ${method} 失败: ${code}${details ? ` (${details})` : ''}`);
      err.slackError = code;
      throw err;
    }
  };

  const factorySecret = await ensureFreshSlackConfigToken({
    db, teamId,
    secretsPath,
    fetchFn,
    sleepFn,
    timeoutMs,
  });
  try {
    return await runOnce(factorySecret);
  } catch (err) {
    if (!isDeadConfigTokenError(err) || !factorySecret?.configRefreshToken) {
      throw err;
    }
    const forced = await ensureFreshSlackConfigToken({
      db, teamId: factorySecret.teamId || teamId,
      force: true,
      secretsPath,
      fetchFn,
      sleepFn,
      timeoutMs,
    });
    return runOnce(forced);
  }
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

export async function addMissingSlackBotScopes({
  db = null,
  appId,
  teamId = '',
  targetScopes = SLACK_BOT_SCOPES,
  redirectUri = '',
  secretsPath = '',
  fetchFn = globalThis.fetch,
  sleepFn = defaultSleep,
  timeoutMs = 10_000,
} = {}) {
  const cleanAppId = String(appId || '').trim();
  if (!cleanAppId) {
    throw new Error('缺少 Slack App ID，无法自动升级应用权限');
  }
  const validatedRedirect = redirectUri ? validateHttpsRedirectUri(redirectUri) : '';
  const cleanRedirect = validatedRedirect === 'manual' ? '' : validatedRedirect;
  const targetTeam = resolveFactoryTeam(teamId, readFactories(db, secretsPath));
  const exported = await slackConfigTokenCall({
    db,
    teamId: targetTeam,
    method: 'apps.manifest.export',
    body: { app_id: cleanAppId },
    secretsPath,
    fetchFn,
    sleepFn,
    timeoutMs,
  });
  const manifest = exported?.manifest;
  const have = manifest?.oauth_config?.scopes?.bot;
  if (!Array.isArray(have)) {
    throw new Error('Slack 应用 Manifest 未包含 Bot scopes 列表');
  }
  const missing = targetScopes.filter((s) => !have.includes(s));
  const existingUrls = Array.isArray(manifest.oauth_config.redirect_urls)
    ? manifest.oauth_config.redirect_urls
    : [];
  const needsRedirect = Boolean(cleanRedirect) && !existingUrls.includes(cleanRedirect);
  if (missing.length === 0 && !needsRedirect) {
    return { updated: false, addedScopes: [], manifest };
  }
  if (missing.length > 0) {
    manifest.oauth_config.scopes.bot = [...have, ...missing];
  }
  const finalScopes = manifest.oauth_config.scopes.bot;
  if (finalScopes.includes('assistant:write')) {
    const existingFeatures =
      manifest.features && typeof manifest.features === 'object' ? { ...manifest.features } : {};
    // Slack Manifest strictly forbids setting both agent_view and assistant_view
    if (!existingFeatures.assistant_view && !existingFeatures.agent_view) {
      existingFeatures.agent_view = {
        agent_description:
          String(manifest?.display_information?.description || '').trim() ||
          'GitHub Task Dispatch Control channel bridge',
      };
    }
    manifest.features = existingFeatures;
  }
  if (needsRedirect) {
    manifest.oauth_config.redirect_urls = [...existingUrls, cleanRedirect];
  }
  await slackConfigTokenCall({
    db,
    teamId: targetTeam,
    method: 'apps.manifest.update',
    body: { app_id: cleanAppId, manifest: JSON.stringify(manifest) },
    secretsPath,
    fetchFn,
    sleepFn,
    timeoutMs,
  });
  return { updated: true, addedScopes: missing, manifest };
}

export async function exchangeSlackOAuthCode({
  clientId,
  clientSecret,
  code,
  redirectUri,
  fetchFn = globalThis.fetch,
  timeoutMs = 10_000,
} = {}) {
  const cleanClientId = String(clientId || '').trim();
  const cleanSecret = String(clientSecret || '').trim();
  const cleanCode = String(code || '').trim();
  const cleanRedirect = String(redirectUri || '').trim();
  if (!cleanClientId || !cleanSecret || !cleanCode || !cleanRedirect) {
    throw new Error('Slack oauth.v2.access 缺少必要参数');
  }
  if (typeof fetchFn !== 'function') {
    throw new Error('Runtime fetch is unavailable for Slack oauth.v2.access');
  }

  const body = new URLSearchParams({
    client_id: cleanClientId,
    client_secret: cleanSecret,
    code: cleanCode,
    redirect_uri: cleanRedirect,
  }).toString();

  const res = await fetchFn(`${SLACK_API_BASE}/oauth.v2.access`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
    },
    body,
    signal: timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined,
  });

  if (!res.ok) {
    throw new Error(`Slack HTTP ${res.status} on oauth.v2.access`);
  }

  const data = await res.json();
  if (!data?.ok || !data?.access_token) {
    const codeStr = String(data?.error || 'unknown_error');
    const err = new Error(`Slack OAuth 换取 Bot Token 失败: ${codeStr}`);
    err.slackError = codeStr;
    throw err;
  }

  return {
    accessToken: String(data.access_token || '').trim(),
    botUserId: String(data.bot_user_id || '').trim(),
    installerUserId: String(data.authed_user?.id || '').trim(),
    appId: String(data.app_id || '').trim(),
    teamId: String(data.team?.id || '').trim(),
    teamName: String(data.team?.name || '').trim(),
    scope: String(data.scope || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  };
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderCallbackHtml({ ok, title, detail }) {
  const accent = ok ? '#16a34a' : '#dc2626';
  const badge = ok ? '✓' : '!';
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)} - GitHub Task Dispatch</title>
  <style>
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      background: #f6f7f9;
      color: #181a1f;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .card {
      max-width: 420px;
      margin: 20px;
      padding: 28px 26px;
      border-radius: 14px;
      background: #ffffff;
      border: 1px solid #e2e5ec;
      box-shadow: 0 10px 30px rgba(15, 23, 42, 0.08);
      text-align: center;
    }
    .icon {
      width: 48px;
      height: 48px;
      margin: 0 auto 14px;
      border-radius: 50%;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 22px;
      font-weight: 700;
      color: #ffffff;
      background: ${accent};
    }
    h1 {
      margin: 0 0 8px;
      font-size: 18px;
      font-weight: 700;
    }
    p {
      margin: 0;
      font-size: 13.5px;
      line-height: 1.55;
      color: #525866;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">${badge}</div>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(detail)}</p>
  </div>
</body>
</html>`;
}

function timingSafeEqualStr(a, b) {
  const aBuf = Buffer.from(String(a || ''), 'utf8');
  const bBuf = Buffer.from(String(b || ''), 'utf8');
  if (aBuf.length === 0 || aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

function listenHttpServer(srv, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      srv.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      srv.removeListener('error', onError);
      resolve(srv);
    };
    srv.once('error', onError);
    srv.once('listening', onListening);
    srv.listen(port, host);
  });
}

export function buildSlackOAuthAuthorizeUrl({
  teamId = '',
  clientId,
  redirectUri,
  state,
  botScopes = SLACK_BOT_SCOPES,
} = {}) {
  const url = new URL('https://slack.com/oauth/v2/authorize');
  url.searchParams.set('client_id', String(clientId || '').trim());
  url.searchParams.set('scope', (Array.isArray(botScopes) ? botScopes : SLACK_BOT_SCOPES).join(','));
  url.searchParams.set('redirect_uri', String(redirectUri || '').trim());
  url.searchParams.set('state', String(state || '').trim());
  if (teamId) url.searchParams.set('team', slackTeamId(teamId));
  return url.toString();
}

export function createSlackOAuthSessionManager({ onAuthorized } = {}) {
  let session = {
    status: 'idle',
    subscriptionId: '',
    appId: '',
    botName: '',
    label: '',
    socketMode: false,
    existingAccountRecordId: '',
    authorizeUrl: '',
    redirectUri: '',
    localCallbackUrl: '',
    port: 0,
    error: '',
    accountRecordId: '',
    accountName: '',
    workspaceName: '',
    installerUserId: '',
    expiresAt: 0,
    updatedAt: 0,
  };
  let expectedState = '';
  let activeServers = [];
  let expireTimer = null;
  let sessionGen = 0;

  function clearExpireTimer() {
    if (expireTimer) {
      clearTimeout(expireTimer);
      expireTimer = null;
    }
  }

  function closeServers(
    targetServers = activeServers,
    expectedGen = sessionGen,
    { force = false } = {}
  ) {
    if (expectedGen === undefined || expectedGen === sessionGen) {
      clearExpireTimer();
      activeServers = [];
    }
    const list = Array.isArray(targetServers) ? [...targetServers] : [];
    for (const srv of list) {
      try {
        if (force) {
          srv.closeAllConnections?.();
        } else {
          srv.closeIdleConnections?.();
        }
        srv.close();
      } catch {
        // ignore close error
      }
    }
  }

  function getStatus() {
    return { ...session };
  }

  function cancel() {
    sessionGen += 1;
    expectedState = '';
    closeServers(activeServers, sessionGen);
    if (session.status === 'waiting' || session.status === 'exchanging') {
      session = {
        ...session,
        status: 'cancelled',
        error: '',
        updatedAt: Date.now(),
      };
    }
    return getStatus();
  }

  function close() {
    sessionGen += 1;
    expectedState = '';
    closeServers(activeServers, sessionGen, { force: true });
  }

  async function start({
    teamId = '',
    clientId,
    clientSecret,
    appId = '',
    botName = 'Control',
    label = '',
    socketMode = false,
    subscriptionId = '',
    existingAccountRecordId = '',
    redirectUri,
    preferredPort = 0,
    timeoutMs = 5 * 60 * 1000,
    fetchFn = globalThis.fetch,
  } = {}) {
    const cleanClientId = String(clientId || '').trim();
    const cleanClientSecret = String(clientSecret || '').trim();
    const validatedRedirect = validateHttpsRedirectUri(redirectUri);
    const cleanRedirect = validatedRedirect === 'manual' ? '' : validatedRedirect;
    const cleanExistingId = String(existingAccountRecordId || '').trim();
    const cleanSubId = String(subscriptionId || '').trim();
    if (!cleanClientId || !cleanClientSecret || !cleanRedirect) {
      throw new Error('启动本地 OAuth 授权服务缺少 clientId / clientSecret / redirectUri');
    }

    closeServers(activeServers, sessionGen);
    const gen = ++sessionGen;
    const sessionServers = [];
    let completed = false;

    const requestHandler = async (req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        if (reqUrl.pathname !== '/oauth/callback') {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not Found');
          return;
        }

        const incomingState = reqUrl.searchParams.get('state') || '';
        if (gen !== sessionGen || !timingSafeEqualStr(incomingState, expectedState)) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderCallbackHtml({
              ok: false,
              title: '安全校验失败',
              detail: 'OAuth state 不匹配或会话已过期，请返回 Antigravity 重新发起授权。',
            })
          );
          return;
        }

        const oauthErr = reqUrl.searchParams.get('error');
        if (oauthErr) {
          if (!completed && gen === sessionGen) {
            completed = true;
            session = {
              ...session,
              status: 'failed',
              error: `Slack 授权失败: ${oauthErr}`,
              updatedAt: Date.now(),
            };
          }
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderCallbackHtml({
              ok: false,
              title: 'Slack 授权未完成',
              detail: `Slack 返回错误: ${oauthErr}。请返回 Antigravity 重试。`,
            })
          );
          res.once('finish', () => closeServers(sessionServers, gen));
          return;
        }

        const code = reqUrl.searchParams.get('code') || '';
        if (!code) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderCallbackHtml({
              ok: false,
              title: '缺少授权码',
              detail: '回调请求未携带有效 code 参数，请返回 Antigravity 重试。',
            })
          );
          return;
        }

        if (completed) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderCallbackHtml({
              ok: true,
              title: '授权已处理',
              detail: '请关闭此页面并返回 Antigravity 侧栏继续配置频道。',
            })
          );
          return;
        }
        completed = true;

        if (gen === sessionGen) {
          session = {
            ...session,
            status: 'exchanging',
            error: '',
            updatedAt: Date.now(),
          };
        }

        try {
          const tokenData = await exchangeSlackOAuthCode({
            clientId: cleanClientId,
            clientSecret: cleanClientSecret,
            code,
            redirectUri: cleanRedirect,
            fetchFn,
          });
          if (gen !== sessionGen) {
            res.writeHead(409, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(
              renderCallbackHtml({
                ok: false,
                title: '授权流程已取消',
                detail: '当前授权会话已被替换或取消，请返回 Antigravity 确认。',
              })
            );
            return;
          }

          assertTeam(teamId, tokenData.teamId);
          if (appId && tokenData.appId && tokenData.appId !== appId) {
            throw new Error('授权返回的 Slack App 与目标应用不符');
          }
          const saved = onAuthorized
            ? await onAuthorized({
                ...tokenData,
                appId: tokenData.appId || String(appId || '').trim(),
                clientId: cleanClientId,
                clientSecret: cleanClientSecret,
                botName,
                label,
                socketMode: Boolean(socketMode),
                subscriptionId: cleanSubId,
                existingAccountRecordId: cleanExistingId,
              })
            : {
                accountRecordId: '',
                accountName: botName,
                workspaceName: tokenData.teamName,
                appId: tokenData.appId || appId,
              };

          if (gen !== sessionGen) {
            res.writeHead(409, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(
              renderCallbackHtml({
                ok: false,
                title: '授权流程已取消',
                detail: '当前授权会话已被替换或取消，请返回 Antigravity 确认。',
              })
            );
            return;
          }

          session = {
            ...session,
            status: 'succeeded',
            error: '',
            appId: saved?.appId || tokenData.appId || String(appId || '').trim(),
            accountRecordId: String(saved?.accountRecordId || ''),
            accountName: String(saved?.accountName || botName || ''),
            workspaceName: String(saved?.workspaceName || tokenData.teamName || ''),
            installerUserId: String(saved?.installerUserId || tokenData.installerUserId || ''),
            updatedAt: Date.now(),
          };

          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderCallbackHtml({
              ok: true,
              title: 'Slack Bot 授权成功',
              detail: '已自动保存 Bot 凭证并绑定到 Control，请关闭本页面并返回 Antigravity 选择目标频道。',
            })
          );
        } catch (err) {
          if (gen === sessionGen) {
            session = {
              ...session,
              status: 'failed',
              error: err?.message || String(err),
              updatedAt: Date.now(),
            };
          }
          res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderCallbackHtml({
              ok: false,
              title: '换取 Bot Token 失败',
              detail: err?.message || '请返回 Antigravity 重新发起授权。',
            })
          );
        } finally {
          res.once('finish', () => closeServers(sessionServers, gen));
          const fallbackClose = setTimeout(() => closeServers(sessionServers, gen), 150);
          fallbackClose.unref?.();
        }
      } catch {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Internal Error');
        }
        closeServers(sessionServers, gen);
      }
    };

    const desiredPort = Number.isFinite(Number(preferredPort)) ? Number(preferredPort) : 0;
    const primaryServer = http.createServer(requestHandler);
    try {
      await listenHttpServer(primaryServer, desiredPort, '127.0.0.1');
    } catch (err) {
      try {
        primaryServer.close();
      } catch {
        // ignore
      }
      throw new Error(`启动本地 OAuth 回调服务失败: ${err?.message || err}`);
    }

    if (gen !== sessionGen) {
      primaryServer.close();
      throw new Error('本次 OAuth 授权已取消');
    }

    sessionServers.push(primaryServer);
    activeServers.push(primaryServer);
    const actualPort = primaryServer.address()?.port || desiredPort;
    const localCallbackUrl = `http://127.0.0.1:${actualPort}/oauth/callback`;
    expectedState = `${crypto.randomBytes(24).toString('hex')}.${actualPort}`;

    if (actualPort > 0) {
      const ipv6Server = http.createServer(requestHandler);
      try {
        await listenHttpServer(ipv6Server, actualPort, '::1');
        if (gen !== sessionGen) {
          ipv6Server.close();
        } else {
          sessionServers.push(ipv6Server);
          activeServers.push(ipv6Server);
        }
      } catch {
        try {
          ipv6Server.close();
        } catch {
          // ignore IPv6 fallback error
        }
      }
    }

    const authorizeUrl = buildSlackOAuthAuthorizeUrl({
      teamId,
      clientId: cleanClientId,
      redirectUri: cleanRedirect,
      state: expectedState,
    });

    const now = Date.now();
    session = {
      status: 'waiting',
      subscriptionId: cleanSubId,
      appId: String(appId || '').trim(),
      botName: String(botName || 'Control').trim(),
      label: String(label || '').trim(),
      socketMode: Boolean(socketMode),
      existingAccountRecordId: cleanExistingId,
      authorizeUrl,
      redirectUri: cleanRedirect,
      localCallbackUrl,
      port: actualPort,
      error: '',
      accountRecordId: cleanExistingId,
      accountName: '',
      workspaceName: '',
      expiresAt: now + timeoutMs,
      updatedAt: now,
    };

    expireTimer = setTimeout(() => {
      if (gen === sessionGen && session.status === 'waiting') {
        session = {
          ...session,
          status: 'expired',
          error: 'Slack OAuth 授权超时（5 分钟内未完成），请重新发起授权',
          updatedAt: Date.now(),
        };
        closeServers(sessionServers, gen);
      }
    }, timeoutMs);
    expireTimer.unref?.();

    return getStatus();
  }

  return {
    start,
    getStatus,
    cancel,
    close,
  };
}
