import { downloadSlackAttachment } from './slack/attachments.mjs';
import {
  ensureSlackPrivateChannel,
  fetchSlackMessages,
  fetchSlackThread,
  joinSlackConversation,
  listSlackConversations,
  verifySlackCredentials,
  verifySlackUserCredentials,
} from './slack/conversations.mjs';
import {
  SLACK_APP_LEVEL_SCOPES,
  SLACK_BOT_SCOPES,
  SLACK_SOCKET_BOT_EVENTS,
  SLACK_USER_SCOPES,
  buildSlackAppCreateUrl,
  normalizeSlackControlChannelName,
} from './slack/manifest.mjs';
import {
  addSlackReaction,
  getSlackMessagePermalink,
  openSlackSocketConnection,
  removeSlackReaction,
  sendSlackMessage,
  setSlackAssistantStatus,
  updateSlackMessage,
} from './slack/messaging.mjs';

export {
  SLACK_APP_LEVEL_SCOPES,
  SLACK_BOT_SCOPES,
  SLACK_SOCKET_BOT_EVENTS,
  SLACK_USER_SCOPES,
  buildSlackAppCreateUrl,
  buildSlackAppManifest,
  normalizeSlackControlChannelName,
} from './slack/manifest.mjs';

export { getSlackMessagePermalink } from './slack/messaging.mjs';
export { verifySlackUserCredentials } from './slack/conversations.mjs';

export { compareSlackTs, slackApiCall } from './slack/client.mjs';

export {
  extractSlackMentionUserIds,
  fetchSlackBotAvatarUrl,
  normalizeSlackUser,
  resolveSlackSenderNames,
  resolveSlackUserDirectory,
  syncSlackWorkspaceUsers,
} from './slack/users.mjs';

export {
  cleanSlackMessageText,
  decodeSlackEntities,
  formatSlackOutgoingMentions,
  normalizeSlackMsg,
} from './slack/messages.mjs';

export const slackAdapter = {
  id: 'slack',
  name: 'Slack',
  status: 'available',
  description: '通过 Slack Bot 在指定频道或线程接收 @Control 指令，并将高风险阻塞或合并提醒发回频道。',
  normalizeControlChannelName: normalizeSlackControlChannelName,
  capabilities: {
    inbound: true,
    outbound: true,
    threads: true,
    mentions: true,
    channelDiscovery: true,
    attachments: true,
    reactions: true,
  },
  credentialFields: [
    {
      key: 'botToken',
      label: 'Slack Bot Token (xoxb-...)',
      type: 'password',
      required: true,
      placeholder: 'xoxb-...',
      helpText:
        '在 Slack App 的 OAuth & Permissions 复制 Bot Token，并将 Bot (/invite @你的机器人) 拉入目标频道。',
    },
  ],
  onboarding: {
    appFactorySupported: true,
    configTokensUrl: 'https://api.slack.com/apps',
    createAppLabel: '一键创建 Slack App（预填 Manifest）',
    createAppUrl: buildSlackAppCreateUrl({ socketMode: false }),
    socketCreateAppUrl: buildSlackAppCreateUrl({ socketMode: true }),
    requiredBotScopes: [...SLACK_BOT_SCOPES],
    requiredUserScopes: [...SLACK_USER_SCOPES],
    appLevelScopes: [...SLACK_APP_LEVEL_SCOPES],
    socketBotEvents: [...SLACK_SOCKET_BOT_EVENTS],
    steps: [
      '点击上方链接使用预设 Manifest 一键创建 Slack App（已自动勾选所需 Bot Scopes）。',
      '在 OAuth & Permissions 页面安装到工作区并复制 Bot User OAuth Token (xoxb-...)。',
      '在 Slack 目标频道内执行 /invite @Control 将机器人拉入频道。',
    ],
    socketSteps: [
      '使用 Socket Mode Manifest 一键创建 Slack App（已开启 Socket Mode 并订阅频道消息与 @提及事件）。',
      '在 Basic Information -> App-Level Tokens 生成带有 connections:write 权限的 Token (xapp-...)。',
      '在 OAuth & Permissions 安装应用并复制 Bot Token (xoxb-...)，两项 Token 均填入下方配置。',
    ],
  },

  verifyCredentials: verifySlackCredentials,
  verifyUserCredentials: verifySlackUserCredentials,
  listConversations: listSlackConversations,
  ensurePrivateChannel: ensureSlackPrivateChannel,
  fetchMessages: fetchSlackMessages,
  fetchThread: fetchSlackThread,
  joinConversation: joinSlackConversation,
  sendMessage: sendSlackMessage,
  updateMessage: updateSlackMessage,
  getMessagePermalink: getSlackMessagePermalink,
  setAssistantStatus: setSlackAssistantStatus,
  addReaction: addSlackReaction,
  removeReaction: removeSlackReaction,
  downloadAttachment: downloadSlackAttachment,
  openSocketConnection: openSlackSocketConnection,
};
