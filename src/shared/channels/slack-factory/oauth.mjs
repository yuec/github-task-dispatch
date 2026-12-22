import crypto from 'node:crypto';
import http from 'node:http';
import { SLACK_BOT_SCOPES, SLACK_USER_SCOPES } from '../adapters/slack-adapter.mjs';
import { loadChannelSecrets } from '../secret-store.mjs';
import { SLACK_API_BASE, SLACK_USER_AUTH_PREFIX, assertTeam, slackTeamId, storedTeamId } from './errors.mjs';

export const DEFAULT_SLACK_OAUTH_REDIRECT_URI =
  'https://yuec.github.io/github-task-dispatch/oauth-callback.html';

export function validateHttpsRedirectUri(raw = '') {
  const clean = String(raw || '').trim();
  if (!clean) return '';
  if (clean === 'manual') return 'manual';
  let parsed;
  try {
    parsed = new URL(clean);
  } catch {
    throw new Error('OAuth 回调地址格式无效，请填写完整的 https:// URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('OAuth 回调地址必须使用 https:// 协议（Slack 不允许非本地的 http:// 回调）');
  }
  return parsed.toString();
}

export function resolveEffectiveOAuthRedirectUri({
  cfg = null,
  overrideUri,
  manualInstall = false,
} = {}) {
  if (manualInstall === true) return '';
  if (overrideUri !== undefined) {
    const clean = String(overrideUri || '').trim();
    return clean === 'manual' ? '' : clean;
  }
  const fromCfg = String(cfg?.channelFactoryMeta?.slack?.oauthRedirectUri || '').trim();
  if (fromCfg === 'manual') return '';
  if (fromCfg) return fromCfg;
  const fromEnv = String(
    process.env.GTD_SLACK_OAUTH_REDIRECT_URI || process.env.SLACK_OAUTH_REDIRECT_URI || ''
  ).trim();
  if (fromEnv === 'manual') return '';
  if (fromEnv) return fromEnv;
  return DEFAULT_SLACK_OAUTH_REDIRECT_URI;
}

export async function exchangeSlackOAuthCode({
  clientId,
  clientSecret,
  code,
  redirectUri,
  fetchFn = globalThis.fetch,
  timeoutMs = 10_000,
} = {}) {
  const cleanClientId = String(clientId || '').trim();
  const cleanSecret = String(clientSecret || '').trim();
  const cleanCode = String(code || '').trim();
  const cleanRedirect = String(redirectUri || '').trim();
  if (!cleanClientId || !cleanSecret || !cleanCode || !cleanRedirect) {
    throw new Error('Slack oauth.v2.access 缺少必要参数');
  }
  if (typeof fetchFn !== 'function') {
    throw new Error('Runtime fetch is unavailable for Slack oauth.v2.access');
  }

  const body = new URLSearchParams({
    client_id: cleanClientId,
    client_secret: cleanSecret,
    code: cleanCode,
    redirect_uri: cleanRedirect,
  }).toString();

  const res = await fetchFn(`${SLACK_API_BASE}/oauth.v2.access`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
    },
    body,
    signal: timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined,
  });

  if (!res.ok) {
    throw new Error(`Slack HTTP ${res.status} on oauth.v2.access`);
  }

  const data = await res.json();
  const botAccessToken = String(data?.access_token || '').trim();
  const authedUserToken = String(data?.authed_user?.access_token || '').trim();
  if (!data?.ok || (!botAccessToken && !authedUserToken)) {
    const codeStr = String(data?.error || 'unknown_error');
    const err = new Error(`Slack OAuth 换取凭证失败: ${codeStr}`);
    err.slackError = codeStr;
    throw err;
  }

  const parseScopeList = (raw) =>
    String(raw || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

  return {
    accessToken: botAccessToken,
    botUserId: String(data.bot_user_id || '').trim(),
    installerUserId: String(data.authed_user?.id || '').trim(),
    authedUser: {
      id: String(data.authed_user?.id || '').trim(),
      accessToken: authedUserToken,
      scope: parseScopeList(data.authed_user?.scope),
    },
    appId: String(data.app_id || '').trim(),
    teamId: String(data.team?.id || '').trim(),
    teamName: String(data.team?.name || '').trim(),
    scope: parseScopeList(data.scope),
  };
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderCallbackHtml({ ok, title, detail }) {
  const accent = ok ? '#16a34a' : '#dc2626';
  const badge = ok ? '✓' : '!';
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)} - GitHub Task Dispatch</title>
  <style>
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      background: #f6f7f9;
      color: #181a1f;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .card {
      max-width: 420px;
      margin: 20px;
      padding: 28px 26px;
      border-radius: 14px;
      background: #ffffff;
      border: 1px solid #e2e5ec;
      box-shadow: 0 10px 30px rgba(15, 23, 42, 0.08);
      text-align: center;
    }
    .icon {
      width: 48px;
      height: 48px;
      margin: 0 auto 14px;
      border-radius: 50%;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 22px;
      font-weight: 700;
      color: #ffffff;
      background: ${accent};
    }
    h1 {
      margin: 0 0 8px;
      font-size: 18px;
      font-weight: 700;
    }
    p {
      margin: 0;
      font-size: 13.5px;
      line-height: 1.55;
      color: #525866;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">${badge}</div>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(detail)}</p>
  </div>
</body>
</html>`;
}

function timingSafeEqualStr(a, b) {
  const aBuf = Buffer.from(String(a || ''), 'utf8');
  const bBuf = Buffer.from(String(b || ''), 'utf8');
  if (aBuf.length === 0 || aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

function listenHttpServer(srv, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      srv.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      srv.removeListener('error', onError);
      resolve(srv);
    };
    srv.once('error', onError);
    srv.once('listening', onListening);
    srv.listen(port, host);
  });
}

export function buildSlackOAuthAuthorizeUrl({
  teamId = '',
  clientId,
  redirectUri,
  state,
  botScopes = SLACK_BOT_SCOPES,
  userScopes = [],
} = {}) {
  const url = new URL('https://slack.com/oauth/v2/authorize');
  url.searchParams.set('client_id', String(clientId || '').trim());
  const cleanBotScopes = (Array.isArray(botScopes) ? botScopes : SLACK_BOT_SCOPES)
    .map((s) => String(s || '').trim())
    .filter(Boolean);
  const cleanUserScopes = (Array.isArray(userScopes) ? userScopes : [])
    .map((s) => String(s || '').trim())
    .filter(Boolean);
  if (cleanBotScopes.length > 0) {
    url.searchParams.set('scope', cleanBotScopes.join(','));
  }
  if (cleanUserScopes.length > 0) {
    url.searchParams.set('user_scope', cleanUserScopes.join(','));
  }
  if (cleanBotScopes.length === 0 && cleanUserScopes.length === 0) {
    throw new Error('Slack OAuth 授权缺少 scope 或 user_scope');
  }
  url.searchParams.set('redirect_uri', String(redirectUri || '').trim());
  url.searchParams.set('state', String(state || '').trim());
  if (teamId) url.searchParams.set('team', slackTeamId(teamId));
  return url.toString();
}

export function getSafeSlackUserAuthSummary(secretsPath = '') {
  const all = loadChannelSecrets(secretsPath);
  const byTeam = {};
  for (const [key, record] of Object.entries(all)) {
    if (!key.startsWith(SLACK_USER_AUTH_PREFIX)) continue;
    if (!record || typeof record !== 'object') continue;
    const rawTeam = key.slice(SLACK_USER_AUTH_PREFIX.length);
    const teamId = storedTeamId(record.teamId || rawTeam);
    if (!teamId) continue;
    const userId = String(record.userId || '').trim();
    const hasToken = Boolean(String(record.userToken || '').trim());
    if (!hasToken || !userId) continue;
    byTeam[teamId] = {
      authorized: true,
      userId,
      userName: String(record.userName || '').trim(),
      displayName: String(record.displayName || record.userName || userId).trim(),
      teamId,
      teamName: String(record.teamName || '').trim(),
      scopes: Array.isArray(record.scopes)
        ? record.scopes.map((s) => String(s || '').trim()).filter(Boolean)
        : [],
      appId: String(record.appId || '').trim(),
      updatedAt: Number(record.updatedAt || 0),
    };
  }
  return byTeam;
}

export function createSlackOAuthSessionManager({ onAuthorized } = {}) {
  let session = {
    status: 'idle',
    authKind: 'bot',
    subscriptionId: '',
    teamId: '',
    appId: '',
    botName: '',
    label: '',
    socketMode: false,
    existingAccountRecordId: '',
    authorizeUrl: '',
    redirectUri: '',
    localCallbackUrl: '',
    port: 0,
    error: '',
    accountRecordId: '',
    accountName: '',
    workspaceName: '',
    installerUserId: '',
    userId: '',
    displayName: '',
    expiresAt: 0,
    updatedAt: 0,
  };
  let expectedState = '';
  let activeServers = [];
  let expireTimer = null;
  let sessionGen = 0;

  function clearExpireTimer() {
    if (expireTimer) {
      clearTimeout(expireTimer);
      expireTimer = null;
    }
  }

  function closeServers(
    targetServers = activeServers,
    expectedGen = sessionGen,
    { force = false } = {}
  ) {
    if (expectedGen === undefined || expectedGen === sessionGen) {
      clearExpireTimer();
      activeServers = [];
    }
    const list = Array.isArray(targetServers) ? [...targetServers] : [];
    for (const srv of list) {
      try {
        if (force) {
          srv.closeAllConnections?.();
        } else {
          srv.closeIdleConnections?.();
        }
        srv.close();
      } catch {
        // ignore close error
      }
    }
  }

  function getStatus() {
    return { ...session };
  }

  function cancel() {
    sessionGen += 1;
    expectedState = '';
    closeServers(activeServers, sessionGen);
    if (session.status === 'waiting' || session.status === 'exchanging') {
      session = {
        ...session,
        status: 'cancelled',
        error: '',
        updatedAt: Date.now(),
      };
    }
    return getStatus();
  }

  function close() {
    sessionGen += 1;
    expectedState = '';
    closeServers(activeServers, sessionGen, { force: true });
  }

  async function start({
    authKind = 'bot',
    teamId = '',
    clientId,
    clientSecret,
    appId = '',
    botName = 'Control',
    label = '',
    socketMode = false,
    subscriptionId = '',
    existingAccountRecordId = '',
    botScopes,
    userScopes,
    redirectUri,
    preferredPort = 0,
    timeoutMs = 5 * 60 * 1000,
    fetchFn = globalThis.fetch,
  } = {}) {
    const cleanAuthKind = authKind === 'user' ? 'user' : 'bot';
    const cleanClientId = String(clientId || '').trim();
    const cleanClientSecret = String(clientSecret || '').trim();
    const validatedRedirect = validateHttpsRedirectUri(redirectUri);
    const cleanRedirect = validatedRedirect === 'manual' ? '' : validatedRedirect;
    const cleanExistingId = String(existingAccountRecordId || '').trim();
    const cleanSubId = String(subscriptionId || '').trim();
    const resolvedBotScopes = Array.isArray(botScopes)
      ? botScopes
      : cleanAuthKind === 'user'
        ? []
        : SLACK_BOT_SCOPES;
    const resolvedUserScopes = Array.isArray(userScopes)
      ? userScopes
      : cleanAuthKind === 'user'
        ? SLACK_USER_SCOPES
        : [];
    if (!cleanClientId || !cleanClientSecret || !cleanRedirect) {
      throw new Error('启动本地 OAuth 授权服务缺少 clientId / clientSecret / redirectUri');
    }

    closeServers(activeServers, sessionGen);
    const gen = ++sessionGen;
    const sessionServers = [];
    let completed = false;

    const requestHandler = async (req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        if (reqUrl.pathname !== '/oauth/callback') {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not Found');
          return;
        }

        const incomingState = reqUrl.searchParams.get('state') || '';
        if (gen !== sessionGen || !timingSafeEqualStr(incomingState, expectedState)) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderCallbackHtml({
              ok: false,
              title: '安全校验失败',
              detail: 'OAuth state 不匹配或会话已过期，请返回 Antigravity 重新发起授权。',
            })
          );
          return;
        }

        const oauthErr = reqUrl.searchParams.get('error');
        if (oauthErr) {
          if (!completed && gen === sessionGen) {
            completed = true;
            session = {
              ...session,
              status: 'failed',
              error: `Slack 授权失败: ${oauthErr}`,
              updatedAt: Date.now(),
            };
          }
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderCallbackHtml({
              ok: false,
              title: 'Slack 授权未完成',
              detail: `Slack 返回错误: ${oauthErr}。请返回 Antigravity 重试。`,
            })
          );
          res.once('finish', () => closeServers(sessionServers, gen));
          return;
        }

        const code = reqUrl.searchParams.get('code') || '';
        if (!code) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderCallbackHtml({
              ok: false,
              title: '缺少授权码',
              detail: '回调请求未携带有效 code 参数，请返回 Antigravity 重试。',
            })
          );
          return;
        }

        if (completed) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderCallbackHtml({
              ok: true,
              title: '授权已处理',
              detail: '请关闭此页面并返回 Antigravity 侧栏继续配置频道。',
            })
          );
          return;
        }
        completed = true;

        if (gen === sessionGen) {
          session = {
            ...session,
            status: 'exchanging',
            error: '',
            updatedAt: Date.now(),
          };
        }

        try {
          const tokenData = await exchangeSlackOAuthCode({
            clientId: cleanClientId,
            clientSecret: cleanClientSecret,
            code,
            redirectUri: cleanRedirect,
            fetchFn,
          });
          if (gen !== sessionGen) {
            res.writeHead(409, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(
              renderCallbackHtml({
                ok: false,
                title: '授权流程已取消',
                detail: '当前授权会话已被替换或取消，请返回 Antigravity 确认。',
              })
            );
            return;
          }

          assertTeam(teamId, tokenData.teamId);
          if (appId && tokenData.appId && tokenData.appId !== appId) {
            throw new Error('授权返回的 Slack App 与目标应用不符');
          }
          if (cleanAuthKind === 'user' && !tokenData.authedUser?.accessToken) {
            throw new Error('Slack OAuth 未返回个人 User Token，请确认应用已配置个人权限 (user_scope)');
          }
          if (cleanAuthKind === 'bot' && !tokenData.accessToken) {
            throw new Error('Slack OAuth 未返回 Bot Token');
          }
          const saved = onAuthorized
            ? await onAuthorized({
                ...tokenData,
                authKind: cleanAuthKind,
                teamId: tokenData.teamId || String(teamId || '').trim(),
                appId: tokenData.appId || String(appId || '').trim(),
                clientId: cleanClientId,
                clientSecret: cleanClientSecret,
                botName,
                label,
                socketMode: Boolean(socketMode),
                subscriptionId: cleanSubId,
                existingAccountRecordId: cleanExistingId,
              })
            : {
                authKind: cleanAuthKind,
                teamId: tokenData.teamId || String(teamId || '').trim(),
                accountRecordId: '',
                accountName: botName,
                workspaceName: tokenData.teamName,
                userId: tokenData.authedUser?.id || '',
                displayName: tokenData.authedUser?.id || '',
                appId: tokenData.appId || appId,
              };

          if (gen !== sessionGen) {
            res.writeHead(409, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(
              renderCallbackHtml({
                ok: false,
                title: '授权流程已取消',
                detail: '当前授权会话已被替换或取消，请返回 Antigravity 确认。',
              })
            );
            return;
          }

          session = {
            ...session,
            status: 'succeeded',
            authKind: cleanAuthKind,
            error: '',
            teamId: String(saved?.teamId || tokenData.teamId || teamId || '').trim(),
            appId: saved?.appId || tokenData.appId || String(appId || '').trim(),
            accountRecordId: String(saved?.accountRecordId || ''),
            accountName: String(saved?.accountName || botName || ''),
            workspaceName: String(saved?.workspaceName || tokenData.teamName || ''),
            installerUserId: String(saved?.installerUserId || tokenData.installerUserId || ''),
            userId: String(saved?.userId || tokenData.authedUser?.id || ''),
            displayName: String(saved?.displayName || saved?.userName || tokenData.authedUser?.id || ''),
            updatedAt: Date.now(),
          };

          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderCallbackHtml({
              ok: true,
              title: cleanAuthKind === 'user' ? 'Slack 个人身份授权成功' : 'Slack Bot 授权成功',
              detail:
                cleanAuthKind === 'user'
                  ? '已安全保存您的个人 Slack 授权，请关闭本页面并返回 Antigravity 继续回复消息。'
                  : '已自动保存 Bot 凭证并绑定到 Control，请关闭本页面并返回 Antigravity 选择目标频道。',
            })
          );
        } catch (err) {
          if (gen === sessionGen) {
            session = {
              ...session,
              status: 'failed',
              error: err?.message || String(err),
              updatedAt: Date.now(),
            };
          }
          res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderCallbackHtml({
              ok: false,
              title: cleanAuthKind === 'user' ? '换取个人 Slack 授权失败' : '换取 Bot Token 失败',
              detail: err?.message || '请返回 Antigravity 重新发起授权。',
            })
          );
        } finally {
          res.once('finish', () => closeServers(sessionServers, gen));
          const fallbackClose = setTimeout(() => closeServers(sessionServers, gen), 150);
          fallbackClose.unref?.();
        }
      } catch {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Internal Error');
        }
        closeServers(sessionServers, gen);
      }
    };

    const desiredPort = Number.isFinite(Number(preferredPort)) ? Number(preferredPort) : 0;
    const primaryServer = http.createServer(requestHandler);
    try {
      await listenHttpServer(primaryServer, desiredPort, '127.0.0.1');
    } catch (err) {
      try {
        primaryServer.close();
      } catch {
        // ignore
      }
      throw new Error(`启动本地 OAuth 回调服务失败: ${err?.message || err}`);
    }

    if (gen !== sessionGen) {
      primaryServer.close();
      throw new Error('本次 OAuth 授权已取消');
    }

    sessionServers.push(primaryServer);
    activeServers.push(primaryServer);
    const actualPort = primaryServer.address()?.port || desiredPort;
    const localCallbackUrl = `http://127.0.0.1:${actualPort}/oauth/callback`;
    expectedState = `${crypto.randomBytes(24).toString('hex')}.${actualPort}`;

    if (actualPort > 0) {
      const ipv6Server = http.createServer(requestHandler);
      try {
        await listenHttpServer(ipv6Server, actualPort, '::1');
        if (gen !== sessionGen) {
          ipv6Server.close();
        } else {
          sessionServers.push(ipv6Server);
          activeServers.push(ipv6Server);
        }
      } catch {
        try {
          ipv6Server.close();
        } catch {
          // ignore IPv6 fallback error
        }
      }
    }

    const authorizeUrl = buildSlackOAuthAuthorizeUrl({
      teamId,
      clientId: cleanClientId,
      redirectUri: cleanRedirect,
      state: expectedState,
      botScopes: resolvedBotScopes,
      userScopes: resolvedUserScopes,
    });

    const now = Date.now();
    session = {
      status: 'waiting',
      authKind: cleanAuthKind,
      subscriptionId: cleanSubId,
      teamId: slackTeamId(teamId),
      appId: String(appId || '').trim(),
      botName: String(botName || 'Control').trim(),
      label: String(label || '').trim(),
      socketMode: Boolean(socketMode),
      existingAccountRecordId: cleanExistingId,
      authorizeUrl,
      redirectUri: cleanRedirect,
      localCallbackUrl,
      port: actualPort,
      error: '',
      accountRecordId: cleanExistingId,
      accountName: '',
      workspaceName: '',
      installerUserId: '',
      userId: '',
      displayName: '',
      expiresAt: now + timeoutMs,
      updatedAt: now,
    };

    expireTimer = setTimeout(() => {
      if (gen === sessionGen && session.status === 'waiting') {
        session = {
          ...session,
          status: 'expired',
          error: 'Slack OAuth 授权超时（5 分钟内未完成），请重新发起授权',
          updatedAt: Date.now(),
        };
        closeServers(sessionServers, gen);
      }
    }, timeoutMs);
    expireTimer.unref?.();

    return getStatus();
  }

  return {
    start,
    getStatus,
    cancel,
    close,
  };
}
