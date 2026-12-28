import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  SLACK_APP_FACTORY_SECRET_KEY,
  SLACK_BOT_SCOPES,
  SLACK_USER_AUTH_PREFIX,
  SLACK_USER_SCOPES,
  addMissingSlackBotScopes,
  buildSlackAppManifest,
  buildSlackOAuthAuthorizeUrl,
  createSlackOAuthSessionManager,
  exchangeSlackOAuthCode,
  getChannelSecret,
  getSafeSlackUserAuthSummary,
  getSlackMessagePermalink,
  pollControlChannels,
  readControlChannelHistory,
  relayAssistantChannelReply,
  sendControlChannelMessage,
  setChannelSecret,
  slackAdapter,
  slackUserSecretKey,
} from '../src/shared/channels/index.mjs';
import { createDefaultConfig, saveConfig, upsertChannelAccount } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { createUiTestHarness } from './helpers/ui-harness.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function makeTempEnv(prefix = 'gtd-user-auth-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const cfgPath = path.join(dir, 'config.json');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const db = new DispatchDb(dbPath);
  return {
    dir,
    dbPath,
    cfgPath,
    secretsPath,
    db,
    cleanup: () => {
      try {
        db.close();
      } catch {
        // ignore close error
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeSlackJson(data, headers = {}) {
  const hdrs = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: true,
    status: 200,
    headers: { get: (k) => hdrs.get(String(k || '').toLowerCase()) || null },
    json: async () => data,
  };
}

function makeControlSetup(env, { workspaceId = 'T_WS_1', includeUserAuth = false } = {}) {
  setChannelSecret(
    'acct-ctrl',
    {
      botToken: 'xoxb-mock-bot-token',
      appId: 'A_CTRL_01',
      clientId: 'C_CTRL_01',
      clientSecret: 'S_CTRL_01',
    },
    env.secretsPath
  );
  if (includeUserAuth) {
    setChannelSecret(
      slackUserSecretKey(workspaceId),
      {
        userToken: 'xoxp-mock-user-token',
        userId: 'U_HUMAN_ME',
        userName: 'alice',
        displayName: 'Alice Zhang',
        teamId: workspaceId,
        teamName: 'AcmeWS',
        scopes: ['chat:write', 'files:write'],
        appId: 'A_CTRL_01',
      },
      env.secretsPath
    );
  }
  let cfg = createDefaultConfig();
  cfg.dispatchEnabled = true;
  cfg.repos.push({
    id: 'repo:acme/app',
    repo: 'acme/app',
    alias: 'app',
    localPath: '',
    enabled: true,
    factoryConfigPath: '',
    allowSelfWakeMarkers: true,
  });
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-ctrl',
    provider: 'slack',
    label: 'Acme Control',
    workspaceId,
    workspaceName: 'AcmeWS',
    accountId: 'U_BOT',
    botId: 'B_BOT',
    appId: 'A_CTRL_01',
    accountName: 'control-bot',
    tokenMask: 'xoxb-***oken',
    scopes: [...SLACK_BOT_SCOPES],
  }).config;
  cfg.subscriptions.push({
    id: 'sub:acme__app:control',
    repo: 'acme/app',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    routeMode: 'per-role',
    conversationId: 'conv-ctrl-1',
    maxConcurrent: 1,
    humanChannel: {
      enabled: true,
      provider: 'slack',
      accountId: 'acct-ctrl',
      channelId: 'C_CTRL',
      channelName: 'ctrl-acme-app',
      triggerMode: 'mention',
      notifyOnEscalation: true,
    },
  });
  return cfg;
}

