export {
  CHANNEL_SCOPED_SLACK_ERROR_CODES,
  SLACK_APP_FACTORY_ERROR_KV,
  SLACK_APP_FACTORY_LOCK_KEY,
  SLACK_APP_FACTORY_SECRET_KEY,
  SLACK_PENDING_APP_PREFIX,
  SLACK_PENDING_BY_NAME_PREFIX,
  SLACK_USER_AUTH_PREFIX,
  TERMINAL_REFRESH_ERRORS,
  assertTeam,
  isChannelScopedSlackError,
  isRateLimitSlackError,
  isSlackAccountUnhealthy,
  isTerminalSlackRefreshError,
  slackFactoryKeys,
  slackTeamId,
  slackUserSecretKey,
} from './slack-factory/errors.mjs';

export {
  DEFAULT_SLACK_OAUTH_REDIRECT_URI,
  buildSlackOAuthAuthorizeUrl,
  createSlackOAuthSessionManager,
  exchangeSlackOAuthCode,
  getSafeSlackUserAuthSummary,
  resolveEffectiveOAuthRedirectUri,
  validateHttpsRedirectUri,
} from './slack-factory/oauth.mjs';

export {
  ensureFreshSlackConfigToken,
  getSafeSlackAppFactorySummary,
  listSlackFactoryRefreshTargets,
  rotateSlackConfigToken,
  saveSlackAppFactory,
} from './slack-factory/config-token.mjs';

export {
  createSlackBotApp,
  discoverSlackBotAppId,
  discoverSlackBotAppIdResult,
  findDuplicateSlackAccount,
  validateSlackBotName,
} from './slack-factory/manifest.mjs';

export {
  SLACK_SCOPE_USES,
  addMissingSlackBotScopes,
  computeSlackScopeGap,
} from './slack-factory/scopes.mjs';
