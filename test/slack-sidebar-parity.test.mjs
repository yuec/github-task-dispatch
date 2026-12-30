import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DispatchDb } from '../src/shared/db.mjs';
import { createDefaultConfig, saveConfig } from '../src/shared/config.mjs';
import {
  DEFAULT_SLACK_OAUTH_REDIRECT_URI,
  SLACK_APP_FACTORY_SECRET_KEY,
  SLACK_BOT_SCOPES,
  SLACK_PENDING_BY_NAME_PREFIX,
  addMissingSlackBotScopes,
  cleanSlackMessageText,
  computeSlackScopeGap,
  createChannelDispatchCoordinator,
  createSlackBotApp,
  createSlackOAuthSessionManager,
  decodeSlackEntities,
  discoverSlackBotAppId,
  dispatchInboundChannelMessage,
  drainChannelInbox,
  evaluateInboundChannelMessage,
  extractSlackMentionUserIds,
  findDuplicateSlackAccount,
  formatSlackOutgoingMentions,
  getChannelSecret,
  resolveSlackUserDirectory,
  setChannelSecret,
  slackAdapter,
  syncSlackWorkspaceUsers,
} from '../src/shared/channels/index.mjs';
import { ChannelSocketManager } from '../src/shared/channels/slack-socket.mjs';
import {
  acquireSidecarLock,
  createSidecarRunner,
  getSidecarLockPath,
  releaseSidecarLock,
} from '../src/sidecar/daemon.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

function makeTempEnv(prefix = 'gtd-parity-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const cfgPath = path.join(dir, 'config.json');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const db = new DispatchDb(dbPath);
  const cleanup = () => {
    try {
      db.close();
    } catch {
      // ignore
    }
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { dir, dbPath, cfgPath, secretsPath, db, cleanup };
}

function makeSlackControlSetup(env, overrides = {}) {
  const account = {
    id: overrides.accountId || 'chacct:slack:control1',
    provider: 'slack',
    label: 'Mock Team / Control',
    appId: overrides.appId || 'A_CTRL_1',
    workspaceId: 'T_MOCK',
    workspaceName: 'Mock Team',
    accountId: 'U_BOT_CTRL',
    botId: 'B_BOT_CTRL',
    accountName: overrides.accountName || 'Control',
    scopes: overrides.scopes || [...SLACK_BOT_SCOPES],
    tokenMask: 'xoxb-***1111',
    transportMode: overrides.transportMode || 'polling',
    hasAppToken: Boolean(overrides.appToken),
    appTokenMask: overrides.appToken ? 'xapp-***1111' : '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  setChannelSecret(
    account.id,
    {
      botToken: 'xoxb-mock-ctrl-token',
      appId: account.appId,
      clientId: 'C_CTRL_1',
      clientSecret: 'S_CTRL_1',
      ...(overrides.appToken ? { appToken: overrides.appToken } : {}),
    },
    env.secretsPath
  );

  const sub = {
    id: overrides.subId || 'sub:acme__demo:control',
    repo: 'acme/demo',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    routeMode: overrides.routeMode || 'per-role',
    conversationId: overrides.conversationId !== undefined ? overrides.conversationId : 'conv-ctrl-1',
    maxConcurrent: 1,
    model: 'inherit',
    fallbackModels: [],
    playbookPath: '',
    promptTemplate: '',
    cooldownSec: 0,
    rules: {
      itemKinds: ['issue'],
      allLabels: [],
      anyLabels: [],
      excludeLabels: [],
      wakeAgentIds: [],
      watchMentions: [],
      allowSelfWakeMarkers: false,
      respectLeases: false,
      bestOf2Enabled: false,
      bestOf2Slots: [],
    },
    poolMembers: [],
    humanChannel: {
      enabled: true,
      provider: 'slack',
      accountId: account.id,
      channelId: overrides.channelId || 'C_MAIN_1',
      channelName: 'ctrl-room',
      triggerMode: overrides.triggerMode || 'mention',
      triggerKeywords: overrides.triggerKeywords || [],
      notifyOnEscalation: true,
      ackReaction: false,
      maxAutomatedHops: overrides.maxAutomatedHops || 3,
    },
  };

  const cfg = {
    ...createDefaultConfig(),
    repos: [
      {
        id: 'repo:acme/demo',
        repo: 'acme/demo',
        alias: 'demo',
        localPath: env.dir,
        enabled: true,
        factoryConfigPath: '',
        allowSelfWakeMarkers: false,
      },
    ],
    subscriptions: [sub],
    channelAccounts: [account],
  };

  return { cfg, sub, account };
}

test('Parity 1: pending-by-name cache reuses un-installed app within 24h, recreates when expired, and clears on save', async () => {
  const env = makeTempEnv('gtd-parity-cache-');
  try {
    setChannelSecret(
      SLACK_APP_FACTORY_SECRET_KEY,
      {
        configToken: 'xoxe-mock-valid-cfg',
        configRefreshToken: 'xoxe-mock-valid-ref',
        teamId: 'T_MOCK',
        expiresAt: Date.now() + 3600_000,
      },
      env.secretsPath
    );

    let createCalls = 0;
    const mockFetch = async (url) => {
      assert.ok(String(url).endsWith('/apps.manifest.create'));
      createCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          app_id: `A_CACHE_${createCalls}`,
          credentials: {
            client_id: `C_${createCalls}`,
            client_secret: `S_${createCalls}`,
          },
        }),
      };
    };

    const first = await createSlackBotApp({
      db: env.db,
      botName: 'Control',
      redirectUri: DEFAULT_SLACK_OAUTH_REDIRECT_URI,
      secretsPath: env.secretsPath,
      fetchFn: mockFetch,
    });
    assert.equal(first.reusedPending, false);
    assert.equal(first.appId, 'A_CACHE_1');
    assert.equal(createCalls, 1);

    const second = await createSlackBotApp({
      db: env.db,
      botName: '  Control  ',
      redirectUri: DEFAULT_SLACK_OAUTH_REDIRECT_URI,
      secretsPath: env.secretsPath,
      fetchFn: mockFetch,
    });
    assert.equal(second.reusedPending, true);
    assert.equal(second.appId, 'A_CACHE_1');
    assert.equal(createCalls, 1);

    // Expire pending-by-name entry beyond 24h -> must create a fresh app
    const cacheKey = `${SLACK_PENDING_BY_NAME_PREFIX}t_mock:control`;
    const cached = getChannelSecret(cacheKey, env.secretsPath);
    assert.ok(cached);
    setChannelSecret(
      cacheKey,
      { ...cached, createdAt: Date.now() - 25 * 3600 * 1000 },
      env.secretsPath
    );

    const third = await createSlackBotApp({
      db: env.db,
      botName: 'Control',
      redirectUri: DEFAULT_SLACK_OAUTH_REDIRECT_URI,
      secretsPath: env.secretsPath,
      fetchFn: mockFetch,
    });
    assert.equal(third.reusedPending, false);
    assert.equal(third.appId, 'A_CACHE_2');
    assert.equal(createCalls, 2);
  } finally {
    env.cleanup();
  }
});

