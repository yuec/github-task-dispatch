import { z } from 'zod';
import {
  SLACK_USER_SCOPES,
  addMissingSlackBotScopes,
  assertTeam,
  computeSlackScopeGap,
  createSlackBotApp,
  deleteChannelSecret,
  discoverSlackBotAppIdResult,
  findDuplicateSlackAccount,
  getChannelSecret,
  getSafeSlackAppFactorySummary,
  getSafeSlackUserAuthSummary,
  isSlackAccountUnhealthy,
  isTerminalSlackRefreshError,
  resolveEffectiveOAuthRedirectUri,
  saveSlackAppFactory,
  setChannelSecret,
  slackTeamId,
  slackUserSecretKey,
  verifySlackUserCredentials,
} from '../../shared/channels/index.mjs';
import {
  loadConfig,
  saveConfig,
  upsertChannelAccount,
  withConfigLock,
} from '../../shared/config.mjs';
import { getSharedDb } from '../../shared/db.mjs';
import { openInSystemBrowser } from '../../shared/hosts/index.mjs';
import { resolveFactoryTarget, slackOAuthManager } from '../channel-runtime.mjs';
import { APP_ONLY_META, jsonToolResponse } from '../mcp-utils.mjs';

async function buildFactoryReauthResponse({ db, cfg, extra, err, fields = {} }, stateRuntime) {
  const latestCfg = cfg || loadConfig();
  return jsonToolResponse({
    duplicate: false,
    mode: 'factory_reauth_required',
    factoryMissing: false,
    factoryAuthExpired: true,
    errorCode: String(err?.slackError || 'invalid_refresh_token'),
    errorMessage:
      err?.message ||
      'Slack Refresh Token 无效或已被使用/吊销，请在 api.slack.com/apps 重新生成一对配置令牌',
    ...fields,
    state: await stateRuntime.buildStateForCall(db, latestCfg, extra),
  });
}

function buildSlackAppPageUrls(appId = '') {
  const cleanAppId = String(appId || '').trim();
  if (!cleanAppId) {
    return {
      appId: '',
      installPageUrl: 'https://api.slack.com/apps',
      generalPageUrl: 'https://api.slack.com/apps',
    };
  }
  const encoded = encodeURIComponent(cleanAppId);
  return {
    appId: cleanAppId,
    installPageUrl: `https://api.slack.com/apps/${encoded}/oauth`,
    generalPageUrl: `https://api.slack.com/apps/${encoded}/general`,
  };
}

async function resolveSlackUserTarget(cfg, args = {}) {
  const cleanSubId = String(args?.subscriptionId || '').trim();
  const sub = cleanSubId
    ? (cfg.subscriptions || []).find((s) => s.id === cleanSubId) || null
    : null;
  const targetAcctId = String(args?.accountId || sub?.humanChannel?.accountId || '').trim();
  const acct = targetAcctId
    ? (cfg.channelAccounts || []).find((a) => a.id === targetAcctId && a.provider === 'slack') ||
      null
    : (cfg.channelAccounts || []).find((a) => a.provider === 'slack') || null;
  const secret = acct ? getChannelSecret(acct.id) || {} : {};
  let appId = String(acct?.appId || secret.appId || '').trim();
  if (!appId && secret.botToken && acct?.botId) {
    const discovered = await discoverSlackBotAppIdResult({
      botToken: secret.botToken,
      botId: acct.botId,
      appId: '',
    }).catch(() => ({ appId: '' }));
    appId = String(discovered?.appId || '').trim();
  }
  const resolvedTeamId =
    slackTeamId(args?.teamId) ||
    slackTeamId(acct?.workspaceId) ||
    slackTeamId(secret.teamId) ||
    (await resolveFactoryTarget(cfg, {
      teamId: args?.teamId,
      accountId: acct?.id,
      subscriptionId: cleanSubId,
    }).catch(() => ''));
  return { cleanSubId, sub, acct, secret, appId, resolvedTeamId };
}

function cancelActiveUserOAuthForTeam(teamId = '') {
  const activeOAuth = slackOAuthManager.getStatus();
  if (
    activeOAuth?.authKind === 'user' &&
    (activeOAuth.status === 'waiting' || activeOAuth.status === 'exchanging') &&
    (!teamId || !activeOAuth.teamId || slackTeamId(activeOAuth.teamId) === slackTeamId(teamId))
  ) {
    slackOAuthManager.cancel();
  }
}

