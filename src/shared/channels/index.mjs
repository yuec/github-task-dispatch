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
  buildControlChannelPrompt,
  evaluateInboundChannelMessage,
  pollControlChannels,
  readControlChannelHistory,
  sendControlChannelMessage,
} from './channel-engine.mjs';

export { slackAdapter } from './adapters/slack-adapter.mjs';