test('Parity 2: scope gap, bots.info discovery, manifest scope+redirect_urls upgrade, and in-place OAuth preserving socket xapp token', async () => {
  const env = makeTempEnv('gtd-parity-scope-');
  try {
    // 1. computeSlackScopeGap & findDuplicateSlackAccount
    const gap = computeSlackScopeGap(['channels:read', 'chat:write']);
    assert.ok(gap);
    assert.ok(gap.missing.includes('channels:join'));
    assert.ok(gap.uses.includes('自动加入公开频道'));
    assert.equal(computeSlackScopeGap(SLACK_BOT_SCOPES), null);

    const dupCfg = {
      channelAccounts: [
        { id: 'chacct:slack:1', provider: 'slack', accountName: 'DevLead', label: 'Team / DevLead' },
      ],
    };
    assert.equal(findDuplicateSlackAccount(dupCfg, 'devlead')?.id, 'chacct:slack:1');
    assert.equal(findDuplicateSlackAccount(dupCfg, 'other'), null);

    // 2. discoverSlackBotAppId calls bots.info when appId missing
    const discovered = await discoverSlackBotAppId({
      botToken: 'xoxb-mock-bot',
      botId: 'B_DISCOVER',
      fetchFn: async (url) => {
        assert.ok(String(url).includes('/bots.info?bot=B_DISCOVER'));
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, bot: { id: 'B_DISCOVER', app_id: 'A_DISCOVERED' } }),
        };
      },
    });
    assert.equal(discovered, 'A_DISCOVERED');

    // 3. addMissingSlackBotScopes adds both missing scopes and redirect_urls
    setChannelSecret(
      SLACK_APP_FACTORY_SECRET_KEY,
      {
        configToken: 'xoxe-mock-valid-cfg',
        configRefreshToken: 'xoxe-mock-valid-ref',
        teamId: 'T_MOCK',
        expiresAt: Date.now() + 3600_000,
      },
      env.secretsPath
    );

    let updatedManifest = null;
    const upgradeRes = await addMissingSlackBotScopes({
      db: env.db,
      appId: 'A_DISCOVERED',
      redirectUri: DEFAULT_SLACK_OAUTH_REDIRECT_URI,
      secretsPath: env.secretsPath,
      fetchFn: async (url, init) => {
        if (String(url).endsWith('/apps.manifest.export')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              manifest: {
                display_information: { name: 'Control' },
                oauth_config: {
                  redirect_urls: ['https://example.com/other'],
                  scopes: { bot: ['channels:read', 'chat:write'] },
                },
              },
            }),
          };
        }
        if (String(url).endsWith('/apps.manifest.update')) {
          const body = JSON.parse(String(init?.body || '{}'));
          updatedManifest = JSON.parse(body.manifest);
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        throw new Error(`Unexpected fetch: ${url}`);
      },
    });
    assert.equal(upgradeRes.updated, true);
    assert.ok(upgradeRes.addedScopes.includes('channels:join'));
    assert.ok(updatedManifest.oauth_config.scopes.bot.includes('channels:join'));
    assert.ok(updatedManifest.oauth_config.redirect_urls.includes(DEFAULT_SLACK_OAUTH_REDIRECT_URI));
    assert.ok(updatedManifest.oauth_config.redirect_urls.includes('https://example.com/other'));

    // 4. In-place OAuth re-auth preserves transportMode: 'socket' & appToken
    const { cfg, account } = makeSlackControlSetup(env, {
      transportMode: 'socket',
      appToken: 'xapp-mock-keep-me',
      scopes: ['channels:read'],
    });
    saveConfig(cfg, env.cfgPath);

    let reauthCaptured = null;
    const mgr = createSlackOAuthSessionManager({
      onAuthorized: async (auth) => {
        reauthCaptured = auth;
        const oldSecret = getChannelSecret(auth.existingAccountRecordId, env.secretsPath) || {};
        setChannelSecret(
          auth.existingAccountRecordId,
          { ...oldSecret, botToken: auth.accessToken },
          env.secretsPath
        );
        return {
          accountRecordId: auth.existingAccountRecordId,
          accountName: account.accountName,
          workspaceName: account.workspaceName,
          appId: auth.appId,
        };
      },
    });

    try {
      const started = await mgr.start({
        clientId: 'C_CTRL_1',
        clientSecret: 'S_CTRL_1',
        appId: account.appId,
        botName: account.accountName,
        socketMode: true,
        existingAccountRecordId: account.id,
        redirectUri: DEFAULT_SLACK_OAUTH_REDIRECT_URI,
        fetchFn: async (url) => {
          assert.ok(String(url).endsWith('/oauth.v2.access'));
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              access_token: 'xoxb-mock-rotated-bot',
              bot_user_id: 'U_BOT_CTRL',
              app_id: account.appId,
              team: { id: 'T_MOCK', name: 'Mock Team' },
              scope: SLACK_BOT_SCOPES.join(','),
            }),
          };
        },
      });
      const stateParam = new URL(started.authorizeUrl).searchParams.get('state');
      const cbRes = await fetch(
        `${started.localCallbackUrl}?code=CODE_UPGRADE&state=${encodeURIComponent(stateParam)}`
      );
      assert.equal(cbRes.status, 200);
      assert.equal(reauthCaptured?.existingAccountRecordId, account.id);
      const storedAfter = getChannelSecret(account.id, env.secretsPath);
      assert.equal(storedAfter.botToken, 'xoxb-mock-rotated-bot');
      assert.equal(storedAfter.appToken, 'xapp-mock-keep-me');
      assert.equal(mgr.getStatus().accountRecordId, account.id);
    } finally {
      mgr.close();
    }
  } finally {
    env.cleanup();
  }
});