async function launchSlackUserOAuth({
  db,
  cfg,
  extra,
  stateRuntime,
  cleanSubId,
  acct,
  resolvedTeamId,
  appId,
  clientId,
  clientSecret,
  factorySummary,
  autoOpenBrowser,
  ignoreFactoryErrors = false,
  extraResponseFields = {},
}) {
  const redirectUri = resolveEffectiveOAuthRedirectUri({ cfg });
  if (!redirectUri) {
    const urls = buildSlackAppPageUrls(appId);
    return jsonToolResponse({
      ok: false,
      authKind: 'user',
      mode: 'manual_redirect',
      factoryConfigured: Boolean(factorySummary?.configured),
      factoryMissing: !factorySummary?.configured,
      teamId: resolvedTeamId,
      ...urls,
      ...extraResponseFields,
      error:
        '当前 OAuth 回调地址已设置为手动模式，请先在渠道高级设置恢复默认回调地址，或直接粘贴 User OAuth Token (xoxp-...)。',
      state: await stateRuntime.buildStateForCall(db, cfg, extra),
    });
  }

  if (factorySummary?.configured && appId) {
    try {
      await addMissingSlackBotScopes({
        db,
        teamId: factorySummary.teamId || resolvedTeamId,
        appId,
        targetScopes: [],
        targetUserScopes: SLACK_USER_SCOPES,
        redirectUri,
      });
    } catch (err) {
      if (!ignoreFactoryErrors && (isTerminalSlackRefreshError(err) || err?.slackError === 'token_expired')) {
        return buildFactoryReauthResponse(
          {
            db,
            cfg: loadConfig(),
            extra,
            err,
            fields: {
              ok: false,
              authKind: 'user',
              teamId: resolvedTeamId,
              appId,
              ...extraResponseFields,
            },
          },
          stateRuntime
        );
      }
      // If the Slack App already has user_scope & redirectUri configured, continue to OAuth
    }
  }

  const oauthStatus = await slackOAuthManager.start({
    authKind: 'user',
    teamId: resolvedTeamId,
    clientId,
    clientSecret,
    appId,
    botName: acct?.accountName || acct?.label || 'Control',
    label: acct?.label || '',
    subscriptionId: cleanSubId,
    existingAccountRecordId: acct?.id || '',
    redirectUri,
    botScopes: [],
    userScopes: SLACK_USER_SCOPES,
  });

  const targetUrl = oauthStatus?.authorizeUrl || '';
  const browserOpened =
    autoOpenBrowser &&
    targetUrl &&
    process.env.GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN !== '1'
      ? await openInSystemBrowser(targetUrl)
      : false;

  return jsonToolResponse({
    ok: true,
    mode: 'oauth',
    authKind: 'user',
    teamId: resolvedTeamId,
    appId,
    ...extraResponseFields,
    oauthStatus,
    browserOpened: Boolean(browserOpened),
    state: await stateRuntime.buildStateForCall(db, loadConfig(), extra),
  });
}

