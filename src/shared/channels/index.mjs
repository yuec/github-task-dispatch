import { slackAdapter } from './adapters/slack-adapter.mjs';
import { registerChannelProvider } from './registry.mjs';

// Register built-in channel adapters. Additional adapters register cleanly here.
registerChannelProvider(slackAdapter);

export {
  ChannelProviderRegistry,
  getChannelProvider,
  getDefaultRegistry,
  listChannelProviders,
  registerChannelProvider,
} from './registry.mjs';

export {
  deleteChannelSecret,
  getChannelSecret,
  getChannelSecretsPath,
  loadChannelSecrets,
  maskSecret,
  setChannelSecret,
} from './secret-store.mjs';

export {
  DEFAULT_CACHE_MAX_AGE_MS,
  DEFAULT_CACHE_MAX_BYTES,
  buildAttachmentCachePath,
  cleanupAttachmentCache,
  findCachedAttachment,
  getAttachmentCacheDir,
  readCachedAttachment,
  writeCachedAttachment,
} from './attachment-cache.mjs';

export {
  CHANNEL_INBOX_RETRY_DELAYS_MS,
  DECISION_OPTIONS_MATRIX,
  DEFAULT_INBOX_MAX_RETRIES,
  ESCALATION_STAGES,
  INLINE_IMAGE_MAX_BYTES,
  MAX_QUICK_REPLIES,
  MAX_QUICK_REPLY_LENGTH,
  MAX_SLACK_INITIAL_COMMENT_LENGTH,
  PLACEHOLDER_OPTION_RE,
  UNKNOWN_BLOCK_NOTICE,
  appendNumberedOptionsToText,
  assertDecisionOptions,
  buildCoalescedControlChannelPrompt,
  buildControlChannelPrompt,
  createChannelDispatchCoordinator,
  dispatchInboundChannelMessage,
  drainChannelInbox,
  evaluateInboundChannelMessage,
  formatControlEscalationMessage,
  getDefaultDecisionOptions,
  isPlaceholderOption,
  isSharedTaskThread,
  listTasksAnchoredToThread,
  normalizeQuickReplies,
  pollControlChannels,
  pushControlEscalationsForRepo,
  readControlChannelAttachment,
  readControlChannelHistory,
  relayAssistantChannelReply,
  resolveDecisionSplitLabel,
  resolveTaskThreadAnchor,
  sendControlChannelMessage,
  sendControlDecisionNotification,
} from './channel-engine.mjs';

export {
  isControlChannelPrompt,
  parseControlChannelRef,
  readAgentRules,
} from './control-contract.mjs';

export {
  ChannelSocketManager,
  SOCKET_IGNORED_SUBTYPES,
  SOCKET_RETRY_DELAYS_MS,
  SlackSocketClient,
} from './slack-socket.mjs';

export {
  AVATAR_ALLOWED_MIME,
  AVATAR_CACHE_MAX_ENTRIES,
  AVATAR_MAX_BYTES,
  fetchSlackAvatarDataUrl,
  getAvatarCacheDir,
  isAllowedSlackAvatarUrl,
  readCachedAvatarDataUrl,
} from './avatar-cache.mjs';

export {
  createChannelDbFacade,
  isSharedChannelLevelError,
  listPanelChannelMessages,
  projectScopedSlackUserAuth,
} from './panel-messages.mjs';

export {
  evaluateControlReplyWindowGate,
  matchesBossTodoThread,
  normalizeGateHostId,
  resolveEffectiveChannelThreadTarget,
  resolveReplyAuthTargetFromDb,
  resolveReplyAuthTargetFromScope,
  resolveScopedControlSubscription,
} from './control-reply-gate.mjs';

export {
  SLACK_BOT_SCOPES,
  SLACK_SOCKET_BOT_EVENTS,
  SLACK_APP_LEVEL_SCOPES,
  SLACK_USER_SCOPES,
  buildSlackAppCreateUrl,
  buildSlackAppManifest,
  cleanSlackMessageText,
  compareSlackTs,
  decodeSlackEntities,
  extractSlackMentionUserIds,
  fetchSlackBotAvatarUrl,
  formatSlackOutgoingMentions,
  getSlackMessagePermalink,
  normalizeSlackControlChannelName,
  normalizeSlackMsg,
  normalizeSlackUser,
  resolveSlackSenderNames,
  resolveSlackUserDirectory,
  slackAdapter,
  slackApiCall,
  syncSlackWorkspaceUsers,
  verifySlackUserCredentials,
} from './adapters/slack-adapter.mjs';

export {
  MAX_OUTGOING_BYTES,
  MAX_OUTGOING_FILES,
  MAX_PANEL_BYTES,
  cleanOutgoingFileName,
  decodePanelFiles,
  lacksFileWriteScope,
  readOutgoingFiles,
} from './outgoing-files.mjs';

export {
  CHANNEL_SCOPED_SLACK_ERROR_CODES,
  DEFAULT_SLACK_OAUTH_REDIRECT_URI,
  SLACK_APP_FACTORY_ERROR_KV,
  SLACK_APP_FACTORY_LOCK_KEY,
  SLACK_APP_FACTORY_SECRET_KEY,
  SLACK_PENDING_APP_PREFIX,
  SLACK_PENDING_BY_NAME_PREFIX,
  SLACK_SCOPE_USES,
  SLACK_USER_AUTH_PREFIX,
  TERMINAL_REFRESH_ERRORS,
  addMissingSlackBotScopes,
  assertTeam,
  buildSlackOAuthAuthorizeUrl,
  computeSlackScopeGap,
  createSlackBotApp,
  createSlackOAuthSessionManager,
  discoverSlackBotAppId,
  discoverSlackBotAppIdResult,
  ensureFreshSlackConfigToken,
  exchangeSlackOAuthCode,
  findDuplicateSlackAccount,
  getSafeSlackAppFactorySummary,
  getSafeSlackUserAuthSummary,
  listSlackFactoryRefreshTargets,
  slackFactoryKeys,
  slackTeamId,
  slackUserSecretKey,
  isChannelScopedSlackError,
  isRateLimitSlackError,
  isSlackAccountUnhealthy,
  isTerminalSlackRefreshError,
  resolveEffectiveOAuthRedirectUri,
  rotateSlackConfigToken,
  saveSlackAppFactory,
  validateHttpsRedirectUri,
  validateSlackBotName,
} from './slack-app-factory.mjs';