test('Parity 3: Slack inbound cleaning, attachment fallback, mention formatting, Socket mention resolution & joinConversation', async () => {
  const env = makeTempEnv('gtd-parity-msg-');
  try {
    // Entity + mention + link + channel cleaning
    assert.equal(decodeSlackEntities('a &amp; b &lt;c&gt;'), 'a & b <c>');
    const namesMap = new Map([['U_ALICE', 'Alice'], ['U_BOT_CTRL', 'Control']]);
    const cleaned = cleanSlackMessageText(
      'Hey <@U_BOT_CTRL> &amp; <@U_ALICE|alice>, check <#C123|ops> and <https://example.com/a|Spec> or <https://plain.org> <!here> <mailto:ops@example.com|ops@example.com>',
      namesMap
    );
    assert.equal(
      cleaned,
      'Hey @Control & @Alice, check #ops and Spec (https://example.com/a) or https://plain.org @here ops@example.com'
    );

    // Outbound @Name -> <@UID> conversion skips code blocks, inline code, and emails
    const users = [
      { id: 'U_ALICE', display_name: 'Alice Chen', name: 'alice', real_name: 'Alice Chen', is_bot: false },
      { id: 'U_BOB', display_name: 'Bob', name: 'bob', real_name: 'Bob Li', is_bot: false },
    ];
    const formatted = formatSlackOutgoingMentions(
      'Hi @Alice Chen, check `@Bob` and ```\n@Bob\n``` and mail bob@bob.com then ping @bob!',
      users
    );
    assert.equal(formatted.resolvedCount, 2);
    assert.equal(
      formatted.slackText,
      'Hi <@U_ALICE>, check `@Bob` and ```\n@Bob\n``` and mail bob@bob.com then ping <@U_BOB>!'
    );

    // Attachment text fallback + raw.text / raw.bot_id preservation + user directory SQLite cache in fetchMessages
    const apiCalls = [];
    const mockFetch = async (url, init) => {
      const u = String(url);
      apiCalls.push(u);
      if (u.includes('/conversations.history')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            messages: [
              {
                ts: '1700000001.000100',
                user: '',
                bot_id: 'B_CI_1',
                text: '',
                attachments: [{ title: 'Deploy', text: 'Build <@U_ALICE> passed &amp; ready' }],
              },
              {
                ts: '1700000002.000200',
                user: 'U_BOB',
                text: '<@U_BOT_CTRL> 请看一下',
              },
            ],
            has_more: false,
          }),
        };
      }
      if (u.includes('/users.list')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            members: [
              { id: 'U_ALICE', name: 'alice', real_name: 'Alice Chen', profile: { display_name: 'Alice' } },
              { id: 'U_BOB', name: 'bob', real_name: 'Bob Li', profile: { display_name: 'Bob' } },
              { id: 'U_BOT_CTRL', name: 'control', is_bot: true, profile: { display_name: 'Control' } },
            ],
            response_metadata: { next_cursor: '' },
          }),
        };
      }
      if (u.includes('/users.info')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: false, error: 'user_not_found' }),
        };
      }
      if (u.includes('/conversations.join')) {
        const body = JSON.parse(String(init?.body || '{}'));
        if (body.channel === 'C_ALREADY') {
          return { ok: true, status: 200, json: async () => ({ ok: false, error: 'already_in_channel' }) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, channel: { id: body.channel } }) };
      }
      if (u.includes('/chat.postMessage')) {
        const body = JSON.parse(String(init?.body || '{}'));
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, ts: '1700000003.000300', channel: body.channel, sentText: body.text }),
        };
      }
      throw new Error(`Unexpected url: ${u}`);
    };

    const synced = await syncSlackWorkspaceUsers({ botToken: 'xoxb-mock' }, { fetchFn: mockFetch });
    assert.equal(synced.length, 3);
    env.db.upsertChannelUsers('chacct:slack:control1', synced);
    assert.equal(env.db.getChannelUser('chacct:slack:control1', 'U_ALICE')?.display_name, 'Alice');

    const extracted = extractSlackMentionUserIds([{ text: 'hi <@U_ALICE|alice> & <@U_BOT_CTRL>' }]);
    assert.deepEqual(extracted.sort(), ['U_ALICE', 'U_BOT_CTRL']);

    const dir = await resolveSlackUserDirectory('xoxb-mock', {
      db: env.db,
      accountId: 'chacct:slack:control1',
      userIds: ['U_ALICE', 'U_BOB'],
      fetchFn: mockFetch,
    });
    assert.equal(dir.get('U_ALICE'), 'Alice');
    assert.equal(dir.get('U_BOB'), 'Bob');

    const historyRes = await slackAdapter.fetchMessages(
      { botToken: 'xoxb-mock' },
      {
        channelId: 'C_MAIN_1',
        db: env.db,
        accountId: 'chacct:slack:control1',
        fetchFn: mockFetch,
      }
    );
    assert.equal(historyRes.messages.length, 2);
    assert.equal(historyRes.messages[0].raw.bot_id, 'B_CI_1');
    assert.equal(historyRes.messages[0].text, 'Build @Alice passed & ready');
    assert.equal(historyRes.messages[1].raw.text, '<@U_BOT_CTRL> 请看一下');
    assert.equal(historyRes.messages[1].text, '@Control 请看一下');

    // joinConversation handles ok and already_in_channel
    const joinedOk = await slackAdapter.joinConversation(
      { botToken: 'xoxb-mock' },
      { channelId: 'C_NEW', fetchFn: mockFetch }
    );
    assert.deepEqual(joinedOk, { ok: true, alreadyInChannel: false, channelId: 'C_NEW' });
    const joinedAlready = await slackAdapter.joinConversation(
      { botToken: 'xoxb-mock' },
      { channelId: 'C_ALREADY', fetchFn: mockFetch }
    );
    assert.deepEqual(joinedAlready, { ok: true, alreadyInChannel: true, channelId: 'C_ALREADY' });

    // sendMessage formats @Alice via knownUsers
    let postedText = '';
    await slackAdapter.sendMessage(
      { botToken: 'xoxb-mock' },
      {
        channelId: 'C_MAIN_1',
        text: 'Hello @Alice, done',
        knownUsers: env.db.listChannelUsers('chacct:slack:control1', { includeBots: true }),
        fetchFn: async (_u, init) => {
          postedText = JSON.parse(String(init?.body || '{}')).text;
          return { ok: true, status: 200, json: async () => ({ ok: true, ts: '1700000004.000400' }) };
        },
      }
    );
    assert.equal(postedText, 'Hello <@U_ALICE>, done');

    // Socket Mode resolves <@UID> mentions cleanly via SQLite cache + cleanSlackMessageText
    class MockWebSocket extends EventTarget {
      static instances = [];
      constructor(url) {
        super();
        this.url = url;
        this.readyState = 1;
        this.sent = [];
        MockWebSocket.instances.push(this);
        queueMicrotask(() => {
          this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'hello' }) }));
        });
      }
      send(data) {
        this.sent.push(JSON.parse(data));
      }
      close() {
        this.readyState = 3;
      }
    }

    const { cfg: socketCfg, sub } = makeSlackControlSetup(env, {
      transportMode: 'socket',
      appToken: 'xapp-mock-ws',
    });
    socketCfg.dispatchEnabled = true;
    const socketMgr = new ChannelSocketManager({
      db: env.db,
      loadConfigFn: () => socketCfg,
      secretsPath: env.secretsPath,
      WebSocketCtor: MockWebSocket,
      execFn: async () => ({ stdout: 'ok', stderr: '' }),
      fetchFn: async (url) => {
        if (String(url).includes('/apps.connections.open')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, url: 'wss://mock.slack/ws' }) };
        }
        if (String(url).includes('/conversations.history')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, messages: [], has_more: false }) };
        }
        return mockFetch(url);
      },
    });
    socketMgr.reconcile(socketCfg);
    for (let i = 0; i < 20 && !MockWebSocket.instances[0]; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const ws = MockWebSocket.instances[0];
    assert.ok(ws);
    ws.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'events_api',
          envelope_id: 'env_1',
          payload: {
            event: {
              type: 'message',
              channel: 'C_MAIN_1',
              user: 'U_BOB',
              ts: '1700000005.000500',
              text: '<@U_BOT_CTRL> 帮忙看下 <@U_ALICE> 状态',
            },
          },
        }),
      })
    );
    for (let i = 0; i < 20; i += 1) {
      const msgs = env.db.listChannelMessages({
        subscriptionId: sub.id,
        provider: 'slack',
        channelId: 'C_MAIN_1',
      });
      if (msgs.length > 0) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    await socketMgr.stop();
    const socketMsgs = env.db.listChannelMessages({
      subscriptionId: sub.id,
      provider: 'slack',
      channelId: 'C_MAIN_1',
    });
    assert.equal(socketMsgs.length, 1);
    assert.equal(socketMsgs[0].text, '@Control 帮忙看下 @Alice 状态');
    const parsedRaw = JSON.parse(socketMsgs[0].raw_json || '{}');
    assert.equal(parsedRaw.text, '<@U_BOT_CTRL> 帮忙看下 <@U_ALICE> 状态');
  } finally {
    env.cleanup();
  }
});