function startMcpStdioClient({ dataDir, preloadPath = '' }) {
  const serverPath = path.join(PROJECT_ROOT, 'src', 'server', 'mcp-server.mjs');
  const nodeArgs = preloadPath
    ? ['--import', pathToFileURL(preloadPath).href, serverPath]
    : [serverPath];
  const childEnv = {
    ...process.env,
    GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
    GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN: '1',
  };
  for (const key of [
    'ANTIGRAVITY_CONVERSATION_ID',
    'ANTIGRAVITY_PROJECT_ID',
    'CLAUDE_CODE_SESSION_ID',
    'CODEX_THREAD_ID',
    'GTD_CONVERSATION_ID',
    'MCP_CONVERSATION_ID',
    'GTD_HOST',
  ]) {
    delete childEnv[key];
  }
  const child = spawn(process.execPath, nodeArgs, {
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  const pending = new Map();

  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`RPC timeout for ${method}`)), 8000);
      pending.set(id, (msg) => {
        clearTimeout(t);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  return {
    child,
    rpc,
    async init() {
      const initRes = await rpc(1, 'initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'slack-user-auth-test', version: '1.0.0' },
      });
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`
      );
      return initRes;
    },
    async close() {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        child.once('exit', resolve);
        setTimeout(resolve, 1000);
      });
    },
  };
}

test('Manifest & Scopes: SLACK_USER_SCOPES is included in manifest and patched by addMissingSlackBotScopes', async () => {
  assert.deepEqual(SLACK_USER_SCOPES, ['chat:write', 'files:write']);
  const manifest = buildSlackAppManifest({ appName: 'Control', socketMode: true });
  assert.deepEqual(manifest.oauth_config.scopes.user, ['chat:write', 'files:write']);
  assert.deepEqual(manifest.oauth_config.scopes.bot, SLACK_BOT_SCOPES);

  const env = makeTempEnv('gtd-user-scopes-');
  try {
    setChannelSecret(
      `${SLACK_APP_FACTORY_SECRET_KEY}:T_PATCH`,
      {
        teamId: 'T_PATCH',
        configToken: 'xoxe-mock-cfg',
        configRefreshToken: 'xoxe-mock-ref',
        expiresAt: Date.now() + 3600_000,
      },
      env.secretsPath
    );

    let updatedManifest = null;
    const patch1 = await addMissingSlackBotScopes({
      db: env.db,
      appId: 'A_LEGACY_USER',
      teamId: 'T_PATCH',
      secretsPath: env.secretsPath,
      fetchFn: async (url, init) => {
        if (String(url).endsWith('/apps.manifest.export')) {
          return makeSlackJson({
            ok: true,
            manifest: {
              display_information: { name: 'Control' },
              oauth_config: {
                scopes: { bot: [...SLACK_BOT_SCOPES] },
              },
            },
          });
        }
        if (String(url).endsWith('/apps.manifest.update')) {
          const body = JSON.parse(String(init.body || '{}'));
          updatedManifest = JSON.parse(body.manifest);
          return makeSlackJson({ ok: true });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    assert.equal(patch1.updated, true);
    assert.deepEqual(patch1.addedScopes, []);
    assert.deepEqual(patch1.addedUserScopes, ['chat:write', 'files:write']);
    assert.deepEqual(updatedManifest.oauth_config.scopes.user, ['chat:write', 'files:write']);

    const patch2 = await addMissingSlackBotScopes({
      db: env.db,
      appId: 'A_LEGACY_USER',
      teamId: 'T_PATCH',
      secretsPath: env.secretsPath,
      fetchFn: async (url) => {
        if (String(url).endsWith('/apps.manifest.export')) {
          return makeSlackJson({
            ok: true,
            manifest: updatedManifest,
          });
        }
        throw new Error(`Unexpected URL on up-to-date manifest: ${url}`);
      },
    });
    assert.equal(patch2.updated, false);
    assert.deepEqual(patch2.addedUserScopes, []);
  } finally {
    env.cleanup();
  }
});

test('OAuth & Secret Store: pure user_scope URL, authed_user.access_token exchange, team check, and sanitized summary', async () => {
  const userAuthUrl = buildSlackOAuthAuthorizeUrl({
    teamId: 'T_USER_9',
    clientId: 'C_9',
    redirectUri: 'https://yuec.github.io/github-task-dispatch/oauth-callback.html',
    state: 'st_user_9',
    botScopes: [],
    userScopes: SLACK_USER_SCOPES,
  });
  const parsedUrl = new URL(userAuthUrl);
  assert.equal(parsedUrl.searchParams.get('scope'), null);
  assert.equal(parsedUrl.searchParams.get('user_scope'), 'chat:write,files:write');
  assert.equal(parsedUrl.searchParams.get('team'), 'T_USER_9');

  const exchanged = await exchangeSlackOAuthCode({
    clientId: 'C_9',
    clientSecret: 'S_9',
    code: 'code-user-only',
    redirectUri: 'https://yuec.github.io/github-task-dispatch/oauth-callback.html',
    fetchFn: async () =>
      makeSlackJson({
        ok: true,
        app_id: 'A_9',
        team: { id: 'T_USER_9', name: 'Workspace Nine' },
        authed_user: {
          id: 'U_USER_9',
          scope: 'chat:write,files:write',
          access_token: 'xoxp-mock-user-nine',
          token_type: 'user',
        },
      }),
  });
  assert.equal(exchanged.accessToken, '');
  assert.equal(exchanged.authedUser.id, 'U_USER_9');
  assert.equal(exchanged.authedUser.accessToken, 'xoxp-mock-user-nine');
  assert.deepEqual(exchanged.authedUser.scope, ['chat:write', 'files:write']);

  const env = makeTempEnv('gtd-user-oauth-mgr-');
  const mgr = createSlackOAuthSessionManager({
    onAuthorized: async ({ authKind, authedUser, teamId }) => {
      assert.equal(authKind, 'user');
      setChannelSecret(
        slackUserSecretKey(teamId),
        {
          userToken: authedUser.accessToken,
          userId: authedUser.id,
          userName: 'alice',
          displayName: 'Alice',
          teamId,
          teamName: 'Workspace Nine',
          scopes: authedUser.scope,
        },
        env.secretsPath
      );
      return {
        authKind: 'user',
        teamId,
        userId: authedUser.id,
        displayName: 'Alice',
      };
    },
  });

  try {
    // Mismatched workspace team in OAuth callback is rejected cleanly
    const startedMismatch = await mgr.start({
      authKind: 'user',
      teamId: 'T_EXPECTED',
      clientId: 'C_9',
      clientSecret: 'S_9',
      appId: 'A_9',
      redirectUri: 'https://yuec.github.io/github-task-dispatch/oauth-callback.html',
      fetchFn: async () =>
        makeSlackJson({
          ok: true,
          app_id: 'A_9',
          team: { id: 'T_OTHER', name: 'Wrong WS' },
          authed_user: {
            id: 'U_WRONG',
            scope: 'chat:write',
            access_token: 'xoxp-mock-wrong-team',
          },
        }),
    });
    const mismatchState = new URL(startedMismatch.authorizeUrl).searchParams.get('state');
    const cbBadRes = await fetch(
      `${startedMismatch.localCallbackUrl}?code=c1&state=${encodeURIComponent(mismatchState)}`
    );
    assert.equal(cbBadRes.status, 500);
    assert.equal(mgr.getStatus().status, 'failed');
    assert.equal(getChannelSecret(`${SLACK_USER_AUTH_PREFIX}T_OTHER`, env.secretsPath), null);

    // Matching workspace succeeds & getSafeSlackUserAuthSummary never exposes userToken
    const startedOk = await mgr.start({
      authKind: 'user',
      teamId: 'T_USER_9',
      clientId: 'C_9',
      clientSecret: 'S_9',
      appId: 'A_9',
      redirectUri: 'https://yuec.github.io/github-task-dispatch/oauth-callback.html',
      fetchFn: async () =>
        makeSlackJson({
          ok: true,
          app_id: 'A_9',
          team: { id: 'T_USER_9', name: 'Workspace Nine' },
          authed_user: {
            id: 'U_USER_9',
            scope: 'chat:write,files:write',
            access_token: 'xoxp-mock-user-nine',
          },
        }),
    });
    const okState = new URL(startedOk.authorizeUrl).searchParams.get('state');
    const cbOkRes = await fetch(
      `${startedOk.localCallbackUrl}?code=c2&state=${encodeURIComponent(okState)}`
    );
    assert.equal(cbOkRes.status, 200);
    assert.equal(mgr.getStatus().status, 'succeeded');
    assert.equal(mgr.getStatus().authKind, 'user');
    assert.equal(JSON.stringify(mgr.getStatus()).includes('xoxp-mock-user-nine'), false);

    const safeMap = getSafeSlackUserAuthSummary(env.secretsPath);
    assert.equal(safeMap.T_USER_9.authorized, true);
    assert.equal(safeMap.T_USER_9.userId, 'U_USER_9');
    assert.equal(safeMap.T_USER_9.displayName, 'Alice');
    assert.deepEqual(safeMap.T_USER_9.scopes, ['chat:write', 'files:write']);
    assert.equal('userToken' in safeMap.T_USER_9, false);
    assert.equal(JSON.stringify(safeMap).includes('xoxp-mock-user-nine'), false);
  } finally {
    mgr.close();
    env.cleanup();
  }
});

test('Messaging & Engine: fail-closed asUser/ui_sent, inbound identity persistence, no false bot classification, polling echo, and getSlackMessagePermalink', async () => {
  // 1. sendSlackMessage({ asUser: true }) fails closed without calling fetch
  let fetchCalled = false;
  await assert.rejects(
    () =>
      slackAdapter.sendMessage(
        { botToken: 'xoxb-mock-bot-only' },
        {
          channelId: 'C_1',
          text: 'Hello',
          asUser: true,
          fetchFn: async () => {
            fetchCalled = true;
            return makeSlackJson({ ok: true });
          },
        }
      ),
    (err) => err.needsUserAuth === true && err.code === 'SLACK_USER_AUTH_REQUIRED'
  );
  assert.equal(fetchCalled, false, 'asUser: true must NEVER fall back to botToken');

  // 2. slackAdapter.sendMessage({ asUser: true }) uses userToken explicitly
  const sentHeaders = [];
  const asUserRes = await slackAdapter.sendMessage(
    { botToken: 'xoxb-mock-bot', userToken: 'xoxp-mock-user' },
    {
      channelId: 'C_1',
      threadId: '1700.100',
      text: 'Human reply',
      asUser: true,
      fetchFn: async (url, init) => {
        sentHeaders.push({ url: String(url), auth: init?.headers?.Authorization });
        return makeSlackJson({
          ok: true,
          channel: 'C_1',
          ts: '1700.101',
          message: { thread_ts: '1700.100' },
        });
      },
    }
  );
  assert.equal(asUserRes.ok, true);
  assert.equal(sentHeaders[0].auth, 'Bearer xoxp-mock-user');

  // 3. sendControlChannelMessage({ source: 'ui_sent' }) fail-closed when missing userToken
  const envNoAuth = makeTempEnv('gtd-no-user-auth-');
  try {
    const cfgNoAuth = makeControlSetup(envNoAuth, { includeUserAuth: false });
    let providerSent = false;
    const failRes = await sendControlChannelMessage(envNoAuth.db, cfgNoAuth, {
      subscriptionId: 'sub:acme__app:control',
      threadId: '1700.100',
      text: 'Should not use bot',
      source: 'ui_sent',
      secretsPath: envNoAuth.secretsPath,
      fetchFn: async () => {
        providerSent = true;
        return makeSlackJson({ ok: true });
      },
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.needsUserAuth, true);
    assert.equal(providerSent, false);
  } finally {
    envNoAuth.cleanup();
  }

  // 4. sendControlChannelMessage({ source: 'ui_sent' }) with userToken persists human row,
  //    does NOT clear active assistant status or mark white_check_mark, does NOT suppress relayAssistantChannelReply,
  //    and subsequent polling echo for the same messageId still enqueues into channel_inbox
  const env = makeTempEnv('gtd-ui-sent-semantic-');
  try {
    const cfg = makeControlSetup(env, { includeUserAuth: true });
    const apiCalls = [];
    const mockFetch = async (url, init) => {
      const u = String(url);
      const pathname = new URL(u).pathname;
      const method = pathname.split('/').pop();
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      apiCalls.push({ method, auth: init?.headers?.Authorization || '', body });
      if (method === 'agents.sessions.setStatus' || method === 'reactions.add') {
        return makeSlackJson({ ok: true });
      }
      if (method === 'chat.postMessage') {
        return makeSlackJson({
          ok: true,
          channel: body.channel,
          ts: '1700.201',
          message: { thread_ts: body.thread_ts || '' },
        });
      }
      if (method === 'conversations.history') {
        return makeSlackJson({
          ok: true,
          messages: [
            {
              type: 'message',
              user: 'U_HUMAN_ME',
              text: '<@U_BOT> Follow up from sidebar',
              ts: '1700.201',
              thread_ts: '1700.200',
            },
          ],
          has_more: false,
        });
      }
      if (method === 'conversations.replies') {
        return makeSlackJson({
          ok: true,
          messages: [
            {
              type: 'message',
              user: 'U_HUMAN_ME',
              text: 'Initial prompt',
              ts: '1700.200',
            },
            {
              type: 'message',
              user: 'U_HUMAN_ME',
              text: '<@U_BOT> Follow up from sidebar',
              ts: '1700.201',
              thread_ts: '1700.200',
            },
          ],
          has_more: false,
        });
      }
      if (method === 'users.info') {
        return makeSlackJson({
          ok: true,
          user: { id: 'U_HUMAN_ME', name: 'alice', profile: { display_name: 'Alice Zhang' } },
        });
      }
      if (method === 'chat.getPermalink') {
        return makeSlackJson({
          ok: true,
          channel: 'C_CTRL',
          permalink: 'https://acme.slack.com/archives/C_CTRL/p1700200000000000',
        });
      }
      throw new Error(`Unexpected Slack API call: ${u}`);
    };

    // Seed active assistant thread status & cursor before ui_sent
    env.db.setKv('slack_active_assistant_threads', {
      'sub:acme__app:control::slack::C_CTRL::1700.200': {
        active: true,
        updatedAt: Date.now(),
      },
    });
    env.db.upsertChannelCursor('sub:acme__app:control', 'slack', 'C_CTRL', {
      cursor: '1700.200',
      seededCursor: '1700.200',
      nowMs: Date.now(),
    });
    env.db.upsertChannelMessages('sub:acme__app:control', 'slack', 'C_CTRL', [
      {
        messageId: '1700.200',
        threadId: '',
        channelId: 'C_CTRL',
        senderId: 'U_HUMAN_ME',
        senderName: 'Alice Zhang',
        isBot: false,
        direction: 'inbound',
        text: '@control Initial prompt',
        createdAtMs: 1700_000,
      },
    ]);

    const uiSentRes = await sendControlChannelMessage(env.db, cfg, {
      subscriptionId: 'sub:acme__app:control',
      threadId: '1700.200',
      text: '@control-bot Follow up from sidebar',
      source: 'ui_sent',
      fetchFn: mockFetch,
      sleepFn: async () => {},
      secretsPath: env.secretsPath,
    });
    assert.equal(uiSentRes.ok, true);
    assert.equal(uiSentRes.messageId, '1700.201');

    const postCall = apiCalls.find((c) => c.method === 'chat.postMessage');
    assert.equal(postCall.auth, 'Bearer xoxp-mock-user-token');

    // Stored message must be human inbound (not bot)
    const rows = env.db.listChannelMessages({
      subscriptionId: 'sub:acme__app:control',
      provider: 'slack',
      channelId: 'C_CTRL',
      threadId: '1700.200',
      limit: 20,
    });
    const sentRow = rows.find((r) => r.message_id === '1700.201');
    assert.ok(sentRow);
    assert.equal(Boolean(sentRow.is_bot), false);
    assert.equal(sentRow.direction, 'inbound');
    assert.equal(sentRow.bot_id, '');
    assert.equal(sentRow.sender_id, 'U_HUMAN_ME');
    assert.equal(sentRow.sender_name, 'Alice Zhang');
    assert.equal(sentRow.raw?.source, 'ui_sent');

    // Must NOT clear assistant status or add white_check_mark
    assert.equal(
      apiCalls.some((c) => c.method === 'agents.sessions.setStatus'),
      false,
      'ui_sent human message must NOT clear assistant thinking status'
    );
    assert.equal(
      apiCalls.some((c) => c.method === 'reactions.add' && c.body.name === 'white_check_mark'),
      false,
      'ui_sent human message must NOT add white_check_mark'
    );

    // Must NOT suppress relayAssistantChannelReply
    const relayRes = await relayAssistantChannelReply(env.db, cfg, {
      subscriptionId: 'sub:acme__app:control',
      provider: 'slack',
      channelId: 'C_CTRL',
      threadId: '1700.200',
      text: 'Control agent reply after human ui_sent',
      fetchFn: mockFetch,
      sleepFn: async () => {},
      secretsPath: env.secretsPath,
    });
    assert.equal(relayRes.ok, true);
    assert.equal(relayRes.duplicate, false);
    const botPost = apiCalls.filter((c) => c.method === 'chat.postMessage' && c.auth === 'Bearer xoxb-mock-bot-token');
    assert.equal(botPost.length, 1);

    // Polling echo for 1700.201 must still enqueue to channel_inbox and dispatch
    const pollRes = await pollControlChannels(env.db, cfg, {
      fetchFn: mockFetch,
      sleepFn: async () => {},
      secretsPath: env.secretsPath,
      skipInboxDrain: true,
    });
    assert.equal(pollRes[0].enqueuedCount, 1);
    const inboxItem = env.db.getChannelInboxByEventKey(
      'ch:slack:sub:acme__app:control:C_CTRL:1700.201'
    );
    assert.ok(inboxItem, 'Slack echo of ui_sent message must enqueue into channel_inbox');
    assert.equal(inboxItem.sender_id, 'U_HUMAN_ME');

    // getSlackMessagePermalink success & error handling
    const permRes = await getSlackMessagePermalink(
      { botToken: 'xoxb-mock-bot-token' },
      { channelId: 'C_CTRL', messageId: '1700.200', fetchFn: mockFetch }
    );
    assert.equal(permRes.ok, true);
    assert.equal(permRes.permalink, 'https://acme.slack.com/archives/C_CTRL/p1700200000000000');

    await assert.rejects(
      () =>
        getSlackMessagePermalink(
          { botToken: 'xoxb-mock-bot-token' },
          {
            channelId: 'C_CTRL',
            messageId: '1700.999',
            fetchFn: async () => makeSlackJson({ ok: false, error: 'message_not_found' }),
          }
        ),
      /message_not_found/
    );
    await assert.rejects(
      () =>
        getSlackMessagePermalink(
          { botToken: 'xoxb-mock-bot-token' },
          {
            channelId: 'C_CTRL',
            messageId: '1700.999',
            fetchFn: async () => makeSlackJson({ ok: true, permalink: 'javascript:alert(1)' }),
          }
        ),
      /协议/
    );
  } finally {
    env.cleanup();
  }
});

test('MCP stdio: user OAuth lifecycle, zero token leak, ui_sent vs agent_sent separation, getPermalink, and disconnect', async () => {
  const env = makeTempEnv('gtd-mcp-user-auth-');
  const preloadPath = path.join(env.dir, 'preload-slack.mjs');
  const logPath = path.join(env.dir, 'calls.jsonl');
  fs.writeFileSync(
    preloadPath,
    `
    import fs from 'node:fs';
    const logPath = ${JSON.stringify(logPath)};
    function jsonRes(obj, headers = {}) {
      const m = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => m.get(String(k || '').toLowerCase()) || null },
        json: async () => obj,
      };
    }
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const auth = String(init?.headers?.Authorization || init?.headers?.authorization || '');
      fs.appendFileSync(logPath, JSON.stringify({ url: u, auth, body: String(init?.body || '') }) + '\\n');
      if (u.endsWith('/apps.manifest.export')) {
        return jsonRes({
          ok: true,
          manifest: {
            display_information: { name: 'Control' },
            oauth_config: {
              redirect_urls: ['https://yuec.github.io/github-task-dispatch/oauth-callback.html'],
              scopes: { bot: ${JSON.stringify(SLACK_BOT_SCOPES)}, user: ${JSON.stringify(SLACK_USER_SCOPES)} },
            },
          },
        });
      }
      if (u.endsWith('/oauth.v2.access')) {
        return jsonRes({
          ok: true,
          app_id: 'A_MCP_U1',
          team: { id: 'T_MCP_USER', name: 'McpTeam' },
          authed_user: {
            id: 'U_MCP_ALICE',
            scope: 'chat:write,files:write',
            access_token: 'xoxp-mock-mcp-user-secret',
          },
        });
      }
      if (u.endsWith('/auth.test')) {
        if (auth.includes('xoxp-mock-mcp-user-secret')) {
          return jsonRes(
            {
              ok: true,
              user_id: 'U_MCP_ALICE',
              user: 'alice',
              team_id: 'T_MCP_USER',
              team: 'McpTeam',
            },
            { 'x-oauth-scopes': 'chat:write,files:write' }
          );
        }
        return jsonRes({
          ok: true,
          user_id: 'U_BOT',
          bot_id: 'B_BOT',
          user: 'control-bot',
          team_id: 'T_MCP_USER',
          team: 'McpTeam',
        });
      }
      if (u.endsWith('/chat.postMessage')) {
        const body = JSON.parse(String(init?.body || '{}'));
        return jsonRes({
          ok: true,
          channel: body.channel,
          ts: auth.includes('xoxp-') ? '1700.501' : '1700.502',
          message: { thread_ts: body.thread_ts || '' },
        });
      }
      if (u.includes('/chat.getPermalink')) {
        return jsonRes({
          ok: true,
          channel: 'C_MCP_1',
          permalink: 'https://mcpteam.slack.com/archives/C_MCP_1/p1700500000000000',
        });
      }
      if (u.includes('/users.info')) {
        return jsonRes({ ok: true, user: { id: 'U_MCP_ALICE', name: 'alice', real_name: 'Alice MCP' } });
      }
      return jsonRes({ ok: true });
    };
    `
  );

  let cfg = createDefaultConfig();
  cfg.repos.push({ repo: 'acme/mcp', alias: 'mcp', enabled: true });
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-mcp',
    provider: 'slack',
    workspaceId: 'T_MCP_USER',
    workspaceName: 'McpTeam',
    accountId: 'U_BOT',
    botId: 'B_BOT',
    appId: 'A_MCP_U1',
    accountName: 'control-bot',
    scopes: [...SLACK_BOT_SCOPES],
  }).config;
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-manual',
    provider: 'slack',
    workspaceId: 'T_MANUAL',
    workspaceName: 'ManualTeam',
    accountId: 'U_BOT_M',
    botId: 'B_BOT_M',
    accountName: 'manual-bot',
    scopes: [...SLACK_BOT_SCOPES],
  }).config;
  cfg.subscriptions.push(
    {
      id: 'sub:acme__mcp:control',
      repo: 'acme/mcp',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      conversationId: 'conv-panel-1',
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-mcp',
        channelId: 'C_MCP_1',
      },
    },
    {
      id: 'sub:acme__manual:control',
      repo: 'acme/manual',
      name: 'Control Manual',
      unit: 'Control',
      role: 'control',
      enabled: true,
      conversationId: 'conv-panel-1',
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-manual',
        channelId: 'C_MAN_1',
      },
    }
  );
  saveConfig(cfg, env.cfgPath);
  setChannelSecret(
    'acct-mcp',
    {
      botToken: 'xoxb-mock-mcp-bot',
      appId: 'A_MCP_U1',
      clientId: 'C_MCP_1',
      clientSecret: 'S_MCP_SECRET',
    },
    env.secretsPath
  );
  setChannelSecret('acct-manual', { botToken: 'xoxb-mock-manual-bot' }, env.secretsPath);
  env.db.setKv('identify_nonces', {
    'nonce-panel-1': {
      nonce: 'nonce-panel-1',
      conversationId: 'conv-panel-1',
      repo: 'acme/mcp',
      identifiedAt: Date.now(),
    },
  });

  const client = startMcpStdioClient({ dataDir: env.dir, preloadPath });
  try {
    await client.init();

    // 1. Verify strictly 5 MCP tools remain
    const toolsRes = await client.rpc(2, 'tools/list', {});
    assert.equal(toolsRes.result?.tools?.length, 5);

    // 2. Manual bot without clientId/clientSecret returns missing_credentials cleanly
    const manualRes = await client.rpc(3, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_start_user_oauth',
        params: { subscriptionId: 'sub:acme__manual:control', autoOpenBrowser: true },
      },
    });
    assert.equal(manualRes.result?.structuredContent?.ok, false);
    assert.equal(manualRes.result?.structuredContent?.mode, 'missing_credentials');
    assert.equal(manualRes.result?.structuredContent?.factoryMissing, true);

    // 3. UI send (with identifyNonce) before user OAuth fails closed with needsUserAuth: true
    const preAuthSend = await client.rpc(4, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_send_message',
        identifyNonce: 'nonce-panel-1',
        params: {
          subscriptionId: 'sub:acme__mcp:control',
          threadId: '1700.500',
          text: 'Must fail closed before user auth',
        },
      },
    });
    assert.equal(preAuthSend.result?.structuredContent?.ok, false);
    assert.equal(preAuthSend.result?.structuredContent?.needsUserAuth, true);

    // 4. Start user OAuth and complete callback
    const startRes = await client.rpc(5, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_start_user_oauth',
        params: { subscriptionId: 'sub:acme__mcp:control', autoOpenBrowser: true },
      },
    });
    const startPayload = startRes.result?.structuredContent;
    assert.equal(startPayload.ok, true);
    assert.equal(startPayload.mode, 'oauth');
    assert.equal(startPayload.oauthStatus?.authKind, 'user');
    const authUrl = new URL(startPayload.oauthStatus.authorizeUrl);
    assert.equal(authUrl.searchParams.get('scope'), null);
    assert.equal(authUrl.searchParams.get('user_scope'), 'chat:write,files:write');

    const cbRes = await fetch(
      `${startPayload.oauthStatus.localCallbackUrl}?code=mcp_u_code&state=${encodeURIComponent(
        authUrl.searchParams.get('state')
      )}`
    );
    assert.equal(cbRes.status, 200);

    // 5. ui_get_state exposes sanitized channelUserAuth without userToken and preserves botToken
    const stateRes = await client.rpc(6, 'tools/call', {
      name: 'ui_get_state',
      arguments: {},
    });
    const uiState = stateRes.result?.structuredContent;
    assert.equal(uiState.channelUserAuth?.slack?.T_MCP_USER?.authorized, true);
    assert.equal(uiState.channelUserAuth?.slack?.T_MCP_USER?.userId, 'U_MCP_ALICE');
    assert.equal(JSON.stringify(uiState).includes('xoxp-mock-mcp-user-secret'), false);
    assert.equal(JSON.stringify(uiState).includes('xoxb-mock-mcp-bot'), false);
    assert.equal(JSON.stringify(uiState).includes('S_MCP_SECRET'), false);
    assert.equal(getChannelSecret('acct-mcp', env.secretsPath)?.botToken, 'xoxb-mock-mcp-bot');

    // 6. ui_channel_send_message with identifyNonce uses userToken and writes human row
    const humanSend = await client.rpc(7, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_send_message',
        identifyNonce: 'nonce-panel-1',
        params: {
          subscriptionId: 'sub:acme__mcp:control',
          threadId: '1700.500',
          text: 'Sent as Alice',
        },
      },
    });
    assert.equal(humanSend.result?.structuredContent?.ok, true);
    assert.equal(humanSend.result?.structuredContent?.sent?.messageId, '1700.501');

    // 7. ui_channel_send_message without identifyNonce uses botToken
    const botSend = await client.rpc(8, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_send_message',
        params: {
          subscriptionId: 'sub:acme__mcp:control',
          threadId: '1700.500',
          text: 'Sent as Bot',
        },
      },
    });
    assert.equal(botSend.result?.structuredContent?.ok, true);
    assert.equal(botSend.result?.structuredContent?.sent?.messageId, '1700.502');

    // 8. ui_channel_get_permalink resolves native Slack URL
    const permRes = await client.rpc(9, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_get_permalink',
        params: {
          subscriptionId: 'sub:acme__mcp:control',
          channelId: 'C_MCP_1',
          messageId: '1700.500',
        },
      },
    });
    assert.equal(permRes.result?.structuredContent?.ok, true);
    assert.equal(
      permRes.result?.structuredContent?.permalink,
      'https://mcpteam.slack.com/archives/C_MCP_1/p1700500000000000'
    );

    // 9. ui_channel_disconnect_user_oauth removes user secret without touching botToken
    const discRes = await client.rpc(10, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_disconnect_user_oauth',
        params: { subscriptionId: 'sub:acme__mcp:control' },
      },
    });
    assert.equal(discRes.result?.structuredContent?.ok, true);
    assert.equal(discRes.result?.structuredContent?.removed, true);
    assert.equal(discRes.result?.structuredContent?.state?.channelUserAuth?.slack?.T_MCP_USER, undefined);
    assert.equal(getChannelSecret('acct-mcp', env.secretsPath)?.botToken, 'xoxb-mock-mcp-bot');
  } finally {
    await client.close();
    const logs = fs
      .readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    const postCalls = logs.filter((l) => l.url.endsWith('/chat.postMessage'));
    assert.equal(postCalls.length, 2);
    assert.equal(postCalls[0].auth, 'Bearer xoxp-mock-mcp-user-secret');
    assert.equal(postCalls[1].auth, 'Bearer xoxb-mock-mcp-bot');
    env.cleanup();
  }
});

test('UI: ChannelThreadSheet external link, ChannelComposer unauthorized/authorized dual states, and SlackChannelDialog user auth revoke', async (t) => {
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = () => 0;
  t.after(() => {
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
  });
  const harness = createUiTestHarness(t, { prefix: 'gtd-user-auth-ui-' });
  const ui = await harness.loadBundle({
    entryCode: `
      export { ToastProvider, useToast } from '@/components/ui/toaster';
      export { TooltipProvider } from '@/components/ui/tooltip';
      export { ChannelComposer, ChannelThreadSheet } from '@/components/ChannelMessageShared';
      export { SlackChannelPanel } from '@/components/slack/SlackChannelPanel';
    `,
  });

  const wrapProviders = (child) =>
    ui.createElement(ui.ToastProvider, null, ui.createElement(ui.TooltipProvider, null, child));

  const flushUi = async (mounted) => {
    await new Promise((r) => setTimeout(r, 20));
    mounted.settle();
  };

  const openedUrls = [];
  const toolCalls = [];

  // 1. ChannelThreadSheet header "在 Slack 打开" + unauthorized ChannelComposer inside
  const sheetMounted = await harness.mount(
    (props) => wrapProviders(ui.createElement(ui.ChannelThreadSheet, props)),
    {
      open: true,
      onOpenChange: () => {},
      subscriptionId: 'sub:acme__app:control',
      channelId: 'C_CTRL',
      channelName: 'ctrl-app',
      threadId: '1700.100',
      repo: 'acme/app',
      knownUsers: [],
      userAuth: null,
      previews: {},
      onLoadAttachment: () => {},
      onPreviewImage: () => {},
      onEnsurePreviews: () => {},
      onOpenExternalUrl: async (url) => {
        openedUrls.push(url);
        return true;
      },
      callUiTool: async (name, args) => {
        toolCalls.push({ name, args });
        if (name === 'ui_channel_list_messages') {
          return { messages: [], knownUsers: [], hasMore: false };
        }
        if (name === 'ui_channel_get_permalink') {
          return {
            ok: true,
            channelId: 'C_CTRL',
            messageId: '1700.100',
            permalink: 'https://acme.slack.com/archives/C_CTRL/p1700100000000000',
          };
        }
        if (name === 'ui_channel_start_user_oauth') {
          return {
            ok: true,
            mode: 'oauth',
            authKind: 'user',
            browserOpened: true,
            oauthStatus: {
              status: 'waiting',
              authKind: 'user',
              subscriptionId: 'sub:acme__app:control',
              teamId: 'T_1',
              appId: 'A_1',
              botName: 'Control',
              label: '',
              socketMode: false,
              authorizeUrl: 'https://slack.com/oauth/v2/authorize?user_scope=chat:write,files:write',
              redirectUri: 'https://yuec.github.io/github-task-dispatch/oauth-callback.html',
              localCallbackUrl: 'http://127.0.0.1:41234/oauth/callback',
              port: 41234,
              error: '',
              accountRecordId: 'acct-1',
              accountName: '',
              workspaceName: '',
              expiresAt: Date.now() + 60_000,
              updatedAt: Date.now(),
            },
          };
        }
        if (name === 'ui_channel_oauth_status' && args?.action === 'cancel') {
          return { oauthStatus: { status: 'cancelled', authKind: 'user' } };
        }
        return { ok: true };
      },
    },
    { ui }
  );
  await flushUi(sheetMounted);

  const sheetText = sheetMounted.textOf();
  assert.equal(sheetText.includes('在 Slack 打开'), false, 'ChannelThreadSheet header should use icon button instead of 在 Slack 打开 text');
  const openSlackBtn = sheetMounted.findAll(
    (el) => el.tag === 'button' && el.props?.['aria-label'] === '在 Slack 中打开此线程'
  )[0];
  assert.ok(openSlackBtn, 'ChannelThreadSheet header should render icon button with aria-label="在 Slack 中打开此线程"');
  assert.ok(sheetText.includes('尚未授权个人 Slack 身份'), 'Unauthorized composer must warn user');
  assert.ok(sheetText.includes('授权个人 Slack 账号'), 'Must render 授权个人 Slack 账号 CTA');
  assert.ok(sheetText.includes('去 Slack 此线程回复'), 'Must render 去 Slack 此线程回复 CTA');

  const sendBtnUnauth = sheetMounted.findAll(
    (el) => el.tag === 'button' && sheetMounted.textOf(el).trim() === '发送'
  )[0];
  assert.ok(sendBtnUnauth);
  assert.equal(Boolean(sendBtnUnauth.props?.disabled), true, 'Send button must be disabled when unauthorized');

  const textareaUnauth = sheetMounted.findAll((el) => el.tag === 'textarea')[0];
  sheetMounted.changeValue(textareaUnauth, 'Attempt while unauthorized');
  sheetMounted.clickElement(sendBtnUnauth);
  await flushUi(sheetMounted);
  assert.equal(
    toolCalls.some((c) => c.name === 'ui_channel_send_message'),
    false,
    'Must never invoke ui_channel_send_message while unauthorized'
  );

  // Click header Slack external link icon -> calls ui_channel_get_permalink & opens URL
  sheetMounted.clickElement(openSlackBtn);
  await flushUi(sheetMounted);
  assert.ok(
    toolCalls.some(
      (c) =>
        c.name === 'ui_channel_get_permalink' &&
        c.args?.channelId === 'C_CTRL' &&
        c.args?.messageId === '1700.100'
    )
  );
  assert.equal(openedUrls[0], 'https://acme.slack.com/archives/C_CTRL/p1700100000000000');

  // Click 去 Slack 此线程回复 -> calls ui_channel_get_permalink & opens URL
  const replyExternalBtn = sheetMounted.findAll(
    (el) => el.tag === 'button' && sheetMounted.textOf(el).includes('去 Slack 此线程回复')
  )[0];
  sheetMounted.clickElement(replyExternalBtn);
  await flushUi(sheetMounted);
  assert.equal(openedUrls.length, 2);

  // Click 授权个人 Slack 账号 -> enters waiting state with fallback reopen link & cancel
  const startAuthBtn = sheetMounted.findAll(
    (el) => el.tag === 'button' && sheetMounted.textOf(el).includes('授权个人 Slack 账号')
  )[0];
  sheetMounted.clickElement(startAuthBtn);
  await flushUi(sheetMounted);
  assert.ok(
    toolCalls.some((c) => c.name === 'ui_channel_start_user_oauth'),
    'Clicking 授权个人 Slack 账号 must invoke ui_channel_start_user_oauth'
  );
  assert.ok(
    sheetMounted.textOf().includes('正在等待浏览器完成个人 Slack 授权'),
    'Panel must transition to waiting state'
  );
  assert.ok(sheetMounted.textOf().includes('未弹出？重新打开'));

  const cancelAuthBtn = sheetMounted.findAll(
    (el) => el.tag === 'button' && sheetMounted.textOf(el).trim() === '取消'
  )[0];
  sheetMounted.clickElement(cancelAuthBtn);
  await flushUi(sheetMounted);
  sheetMounted.unmount();

  // 2. Authorized ChannelComposer shows identity badge and sends cleanly
  const sentMessages = [];
  const authComposer = await harness.mount(
    (props) => wrapProviders(ui.createElement(ui.ChannelComposer, props)),
    {
      subscriptionId: 'sub:acme__app:control',
      channelId: 'C_CTRL',
      threadId: '1700.100',
      repo: 'acme/app',
      knownUsers: [],
      openTasks: [],
      userAuth: {
        authorized: true,
        userId: 'U_ALICE',
        userName: 'alice',
        displayName: 'Alice Zhang',
        teamId: 'T_1',
        scopes: ['chat:write', 'files:write'],
      },
      callUiTool: async (name, args) => {
        if (name === 'ui_channel_send_message') {
          sentMessages.push(args);
          return { ok: true };
        }
        return {};
      },
      onSent: () => {},
    },
    { ui }
  );
  await flushUi(authComposer);
  assert.equal(authComposer.textOf().includes('尚未授权个人 Slack 身份'), false);
  assert.ok(authComposer.textOf().includes('Alice Zhang'));

  const authTextarea = authComposer.findAll((el) => el.tag === 'textarea')[0];
  authComposer.changeValue(authTextarea, 'Real human reply');
  const sendBtnAuth = authComposer.findAll(
    (el) => el.tag === 'button' && authComposer.textOf(el).trim() === '发送'
  )[0];
  assert.equal(Boolean(sendBtnAuth.props?.disabled), false);
  authComposer.clickElement(sendBtnAuth);
  await flushUi(authComposer);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].text, 'Real human reply');
  authComposer.unmount();

  // 3. SlackChannelDialog displays 个人 Slack 身份 and allows revoking authorization
  const disconnectCalls = [];
  const dlgMounted = await harness.mount(
    (props) => wrapProviders(ui.createElement(ui.SlackChannelPanel, props)),
    {
      subscription: {
        id: 'sub:acme__app:control',
        repo: 'acme/app',
        name: 'Control',
        unit: 'Control',
        role: 'control',
        enabled: true,
        routeMode: 'per-role',
        conversationId: 'conv-ctrl',
        maxConcurrent: 1,
        model: 'inherit',
        fallbackModels: [],
        playbookPath: '',
        promptTemplate: '',
        cooldownSec: 15,
        rules: {
          itemKinds: ['issue'],
          matchAllOpen: false,
          allLabels: [],
          anyLabels: [],
          excludeLabels: [],
          wakeAgentIds: [],
          watchMentions: [],
          allowSelfWakeMarkers: true,
          respectLeases: false,
          bestOf2Enabled: false,
          bestOf2Slots: [],
        },
        poolMembers: [],
        humanChannel: {
          enabled: true,
          provider: 'slack',
          accountId: 'acct-1',
          channelId: 'C_CTRL',
          channelName: 'ctrl-app',
          triggerMode: 'mention',
          triggerKeywords: [],
          notifyOnEscalation: true,
          ackReaction: true,
          maxAutomatedHops: 8,
        },
      },
      providers: [{ id: 'slack', name: 'Slack', status: 'available', description: '', capabilities: {}, credentialFields: [] }],
      accounts: [
        {
          id: 'acct-1',
          provider: 'slack',
          label: 'Control Bot',
          workspaceId: 'T_1',
          workspaceName: 'AcmeWS',
          accountId: 'U_BOT',
          botId: 'B_BOT',
          appId: 'A_1',
          accountName: 'control-bot',
          scopes: [...SLACK_BOT_SCOPES],
          tokenMask: 'xoxb-***',
        },
      ],
      channelUserAuth: {
        T_1: {
          authorized: true,
          userId: 'U_ALICE',
          userName: 'alice',
          displayName: 'Alice Zhang',
          teamId: 'T_1',
          scopes: ['chat:write', 'files:write'],
        },
      },
      callUiTool: async (name, args) => {
        if (name === 'ui_channel_disconnect_user_oauth') {
          disconnectCalls.push(args);
          return { ok: true, removed: true };
        }
        if (name === 'ui_channel_list_targets') {
          return { channels: [] };
        }
        return {};
      },
      onStateUpdated: () => {},
      onClose: () => {},
      onSaved: () => {},
    },
    { ui }
  );
  await flushUi(dlgMounted);
  const dlgText = dlgMounted.textOf();
  assert.ok(dlgText.includes('个人 Slack 身份'));
  assert.ok(dlgText.includes('Alice Zhang'));
  const revokeBtn = dlgMounted.findAll(
    (el) => el.tag === 'button' && dlgMounted.textOf(el).trim() === '撤销授权'
  )[0];
  assert.ok(revokeBtn, 'SlackChannelDialog should render 撤销授权 button');
  dlgMounted.clickElement(revokeBtn);
  await flushUi(dlgMounted);
  assert.equal(disconnectCalls.length, 1);
  assert.equal(disconnectCalls[0].teamId, 'T_1');
  dlgMounted.unmount();
});

test('Polling: ui_sent thread reply with real Slack parent-only conversations.history (reply_count/latest_reply) still polls conversations.replies and enqueues after UI refresh', async () => {
  const env = makeTempEnv('gtd-ui-sent-parent-history-');
  try {
    const cfg = makeControlSetup(env, { includeUserAuth: true });
    let repliesCallCount = 0;
    const mockFetch = async (url, init) => {
      const method = new URL(String(url)).pathname.split('/').pop();
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (method === 'chat.postMessage') {
        return makeSlackJson({
          ok: true,
          channel: body.channel,
          ts: '1700.201',
          message: { thread_ts: body.thread_ts || '' },
        });
      }
      if (method === 'conversations.history') {
        return makeSlackJson({
          ok: true,
          messages: [
            {
              type: 'message',
              user: 'U_HUMAN_ME',
              text: '@control Initial prompt',
              ts: '1700.200',
              reply_count: 1,
              latest_reply: '1700.201',
            },
          ],
          has_more: false,
        });
      }
      if (method === 'conversations.replies') {
        repliesCallCount++;
        return makeSlackJson({
          ok: true,
          messages: [
            {
              type: 'message',
              user: 'U_HUMAN_ME',
              text: '@control Initial prompt',
              ts: '1700.200',
            },
            {
              type: 'message',
              user: 'U_HUMAN_ME',
              text: '<@U_BOT> Follow up from sidebar',
              ts: '1700.201',
              thread_ts: '1700.200',
            },
          ],
          has_more: false,
        });
      }
      if (method === 'users.info') {
        return makeSlackJson({
          ok: true,
          user: { id: 'U_HUMAN_ME', name: 'alice', profile: { display_name: 'Alice Zhang' } },
        });
      }
      throw new Error(`Unexpected Slack API call: ${url}`);
    };

    env.db.upsertChannelCursor('sub:acme__app:control', 'slack', 'C_CTRL', {
      cursor: '1700.200',
      seededCursor: '1700.200',
      nowMs: Date.now(),
    });
    env.db.upsertChannelMessages('sub:acme__app:control', 'slack', 'C_CTRL', [
      {
        messageId: '1700.200',
        threadId: '',
        channelId: 'C_CTRL',
        senderId: 'U_HUMAN_ME',
        senderName: 'Alice Zhang',
        isBot: false,
        direction: 'inbound',
        text: '@control Initial prompt',
        createdAtMs: 1700_000,
      },
    ]);

    const sentRes = await sendControlChannelMessage(env.db, cfg, {
      subscriptionId: 'sub:acme__app:control',
      threadId: '1700.200',
      text: '@control-bot Follow up from sidebar',
      source: 'ui_sent',
      fetchFn: mockFetch,
      sleepFn: async () => {},
      secretsPath: env.secretsPath,
    });
    assert.equal(sentRes.ok, true);
    assert.equal(sentRes.messageId, '1700.201');

    // Even if the UI refreshes thread history before polling runs, pendingEcho must remain set
    await readControlChannelHistory(env.db, cfg, {
      subscriptionId: 'sub:acme__app:control',
      channelId: 'C_CTRL',
      threadId: '1700.200',
      refresh: true,
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });
    assert.deepEqual(
      env.db.getChannelThreadLatestMap('sub:acme__app:control', 'slack', 'C_CTRL'),
      {},
      'Pending-echo ui_sent thread reply must be excluded from getChannelThreadLatestMap before poll'
    );

    repliesCallCount = 0;
    const poll1 = await pollControlChannels(env.db, cfg, {
      fetchFn: mockFetch,
      sleepFn: async () => {},
      secretsPath: env.secretsPath,
      skipInboxDrain: true,
    });
    assert.equal(repliesCallCount, 1, 'Polling must call conversations.replies for ui_sent thread reply');
    assert.equal(poll1[0].enqueuedCount, 1);
    const inboxItem = env.db.getChannelInboxByEventKey(
      'ch:slack:sub:acme__app:control:C_CTRL:1700.201'
    );
    assert.ok(inboxItem, 'ui_sent reply must enqueue into channel_inbox under parent-only history');

    // After poll echo consumption, source='ui_sent' stays preserved and pendingEcho is cleared
    const postRows = env.db.listChannelMessages({
      subscriptionId: 'sub:acme__app:control',
      provider: 'slack',
      channelId: 'C_CTRL',
      threadId: '1700.200',
      limit: 20,
    });
    const postRow = postRows.find((r) => r.message_id === '1700.201');
    assert.equal(postRow?.raw?.source, 'ui_sent');
    assert.equal(postRow?.raw?.pendingEcho, undefined);
    assert.deepEqual(
      env.db.getChannelThreadLatestMap('sub:acme__app:control', 'slack', 'C_CTRL'),
      { '1700.200': '1700.201' }
    );

    // Subsequent poll must not redundantly call conversations.replies
    const poll2 = await pollControlChannels(env.db, cfg, {
      fetchFn: mockFetch,
      sleepFn: async () => {},
      secretsPath: env.secretsPath,
      skipInboxDrain: true,
    });
    assert.equal(repliesCallCount, 1);
    assert.equal(poll2[0].enqueuedCount, 0);
  } finally {
    env.cleanup();
  }
});

test('MCP stdio: ui_sent errors/successes stay isolated from Bot runtime/cursor health and terminal user error cleans secret via botSecret.teamId', async () => {
  const env = makeTempEnv('gtd-ui-sent-isolation-');
  const preloadPath = path.join(env.dir, 'preload-slack.mjs');
  const modePath = path.join(env.dir, 'mode.txt');
  fs.writeFileSync(modePath, 'not_in_channel');
  fs.writeFileSync(
    preloadPath,
    `
    import fs from 'node:fs';
    const modePath = ${JSON.stringify(modePath)};
    function jsonRes(obj) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => obj,
      };
    }
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith('/chat.postMessage')) {
        const mode = fs.readFileSync(modePath, 'utf8').trim();
        if (mode === 'not_in_channel') {
          return jsonRes({ ok: false, error: 'not_in_channel' });
        }
        if (mode === 'invalid_auth') {
          return jsonRes({ ok: false, error: 'invalid_auth' });
        }
        const body = JSON.parse(String(init?.body || '{}'));
        return jsonRes({
          ok: true,
          channel: body.channel,
          ts: '1700.601',
          message: { thread_ts: body.thread_ts || '' },
        });
      }
      return jsonRes({ ok: true });
    };
    `
  );

  let cfg = createDefaultConfig();
  cfg.repos.push({ repo: 'acme/iso', alias: 'iso', enabled: true });
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-iso',
    provider: 'slack',
    workspaceId: '',
    workspaceName: 'IsoTeam',
    accountId: 'U_BOT_ISO',
    botId: 'B_BOT_ISO',
    accountName: 'iso-bot',
    scopes: [...SLACK_BOT_SCOPES],
  }).config;
  cfg.subscriptions.push({
    id: 'sub:acme__iso:control',
    repo: 'acme/iso',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    conversationId: 'conv-iso-1',
    humanChannel: {
      enabled: true,
      provider: 'slack',
      accountId: 'acct-iso',
      channelId: 'C_ISO_1',
    },
  });
  saveConfig(cfg, env.cfgPath);
  setChannelSecret('acct-iso', { botToken: 'xoxb-iso-bot', teamId: 'T_ISO_FALLBACK' }, env.secretsPath);
  setChannelSecret(
    slackUserSecretKey('T_ISO_FALLBACK'),
    {
      userToken: 'xoxp-iso-user',
      userId: 'U_ISO_HUMAN',
      userName: 'alice',
      displayName: 'Alice Iso',
      teamId: 'T_ISO_FALLBACK',
      scopes: ['chat:write', 'files:write'],
    },
    env.secretsPath
  );
  env.db.setKv('identify_nonces', {
    'nonce-iso-1': {
      nonce: 'nonce-iso-1',
      conversationId: 'conv-iso-1',
      repo: 'acme/iso',
      identifiedAt: Date.now(),
    },
  });
  env.db.upsertChannelCursor('sub:acme__iso:control', 'slack', 'C_ISO_1', {
    cursor: '1700.100',
    lastError: 'existing_bot_cursor_error',
    nowMs: Date.now(),
  });
  env.db.setKv('channel_runtime_status', {
    'acct-iso': {
      accountId: 'acct-iso',
      provider: 'slack',
      transportMode: 'polling',
      status: 'error',
      lastError: 'existing_bot_runtime_error',
      updatedAt: Date.now(),
    },
  });

  const client = startMcpStdioClient({ dataDir: env.dir, preloadPath });
  try {
    await client.init();

    // 1. Personal not_in_channel error during ui_sent must NOT overwrite Bot cursor or runtime error
    const errRes = await client.rpc(2, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_send_message',
        identifyNonce: 'nonce-iso-1',
        params: {
          subscriptionId: 'sub:acme__iso:control',
          threadId: '1700.100',
          text: 'User not in channel',
        },
      },
    });
    assert.equal(errRes.result?.structuredContent?.ok, false);
    assert.equal(errRes.result?.structuredContent?.slackError, 'not_in_channel');
    assert.equal(
      env.db.getChannelCursor('sub:acme__iso:control', 'slack', 'C_ISO_1').last_error,
      'existing_bot_cursor_error'
    );
    assert.equal(
      env.db.getKv('channel_runtime_status', {})['acct-iso']?.lastError,
      'existing_bot_runtime_error'
    );

    // 2. Successful ui_sent must NOT clear Bot runtime or cursor error
    fs.writeFileSync(modePath, 'ok');
    const okRes = await client.rpc(3, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_send_message',
        identifyNonce: 'nonce-iso-1',
        params: {
          subscriptionId: 'sub:acme__iso:control',
          threadId: '1700.100',
          text: 'User message succeeded',
        },
      },
    });
    assert.equal(okRes.result?.structuredContent?.ok, true);
    assert.equal(
      env.db.getChannelCursor('sub:acme__iso:control', 'slack', 'C_ISO_1').last_error,
      'existing_bot_cursor_error'
    );
    assert.equal(
      env.db.getKv('channel_runtime_status', {})['acct-iso']?.lastError,
      'existing_bot_runtime_error'
    );

    // 3. Terminal invalid_auth during ui_sent deletes user secret even when acct.workspaceId is empty (uses botSecret.teamId)
    fs.writeFileSync(modePath, 'invalid_auth');
    const termRes = await client.rpc(4, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_send_message',
        identifyNonce: 'nonce-iso-1',
        params: {
          subscriptionId: 'sub:acme__iso:control',
          threadId: '1700.100',
          text: 'User token revoked',
        },
      },
    });
    assert.equal(termRes.result?.structuredContent?.ok, false);
    assert.equal(termRes.result?.structuredContent?.needsUserAuth, true);
    assert.equal(getChannelSecret(slackUserSecretKey('T_ISO_FALLBACK'), env.secretsPath), null);
  } finally {
    await client.close();
    env.cleanup();
  }
});

test('MCP stdio: missing_credentials structured guide (with/without Factory), ui_channel_save_user_token validations, and ui_channel_save_oauth_client chained OAuth', async () => {
  const env = makeTempEnv('gtd-user-auth-guide-');
  const preloadPath = path.join(env.dir, 'preload-slack.mjs');
  const logPath = path.join(env.dir, 'calls.jsonl');
  fs.writeFileSync(
    preloadPath,
    `
    import fs from 'node:fs';
    const logPath = ${JSON.stringify(logPath)};
    function jsonRes(obj, headers = {}) {
      const m = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => m.get(String(k || '').toLowerCase()) || null },
        json: async () => obj,
      };
    }
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const auth = String(init?.headers?.Authorization || init?.headers?.authorization || '');
      const bodyStr = String(init?.body || '');
      fs.appendFileSync(logPath, JSON.stringify({ url: u, auth, body: bodyStr }) + '\\n');

      if (u.endsWith('/tooling.tokens.rotate')) {
        return jsonRes({
          ok: true,
          token: 'xoxe.xoxp-mock-rotated-access',
          refresh_token: 'xoxe-1-mock-rotated-refresh',
          team_id: 'T_MAN_APP',
          exp: Math.floor(Date.now() / 1000) + 3600,
        });
      }
      if (u.endsWith('/apps.manifest.export')) {
        return jsonRes({
          ok: true,
          manifest: {
            display_information: { name: 'ManualApp' },
            oauth_config: {
              redirect_urls: ['https://yuec.github.io/github-task-dispatch/oauth-callback.html'],
              scopes: { bot: ${JSON.stringify(SLACK_BOT_SCOPES)}, user: [] },
            },
          },
        });
      }
      if (u.endsWith('/apps.manifest.update')) {
        return jsonRes({ ok: true });
      }
      if (u.endsWith('/oauth.v2.access')) {
        return jsonRes({
          ok: true,
          app_id: 'A_MANUAL_WITH_APPID',
          team: { id: 'T_MAN_APP', name: 'ManualAppTeam' },
          authed_user: {
            id: 'U_CHAINED_USER',
            scope: 'chat:write,files:write',
            access_token: 'xoxp-mock-chained-oauth-user',
          },
        });
      }
      if (u.endsWith('/auth.test')) {
        if (auth.includes('xoxp-mock-bot-impersonator')) {
          return jsonRes(
            {
              ok: true,
              user_id: 'U_BOT_IMP',
              bot_id: 'B_IMP',
              user: 'bot-impersonator',
              team_id: 'T_MAN_APP',
              team: 'ManualAppTeam',
            },
            { 'x-oauth-scopes': 'chat:write,files:write' }
          );
        }
        if (auth.includes('xoxp-mock-wrong-ws')) {
          return jsonRes(
            {
              ok: true,
              user_id: 'U_OTHER',
              user: 'other',
              team_id: 'T_OTHER_WS',
              team: 'OtherWS',
            },
            { 'x-oauth-scopes': 'chat:write,files:write' }
          );
        }
        if (auth.includes('xoxp-mock-no-chat-write')) {
          return jsonRes(
            {
              ok: true,
              user_id: 'U_NO_CHAT',
              user: 'nochat',
              team_id: 'T_MAN_APP',
              team: 'ManualAppTeam',
            },
            { 'x-oauth-scopes': 'identify,files:write' }
          );
        }
        if (auth.includes('xoxp-mock-text-only')) {
          return jsonRes(
            {
              ok: true,
              user_id: 'U_TEXT_ONLY',
              user: 'textonly',
              team_id: 'T_MAN_APP',
              team: 'ManualAppTeam',
            },
            { 'x-oauth-scopes': 'chat:write' }
          );
        }
        if (auth.includes('xoxp-mock-direct-user') || auth.includes('xoxp-mock-chained-oauth-user')) {
          return jsonRes(
            {
              ok: true,
              user_id: 'U_DIRECT_ALICE',
              user: 'alice',
              team_id: 'T_MAN_APP',
              team: 'ManualAppTeam',
            },
            { 'x-oauth-scopes': 'chat:write,files:write' }
          );
        }
      }
      return jsonRes({ ok: true });
    };
    `
  );

  let cfg = createDefaultConfig();
  cfg.repos.push(
    { repo: 'acme/noapp', alias: 'noapp', enabled: true },
    { repo: 'acme/withapp', alias: 'withapp', enabled: true }
  );
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-no-appid',
    provider: 'slack',
    workspaceId: 'T_NO_APP',
    workspaceName: 'NoAppTeam',
    accountId: 'U_BOT_NOAPP',
    botId: 'B_BOT_NOAPP',
    accountName: 'noapp-bot',
    scopes: [...SLACK_BOT_SCOPES],
  }).config;
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-with-appid',
    provider: 'slack',
    workspaceId: 'T_MAN_APP',
    workspaceName: 'ManualAppTeam',
    accountId: 'U_BOT_APP',
    botId: 'B_BOT_APP',
    appId: 'A_MANUAL_WITH_APPID',
    accountName: 'withapp-bot',
    transportMode: 'socket',
    scopes: [...SLACK_BOT_SCOPES],
  }).config;
  cfg.subscriptions.push(
    {
      id: 'sub:acme__noapp:control',
      repo: 'acme/noapp',
      name: 'Control NoApp',
      unit: 'Control',
      role: 'control',
      enabled: true,
      conversationId: 'conv-panel-1',
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-no-appid',
        channelId: 'C_NOAPP_1',
      },
    },
    {
      id: 'sub:acme__withapp:control',
      repo: 'acme/withapp',
      name: 'Control WithApp',
      unit: 'Control',
      role: 'control',
      enabled: true,
      conversationId: 'conv-panel-1',
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-with-appid',
        channelId: 'C_WITHAPP_1',
      },
    }
  );
  saveConfig(cfg, env.cfgPath);
  setChannelSecret('acct-no-appid', { botToken: 'xoxb-mock-noapp-bot' }, env.secretsPath);
  setChannelSecret(
    'acct-with-appid',
    {
      botToken: 'xoxb-mock-withapp-bot',
      appToken: 'xapp-mock-withapp-socket',
      appId: 'A_MANUAL_WITH_APPID',
    },
    env.secretsPath
  );
  // Configure App Factory only for T_MAN_APP
  setChannelSecret(
    `${SLACK_APP_FACTORY_SECRET_KEY}:T_MAN_APP`,
    {
      configRefreshToken: 'xoxe-1-mock-factory-refresh',
      teamId: 'T_MAN_APP',
      teamName: 'ManualAppTeam',
    },
    env.secretsPath
  );

  const client = startMcpStdioClient({ dataDir: env.dir, preloadPath });
  try {
    await client.init();

    // 1. Missing credentials without appId and without Factory -> fallback URLs, no hardcoded thread-reply prompt
    const noAppRes = await client.rpc(2, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_start_user_oauth',
        params: { subscriptionId: 'sub:acme__noapp:control' },
      },
    });
    const noAppPayload = noAppRes.result?.structuredContent;
    assert.equal(noAppPayload.ok, false);
    assert.equal(noAppPayload.authKind, 'user');
    assert.equal(noAppPayload.mode, 'missing_credentials');
    assert.equal(noAppPayload.appId, '');
    assert.equal(noAppPayload.teamId, 'T_NO_APP');
    assert.equal(noAppPayload.factoryConfigured, false);
    assert.equal(noAppPayload.factoryMissing, true);
    assert.equal(noAppPayload.scopesUpdated, false);
    assert.equal(noAppPayload.installPageUrl, 'https://api.slack.com/apps');
    assert.equal(noAppPayload.generalPageUrl, 'https://api.slack.com/apps');
    assert.equal(String(noAppPayload.error || '').includes('去 Slack 此线程回复'), false);

    // 2. Missing credentials with appId AND Factory -> pre-patches user scopes and returns app-specific URLs
    const withAppRes = await client.rpc(3, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_start_user_oauth',
        params: { subscriptionId: 'sub:acme__withapp:control' },
      },
    });
    const withAppPayload = withAppRes.result?.structuredContent;
    assert.equal(withAppPayload.ok, false);
    assert.equal(withAppPayload.mode, 'missing_credentials');
    assert.equal(withAppPayload.appId, 'A_MANUAL_WITH_APPID');
    assert.equal(withAppPayload.teamId, 'T_MAN_APP');
    assert.equal(withAppPayload.factoryConfigured, true);
    assert.equal(withAppPayload.scopesUpdated, true);
    assert.equal(
      withAppPayload.installPageUrl,
      'https://api.slack.com/apps/A_MANUAL_WITH_APPID/oauth'
    );
    assert.equal(
      withAppPayload.generalPageUrl,
      'https://api.slack.com/apps/A_MANUAL_WITH_APPID/general'
    );

    // 3. ui_channel_save_user_token rejects xoxb- Bot Token, bot_id impersonator, workspace mismatch, and missing chat:write
    const rejectXoxb = await client.rpc(4, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_save_user_token',
        params: { subscriptionId: 'sub:acme__withapp:control', userToken: 'xoxb-not-a-user-token' },
      },
    });
    assert.equal(rejectXoxb.result?.structuredContent?.ok, false);
    assert.match(rejectXoxb.result?.structuredContent?.error || '', /xoxp-/);

    const rejectBotId = await client.rpc(5, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_save_user_token',
        params: { subscriptionId: 'sub:acme__withapp:control', userToken: 'xoxp-mock-bot-impersonator' },
      },
    });
    assert.equal(rejectBotId.result?.structuredContent?.ok, false);
    assert.match(rejectBotId.result?.structuredContent?.error || '', /Bot Token/);

    const rejectMismatch = await client.rpc(6, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_save_user_token',
        params: { subscriptionId: 'sub:acme__withapp:control', userToken: 'xoxp-mock-wrong-ws' },
      },
    });
    assert.equal(rejectMismatch.result?.structuredContent?.ok, false);
    assert.equal(rejectMismatch.result?.structuredContent?.errorCode, 'SLACK_WORKSPACE_MISMATCH');
    assert.equal(getChannelSecret(slackUserSecretKey('T_OTHER_WS'), env.secretsPath), null);

    const rejectNoChatWrite = await client.rpc(7, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_save_user_token',
        params: { subscriptionId: 'sub:acme__withapp:control', userToken: 'xoxp-mock-no-chat-write' },
      },
    });
    assert.equal(rejectNoChatWrite.result?.structuredContent?.ok, false);
    assert.match(rejectNoChatWrite.result?.structuredContent?.error || '', /chat:write/);
    assert.equal(getChannelSecret(slackUserSecretKey('T_MAN_APP'), env.secretsPath), null);

    // 4. Missing files:write saves with warning and does not block text messaging
    const textOnlyRes = await client.rpc(8, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_save_user_token',
        params: { subscriptionId: 'sub:acme__withapp:control', userToken: 'xoxp-mock-text-only' },
      },
    });
    assert.equal(textOnlyRes.result?.structuredContent?.ok, true);
    assert.deepEqual(textOnlyRes.result?.structuredContent?.missingOptionalScopes, ['files:write']);
    assert.match(textOnlyRes.result?.structuredContent?.warning || '', /files:write/);

    // 5. Full valid xoxp- saves per-workspace secret (0o600), exposes sanitized AppState, and leaves botToken/appToken intact
    const saveDirectRes = await client.rpc(9, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_save_user_token',
        params: { subscriptionId: 'sub:acme__withapp:control', userToken: 'xoxp-mock-direct-user' },
      },
    });
    const saveDirectPayload = saveDirectRes.result?.structuredContent;
    assert.equal(saveDirectPayload.ok, true);
    assert.equal(saveDirectPayload.teamId, 'T_MAN_APP');
    assert.equal(saveDirectPayload.userId, 'U_DIRECT_ALICE');
    assert.equal(saveDirectPayload.state?.channelUserAuth?.slack?.T_MAN_APP?.authorized, true);
    assert.equal(
      JSON.stringify(saveDirectPayload).includes('xoxp-mock-direct-user'),
      false,
      'Must never expose userToken in response or AppState'
    );
    const savedUserSecret = getChannelSecret(slackUserSecretKey('T_MAN_APP'), env.secretsPath);
    assert.equal(savedUserSecret?.userToken, 'xoxp-mock-direct-user');
    assert.equal(fs.statSync(env.secretsPath).mode & 0o777, 0o600);
    const botSecretAfterUserSave = getChannelSecret('acct-with-appid', env.secretsPath);
    assert.equal(botSecretAfterUserSave?.botToken, 'xoxb-mock-withapp-bot');
    assert.equal(botSecretAfterUserSave?.appToken, 'xapp-mock-withapp-socket');

    // 6. ui_channel_save_oauth_client saves clientId/clientSecret while preserving botToken/appToken and launches user OAuth in one call
    const saveClientRes = await client.rpc(10, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_save_oauth_client',
        params: {
          subscriptionId: 'sub:acme__withapp:control',
          clientId: 'C_SAVED_99',
          clientSecret: 'S_SAVED_SECRET_99',
          autoOpenBrowser: false,
        },
      },
    });
    const saveClientPayload = saveClientRes.result?.structuredContent;
    assert.equal(saveClientPayload.ok, true);
    assert.equal(saveClientPayload.clientSaved, true);
    assert.equal(saveClientPayload.mode, 'oauth');
    assert.equal(saveClientPayload.authKind, 'user');
    assert.equal(saveClientPayload.oauthStatus?.authKind, 'user');
    assert.equal(saveClientPayload.oauthStatus?.status, 'waiting');
    assert.equal(
      JSON.stringify(saveClientPayload).includes('S_SAVED_SECRET_99'),
      false,
      'Must never expose clientSecret in response'
    );

    const authUrl = new URL(saveClientPayload.oauthStatus.authorizeUrl);
    assert.equal(authUrl.searchParams.get('client_id'), 'C_SAVED_99');
    assert.equal(authUrl.searchParams.get('scope'), null);
    assert.equal(authUrl.searchParams.get('user_scope'), 'chat:write,files:write');

    const botSecretAfterClient = getChannelSecret('acct-with-appid', env.secretsPath);
    assert.equal(botSecretAfterClient?.clientId, 'C_SAVED_99');
    assert.equal(botSecretAfterClient?.clientSecret, 'S_SAVED_SECRET_99');
    assert.equal(botSecretAfterClient?.botToken, 'xoxb-mock-withapp-bot');
    assert.equal(botSecretAfterClient?.appToken, 'xapp-mock-withapp-socket');

    // Complete OAuth callback
    const cbRes = await fetch(
      `${saveClientPayload.oauthStatus.localCallbackUrl}?code=chained_code&state=${encodeURIComponent(
        authUrl.searchParams.get('state')
      )}`
    );
    assert.equal(cbRes.status, 200);
    assert.equal(
      getChannelSecret(slackUserSecretKey('T_MAN_APP'), env.secretsPath)?.userToken,
      'xoxp-mock-chained-oauth-user'
    );
  } finally {
    await client.close();
    const logs = fs
      .readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    const manifestUpdates = logs.filter((l) => l.url.endsWith('/apps.manifest.update'));
    assert.ok(manifestUpdates.length >= 1, 'Factory should pre-patch user scopes on manifest');
    const updatedManifest = JSON.parse(
      JSON.parse(manifestUpdates[0].body).manifest
    );
    assert.deepEqual(updatedManifest.oauth_config.scopes.user, ['chat:write', 'files:write']);
    env.cleanup();
  }
});

test('UI: SlackChannelDialog & ChannelComposer inline SlackUserAuthGuide on missing_credentials (xoxp paste + Client ID/Secret OAuth + primary/secondary copy separation)', async (t) => {
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = () => 0;
  t.after(() => {
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
  });
  const harness = createUiTestHarness(t, { prefix: 'gtd-user-auth-guide-ui-' });
  const ui = await harness.loadBundle({
    entryCode: `
      export { ToastProvider, useToast } from '@/components/ui/toaster';
      export { TooltipProvider } from '@/components/ui/tooltip';
      export { ChannelComposer } from '@/components/ChannelMessageShared';
      export { SlackChannelPanel } from '@/components/slack/SlackChannelPanel';
    `,
  });

  const wrapProviders = (child) =>
    ui.createElement(ui.ToastProvider, null, ui.createElement(ui.TooltipProvider, null, child));

  const flushUi = async (mounted) => {
    await new Promise((r) => setTimeout(r, 20));
    mounted.settle();
  };

  // 1. SlackChannelDialog: missing_credentials opens inline SlackUserAuthGuide under Row 5 without "去 Slack 此线程回复"
  const dlgCalls = [];
  const dlgOpenedUrls = [];
  const dlgMounted = await harness.mount(
    (props) => wrapProviders(ui.createElement(ui.SlackChannelPanel, props)),
    {
      subscription: {
        id: 'sub:acme__app:control',
        repo: 'acme/app',
        name: 'Control',
        unit: 'Control',
        role: 'control',
        enabled: true,
        routeMode: 'per-role',
        conversationId: 'conv-ctrl',
        maxConcurrent: 1,
        model: 'inherit',
        fallbackModels: [],
        playbookPath: '',
        promptTemplate: '',
        cooldownSec: 15,
        rules: {
          itemKinds: ['issue'],
          matchAllOpen: false,
          allLabels: [],
          anyLabels: [],
          excludeLabels: [],
          wakeAgentIds: [],
          watchMentions: [],
          allowSelfWakeMarkers: true,
          respectLeases: false,
          bestOf2Enabled: false,
          bestOf2Slots: [],
        },
        poolMembers: [],
        humanChannel: {
          enabled: true,
          provider: 'slack',
          accountId: 'acct-1',
          channelId: 'C_CTRL',
          channelName: 'ctrl-app',
          triggerMode: 'mention',
          triggerKeywords: [],
          notifyOnEscalation: true,
          ackReaction: true,
          maxAutomatedHops: 8,
        },
      },
      providers: [{ id: 'slack', name: 'Slack', status: 'available', description: '', capabilities: {}, credentialFields: [] }],
      accounts: [
        {
          id: 'acct-1',
          provider: 'slack',
          label: 'Control Bot',
          workspaceId: 'T_1',
          workspaceName: 'AcmeWS',
          accountId: 'U_BOT',
          botId: 'B_BOT',
          appId: 'A_MANUAL_1',
          accountName: 'control-bot',
          scopes: [...SLACK_BOT_SCOPES],
          tokenMask: 'xoxb-***',
        },
      ],
      channelUserAuth: {},
      onOpenExternalUrl: async (url) => {
        dlgOpenedUrls.push(url);
        return true;
      },
      callUiTool: async (name, args) => {
        dlgCalls.push({ name, args });
        if (name === 'ui_channel_list_targets') {
          return { channels: [] };
        }
        if (name === 'ui_channel_start_user_oauth') {
          return {
            ok: false,
            authKind: 'user',
            mode: 'missing_credentials',
            appId: 'A_MANUAL_1',
            teamId: 'T_1',
            factoryConfigured: false,
            scopesUpdated: false,
            installPageUrl: 'https://api.slack.com/apps/A_MANUAL_1/oauth',
            generalPageUrl: 'https://api.slack.com/apps/A_MANUAL_1/general',
            error: '当前 Bot 缺少 OAuth Client 凭证',
          };
        }
        if (name === 'ui_channel_save_user_token') {
          return {
            ok: true,
            teamId: 'T_1',
            userId: 'U_ALICE',
            displayName: 'Alice Zhang',
            scopes: ['chat:write', 'files:write'],
          };
        }
        if (name === 'ui_channel_save_oauth_client') {
          return {
            ok: true,
            mode: 'oauth',
            authKind: 'user',
            clientSaved: true,
            browserOpened: true,
            oauthStatus: {
              status: 'waiting',
              authKind: 'user',
              subscriptionId: 'sub:acme__app:control',
              teamId: 'T_1',
              appId: 'A_MANUAL_1',
              authorizeUrl: 'https://slack.com/oauth/v2/authorize?user_scope=chat:write,files:write',
            },
          };
        }
        return {};
      },
      onStateUpdated: () => {},
      onClose: () => {},
      onSaved: () => {},
    },
    { ui }
  );
  await flushUi(dlgMounted);

  const authBtn = dlgMounted.findAll(
    (el) => el.tag === 'button' && dlgMounted.textOf(el).includes('授权个人账号')
  )[0];
  assert.ok(authBtn);
  dlgMounted.clickElement(authBtn);
  await flushUi(dlgMounted);

  const dlgGuideText = dlgMounted.textOf();
  assert.equal(dlgGuideText.includes('去 Slack 此线程回复'), false, 'SlackChannelDialog must never mention 去 Slack 此线程回复');
  assert.ok(dlgGuideText.includes('打开 Slack 应用 OAuth 页面'));
  assert.ok(dlgGuideText.includes('验证并完成授权'));
  assert.ok(dlgGuideText.includes('改为补填 Client ID / Secret 自动授权'));

  // Click open OAuth page button
  const openOAuthPageBtn = dlgMounted.findAll(
    (el) => el.tag === 'button' && dlgMounted.textOf(el).includes('打开 Slack 应用 OAuth 页面')
  )[0];
  dlgMounted.clickElement(openOAuthPageBtn);
  await flushUi(dlgMounted);
  assert.equal(dlgOpenedUrls[0], 'https://api.slack.com/apps/A_MANUAL_1/oauth');

  // Paste xoxp- token and submit
  const tokenInput = dlgMounted.findAll(
    (el) => el.tag === 'input' && el.props?.placeholder === 'xoxp-...'
  )[0];
  assert.ok(tokenInput);
  dlgMounted.changeValue(tokenInput, 'xoxp-mock-ui-user-token');
  const submitTokenBtn = dlgMounted.findAll(
    (el) => el.tag === 'button' && dlgMounted.textOf(el).includes('验证并完成授权')
  )[0];
  dlgMounted.clickElement(submitTokenBtn);
  await flushUi(dlgMounted);

  assert.ok(
    dlgCalls.some(
      (c) =>
        c.name === 'ui_channel_save_user_token' &&
        c.args?.userToken === 'xoxp-mock-ui-user-token' &&
        c.args?.teamId === 'T_1'
    )
  );
  dlgMounted.unmount();

  // 2. ChannelComposer: before clicking shows dual buttons; after missing_credentials expands guide, separates copy, and supports Client ID/Secret OAuth
  const composerCalls = [];
  const composerMounted = await harness.mount(
    (props) => wrapProviders(ui.createElement(ui.ChannelComposer, props)),
    {
      subscriptionId: 'sub:acme__app:control',
      channelId: 'C_CTRL',
      threadId: '1700.100',
      repo: 'acme/app',
      knownUsers: [],
      openTasks: [],
      userAuth: null,
      callUiTool: async (name, args) => {
        composerCalls.push({ name, args });
        if (name === 'ui_channel_start_user_oauth') {
          return {
            ok: false,
            authKind: 'user',
            mode: 'missing_credentials',
            appId: 'A_MANUAL_1',
            teamId: 'T_1',
            factoryConfigured: true,
            scopesUpdated: true,
            installPageUrl: 'https://api.slack.com/apps/A_MANUAL_1/oauth',
            generalPageUrl: 'https://api.slack.com/apps/A_MANUAL_1/general',
            error: '当前 Bot 缺少 OAuth Client 凭证',
          };
        }
        if (name === 'ui_channel_save_oauth_client') {
          return {
            ok: true,
            mode: 'oauth',
            authKind: 'user',
            clientSaved: true,
            browserOpened: true,
            oauthStatus: {
              status: 'waiting',
              authKind: 'user',
              subscriptionId: 'sub:acme__app:control',
              teamId: 'T_1',
              appId: 'A_MANUAL_1',
              authorizeUrl: 'https://slack.com/oauth/v2/authorize?user_scope=chat:write,files:write',
            },
          };
        }
        if (name === 'ui_channel_oauth_status') {
          return { oauthStatus: { status: 'waiting', authKind: 'user', subscriptionId: 'sub:acme__app:control' } };
        }
        return { ok: true };
      },
      onSent: () => {},
    },
    { ui }
  );
  await flushUi(composerMounted);

  const preText = composerMounted.textOf();
  assert.ok(preText.includes('授权个人 Slack 账号'));
  assert.ok(preText.includes('去 Slack 此线程回复'));

  const composerStartBtn = composerMounted.findAll(
    (el) => el.tag === 'button' && composerMounted.textOf(el).includes('授权个人 Slack 账号')
  )[0];
  composerMounted.clickElement(composerStartBtn);
  await flushUi(composerMounted);

  const guideText = composerMounted.textOf();
  assert.ok(guideText.includes('完成个人 Slack 身份授权'));
  assert.ok(guideText.includes('已通过 App Factory 为该应用自动补齐'));
  assert.ok(guideText.includes('改为去 Slack 回复'));
  assert.equal(
    guideText.includes('需授权个人账号或前往 Slack 回复'),
    false,
    'Expanded guide must not repeat the main prompt recommending external Slack reply'
  );

  // Expand collapsible Client ID / Secret section and submit
  const expandClientBtn = composerMounted.findAll(
    (el) => el.tag === 'button' && composerMounted.textOf(el).includes('改为补填 Client ID / Secret 自动授权')
  )[0];
  assert.ok(expandClientBtn);
  composerMounted.clickElement(expandClientBtn);
  await flushUi(composerMounted);

  const clientIdInput = composerMounted.findAll(
    (el) => el.tag === 'input' && el.props?.placeholder === '填入 Client ID'
  )[0];
  const clientSecretInput = composerMounted.findAll(
    (el) => el.tag === 'input' && el.props?.placeholder === '填入 Client Secret'
  )[0];
  assert.ok(clientIdInput && clientSecretInput);
  composerMounted.changeValue(clientIdInput, 'C_UI_99');
  composerMounted.changeValue(clientSecretInput, 'S_UI_SECRET');
  const saveClientBtn = composerMounted.findAll(
    (el) => el.tag === 'button' && composerMounted.textOf(el).includes('保存并立即授权')
  )[0];
  composerMounted.clickElement(saveClientBtn);
  await flushUi(composerMounted);

  assert.ok(
    composerCalls.some(
      (c) =>
        c.name === 'ui_channel_save_oauth_client' &&
        c.args?.clientId === 'C_UI_99' &&
        c.args?.clientSecret === 'S_UI_SECRET'
    )
  );
  assert.ok(
    composerMounted.textOf().includes('正在等待浏览器完成个人 Slack 授权'),
    'Saving Client ID/Secret must immediately enter waiting OAuth state'
  );
  composerMounted.unmount();
});

test('ChannelComposer readonly=true disables 授权个人 Slack 账号 and 重新授权个人账号 buttons and blocks OAuth start', async (t) => {
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = () => 0;
  const origFileReader = globalThis.FileReader;
  globalThis.FileReader = class MockFileReader {
    readAsDataURL() {
      this.result = 'data:text/plain;base64,SGVsbG8=';
      if (typeof this.onload === 'function') this.onload();
    }
  };
  t.after(() => {
    globalThis.FileReader = origFileReader;
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
  });

  const harness = createUiTestHarness(t, { prefix: 'gtd-composer-readonly-' });
  const ui = await harness.loadBundle({
    entryCode: `
      export { ToastProvider } from '@/components/ui/toaster';
      export { TooltipProvider } from '@/components/ui/tooltip';
      export { ChannelComposer } from '@/components/ChannelMessageShared';
    `,
  });
  const wrapProviders = (child) =>
    ui.createElement(ui.ToastProvider, null, ui.createElement(ui.TooltipProvider, null, child));
  const flushUi = async (mounted) => {
    await new Promise((r) => setTimeout(r, 20));
    mounted.settle();
  };

  const oauthCalls = [];

  const unauthBaseProps = {
    subscriptionId: 'sub:acme__app:control',
    channelId: 'C_1',
    repo: 'acme/app',
    knownUsers: [],
    openTasks: [],
    userAuth: { authorized: false },
    readonly: true,
    callUiTool: async (name, args) => {
      oauthCalls.push({ name, args });
      return { ok: true };
    },
    onSent: () => {},
  };

  // 1) Unauthorized user: 授权个人 Slack 账号 button must be disabled when readonly=true
  const unauthMounted = await harness.mount(
    (props) => wrapProviders(ui.createElement(ui.ChannelComposer, props)),
    unauthBaseProps,
    { ui }
  );
  await flushUi(unauthMounted);

  const authBtnDisabled = unauthMounted.findAll(
    (el) => el.tag === 'button' && unauthMounted.textOf(el).includes('授权个人 Slack 账号')
  )[0];
  assert.ok(authBtnDisabled, 'Expected 授权个人 Slack 账号 button');
  assert.equal(Boolean(authBtnDisabled.props?.disabled), true);
  unauthMounted.clickElement(authBtnDisabled);
  await flushUi(unauthMounted);
  assert.equal(oauthCalls.length, 0, 'readonly=true must block ui_channel_start_user_oauth');

  unauthMounted.update({ ...unauthBaseProps, readonly: false });
  await flushUi(unauthMounted);
  const authBtnEnabled = unauthMounted.findAll(
    (el) => el.tag === 'button' && unauthMounted.textOf(el).includes('授权个人 Slack 账号')
  )[0];
  assert.equal(Boolean(authBtnEnabled?.props?.disabled), false);
  unauthMounted.unmount();

  const reauthBaseProps = {
    subscriptionId: 'sub:acme__app:control',
    channelId: 'C_1',
    repo: 'acme/app',
    knownUsers: [],
    openTasks: [],
    userAuth: {
      authorized: true,
      userId: 'U_1',
      displayName: 'Alice',
      teamId: 'T_1',
      scopes: ['chat:write'],
    },
    readonly: true,
    callUiTool: async (name, args) => {
      oauthCalls.push({ name, args });
      return { ok: true };
    },
    onSent: () => {},
  };

  // 2) Authorized without files:write + pending attachment: 重新授权个人账号 must be disabled when readonly=true
  const reauthMounted = await harness.mount(
    (props) => wrapProviders(ui.createElement(ui.ChannelComposer, props)),
    reauthBaseProps,
    { ui }
  );
  await flushUi(reauthMounted);

  const dropTarget = reauthMounted.findAll((el) => typeof el.props?.onDrop === 'function')[0];
  assert.ok(dropTarget, 'Expected ChannelComposer drop container');
  await dropTarget.props.onDrop({
    preventDefault: () => {},
    dataTransfer: { files: [{ name: 'test.txt', size: 5, type: 'text/plain' }] },
  });
  await flushUi(reauthMounted);

  const reauthBtnDisabled = reauthMounted.findAll(
    (el) => el.tag === 'button' && reauthMounted.textOf(el).includes('重新授权个人账号')
  )[0];
  assert.ok(reauthBtnDisabled, 'Expected 重新授权个人账号 button when files:write is missing');
  assert.equal(Boolean(reauthBtnDisabled.props?.disabled), true);
  reauthMounted.clickElement(reauthBtnDisabled);
  await flushUi(reauthMounted);
  assert.equal(oauthCalls.length, 0, 'readonly=true must block re-auth ui_channel_start_user_oauth');

  reauthMounted.update({ ...reauthBaseProps, readonly: false });
  await flushUi(reauthMounted);
  const reauthBtnEnabled = reauthMounted.findAll(
    (el) => el.tag === 'button' && reauthMounted.textOf(el).includes('重新授权个人账号')
  )[0];
  assert.equal(Boolean(reauthBtnEnabled?.props?.disabled), false);
  reauthMounted.unmount();
});
