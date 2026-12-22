export const SLACK_API_BASE = 'https://slack.com/api';

export const SLACK_APP_FACTORY_SECRET_KEY = 'provider_factory:slack';
export const SLACK_APP_FACTORY_LOCK_KEY = 'slack_app_factory_refresh_lock';
export const SLACK_APP_FACTORY_ERROR_KV = 'slack_app_factory_error';
export const SLACK_PENDING_APP_PREFIX = 'pending_slack_app:';
export const SLACK_PENDING_BY_NAME_PREFIX = 'pending_slack_app_name:';
export const SLACK_USER_AUTH_PREFIX = 'slack_user:';

export const TERMINAL_REFRESH_ERRORS = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_revoked',
  'account_inactive',
  'invalid_auth',
]);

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

const TERMINAL_BOT_AUTH_ERR_RE = /account_inactive|token_revoked|invalid_auth/i;
const ACCOUNT_FATAL_OR_SCOPE_ERR_RE =
  /account_inactive|token_revoked|invalid_auth|not_authed|missing_scope/i;
const CHANNEL_SCOPED_ERR_MSG_RE =
  /\b(channel_not_found|not_in_channel|is_archived|cant_invite|cant_invite_self|channel_not_in_workspace|restricted_action|missing_channel|thread_not_found)\b|未找到目标 Slack 频道|尚未加入目标频道|目标 Slack 频道已归档/i;
const RATE_LIMIT_ERR_MSG_RE = /\bratelimited\b|HTTP 429|rate limit/i;

export function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isDeadConfigTokenError(err) {
  return err?.slackError === 'token_expired' || TERMINAL_REFRESH_ERRORS.has(err?.slackError);
}

export function isTerminalSlackRefreshError(err) {
  const code = String(err?.slackError || '').trim();
  return Boolean(code && (TERMINAL_REFRESH_ERRORS.has(code) || code === 'not_authed'));
}

export function formatSlackRotateError(code) {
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

// Distinguish an absent workspace ID ('') from a malformed one (null) so callers
// fail closed on corrupt metadata or invalid input while still allowing unscoped lookups.
export function storedTeamId(value) {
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

export function slackUserSecretKey(teamId = '') {
  const id = slackTeamId(teamId);
  if (!id) throw new Error('无效的 Slack 工作区 ID');
  return `${SLACK_USER_AUTH_PREFIX}${id}`;
}

export function assertTeam(expected, actual) {
  if (expected && slackTeamId(actual) !== slackTeamId(expected)) {
    const err = new Error('Slack 返回的工作区与目标工作区不符，请检查选择的工作区及令牌');
    err.code = 'SLACK_WORKSPACE_MISMATCH';
    throw err;
  }
}
