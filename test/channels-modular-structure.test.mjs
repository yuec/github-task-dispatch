import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function assertAcyclicAndClean(dirPath, expectedFiles, label) {
  const actualFiles = fs.readdirSync(dirPath).filter((f) => f.endsWith('.mjs')).sort();
  assert.deepEqual(actualFiles, [...expectedFiles].sort(), `${label} directory files must match expected modules`);

  const graph = new Map();
  for (const file of expectedFiles) {
    const content = fs.readFileSync(path.join(dirPath, file), 'utf8');
    assert.equal(content.includes('\u00B7'), false, `${label}/${file} must not contain U+00B7`);
    assert.equal(/(xoxb|xapp|xoxe-1)-[0-9]{6,}/.test(content), false, `${label}/${file} must not contain Slack tokens`);
    assert.equal(/\b(gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/.test(content), false, `${label}/${file} must not contain GitHub tokens`);
    const deps = [];
    for (const m of content.matchAll(/from\s+['"]\.\/([^'"]+)['"]/g)) {
      deps.push(m[1]);
    }
    graph.set(file, deps);
  }

  const visiting = new Set();
  const visited = new Set();
  function hasCycle(node) {
    if (visiting.has(node)) return true;
    if (visited.has(node)) return false;
    visiting.add(node);
    for (const dep of graph.get(node) || []) {
      if (hasCycle(dep)) return true;
    }
    visiting.delete(node);
    visited.add(node);
    return false;
  }

  for (const file of expectedFiles) {
    assert.equal(hasCycle(file), false, `${label}/${file} must not participate in a dependency cycle`);
  }
}

test('channel-engine.mjs facade preserves all exports and engine/*.mjs remain acyclic and clean', async () => {
  const engineMod = await import('../src/shared/channels/channel-engine.mjs');
  const expectedExports = [
    'CHANNEL_INBOX_RETRY_DELAYS_MS',
    'DEFAULT_INBOX_MAX_RETRIES',
    'ESCALATION_STAGES',
    'INLINE_IMAGE_MAX_BYTES',
    'PROGRESS_CARD_STAGES',
    'SLACK_ACTIVE_ASSISTANT_THREADS_KV',
    'buildCoalescedControlChannelPrompt',
    'buildControlChannelPrompt',
    'buildTaskProgressCardPayload',
    'createChannelDispatchCoordinator',
    'dispatchInboundChannelMessage',
    'drainChannelInbox',
    'evaluateInboundChannelMessage',
    'extractLinkedIssueNumbers',
    'formatControlEscalationMessage',
    'pollControlChannels',
    'pushControlEscalationsForRepo',
    'readControlChannelAttachment',
    'readControlChannelHistory',
    'relayAssistantChannelReply',
    'resolveTaskThreadAnchor',
    'sendControlChannelMessage',
    'syncControlProgressCardsForRepo',
  ];
  assert.deepEqual(Object.keys(engineMod).sort(), expectedExports);

  assertAcyclicAndClean(
    path.join(ROOT, 'src/shared/channels/engine'),
    [
      'anchoring.mjs',
      'assistant-state.mjs',
      'coordinator.mjs',
      'inbound.mjs',
      'messaging.mjs',
      'notifications.mjs',
      'polling.mjs',
      'prompts.mjs',
    ],
    'src/shared/channels/engine'
  );
});

test('slack-adapter.mjs facade preserves all exports and slack/*.mjs remain acyclic and clean', async () => {
  const slackMod = await import('../src/shared/channels/adapters/slack-adapter.mjs');
  const expectedExports = [
    'SLACK_APP_LEVEL_SCOPES',
    'SLACK_BOT_SCOPES',
    'SLACK_SOCKET_BOT_EVENTS',
    'buildSlackAppCreateUrl',
    'buildSlackAppManifest',
    'cleanSlackMessageText',
    'compareSlackTs',
    'decodeSlackEntities',
    'extractSlackMentionUserIds',
    'fetchSlackBotAvatarUrl',
    'formatSlackOutgoingMentions',
    'normalizeSlackControlChannelName',
    'normalizeSlackMsg',
    'normalizeSlackUser',
    'resolveSlackSenderNames',
    'resolveSlackUserDirectory',
    'slackAdapter',
    'slackApiCall',
    'syncSlackWorkspaceUsers',
  ];
  assert.deepEqual(Object.keys(slackMod).sort(), expectedExports);

  const expectedAdapterKeys = [
    'addReaction',
    'capabilities',
    'credentialFields',
    'description',
    'downloadAttachment',
    'ensurePrivateChannel',
    'fetchMessages',
    'fetchThread',
    'id',
    'joinConversation',
    'listConversations',
    'name',
    'normalizeControlChannelName',
    'onboarding',
    'openSocketConnection',
    'removeReaction',
    'sendMessage',
    'setAssistantStatus',
    'status',
    'updateMessage',
    'verifyCredentials',
  ];
  assert.deepEqual(Object.keys(slackMod.slackAdapter).sort(), expectedAdapterKeys);

  assertAcyclicAndClean(
    path.join(ROOT, 'src/shared/channels/adapters/slack'),
    [
      'attachments.mjs',
      'client.mjs',
      'conversations.mjs',
      'manifest.mjs',
      'messages.mjs',
      'messaging.mjs',
      'users.mjs',
    ],
    'src/shared/channels/adapters/slack'
  );

  const channelsIndex = await import('../src/shared/channels/index.mjs');
  for (const key of [
    'createChannelDispatchCoordinator',
    'dispatchInboundChannelMessage',
    'drainChannelInbox',
    'pollControlChannels',
    'sendControlChannelMessage',
    'relayAssistantChannelReply',
    'slackAdapter',
    'slackApiCall',
    'buildSlackAppManifest',
    'SLACK_BOT_SCOPES',
  ]) {
    assert.ok(key in channelsIndex, `src/shared/channels/index.mjs must export ${key}`);
  }
});
