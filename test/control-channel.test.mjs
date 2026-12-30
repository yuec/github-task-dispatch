import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ChannelProviderRegistry,
  deleteChannelSecret,
  getChannelSecret,
  listChannelProviders,
  maskSecret,
  pollControlChannels,
  sendControlChannelMessage,
  setChannelSecret,
  slackAdapter,
} from '../src/shared/channels/index.mjs';
import {
  createDefaultConfig,
  loadConfig,
  saveConfig,
  upsertChannelAccount,
} from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { parseFactoryConfigToSubscriptions } from '../src/shared/factory-protocol.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

function makeTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-channel-test-'));
  const db = new DispatchDb(path.join(dir, 'dispatch.db'));
  const cfgPath = path.join(dir, 'config.json');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  return {
    dir,
    db,
    cfgPath,
    secretsPath,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('ChannelProviderRegistry supports built-in Slack plus custom third-party adapters', () => {
  const builtIns = listChannelProviders();
  assert.ok(builtIns.some((p) => p.id === 'slack' && p.status === 'available'));

  const isolatedReg = new ChannelProviderRegistry();
  isolatedReg.register(slackAdapter);
  isolatedReg.register({
    id: 'mock-im',
    name: 'Mock IM',
    description: 'Extensible custom IM adapter',
    credentialFields: [{ key: 'appSecret', label: 'App Secret', type: 'password', required: true }],
    verifyCredentials: async () => ({ accountId: 'bot-1', accountName: 'MockBot' }),
    listConversations: async () => [{ id: 'room-1', name: 'general', kind: 'public_channel', isMember: true }],
    fetchMessages: async () => ({ messages: [], nextCursor: '' }),
    sendMessage: async () => ({ ok: true, channelId: 'room-1', messageId: 'm1', threadId: '' }),
  });

  const list = isolatedReg.listMeta();
  assert.deepEqual(
    list.map((p) => p.id),
    ['slack', 'mock-im']
  );
  assert.equal(list[1].capabilities.outbound, true);
});

test('secret-store persists credentials with 0o600 permissions while config.json keeps only masked tokens', () => {
  const { cfgPath, secretsPath, cleanup } = makeTempEnv();
  try {
    const rawToken = 'xoxb-mock-alpha-9876';
    setChannelSecret('acct-1', { botToken: rawToken }, secretsPath);

    const st = fs.statSync(secretsPath);
    assert.equal(st.mode & 0o777, 0o600);
    assert.equal(getChannelSecret('acct-1', secretsPath)?.botToken, rawToken);

    const masked = maskSecret(rawToken);
    assert.equal(masked, 'xoxb-***9876');
    assert.equal(masked.includes('alpha'), false);

    const { config: nextCfg } = upsertChannelAccount(createDefaultConfig(), {
      id: 'acct-1',
      provider: 'slack',
      label: 'Test Workspace',
      accountId: 'U_BOT',
      botId: 'B_BOT',
      accountName: 'control-bot',
      tokenMask: masked,
      // Attempt passing a secret field — must never be stored in config.json
      botToken: rawToken,
    });
    saveConfig(nextCfg, cfgPath);

    const rawConfigText = fs.readFileSync(cfgPath, 'utf8');
    assert.equal(rawConfigText.includes(rawToken), false);
    const loaded = loadConfig(cfgPath);
    assert.equal(loaded.channelAccounts.length, 1);
    assert.equal(loaded.channelAccounts[0].tokenMask, 'xoxb-***9876');

    assert.equal(deleteChannelSecret('acct-1', secretsPath), true);
    assert.equal(getChannelSecret('acct-1', secretsPath), null);
  } finally {
    cleanup();
  }
});

test('slackAdapter verifies tokens, lists channels, fetches history + threads, handles 429 retry & friendly errors', async () => {
  const token = 'xoxb-mock-slack-5555';
  let calls = 0;

  const mockFetch = async (url, init) => {
    calls++;
    const u = String(url);
    if (u.includes('auth.test')) {
      return {
        ok: true,
        status: 200,
        headers: new Map([['x-oauth-scopes', 'channels:read,chat:write']]),
        json: async () => ({
          ok: true,
          user_id: 'U_BOT_1',
          bot_id: 'B_BOT_1',
          user: 'control-bot',
          team_id: 'T_1',
          team: 'Acme Team',
        }),
      };
    }
    if (u.includes('conversations.list')) {
      if (calls === 2) {
        return {
          ok: false,
          status: 429,
          headers: new Map([['retry-after', '1']]),
          json: async () => ({ ok: false, error: 'ratelimited' }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        json: async () => ({
          ok: true,
          channels: [
            { id: 'C_UNJOINED', name: 'random', is_private: false, is_member: false, num_members: 5 },
            { id: 'C_ENG', name: 'eng-ops', is_private: true, is_member: true, num_members: 3 },
          ],
        }),
      };
    }
    if (u.includes('conversations.history')) {
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        json: async () => ({
          ok: true,
          messages: [
            {
              ts: '1700000010.000100',
              user: 'U_HUMAN',
              text: 'Parent message',
              reply_count: 1,
              latest_reply: '1700000020.000200',
            },
          ],
        }),
      };
    }
    if (u.includes('conversations.replies')) {
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        json: async () => ({
          ok: true,
          messages: [
            { ts: '1700000010.000100', user: 'U_HUMAN', text: 'Parent message' },
            {
              ts: '1700000020.000200',
              thread_ts: '1700000010.000100',
              user: 'U_HUMAN',
              text: '@control-bot please check #42',
            },
          ],
        }),
      };
    }
    if (u.includes('users.info')) {
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        json: async () => ({ ok: true, user: { id: 'U_HUMAN', profile: { display_name: 'Alice' } } }),
      };
    }
    if (u.includes('chat.postMessage')) {
      const payload = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        json: async () => ({
          ok: true,
          channel: payload.channel,
          ts: '1700000030.000300',
          message: { thread_ts: payload.thread_ts || '' },
        }),
      };
    }
    throw new Error(`Unexpected fetch URL: ${u}`);
  };

  const auth = await slackAdapter.verifyCredentials({ botToken: token }, { fetchFn: mockFetch, sleepFn: async () => {} });
  assert.equal(auth.accountId, 'U_BOT_1');
  assert.equal(auth.workspaceName, 'Acme Team');
  assert.deepEqual(auth.scopes, ['channels:read', 'chat:write']);

  const list = await slackAdapter.listConversations({ botToken: token }, { fetchFn: mockFetch, sleepFn: async () => {} });
  assert.equal(list[0].id, 'C_ENG'); // isMember sorted first

  const fetched = await slackAdapter.fetchMessages(
    { botToken: token },
    { channelId: 'C_ENG', oldestCursor: '1700000005.000000', fetchFn: mockFetch, sleepFn: async () => {} }
  );
  assert.equal(fetched.messages.length, 2);
  assert.equal(fetched.messages[1].senderName, 'Alice');
  assert.equal(fetched.messages[1].threadId, '1700000010.000100');
  assert.equal(fetched.nextCursor, '1700000020.000200');

  const sent = await slackAdapter.sendMessage(
    { botToken: token },
    { channelId: 'C_ENG', text: 'Ack!', threadId: '1700000010.000100', fetchFn: mockFetch }
  );
  assert.equal(sent.ok, true);
  assert.equal(sent.messageId, '1700000030.000300');

  await assert.rejects(
    () =>
      slackAdapter.listConversations(
        { botToken: token },
        {
          fetchFn: async () => ({
            ok: true,
            status: 200,
            headers: new Map(),
            json: async () => ({ ok: false, error: 'not_in_channel' }),
          }),
        }
      ),
    /尚未加入目标频道/
  );
});