test('Parity 4: CJK-safe @mention matching, thread-scoped anti-loop blocked_hop_limit, and retry recovery', async () => {
  const env = makeTempEnv('gtd-parity-loop-');
  try {
    const { cfg, sub, account } = makeSlackControlSetup(env, {
      triggerMode: 'mention',
      maxAutomatedHops: 2,
    });
    cfg.dispatchEnabled = true;

    // CJK directly following handle ("@Control帮忙看看") must match mention trigger
    const cjkEval = evaluateInboundChannelMessage(sub, account, {
      channelId: 'C_MAIN_1',
      messageId: '1700000100.000100',
      senderId: 'U_HUMAN',
      senderName: 'Human',
      isBot: false,
      text: '@Control帮忙看看这个PR',
      raw: { text: '@Control帮忙看看这个PR' },
    });
    assert.equal(cjkEval.matched, true);
    assert.equal(cjkEval.reason, 'mention');

    // Cleaned display text where <@UBOT> turned into @Control still matches via raw.text
    const uidEval = evaluateInboundChannelMessage(sub, account, {
      channelId: 'C_MAIN_1',
      messageId: '1700000101.000100',
      senderId: 'U_HUMAN',
      senderName: 'Human',
      isBot: false,
      text: '麻烦看下',
      raw: { text: '<@U_BOT_CTRL> 麻烦看下' },
    });
    assert.equal(uidEval.matched, true);

    // Non-matching message must NOT return blocked even when automated hops exceeded
    const ignoredEval = evaluateInboundChannelMessage(
      sub,
      account,
      {
        channelId: 'C_MAIN_1',
        messageId: '1700000102.000100',
        senderId: 'U_OTHER_BOT',
        isBot: true,
        text: 'unrelated automated status',
        raw: { text: 'unrelated automated status', bot_id: 'B_OTHER' },
      },
      { trailingBotCount: 10 }
    );
    assert.equal(ignoredEval.matched, false);
    assert.equal(ignoredEval.blocked, undefined);

    // Seed Thread A with 2 consecutive automated bot messages, Thread B with 1 human message
    env.db.upsertChannelMessages(sub.id, 'slack', 'C_MAIN_1', [
      {
        messageId: '1700000200.000100',
        threadId: '1700000200.000100',
        senderId: 'U_OTHER_BOT',
        botId: 'B_OTHER',
        isBot: true,
        direction: 'inbound',
        text: 'auto 1',
        createdAtMs: 1000,
      },
      {
        messageId: '1700000201.000100',
        threadId: '1700000200.000100',
        senderId: 'U_BOT_CTRL',
        botId: 'B_BOT_CTRL',
        isBot: true,
        direction: 'outbound',
        text: 'auto 2',
        createdAtMs: 2000,
      },
      {
        messageId: '1700000300.000100',
        threadId: '1700000300.000100',
        senderId: 'U_HUMAN',
        isBot: false,
        direction: 'inbound',
        text: 'human root',
        createdAtMs: 1500,
      },
    ]);

    assert.equal(
      env.db.countTrailingAutomatedMessages(sub.id, 'slack', 'C_MAIN_1', '1700000200.000100', {
        automatedUserIds: new Set(['U_BOT_CTRL']),
        automatedBotIds: new Set(['B_BOT_CTRL']),
      }),
      2
    );
    // Thread B is clean (0 trailing bot hops)
    assert.equal(
      env.db.countTrailingAutomatedMessages(sub.id, 'slack', 'C_MAIN_1', '1700000300.000100'),
      0
    );

    // Dispatch automated bot message in Thread A -> enqueued as blocked_hop_limit
    const resA = await dispatchInboundChannelMessage({
      db: env.db,
      cfg,
      subscription: sub,
      account,
      provider: slackAdapter,
      msg: {
        channelId: 'C_MAIN_1',
        messageId: '1700000202.000100',
        threadId: '1700000200.000100',
        senderId: 'U_OTHER_BOT',
        senderName: 'CI Bot',
        isBot: true,
        text: '@Control repeat loop',
        raw: { text: '<@U_BOT_CTRL> repeat loop', bot_id: 'B_OTHER' },
      },
      drain: false,
      updateCursor: false,
    });
    assert.equal(resA.blocked, true);
    assert.equal(resA.matched, false);
    assert.equal(resA.reason, 'max_automated_hops_exceeded');
    assert.equal(resA.enqueued, true);
    const blockedItems = env.db.listChannelInboxItems({
      subscriptionId: sub.id,
      statuses: ['blocked_hop_limit'],
    });
    assert.equal(blockedItems.length, 1);

    // Thread B is NOT blocked
    const resB = await dispatchInboundChannelMessage({
      db: env.db,
      cfg,
      subscription: sub,
      account,
      provider: slackAdapter,
      msg: {
        channelId: 'C_MAIN_1',
        messageId: '1700000301.000100',
        threadId: '1700000300.000100',
        senderId: 'U_OTHER_BOT',
        senderName: 'CI Bot',
        isBot: true,
        text: '@Control fresh thread',
        raw: { text: '<@U_BOT_CTRL> fresh thread', bot_id: 'B_OTHER' },
      },
      drain: false,
      updateCursor: false,
    });
    assert.equal(resB.blocked, undefined);
    assert.equal(resB.matched, true);
    const pendingB = env.db.listChannelInboxItems({
      subscriptionId: sub.id,
      statuses: ['pending'],
    });
    assert.equal(pendingB.length, 1);

    // resetChannelInboxForRetry unblocks blocked_hop_limit back to pending
    const resetCount = env.db.resetChannelInboxForRetry({ id: blockedItems[0].id });
    assert.equal(resetCount, 1);
    assert.equal(env.db.getChannelInboxById(blockedItems[0].id).status, 'pending');
  } finally {
    env.cleanup();
  }
});

