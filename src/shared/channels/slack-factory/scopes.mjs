import { SLACK_BOT_SCOPES, SLACK_USER_SCOPES } from '../adapters/slack-adapter.mjs';
import { defaultSleep } from './errors.mjs';
import { validateHttpsRedirectUri } from './oauth.mjs';
import { readFactories, resolveFactoryTeam, slackConfigTokenCall } from './config-token.mjs';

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

export async function addMissingSlackBotScopes({
  db = null,
  appId,
  teamId = '',
  targetScopes = SLACK_BOT_SCOPES,
  targetUserScopes = SLACK_USER_SCOPES,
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
  const haveUser = Array.isArray(manifest?.oauth_config?.scopes?.user)
    ? manifest.oauth_config.scopes.user
    : [];
  const missingUser = (Array.isArray(targetUserScopes) ? targetUserScopes : []).filter(
    (s) => !haveUser.includes(s)
  );
  const existingUrls = Array.isArray(manifest.oauth_config.redirect_urls)
    ? manifest.oauth_config.redirect_urls
    : [];
  const needsRedirect = Boolean(cleanRedirect) && !existingUrls.includes(cleanRedirect);
  if (missing.length === 0 && missingUser.length === 0 && !needsRedirect) {
    return { updated: false, addedScopes: [], addedUserScopes: [], manifest };
  }
  if (missing.length > 0) {
    manifest.oauth_config.scopes.bot = [...have, ...missing];
  }
  if (missingUser.length > 0) {
    manifest.oauth_config.scopes.user = [...haveUser, ...missingUser];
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
  return { updated: true, addedScopes: missing, addedUserScopes: missingUser, manifest };
}