test('channel-engine handles cold-start seeding, anti-self-loop, dispatch & dedup, send dryRun, and DB/Factory lifecycle', async () => {
  const { db, cfgPath, secretsPath, cleanup } = makeTempEnv();
  try {
    setChannelSecret('acct-ctrl', { botToken: 'xoxb-mock-engine-2222' }, secretsPath);

    let cfg = createDefaultConfig();
    cfg.dispatchEnabled = true;
    cfg.repos.push({ repo: 'acme/app', alias: 'app', enabled: true });
    cfg = upsertChannelAccount(cfg, {
      id: 'acct-ctrl',
      provider: 'slack',
      label: 'Acme Slack',
      accountId: 'U_BOT',
      botId: 'B_BOT',
      accountName: 'control-bot',
      tokenMask: 'xoxb-***2222',
    }).config;
    cfg.subscriptions.push({
      id: 'sub:acme__app:control',
      repo: 'acme/app',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      routeMode: 'per-role',
      conversationId: 'conv-control-1',
      maxConcurrent: 1,
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-ctrl',
        channelId: 'C_ENG',
        channelName: 'eng-ops',
        triggerMode: 'mention',
        notifyOnEscalation: true,
      },
    });
    saveConfig(cfg, cfgPath);

    let remoteMsgs = [
      { ts: '1700000001.000000', user: 'U_HUMAN', text: '@Control old backlog before setup' },
    ];
    const agentApiCalls = [];
    const postedTexts = [];

    const mockFetch = async (url, init) => {
      const u = String(url);
      if (u.includes('conversations.history')) {
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({ ok: true, messages: remoteMsgs }),
        };
      }
      if (u.includes('users.info')) {
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({ ok: true, user: { id: 'U_HUMAN', profile: { display_name: 'Bob' } } }),
        };
      }
      if (u.includes('chat.postMessage')) {
        const body = JSON.parse(init.body);
        postedTexts.push(body);
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({ ok: true, channel: body.channel, ts: '1700000050.000100' }),
        };
      }
      throw new Error(`Unexpected fetch: ${u}`);
    };
    const mockExec = async (_bin, args) => {
      agentApiCalls.push(args);
      return { stdout: 'delivered', stderr: '' };
    };

    // 1. Cold start: seeds cursor WITHOUT dispatching old backlog!
    const poll1 = await pollControlChannels(db, cfg, {
      nowMs: 1_000_000,
      fetchFn: mockFetch,
      execFn: mockExec,
      secretsPath,
    });
    assert.equal(poll1[0].coldStartSeeded, true);
    assert.equal(poll1[0].dispatchedCount, 0);
    assert.equal(agentApiCalls.length, 0);

    // 2. Self-message + non-mention + genuine human @Control mention arrive
    remoteMsgs = [
      { ts: '1700000002.000000', user: 'U_BOT', bot_id: 'B_BOT', text: '@Control echo self' },
      { ts: '1700000003.000000', user: 'U_HUMAN', text: 'casual chatter without mention' },
      { ts: '1700000004.000000', user: 'U_HUMAN', text: 'Hey <@U_BOT> please approve merge #9' },
    ];
    const poll2 = await pollControlChannels(db, cfg, {
      nowMs: 1_030_000,
      fetchFn: mockFetch,
      execFn: mockExec,
      secretsPath,
    });
    assert.equal(poll2[0].dispatchedCount, 1);
    assert.equal(agentApiCalls.length, 1);
    assert.equal(agentApiCalls[0].includes('conv-control-1'), true);
    const promptSent = agentApiCalls[0][agentApiCalls[0].length - 1];
    assert.match(promptSent, /^---\ngtd: channel \| to: Control \| sender: Alice\nsub: sub:acme__app:control\nch: C_ENG \| th: 1700000004\.000000\n---\nHey @Bob please approve merge #9$/);
    // Must NOT hold a 45-min worker_occupancy slot that would starve Control GitHub issues!
    assert.equal(db.listActiveOccupancy({ subscriptionId: 'sub:acme__app:control' }).length, 0);

    // 3. Duplicate poll sends 0 extra dispatches
    const poll3 = await pollControlChannels(db, cfg, {
      nowMs: 1_060_000,
      fetchFn: mockFetch,
      execFn: mockExec,
      secretsPath,
    });
    assert.equal(poll3[0].dispatchedCount, 0);
    assert.equal(agentApiCalls.length, 1);

    // 4. Outbound dryRun + live send
    const dryRes = await sendControlChannelMessage(db, cfg, {
      subscriptionId: 'sub:acme__app:control',
      text: 'Preview card',
      dryRun: true,
      fetchFn: mockFetch,
      secretsPath,
    });
    assert.equal(dryRes.dryRun, true);
    assert.equal(postedTexts.length, 0);

    const liveRes = await sendControlChannelMessage(db, cfg, {
      subscriptionId: 'sub:acme__app:control',
      text: 'Approved PR #9!',
      threadId: '1700000004.000000',
      fetchFn: mockFetch,
      secretsPath,
    });
    assert.equal(liveRes.ok, true);
    assert.equal(postedTexts[0].thread_ts, '1700000004.000000');

    // 5. Re-importing factory/config.json preserves Control humanChannel config!
    const reimported = parseFactoryConfigToSubscriptions(
      { repo: 'acme/app', units: { control: { id: 'Control', github: 'alice' } } },
      { repo: 'acme/app', existingSubscriptions: cfg.subscriptions }
    );
    const reControl = reimported.subscriptions.find((s) => s.role === 'control');
    assert.equal(reControl.humanChannel.enabled, true);
    assert.equal(reControl.humanChannel.channelId, 'C_ENG');

    // 6. deleteSubscriptionData purges channel_cursors and channel_messages cleanly
    assert.ok(db.listChannelCursors({ subscriptionId: 'sub:acme__app:control' }).length > 0);
    assert.ok(db.listChannelMessages({ subscriptionId: 'sub:acme__app:control' }).length > 0);
    db.deleteSubscriptionData('sub:acme__app:control');
    assert.equal(db.listChannelCursors({ subscriptionId: 'sub:acme__app:control' }).length, 0);
    assert.equal(db.listChannelMessages({ subscriptionId: 'sub:acme__app:control' }).length, 0);
  } finally {
    cleanup();
  }
});