test('Parity 5: drainChannelInbox prevents overlapping delivery to same conversation and extends claim heartbeat', async () => {
  const env = makeTempEnv('gtd-parity-drain-');
  try {
    const { cfg, sub } = makeSlackControlSetup(env);
    const { sub: sub2 } = makeSlackControlSetup(env, {
      subId: 'sub:acme__demo2:control',
      conversationId: 'conv-ctrl-2',
      channelId: 'C_MAIN_2',
    });
    cfg.dispatchEnabled = true;
    cfg.subscriptions.push(sub2);
    saveConfig(cfg, env.cfgPath);

    const nowBase = Date.now();
    env.db.enqueueChannelInbox(
      {
        eventKey: 'ev-same-1',
        subscriptionId: sub.id,
        provider: 'slack',
        channelId: 'C_MAIN_1',
        threadId: 'T1',
        messageId: '1700000401.000100',
        senderId: 'U_1',
        senderName: 'Alice',
        textPreview: 'first msg',
        matchedReason: 'mention',
        status: 'pending',
      },
      nowBase - 100
    );
    env.db.enqueueChannelInbox(
      {
        eventKey: 'ev-other-1',
        subscriptionId: sub2.id,
        provider: 'slack',
        channelId: 'C_MAIN_2',
        threadId: 'T1',
        messageId: '1700000403.000100',
        senderId: 'U_2',
        senderName: 'Bob',
        textPreview: 'msg diff conv',
        matchedReason: 'mention',
        status: 'pending',
      },
      nowBase - 90
    );

    let activeSameConv = 0;
    let maxConcurrentSameConv = 0;
    let firstHeartbeatDuringRun = 0;
    const delivered = [];

    const makeExec = (tag) => async (_bin, args) => {
      if (args.includes('conv-ctrl-1')) {
        activeSameConv += 1;
        maxConcurrentSameConv = Math.max(maxConcurrentSameConv, activeSameConv);
        const beforeClaim = env.db.getChannelInboxByEventKey('ev-same-1').claimed_at;
        await new Promise((r) => setTimeout(r, 95));
        const afterClaim = env.db.getChannelInboxByEventKey('ev-same-1').claimed_at;
        if (afterClaim > beforeClaim) firstHeartbeatDuringRun += 1;
        delivered.push(`conv-ctrl-1:${tag}`);
        activeSameConv -= 1;
      } else {
        await new Promise((r) => setTimeout(r, 15));
        delivered.push(`conv-ctrl-2:${tag}`);
      }
      return { stdout: 'ok', stderr: '' };
    };

    const drainPromise1 = drainChannelInbox(env.db, cfg, {
      claimHeartbeatMs: 25,
      secretsPath: env.secretsPath,
      fetchFn: async () => ({ ok: true, status: 200, headers: new Map(), json: async () => ({ ok: true }) }),
      execFn: makeExec('d1'),
    });

    await new Promise((r) => setTimeout(r, 15));
    // Enqueue a second message targeting conv-ctrl-1 in a different thread while conv-ctrl-1 is in flight
    env.db.enqueueChannelInbox(
      {
        eventKey: 'ev-same-2',
        subscriptionId: sub.id,
        provider: 'slack',
        channelId: 'C_MAIN_1',
        threadId: 'T2',
        messageId: '1700000402.000100',
        senderId: 'U_1',
        senderName: 'Alice',
        textPreview: 'second msg same conv',
        matchedReason: 'mention',
        status: 'pending',
      },
      Date.now()
    );
    const drainPromise2 = drainChannelInbox(env.db, cfg, {
      claimHeartbeatMs: 25,
      secretsPath: env.secretsPath,
      fetchFn: async () => ({ ok: true, status: 200, headers: new Map(), json: async () => ({ ok: true }) }),
      execFn: makeExec('d2'),
    });

    await Promise.all([drainPromise1, drainPromise2]);

    assert.equal(maxConcurrentSameConv, 1);
    assert.ok(firstHeartbeatDuringRun >= 1);
    assert.equal(env.db.getChannelInboxByEventKey('ev-same-1').status, 'sent');
    assert.equal(env.db.getChannelInboxByEventKey('ev-other-1').status, 'sent');
    // Deferred during overlap
    assert.equal(env.db.getChannelInboxByEventKey('ev-same-2').status, 'pending');

    // Drains cleanly on the next pass
    await drainChannelInbox(env.db, cfg, {
      secretsPath: env.secretsPath,
      fetchFn: async () => ({ ok: true, status: 200, headers: new Map(), json: async () => ({ ok: true }) }),
      execFn: makeExec('d3'),
    });
    assert.equal(env.db.getChannelInboxByEventKey('ev-same-2').status, 'sent');
    assert.equal(delivered.filter((d) => d.startsWith('conv-ctrl-1')).length, 2);
  } finally {
    env.cleanup();
  }
});

