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
  DEFAULT_INBOX_MAX_RETRIES,
  INLINE_IMAGE_MAX_BYTES,
  buildCoalescedControlChannelPrompt,
  buildControlChannelPrompt,
  dispatchInboundChannelMessage,
  drainChannelInbox,
  evaluateInboundChannelMessage,
  pollControlChannels,
  readControlChannelAttachment,
  readControlChannelHistory,
  sendControlChannelMessage,
} from './channel-engine.mjs';

export {
  ChannelSocketManager,
  SOCKET_IGNORED_SUBTYPES,
  SOCKET_RETRY_DELAYS_MS,
  SlackSocketClient,
} from './slack-socket.mjs';

export {
  SLACK_APP_LEVEL_SCOPES,
  SLACK_BOT_SCOPES,
  SLACK_SOCKET_BOT_EVENTS,
  buildSlackAppCreateUrl,
  buildSlackAppManifest,
  compareSlackTs,
  normalizeSlackMsg,
  resolveSlackSenderNames,
  slackAdapter,
  slackApiCall,
} from './adapters/slack-adapter.mjs';
