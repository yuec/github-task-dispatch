import { registerChannelAccountActions } from './channel-accounts.mjs';
import { registerChannelMessageActions } from './channel-messages.mjs';
import { registerChannelSlackActions } from './channel-slack.mjs';

export function registerChannelActions(registerUiAction, ctx) {
  registerChannelAccountActions(registerUiAction, ctx);
  registerChannelSlackActions(registerUiAction, ctx);
  registerChannelMessageActions(registerUiAction, ctx);
}