test('Parity 6: sidecar lock enforces exclusive ownership & stale PID recovery, and daemon refreshes factory token & workspace users', async () => {
  const env = makeTempEnv('gtd-parity-daemon-');
  try {
    const lockPath = getSidecarLockPath(env.dir);
    const l1 = acquireSidecarLock(lockPath, { pid: 1001, isPidAlive: () => true });
    assert.equal(l1.acquired, true);

    const l2 = acquireSidecarLock(lockPath, { pid: 1002, isPidAlive: (p) => p === 1001 });
    assert.equal(l2.acquired, false);
    assert.equal(l2.holder?.pid, 1001);

    // Dead PID is stale and recovered automatically
    const l3 = acquireSidecarLock(lockPath, { pid: 1003, isPidAlive: () => false });
    assert.equal(l3.acquired, true);
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, 1003);
    releaseSidecarLock(l3);
    assert.equal(fs.existsSync(lockPath), false);

    // Daemon background App Factory refresh + workspace user sync
    const { cfg, account } = makeSlackControlSetup(env, {
      transportMode: 'polling',
    });
    saveConfig(cfg, env.cfgPath);
    setChannelSecret(
      SLACK_APP_FACTORY_SECRET_KEY,
      {
        configToken: 'xoxe-mock-old-cfg',
        configRefreshToken: 'xoxe-mock-old-ref',
        teamId: 'T_MOCK',
        expiresAt: Date.now() + 60_000,
      },
      env.secretsPath
    );

    let nowCursor = 1_000_000;
    let factoryRefreshCalls = 0;
    let userSyncCalls = 0;

    const runner = createSidecarRunner({
      loadConfigFn: () => cfg,
      getDbFn: () => env.db,
      closeDbFn: () => {},
      runTickFn: async () => ({ skipped: true }),
      pollChannelsFn: async () => ({ polled: 0, drained: 0 }),
      configPath: env.cfgPath,
      secretsPath: env.secretsPath,
      configWatchIntervalMs: 0,
      sleepWatchIntervalMs: 0,
      socketReconcileIntervalMs: 0,
      factoryRefreshIntervalMs: 60_000,
      userSyncIntervalMs: 60_000,
      unrefTimers: true,
      nowFn: () => nowCursor,
      ensureFreshConfigTokenFn: async () => {
        factoryRefreshCalls += 1;
      },
      syncWorkspaceUsersFn: async () => {
        userSyncCalls += 1;
        return [{ id: 'U_SYNC_1', name: 'alice', display_name: 'Alice', real_name: 'Alice' }];
      },
    });

    try {
      await runner.start();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(factoryRefreshCalls, 1);
      assert.equal(userSyncCalls, 1);
      assert.equal(env.db.getChannelUser(account.id, 'U_SYNC_1')?.display_name, 'Alice');

      // Within 60s window: skipped
      nowCursor += 30_000;
      await runner.triggerChannelPollNow();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(factoryRefreshCalls, 1);
      assert.equal(userSyncCalls, 1);

      // Past 60s window: runs again
      nowCursor += 31_000;
      await runner.triggerChannelPollNow();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(factoryRefreshCalls, 2);
      assert.equal(userSyncCalls, 2);
    } finally {
      await runner.stop({ closeDb: false });
    }
  } finally {
    env.cleanup();
  }
});

