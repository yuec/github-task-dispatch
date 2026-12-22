export const SLACK_BOT_SCOPES = [
  'channels:read',
  'channels:history',
  'channels:join',
  'groups:read',
  'groups:history',
  'groups:write',
  'im:read',
  'im:history',
  'app_mentions:read',
  'chat:write',
  'reactions:write',
  'users:read',
  'files:read',
  'files:write',
  'assistant:write',
];

export const SLACK_USER_SCOPES = ['chat:write', 'files:write'];

export const SLACK_SOCKET_BOT_EVENTS = [
  'message.channels',
  'message.groups',
  'message.im',
  'app_mention',
];

export const SLACK_APP_LEVEL_SCOPES = ['connections:write'];

/**
 * Build a Slack App Manifest JSON object with Control bot scopes and optional Socket Mode.
 */
export function buildSlackAppManifest({
  appName = 'GitHub Task Dispatch Control',
  displayName = 'Control',
  description = 'GitHub Task Dispatch Control channel bridge',
  socketMode = false,
  redirectUri = '',
} = {}) {
  const cleanName =
    String(appName || 'GitHub Task Dispatch Control').trim().slice(0, 35) || 'GitHub Task Dispatch';
  const cleanDisplayName =
    String(displayName || 'Control').trim().slice(0, 80) || 'Control';
  const cleanDesc =
    String(description || 'GitHub Task Dispatch Control channel bridge').trim().slice(0, 175) ||
    'GitHub Task Dispatch Control channel bridge';
  const cleanRedirect = String(redirectUri || '').trim();

  const oauthConfig = {
    ...(cleanRedirect ? { redirect_urls: [cleanRedirect] } : {}),
    scopes: {
      bot: [...SLACK_BOT_SCOPES],
      user: [...SLACK_USER_SCOPES],
    },
  };

  const manifest = {
    display_information: {
      name: cleanName,
      description: cleanDesc,
    },
    features: {
      bot_user: {
        display_name: cleanDisplayName,
        always_online: Boolean(socketMode),
      },
      agent_view: {
        agent_description: cleanDesc,
      },
    },
    oauth_config: oauthConfig,
    settings: {
      org_deploy_enabled: false,
      socket_mode_enabled: Boolean(socketMode),
      token_rotation_enabled: false,
    },
  };
  if (socketMode) {
    manifest.settings.event_subscriptions = {
      bot_events: [...SLACK_SOCKET_BOT_EVENTS],
    };
  }
  return manifest;
}

/**
 * Build the Slack App creation URL prefilled with the Control manifest.
 */
export function buildSlackAppCreateUrl({
  appName = 'GitHub Task Dispatch Control',
  socketMode = false,
} = {}) {
  const manifest = buildSlackAppManifest({ appName, socketMode });
  return `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(manifest))}`;
}

/**
 * Normalize a repository slug or channel name into a Slack-compliant `ctrl-*` channel name.
 */
export function normalizeSlackControlChannelName(repoOrName = '') {
  const raw = String(repoOrName || '').trim();
  const shortPart = raw.includes('/') ? raw.split('/').pop() : raw;
  let slug = String(shortPart || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');
  if (!slug) slug = 'repo';
  const prefixed = slug.startsWith('ctrl-') && slug.length > 5 ? slug : `ctrl-${slug}`;
  return prefixed.slice(0, 80).replace(/[-_]+$/g, '') || 'ctrl-repo';
}