export function registerChannelSlackActions(registerUiAction, { stateRuntime }) {
  registerUiAction(
    'ui_channel_save_app_factory',
    {
      title: 'UI Save Slack App Factory Configuration',
      description:
        'App-only tool to save or clear Slack App Configuration Refresh Token and optional OAuth redirect URI.',
      inputSchema: {
        provider: z.enum(['slack']).optional(),
        teamId: z.string().optional(),
        accountId: z.string().optional(),
        configRefreshToken: z.string().optional(),
        oauthRedirectUri: z.string().optional(),
        clear: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const res = await saveSlackAppFactory({
        db,
        cfg,
        teamId: await resolveFactoryTarget(cfg, args),
        configRefreshToken: args?.configRefreshToken || '',
        oauthRedirectUri: args?.oauthRedirectUri,
        clear: Boolean(args?.clear),
      });
      let savedCfg = loadConfig();
      if (args?.oauthRedirectUri !== undefined) {
        savedCfg = await withConfigLock(async () => {
          const latestCfg = loadConfig();
          return saveConfig({
            ...latestCfg,
            channelFactoryMeta: {
              ...(latestCfg.channelFactoryMeta || {}),
              slack: {
                ...(latestCfg.channelFactoryMeta?.slack || {}),
                oauthRedirectUri: res.oauthRedirectUri || '',
              },
            },
          });
        });
      }
      return jsonToolResponse({
        appFactory: res.summary,
        cleared: res.cleared,
        state: await stateRuntime.buildStateForCall(db, savedCfg, extra),
      });
    }
  );

  registerUiAction(
    'ui_channel_create_slack_app',
    {
      title: 'UI Create Slack Bot App via Manifest API',
      description:
        'App-only tool to automatically create a Slack Bot App from Refresh Token via apps.manifest.create.',
      inputSchema: {
        botName: z.string().min(1),
        teamId: z.string().optional(),
        newWorkspace: z.boolean().optional(),
        displayName: z.string().optional(),
        socketMode: z.boolean().optional(),
        label: z.string().optional(),
        allowDuplicate: z.boolean().optional(),
        manualInstall: z.boolean().optional(),
        autoOpenBrowser: z.boolean().optional(),
        configRefreshToken: z.string().optional(),
        subscriptionId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const incomingRefreshToken = String(args.configRefreshToken || '').trim();
      if (args.newWorkspace && (!incomingRefreshToken || args.teamId)) {
        throw new Error('添加 Slack 工作区需要新的 Refresh Token');
      }
      // An explicit selection applies to a new bot only. Existing bots stay
      // pinned to their own workspace for upgrades and credential changes.
      let targetTeam = args.newWorkspace ? '' : slackTeamId(args.teamId) || await resolveFactoryTarget(cfg, args);
      let refreshTokenSaved = false;
      if (incomingRefreshToken) {
        try {
          const saved = await saveSlackAppFactory({
            db,
            teamId: targetTeam,
            cfg,
            configRefreshToken: incomingRefreshToken,
          });
          targetTeam = saved.summary.teamId;
          refreshTokenSaved = true;
        } catch (err) {
          if (isTerminalSlackRefreshError(err) || err?.slackError === 'token_expired') {
            return buildFactoryReauthResponse({ db, cfg: loadConfig(), extra, err }, stateRuntime);
          }
          throw err;
        }
      }
      const latestCfg = loadConfig();
      const factorySummary = getSafeSlackAppFactorySummary({ db, cfg: latestCfg, teamId: targetTeam });
      if (!targetTeam && !factorySummary.teamId && factorySummary.workspaces.length > 1) {
        throw new Error('请先选择 Slack 工作区');
      }
      const factoryTeamId = String(factorySummary?.teamId || '').trim();
      const runtimeStatus = db.getKv('channel_runtime_status', {});
      if (!args.allowDuplicate) {
        const existingAccount = findDuplicateSlackAccount(latestCfg, args.botName, {
          runtimeStatus,
          excludeInactive: true,
          workspaceId: factoryTeamId,
        });
        if (existingAccount) {
          return jsonToolResponse({
            duplicate: true,
            teamId: factoryTeamId,
            refreshTokenSaved,
            existingAccount,
            state: await stateRuntime.buildStateForCall(db, latestCfg, extra),
          });
        }
      }
      const rawSameName = findDuplicateSlackAccount(latestCfg, args.botName, {
        workspaceId: factoryTeamId,
      });
      const hasDeadSameName = Boolean(
        rawSameName && isSlackAccountUnhealthy(rawSameName.id, runtimeStatus)
      );

      const redirectUri = resolveEffectiveOAuthRedirectUri({
        cfg: latestCfg,
        manualInstall: Boolean(args.manualInstall),
      });
      let created;
      try {
        created = await createSlackBotApp({
          db,
          botName: args.botName,
          displayName: args.displayName || args.botName,
          socketMode: Boolean(args.socketMode),
          redirectUri,
          teamId: factoryTeamId,
          bypassPendingCache: hasDeadSameName,
        });
      } catch (err) {
        if (isTerminalSlackRefreshError(err) || err?.slackError === 'token_expired') {
          return buildFactoryReauthResponse({ db, cfg: loadConfig(), extra, err }, stateRuntime);
        }
        if (refreshTokenSaved) {
          return jsonToolResponse({
            duplicate: false,
            mode: 'create_error',
            teamId: factoryTeamId,
            refreshTokenSaved: true,
            errorCode: String(err?.slackError || '').trim(),
            errorMessage: err?.message || String(err),
            state: await stateRuntime.buildStateForCall(db, loadConfig(), extra),
          });
        }
        throw err;
      }

      let mode = 'manual_install';
      let oauthStatus = null;
      let oauthError = '';
      if (redirectUri) {
        try {
          oauthStatus = await slackOAuthManager.start({
            teamId: factoryTeamId,
            clientId: created.clientId,
            clientSecret: created.clientSecret,
            appId: created.appId,
            botName: created.botName,
            label: String(args.label || '').trim(),
            socketMode: Boolean(args.socketMode),
            subscriptionId: String(args.subscriptionId || '').trim(),
            redirectUri,
            existingAccountRecordId: '',
          });
          mode = 'oauth';
        } catch (err) {
          mode = 'manual_install';
          oauthStatus = null;
          oauthError = err?.message || String(err);
        }
      }

      const targetUrl = oauthStatus?.authorizeUrl || created.installPageUrl || '';
      const browserOpened =
        args.autoOpenBrowser === true &&
        targetUrl &&
        process.env.GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN !== '1'
          ? await openInSystemBrowser(targetUrl)
          : false;

      return jsonToolResponse({
        duplicate: false,
        reusedPending: Boolean(created.reusedPending),
        teamId: factoryTeamId,
        mode,
        appId: created.appId,
        botName: created.botName,
        socketMode: created.socketMode,
        installPageUrl: created.installPageUrl,
        socketTokenPageUrl: created.socketTokenPageUrl,
        oauthStatus,
        ...(oauthError ? { oauthError } : {}),
        refreshTokenSaved,
        browserOpened: Boolean(browserOpened),
        state: await stateRuntime.buildStateForCall(db, loadConfig(), extra),
      });
    }
  );

  registerUiAction(
    'ui_channel_upgrade_slack_scopes',
    {
      title: 'UI Upgrade Slack Bot Scopes and Re-authorize',
      description:
        'App-only tool to patch missing Bot scopes via apps.manifest.update and trigger in-place OAuth or reinstall.',
      inputSchema: {
        accountId: z.string().min(1),
        teamId: z.string().optional(),
        appId: z.string().optional(),
        subscriptionId: z.string().optional(),
        configRefreshToken: z.string().optional(),
        manualInstall: z.boolean().optional(),
        autoOpenBrowser: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      let cfg = loadConfig();
      const acct = (cfg.channelAccounts || []).find(
        (a) => a.id === args.accountId && a.provider === 'slack'
      );
      if (!acct) {
        throw new Error(`未找到 Slack 账号: ${args.accountId}`);
      }
      const teamId = await resolveFactoryTarget(cfg, args);
      const secret = getChannelSecret(acct.id) || {};
      if (!secret.botToken) {
        throw new Error('缺少 Slack Bot Token，请重新连接 Bot');
      }

      const preAppId = String(args.appId || acct.appId || secret.appId || '').trim();
      const preInstallPageUrl = preAppId
        ? `https://api.slack.com/apps/${encodeURIComponent(preAppId)}/oauth`
        : 'https://api.slack.com/apps';
      const incomingRefreshToken = String(args.configRefreshToken || '').trim();
      let refreshTokenSaved = false;
      if (incomingRefreshToken) {
        try {
          await saveSlackAppFactory({
            db,
            teamId,
            cfg,
            configRefreshToken: incomingRefreshToken,
          });
          refreshTokenSaved = true;
        } catch (err) {
          if (isTerminalSlackRefreshError(err) || err?.slackError === 'token_expired') {
            const gap = computeSlackScopeGap(acct.scopes);
            return buildFactoryReauthResponse(
              {
                db,
                cfg: loadConfig(),
                extra,
                err,
                fields: {
                  updated: false,
                  addedScopes: gap?.missing || [],
                  appId: preAppId,
                  installPageUrl: preInstallPageUrl,
                  browserOpened: false,
                },
              },
              stateRuntime
            );
          }
          throw err;
        }
      }

      const appIdLookup = await discoverSlackBotAppIdResult({
        botToken: secret.botToken,
        botId: acct.botId,
        appId: preAppId,
      });
      const appId = String(appIdLookup?.appId || '').trim();
      if (!appId) {
        const gap = computeSlackScopeGap(acct.scopes);
        return jsonToolResponse({
          mode: 'app_not_found',
          updated: false,
          refreshTokenSaved,
          appId: '',
          installPageUrl: 'https://api.slack.com/apps',
          addedScopes: gap?.missing || [],
          browserOpened: false,
          errorCode: String(appIdLookup?.errorCode || 'app_id_not_found'),
          errorMessage:
            appIdLookup?.errorMessage ||
            '未能识别该 Bot 对应的 Slack App ID，请前往 api.slack.com/apps 手动补充缺失权限后重新连接。',
          state: await stateRuntime.buildStateForCall(db, loadConfig(), extra),
        });
      }

      const installPageUrl = `https://api.slack.com/apps/${encodeURIComponent(appId)}/oauth`;
      const factorySummary = getSafeSlackAppFactorySummary({ db, cfg, teamId });
      if (!factorySummary.configured) {
        const gap = computeSlackScopeGap(acct.scopes);
        const browserOpened =
          args.autoOpenBrowser === true &&
          installPageUrl &&
          process.env.GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN !== '1'
            ? await openInSystemBrowser(installPageUrl)
            : false;
        return jsonToolResponse({
          mode: 'manual_install',
          factoryMissing: true,
          updated: false,
          refreshTokenSaved,
          addedScopes: gap?.missing || [],
          appId,
          installPageUrl,
          browserOpened: Boolean(browserOpened),
          state: await stateRuntime.buildStateForCall(db, loadConfig(), extra),
        });
      }

      const redirectUri = resolveEffectiveOAuthRedirectUri({
        cfg,
        manualInstall: Boolean(args.manualInstall),
      });
      const clientId = String(secret.clientId || '').trim();
      const clientSecret = String(secret.clientSecret || '').trim();
      let upgraded;
      try {
        upgraded = await addMissingSlackBotScopes({
          db,
          teamId: factorySummary.teamId,
          appId,
          redirectUri: clientId && clientSecret && redirectUri ? redirectUri : '',
        });
      } catch (err) {
        if (isTerminalSlackRefreshError(err) || err?.slackError === 'token_expired') {
          const gap = computeSlackScopeGap(acct.scopes);
          return buildFactoryReauthResponse(
            {
              db,
              cfg: loadConfig(),
              extra,
              err,
              fields: {
                updated: false,
                addedScopes: gap?.missing || [],
                appId,
                installPageUrl,
                browserOpened: false,
              },
            },
            stateRuntime
          );
        }
        const errCode = String(err?.slackError || '').trim();
        const errMsg = String(err?.message || '自动补全权限失败');
        const isAppNotFound =
          errCode === 'app_not_found' ||
          errCode === 'invalid_app_id' ||
          /\b(app_not_found|invalid_app_id)\b/i.test(errMsg);
        if (isAppNotFound) {
          const gap = computeSlackScopeGap(acct.scopes);
          return jsonToolResponse({
            mode: 'app_not_found',
            updated: false,
            refreshTokenSaved,
            appId,
            installPageUrl,
            addedScopes: gap?.missing || [],
            browserOpened: false,
            errorCode: errCode || 'app_not_found',
            errorMessage: errMsg,
            state: await stateRuntime.buildStateForCall(db, loadConfig(), extra),
          });
        }
        if (refreshTokenSaved) {
          const gap = computeSlackScopeGap(acct.scopes);
          return jsonToolResponse({
            mode: 'manifest_error',
            updated: false,
            refreshTokenSaved: true,
            appId,
            installPageUrl,
            addedScopes: gap?.missing || [],
            browserOpened: false,
            errorCode: errCode || 'manifest_error',
            errorMessage: errMsg,
            state: await stateRuntime.buildStateForCall(db, loadConfig(), extra),
          });
        }
        throw err;
      }

      if (appId !== acct.appId || appId !== secret.appId) {
        setChannelSecret(acct.id, { ...secret, appId });
        cfg = await withConfigLock(async () => {
          const latestCfg = loadConfig();
          const latestAcct = (latestCfg.channelAccounts || []).find((a) => a.id === acct.id) || acct;
          const { config: patchedCfg } = upsertChannelAccount(latestCfg, { ...latestAcct, appId });
          return saveConfig(patchedCfg);
        });
      }

      let mode = 'manual_install';
      let oauthStatus = null;
      let oauthError = '';
      if (redirectUri && clientId && clientSecret) {
        try {
          oauthStatus = await slackOAuthManager.start({
            teamId: factorySummary.teamId,
            clientId,
            clientSecret,
            appId,
            botName: acct.accountName || acct.label || 'Control',
            label: acct.label || '',
            socketMode: acct.transportMode === 'socket',
            subscriptionId: String(args.subscriptionId || '').trim(),
            redirectUri,
            existingAccountRecordId: acct.id,
          });
          mode = 'oauth';
        } catch (err) {
          mode = 'manual_install';
          oauthStatus = null;
          oauthError = err?.message || String(err);
        }
      }

      const targetUrl = oauthStatus?.authorizeUrl || installPageUrl || '';
      const browserOpened =
        args.autoOpenBrowser === true &&
        targetUrl &&
        process.env.GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN !== '1'
          ? await openInSystemBrowser(targetUrl)
          : false;

      return jsonToolResponse({
        mode,
        factoryMissing: false,
        updated: upgraded.updated,
        addedScopes: upgraded.addedScopes,
        appId,
        installPageUrl,
        oauthStatus,
        ...(oauthError ? { oauthError } : {}),
        refreshTokenSaved,
        browserOpened: Boolean(browserOpened),
        state: await stateRuntime.buildStateForCall(db, loadConfig(), extra),
      });
    }
  );

  registerUiAction(
    'ui_channel_oauth_status',
    {
      title: 'UI Slack OAuth Session Status',
      description: 'App-only tool to inspect or cancel an in-flight local Slack OAuth session.',
      inputSchema: {
        action: z.enum(['status', 'cancel']).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const oauthStatus =
        args?.action === 'cancel' ? slackOAuthManager.cancel() : slackOAuthManager.getStatus();
      return jsonToolResponse({
        oauthStatus,
        state: await stateRuntime.buildStateForCall(db, cfg, extra),
      });
    }
  );

  registerUiAction(
    'ui_channel_start_user_oauth',
    {
      title: 'UI Start Personal Slack User OAuth',
      description:
        'App-only tool to authorize a personal Slack user token (user_scope) without modifying existing Bot credentials.',
      inputSchema: {
        subscriptionId: z.string().optional(),
        accountId: z.string().optional(),
        teamId: z.string().optional(),
        autoOpenBrowser: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const { cleanSubId, acct, secret, appId, resolvedTeamId } = await resolveSlackUserTarget(
        cfg,
        args
      );
      const clientId = String(secret.clientId || '').trim();
      const clientSecret = String(secret.clientSecret || '').trim();
      const factorySummary = getSafeSlackAppFactorySummary({
        db,
        cfg,
        teamId: resolvedTeamId,
      });

      if (!clientId || !clientSecret) {
        let scopesUpdated = false;
        if (factorySummary.configured && appId) {
          try {
            const redirectUriForScopes = resolveEffectiveOAuthRedirectUri({ cfg });
            const patch = await addMissingSlackBotScopes({
              db,
              teamId: factorySummary.teamId || resolvedTeamId,
              appId,
              targetScopes: [],
              targetUserScopes: SLACK_USER_SCOPES,
              redirectUri: redirectUriForScopes,
            });
            scopesUpdated = Boolean(
              patch?.updated &&
                (Array.isArray(patch?.addedUserScopes)
                  ? patch.addedUserScopes.length > 0
                  : true)
            );
          } catch {
            // Best-effort pre-patch; still return missing_credentials guide so user can paste xoxp-
          }
        }
        const urls = buildSlackAppPageUrls(appId);
        return jsonToolResponse({
          ok: false,
          authKind: 'user',
          mode: 'missing_credentials',
          appId: urls.appId,
          teamId: resolvedTeamId,
          factoryConfigured: Boolean(factorySummary.configured),
          factoryMissing: !factorySummary.configured,
          scopesUpdated,
          installPageUrl: urls.installPageUrl,
          generalPageUrl: urls.generalPageUrl,
          error:
            '当前 Bot 缺少 OAuth Client 凭证，请按下方指引直接粘贴 User OAuth Token (xoxp-...)，或补填 Client ID / Secret 自动完成个人授权。',
          state: await stateRuntime.buildStateForCall(db, cfg, extra),
        });
      }

      return launchSlackUserOAuth({
        db,
        cfg,
        extra,
        stateRuntime,
        cleanSubId,
        acct,
        resolvedTeamId,
        appId,
        clientId,
        clientSecret,
        factorySummary,
        autoOpenBrowser: args?.autoOpenBrowser === true,
      });
    }
  );

  registerUiAction(
    'ui_channel_save_user_token',
    {
      title: 'UI Save Personal Slack User Token',
      description:
        'App-only tool to verify and store a personal Slack User OAuth Token (xoxp-...) per workspace without touching Bot tokens.',
      inputSchema: {
        subscriptionId: z.string().optional(),
        accountId: z.string().optional(),
        teamId: z.string().optional(),
        userToken: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const { acct, secret, appId, resolvedTeamId: expectedTeamId } =
        await resolveSlackUserTarget(cfg, args);
      const userToken = String(args?.userToken || '').trim();

      if (!userToken) {
        return jsonToolResponse({
          ok: false,
          error: '请填写个人 Slack User OAuth Token (xoxp-...)',
          state: await stateRuntime.buildStateForCall(db, cfg, extra),
        });
      }
      if (!userToken.startsWith('xoxp-')) {
        return jsonToolResponse({
          ok: false,
          error:
            '个人 Slack 授权仅支持 User OAuth Token (xoxp-...)，请勿填写 Bot Token (xoxb-...)',
          state: await stateRuntime.buildStateForCall(db, cfg, extra),
        });
      }

      let verifiedUser;
      try {
        verifiedUser = await verifySlackUserCredentials({ userToken });
      } catch (err) {
        return jsonToolResponse({
          ok: false,
          error: err?.message || 'Slack User Token 验证失败',
          state: await stateRuntime.buildStateForCall(db, cfg, extra),
        });
      }

      const resolvedTeamId = slackTeamId(verifiedUser.teamId || expectedTeamId);
      if (!resolvedTeamId) {
        return jsonToolResponse({
          ok: false,
          error: 'Slack auth.test 未返回工作区 ID',
          state: await stateRuntime.buildStateForCall(db, cfg, extra),
        });
      }

      try {
        assertTeam(expectedTeamId, resolvedTeamId);
      } catch (err) {
        return jsonToolResponse({
          ok: false,
          errorCode: err?.code || 'SLACK_WORKSPACE_MISMATCH',
          error: err?.message || 'Slack 返回的工作区与目标工作区不符',
          state: await stateRuntime.buildStateForCall(db, cfg, extra),
        });
      }

      const grantedScopes = Array.isArray(verifiedUser.scopes)
        ? verifiedUser.scopes.map((s) => String(s || '').trim()).filter(Boolean)
        : [];
      if (!grantedScopes.includes('chat:write')) {
        return jsonToolResponse({
          ok: false,
          missingScopes: ['chat:write'],
          error:
            '当前 User Token 缺少 chat:write 权限，请在 Slack 应用 User Token Scopes 添加 chat:write 后重新安装并复制新的 xoxp- Token',
          state: await stateRuntime.buildStateForCall(db, cfg, extra),
        });
      }
      const missingFilesWrite = !grantedScopes.includes('files:write');

      const cachedUser =
        acct?.id && typeof db?.getChannelUser === 'function'
          ? db.getChannelUser(acct.id, verifiedUser.userId)
          : null;
      const displayName = String(
        cachedUser?.display_name ||
          cachedUser?.real_name ||
          verifiedUser.displayName ||
          verifiedUser.userName ||
          verifiedUser.userId
      ).trim();
      const resolvedTeamName = String(verifiedUser.teamName || acct?.workspaceName || '').trim();
      const cleanAppId = String(appId || acct?.appId || secret.appId || '').trim();

      setChannelSecret(slackUserSecretKey(resolvedTeamId), {
        userToken,
        userId: verifiedUser.userId,
        userName: verifiedUser.userName,
        displayName,
        teamId: resolvedTeamId,
        teamName: resolvedTeamName,
        scopes: grantedScopes,
        ...(cleanAppId ? { appId: cleanAppId } : {}),
      });
      cancelActiveUserOAuthForTeam(resolvedTeamId);

      return jsonToolResponse({
        ok: true,
        teamId: resolvedTeamId,
        userId: verifiedUser.userId,
        userName: verifiedUser.userName,
        displayName,
        scopes: grantedScopes,
        ...(missingFilesWrite
          ? {
              missingOptionalScopes: ['files:write'],
              warning:
                '已授权个人 Slack 身份（缺少 files:write 权限：可发送纯文本消息，发送图片或文件需补充该权限）',
            }
          : {}),
        state: await stateRuntime.buildStateForCall(db, loadConfig(), extra),
      });
    }
  );

  registerUiAction(
    'ui_channel_save_oauth_client',
    {
      title: 'UI Save Slack OAuth Client and Start User OAuth',
      description:
        'App-only tool to save clientId and clientSecret onto an existing Slack Bot secret without overwriting Bot tokens, then immediately launch personal user OAuth.',
      inputSchema: {
        subscriptionId: z.string().optional(),
        accountId: z.string().optional(),
        teamId: z.string().optional(),
        clientId: z.string(),
        clientSecret: z.string(),
        autoOpenBrowser: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const cleanClientId = String(args?.clientId || '').trim();
      const cleanClientSecret = String(args?.clientSecret || '').trim();
      if (!cleanClientId || !cleanClientSecret) {
        return jsonToolResponse({
          ok: false,
          error: '请填写完整的 Slack Client ID 与 Client Secret',
          state: await stateRuntime.buildStateForCall(db, cfg, extra),
        });
      }

      const { cleanSubId, acct, secret, appId, resolvedTeamId } = await resolveSlackUserTarget(
        cfg,
        args
      );
      if (!acct) {
        return jsonToolResponse({
          ok: false,
          error: '未找到已连接的 Slack Bot 账号，请先在渠道设置连接 Bot',
          state: await stateRuntime.buildStateForCall(db, cfg, extra),
        });
      }

      setChannelSecret(acct.id, {
        ...secret,
        clientId: cleanClientId,
        clientSecret: cleanClientSecret,
      });

      const factorySummary = getSafeSlackAppFactorySummary({
        db,
        cfg,
        teamId: resolvedTeamId,
      });

      return launchSlackUserOAuth({
        db,
        cfg,
        extra,
        stateRuntime,
        cleanSubId,
        acct,
        resolvedTeamId,
        appId,
        clientId: cleanClientId,
        clientSecret: cleanClientSecret,
        factorySummary,
        autoOpenBrowser: args?.autoOpenBrowser !== false,
        ignoreFactoryErrors: true,
        extraResponseFields: { clientSaved: true },
      });
    }
  );

  registerUiAction(
    'ui_channel_disconnect_user_oauth',
    {
      title: 'UI Disconnect Personal Slack User Auth',
      description: 'App-only tool to revoke/remove the saved personal Slack User Token for a workspace.',
      inputSchema: {
        teamId: z.string().optional(),
        accountId: z.string().optional(),
        subscriptionId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const cleanSubId = String(args?.subscriptionId || '').trim();
      const sub = cleanSubId
        ? (cfg.subscriptions || []).find((s) => s.id === cleanSubId) || null
        : null;
      const targetAcctId = String(args?.accountId || sub?.humanChannel?.accountId || '').trim();
      const acct = targetAcctId
        ? (cfg.channelAccounts || []).find((a) => a.id === targetAcctId && a.provider === 'slack') ||
          null
        : null;

      let resolvedTeamId = slackTeamId(args?.teamId) || slackTeamId(acct?.workspaceId);
      if (!resolvedTeamId) {
        resolvedTeamId = await resolveFactoryTarget(cfg, {
          teamId: args?.teamId,
          accountId: acct?.id,
          subscriptionId: cleanSubId,
        }).catch(() => '');
      }
      if (!resolvedTeamId) {
        const knownTeams = Object.keys(getSafeSlackUserAuthSummary());
        if (knownTeams.length === 1) {
          resolvedTeamId = knownTeams[0];
        }
      }

      let removed = false;
      if (resolvedTeamId) {
        removed = deleteChannelSecret(slackUserSecretKey(resolvedTeamId));
      }
      const activeOAuth = slackOAuthManager.getStatus();
      if (
        activeOAuth?.authKind === 'user' &&
        (activeOAuth.status === 'waiting' || activeOAuth.status === 'exchanging') &&
        (!resolvedTeamId || !activeOAuth.teamId || activeOAuth.teamId === resolvedTeamId)
      ) {
        slackOAuthManager.cancel();
      }

      return jsonToolResponse({
        ok: true,
        removed,
        teamId: resolvedTeamId,
        state: await stateRuntime.buildStateForCall(db, loadConfig(), extra),
      });
    }
  );
}