test('Parity 7: non-blocking drainChannelInbox returns immediately while background dispatch runs with per-conversation serialization', async () => {
  const env = makeTempEnv('gtd-parity-async-drain-');
  try {
    const coordinator = createChannelDispatchCoordinator();
    const { cfg, sub } = makeSlackControlSetup(env, {
      subId: 'sub:acme__demo1:control',
      conversationId: 'conv-bg-1',
      channelId: 'C_MAIN_1',
    });
    const { sub: sub2 } = makeSlackControlSetup(env, {
      subId: 'sub:acme__demo2:control',
      conversationId: 'conv-bg-2',
      channelId: 'C_MAIN_2',
    });
    cfg.dispatchEnabled = true;
    cfg.subscriptions.push(sub2);
    saveConfig(cfg, env.cfgPath);

    env.db.enqueueChannelInbox(
      {
        eventKey: 'bg-slow-1',
        subscriptionId: sub.id,
        provider: 'slack',
        channelId: 'C_MAIN_1',
        threadId: 'T1',
        messageId: '1700000501.000100',
        senderId: 'U_1',
        senderName: 'Alice',
        textPreview: 'slow msg 1',
        matchedReason: 'mention',
        status: 'pending',
      },
      Date.now() - 100
    );

    let completedEvents = 0;
    const makeSlowExec = () => async (_bin, args) => {
      if (args.includes('conv-bg-1')) {
        await new Promise((r) => setTimeout(r, 120));
      } else {
        await new Promise((r) => setTimeout(r, 15));
      }
      return { stdout: 'ok', stderr: '' };
    };

    const t0 = Date.now();
    const res1 = await drainChannelInbox(env.db, cfg, {
      awaitCompletion: false,
      coordinator,
      claimHeartbeatMs: 25,
      secretsPath: env.secretsPath,
      fetchFn: async () => ({ ok: true, status: 200, headers: new Map(), json: async () => ({ ok: true }) }),
      execFn: makeSlowExec(),
      onCompleted: () => {
        completedEvents += 1;
      },
    });
    const elapsedMs = Date.now() - t0;

    assert.equal(res1.launchedCount, 1);
    assert.ok(elapsedMs < 60, `Expected non-blocking return, got ${elapsedMs}ms`);
    assert.equal(coordinator.activeCount(), 1);
    assert.equal(env.db.getChannelInboxByEventKey('bg-slow-1').status, 'claimed');

    // Enqueue another message for busy conv-bg-1 plus one for idle conv-bg-2
    env.db.enqueueChannelInbox(
      {
        eventKey: 'bg-same-conv-2',
        subscriptionId: sub.id,
        provider: 'slack',
        channelId: 'C_MAIN_1',
        threadId: 'T2',
        messageId: '1700000502.000100',
        senderId: 'U_1',
        senderName: 'Alice',
        textPreview: 'deferred same conv',
        matchedReason: 'mention',
        status: 'pending',
      },
      Date.now()
    );
    env.db.enqueueChannelInbox(
      {
        eventKey: 'bg-other-conv-1',
        subscriptionId: sub2.id,
        provider: 'slack',
        channelId: 'C_MAIN_2',
        threadId: 'T1',
        messageId: '1700000503.000100',
        senderId: 'U_2',
        senderName: 'Bob',
        textPreview: 'parallel other conv',
        matchedReason: 'mention',
        status: 'pending',
      },
      Date.now()
    );

    const res2 = await drainChannelInbox(env.db, cfg, {
      awaitCompletion: false,
      coordinator,
      secretsPath: env.secretsPath,
      fetchFn: async () => ({ ok: true, status: 200, headers: new Map(), json: async () => ({ ok: true }) }),
      execFn: makeSlowExec(),
      onCompleted: () => {
        completedEvents += 1;
      },
    });

    assert.equal(res2.deferredCount, 1);
    assert.equal(res2.launchedCount, 1);
    assert.equal(env.db.getChannelInboxByEventKey('bg-same-conv-2').status, 'pending');
    assert.equal(env.db.getChannelInboxByEventKey('bg-other-conv-1').status, 'claimed');

    await coordinator.waitForIdle();
    assert.equal(coordinator.activeCount(), 0);
    assert.equal(env.db.getChannelInboxByEventKey('bg-slow-1').status, 'sent');
    assert.equal(env.db.getChannelInboxByEventKey('bg-other-conv-1').status, 'sent');
    assert.equal(env.db.getChannelInboxByEventKey('bg-same-conv-2').status, 'pending');

    // Next drain dispatches the deferred item cleanly
    const res3 = await drainChannelInbox(env.db, cfg, {
      awaitCompletion: false,
      coordinator,
      secretsPath: env.secretsPath,
      fetchFn: async () => ({ ok: true, status: 200, headers: new Map(), json: async () => ({ ok: true }) }),
      execFn: makeSlowExec(),
      onCompleted: () => {
        completedEvents += 1;
      },
    });
    assert.equal(res3.launchedCount, 1);
    await coordinator.waitForIdle();
    assert.equal(env.db.getChannelInboxByEventKey('bg-same-conv-2').status, 'sent');
    assert.equal(completedEvents, 3);
  } finally {
    env.cleanup();
  }
});

test('Parity 8: default 3s channel interval and Sidecar stop() immediately releases claimed inbox items safely', async () => {
  const env = makeTempEnv('gtd-parity-stop-release-');
  let verifyDb = null;
  try {
    const defCfg = createDefaultConfig();
    assert.equal(defCfg.channelPollIntervalSec, 3);

    const { cfg, sub } = makeSlackControlSetup(env, {
      conversationId: 'conv-stop-1',
    });
    cfg.dispatchEnabled = true;
    saveConfig(cfg, env.cfgPath);

    env.db.enqueueChannelInbox(
      {
        eventKey: 'already-sent-1',
        subscriptionId: sub.id,
        provider: 'slack',
        channelId: 'C_MAIN_1',
        threadId: 'T0',
        messageId: '1700000600.000100',
        senderId: 'U_1',
        senderName: 'Alice',
        textPreview: 'done before stop',
        matchedReason: 'mention',
        status: 'sent',
      },
      Date.now() - 200
    );
    env.db.enqueueChannelInbox(
      {
        eventKey: 'in-flight-1',
        subscriptionId: sub.id,
        provider: 'slack',
        channelId: 'C_MAIN_1',
        threadId: 'T1',
        messageId: '1700000601.000100',
        senderId: 'U_1',
        senderName: 'Alice',
        textPreview: 'claimed while running',
        matchedReason: 'mention',
        status: 'pending',
      },
      Date.now() - 100
    );

    let resolveExec = null;
    const hangingExec = () =>
      new Promise((resolve) => {
        resolveExec = resolve;
      });

    const coordinator = createChannelDispatchCoordinator();
    let dbClosed = false;
    let pollCycles = 0;

    const runner = createSidecarRunner({
      loadConfigFn: () => cfg,
      getDbFn: () => {
        if (dbClosed) throw new Error('DB already closed');
        return env.db;
      },
      closeDbFn: () => {
        dbClosed = true;
        env.db.close();
      },
      runTickFn: async () => ({ skipped: true }),
      pollChannelsFn: async (db, loadedCfg, opts) => {
        pollCycles += 1;
        await drainChannelInbox(db, loadedCfg, {
          subscriptionId: sub.id,
          awaitCompletion: opts.awaitInboxDrain,
          coordinator: opts.dispatchCoordinator,
          secretsPath: opts.secretsPath || env.secretsPath,
          fetchFn: async () => ({ ok: true, status: 200, headers: new Map(), json: async () => ({ ok: true }) }),
          execFn: hangingExec,
        });
        return [];
      },
      configPath: env.cfgPath,
      secretsPath: env.secretsPath,
      dispatchCoordinator: coordinator,
      configWatchIntervalMs: 0,
      sleepWatchIntervalMs: 0,
      socketReconcileIntervalMs: 0,
      factoryRefreshIntervalMs: 0,
      userSyncIntervalMs: 0,
      unrefTimers: true,
    });

    await runner.start();
    for (let i = 0; i < 40 && !resolveExec; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(resolveExec, 'background execFn should have started');
    assert.equal(coordinator.activeCount(), 1);
    assert.equal(env.db.getChannelInboxByEventKey('in-flight-1').status, 'claimed');

    // Non-blocking drain means a second poll tick does NOT block even while execFn is still hanging
    await runner.triggerChannelPollNow();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(pollCycles >= 2);

    // Stopping Sidecar with closeDb=true immediately releases active claimed inbox items before closing DB
    await runner.stop({ closeDb: true });
    assert.equal(dbClosed, true);
    assert.equal(coordinator.activeCount(), 0);

    verifyDb = new DispatchDb(env.dbPath);
    const releasedRow = verifyDb.getChannelInboxByEventKey('in-flight-1');
    assert.equal(releasedRow.status, 'pending');
    assert.equal(releasedRow.claimed_at, 0);
    assert.equal(releasedRow.next_retry_at, 0);
    assert.equal(verifyDb.getChannelInboxByEventKey('already-sent-1').status, 'sent');

    // Late completion of abandoned background task after DB close must not crash or mutate released DB rows
    resolveExec({ stdout: 'late completion', stderr: '' });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(verifyDb.getChannelInboxByEventKey('in-flight-1').status, 'pending');
  } finally {
    try {
      verifyDb?.close();
    } catch {
      // ignore
    }
    env.cleanup();
  }
});
