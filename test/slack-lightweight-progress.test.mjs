import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  SLACK_BOT_SCOPES,
  SLACK_SCOPE_USES,
  addMissingSlackBotScopes,
  buildSlackAppManifest,
  computeSlackScopeGap,
  dispatchInboundChannelMessage,
  sendControlChannelMessage,
  setChannelSecret,
  slackAdapter,
} from '../src/shared/channels/index.mjs';
import {
  buildTaskProgressCardPayload,
  syncControlProgressCardsForRepo,
} from '../src/shared/channels/channel-engine.mjs';
import { slackApiCall } from '../src/shared/channels/adapters/slack-adapter.mjs';
import {
  createDefaultConfig,
  upsertChannelAccount,
  upsertSubscription,
} from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { evaluateAndDispatchRepo } from '../src/shared/orchestrator.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

function makeTempEnv(prefix = 'gtd-progress-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const db = new DispatchDb(dbPath);
  return {
    dir,
    dbPath,
    secretsPath,
    db,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeSlackResponse(body, { status = 200 } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map(),
    json: async () => body,
  };
}

function makeSetup(env, overrides = {}) {
  const accountId = overrides.accountId || 'chacct:slack:prog';
  const account = {
    id: accountId,
    provider: 'slack',
    label: 'Acme / Control',
    appId: overrides.appId || 'A_PROG_1',
    workspaceId: 'T_PROG',
    workspaceName: 'Acme Workspace',
    accountId: 'U_BOT_CTRL',
    botId: 'B_BOT_CTRL',
    accountName: 'Control',
    scopes: overrides.scopes !== undefined ? overrides.scopes : [...SLACK_BOT_SCOPES],
    tokenMask: 'xoxb-***prog',
    transportMode: 'polling',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  setChannelSecret(
    accountId,
    { botToken: 'xoxb-mock-prog-token', appId: account.appId },
    env.secretsPath
  );

  let cfg = createDefaultConfig();
  cfg.dispatchEnabled = overrides.dispatchEnabled !== false;
  cfg.repos.push({ repo: 'acme/app', alias: 'app', enabled: true, localPath: env.dir });
  cfg = upsertChannelAccount(cfg, account).config;
  const subRes = upsertSubscription(cfg, {
    id: 'sub:acme__app:control',
    repo: 'acme/app',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    routeMode: 'per-role',
    conversationId: 'conv-ctrl-prog',
    cooldownSec: 0,
    humanChannel: {
      enabled: true,
      provider: 'slack',
      accountId,
      channelId: 'C_PROG_1',
      channelName: 'ctrl-app',
      triggerMode: 'mention',
      notifyOnEscalation: overrides.notifyOnEscalation !== false,
      ackReaction: overrides.ackReaction !== false,
    },
  });
  cfg = subRes.config;
  return { cfg, account, sub: subRes.subscription };
}

test('DB: task_channel_threads migrates idempotently and reads/writes progress card columns', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-db-prog-mig-'));
  try {
    const dbPath = path.join(dir, 'legacy.db');
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE task_channel_threads (
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        subscription_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (repo, number, subscription_id)
      );
      INSERT INTO task_channel_threads (
        repo, number, subscription_id, provider, channel_id, thread_id, created_at, updated_at
      ) VALUES ('acme/app', 7, 'sub:acme__app:control', 'slack', 'C_1', '1700.007', 1000, 1000);
    `);
    legacy.close();

    const db = new DispatchDb(dbPath, {
      scopeMapping: {
        repos: { 'acme/app': 'github.com|default|acme/app' },
        subscriptions: { 'sub:acme__app:control': 'github.com|default|acme/app' },
      },
    });
    try {
      const migrated = db.getTaskChannelThread({
        scopeKey: 'github.com|default|acme/app',
        repo: 'acme/app',
        number: 7,
        subscriptionId: 'sub:acme__app:control',
      });
      assert.equal(migrated.progress_message_id, '');
      assert.equal(migrated.progress_state_hash, '');

      const updated = db.updateTaskChannelThreadProgress(
        {
          scopeKey: 'github.com|default|acme/app',
          repo: 'acme/app',
          number: 7,
          subscriptionId: 'sub:acme__app:control',
          progressMessageId: '1700.777',
          progressStateHash: 'hash_v1',
        },
        2000
      );
      assert.equal(updated.progress_message_id, '1700.777');
      assert.equal(updated.progress_state_hash, 'hash_v1');

      // Re-upserting same thread anchor preserves progress columns
      const kept = db.upsertTaskChannelThread(
        {
          scopeKey: 'github.com|default|acme/app',
          repo: 'acme/app',
          number: 7,
          subscriptionId: 'sub:acme__app:control',
          provider: 'slack',
          channelId: 'C_1',
          threadId: '1700.007',
        },
        3000
      );
      assert.equal(kept.progress_message_id, '1700.777');
      assert.equal(kept.progress_state_hash, 'hash_v1');

      // Changing thread_id resets stale progress columns
      const resetOnMove = db.upsertTaskChannelThread(
        {
          scopeKey: 'github.com|default|acme/app',
          repo: 'acme/app',
          number: 7,
          subscriptionId: 'sub:acme__app:control',
          provider: 'slack',
          channelId: 'C_1',
          threadId: '1700.999',
        },
        4000
      );
      assert.equal(resetOnMove.progress_message_id, '');
      assert.equal(resetOnMove.progress_state_hash, '');

      // Explicit clear resets progress columns
      db.updateTaskChannelThreadProgress(
        {
          scopeKey: 'github.com|default|acme/app',
          repo: 'acme/app',
          number: 7,
          subscriptionId: 'sub:acme__app:control',
          progressMessageId: '1700.888',
          progressStateHash: 'hash_v2',
        },
        5000
      );
      const cleared = db.clearTaskChannelThreadProgress(
        {
          scopeKey: 'github.com|default|acme/app',
          repo: 'acme/app',
          number: 7,
          subscriptionId: 'sub:acme__app:control',
        },
        6000
      );
      assert.equal(cleared.progress_message_id, '');
      assert.equal(cleared.progress_state_hash, '');
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Manifest & Scopes: assistant:write is supported while agent_view and assistant_view stay mutually exclusive', async () => {
  assert.ok(SLACK_BOT_SCOPES.includes('assistant:write'));
  assert.ok(SLACK_SCOPE_USES.some(([, scopes]) => scopes.includes('assistant:write')));
  assert.equal(computeSlackScopeGap(SLACK_BOT_SCOPES), null);

  const manifest = buildSlackAppManifest({ appName: 'Control', socketMode: true });
  assert.ok(manifest.features.agent_view?.agent_description);
  assert.equal(manifest.features.assistant_view, undefined);
  assert.ok(manifest.oauth_config.scopes.bot.includes('assistant:write'));

  const env = makeTempEnv('gtd-manifest-mutex-');
  try {
    setChannelSecret(
      'provider_factory:slack',
      {
        configToken: 'xoxe-mock-cfg',
        configRefreshToken: 'xoxe-mock-ref',
        expiresAt: Date.now() + 3600_000,
      },
      env.secretsPath
    );

    // 1. Upgrading a legacy app with assistant_view must NOT add agent_view (mutual exclusivity)
    let updatedManifestLegacy = null;
    await addMissingSlackBotScopes({
      db: env.db,
      appId: 'A_LEGACY_ASSIST',
      secretsPath: env.secretsPath,
      fetchFn: async (url, init) => {
        const u = String(url);
        if (u.endsWith('/apps.manifest.export')) {
          return makeSlackResponse({
            ok: true,
            manifest: {
              display_information: { name: 'LegacyControl', description: 'Legacy' },
              features: {
                bot_user: { display_name: 'LegacyControl' },
                assistant_view: { assistant_description: 'Legacy assistant' },
              },
              oauth_config: { scopes: { bot: ['channels:read', 'chat:write'] } },
            },
          });
        }
        if (u.endsWith('/apps.manifest.update')) {
          const body = JSON.parse(String(init.body || '{}'));
          updatedManifestLegacy = JSON.parse(body.manifest);
          return makeSlackResponse({ ok: true });
        }
        throw new Error(`Unexpected URL: ${u}`);
      },
    });
    assert.ok(updatedManifestLegacy.oauth_config.scopes.bot.includes('assistant:write'));
    assert.ok(updatedManifestLegacy.features.assistant_view);
    assert.equal(updatedManifestLegacy.features.agent_view, undefined);

    // 2. Upgrading a regular app without assistant_view adds agent_view safely
    let updatedManifestModern = null;
    await addMissingSlackBotScopes({
      db: env.db,
      appId: 'A_MODERN_APP',
      secretsPath: env.secretsPath,
      fetchFn: async (url, init) => {
        const u = String(url);
        if (u.endsWith('/apps.manifest.export')) {
          return makeSlackResponse({
            ok: true,
            manifest: {
              display_information: { name: 'ModernControl', description: 'Control bridge' },
              features: {
                bot_user: { display_name: 'ModernControl' },
              },
              oauth_config: { scopes: { bot: ['channels:read', 'chat:write'] } },
            },
          });
        }
        if (u.endsWith('/apps.manifest.update')) {
          const body = JSON.parse(String(init.body || '{}'));
          updatedManifestModern = JSON.parse(body.manifest);
          return makeSlackResponse({ ok: true });
        }
        throw new Error(`Unexpected URL: ${u}`);
      },
    });
    assert.ok(updatedManifestModern.oauth_config.scopes.bot.includes('assistant:write'));
    assert.ok(updatedManifestModern.features.agent_view?.agent_description);
    assert.equal(updatedManifestModern.features.assistant_view, undefined);
  } finally {
    env.cleanup();
  }
});

test('assistant:write status: sets processing once on inbound dispatch, clears on reply, falls back and degrades gracefully', async () => {
  // 1. Positive: agents.sessions.setStatus set on dispatch & cleared on reply + eyes -> white_check_mark
  const env = makeTempEnv('gtd-assist-pos-');
  try {
    const { cfg, account, sub } = makeSetup(env);
    const apiCalls = [];
    const mockFetch = async (url, init) => {
      const u = String(url);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      apiCalls.push({ method: u.split('/').pop(), body });
      if (u.endsWith('/agents.sessions.setStatus')) {
        return makeSlackResponse({ ok: true });
      }
      if (u.endsWith('/reactions.add') || u.endsWith('/reactions.remove')) {
        return makeSlackResponse({ ok: true });
      }
      if (u.endsWith('/chat.postMessage')) {
        return makeSlackResponse({
          ok: true,
          channel: body.channel,
          ts: '1700000100.000200',
          message: { thread_ts: body.thread_ts || '' },
        });
      }
      throw new Error(`Unexpected URL: ${u}`);
    };
    const mockExec = async () => ({ stdout: 'delivered', stderr: '' });

    const dRes = await dispatchInboundChannelMessage({
      db: env.db,
      cfg,
      subscription: sub,
      account,
      provider: slackAdapter,
      msg: {
        messageId: '1700000100.000100',
        threadId: '',
        channelId: 'C_PROG_1',
        senderId: 'U_HUMAN',
        senderName: 'Alice',
        isBot: false,
        text: '<@U_BOT_CTRL> Please inspect #42',
      },
      nowMs: 10_000,
      execFn: mockExec,
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });
    assert.equal(dRes.dispatched, true);

    const setCalls = apiCalls.filter((c) => c.method === 'agents.sessions.setStatus');
    assert.equal(setCalls.length, 1);
    assert.equal(setCalls[0].body.channel_id, 'C_PROG_1');
    assert.equal(setCalls[0].body.thread_ts, '1700000100.000100');
    assert.equal(setCalls[0].body.status, 'processing');

    const eyesCalls = apiCalls.filter(
      (c) => c.method === 'reactions.add' && c.body.name === 'eyes'
    );
    assert.equal(eyesCalls.length, 1);

    // Control sends reply into that thread -> clears status once and transitions eyes -> white_check_mark
    await sendControlChannelMessage(env.db, cfg, {
      subscriptionId: sub.id,
      threadId: '1700000100.000100',
      repo: 'acme/app',
      issueNumber: 42,
      text: '已收到，正在处理 #42',
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });

    const clearCalls = apiCalls.filter(
      (c) => c.method === 'agents.sessions.setStatus' && c.body.status === 'active'
    );
    assert.equal(clearCalls.length, 1);
    assert.equal(clearCalls[0].body.thread_ts, '1700000100.000100');

    const rmEyes = apiCalls.filter(
      (c) => c.method === 'reactions.remove' && c.body.name === 'eyes'
    );
    const addCheck = apiCalls.filter(
      (c) => c.method === 'reactions.add' && c.body.name === 'white_check_mark'
    );
    assert.equal(rmEyes.length, 1);
    assert.equal(addCheck.length, 1);
    assert.equal(addCheck[0].body.timestamp, '1700000100.000100');

    // Subsequent unrelated send in same thread does NOT re-fire clear because state was already consumed
    const beforeSecondSend = apiCalls.filter((c) => c.method === 'agents.sessions.setStatus').length;
    await sendControlChannelMessage(env.db, cfg, {
      subscriptionId: sub.id,
      threadId: '1700000100.000100',
      repo: 'acme/app',
      issueNumber: 42,
      text: '补充说明',
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });
    const afterSecondSend = apiCalls.filter((c) => c.method === 'agents.sessions.setStatus').length;
    assert.equal(afterSecondSend, beforeSecondSend);

    // DeepSeek may complete through the app-only channel sender. The shared
    // engine treats that outbound assistant reply exactly like CLI relay.
    await dispatchInboundChannelMessage({
      db: env.db,
      cfg,
      subscription: sub,
      account,
      provider: slackAdapter,
      msg: {
        messageId: '1700000100.000300',
        threadId: '',
        channelId: 'C_PROG_1',
        senderId: 'U_HUMAN',
        senderName: 'Alice',
        isBot: false,
        text: '<@U_BOT_CTRL> DeepSeek reply path',
      },
      nowMs: 20_000,
      execFn: mockExec,
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });
    await sendControlChannelMessage(env.db, cfg, {
      subscriptionId: sub.id,
      threadId: '1700000100.000300',
      text: 'DeepSeek 已完成回传',
      source: 'agent_sent',
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });
    const deepSeekClear = apiCalls.filter(
      (c) => c.method === 'agents.sessions.setStatus'
        && c.body.status === 'active'
        && c.body.thread_ts === '1700000100.000300'
    );
    assert.equal(deepSeekClear.length, 1);
  } finally {
    env.cleanup();
  }

  // 2. Fallback to assistant.threads.setStatus & graceful silent skip on missing_scope/not_allowed_token_type/not_authorized
  const env2 = makeTempEnv('gtd-assist-fallback-');
  try {
    const { cfg, account, sub } = makeSetup(env2, { scopes: [] });
    const calls = [];
    const fallbackRes = await slackAdapter.setAssistantStatus(
      { botToken: 'xoxb-legacy-assistant' },
      {
        channelId: 'C_PROG_1',
        threadId: '1700000200.000100',
        status: 'processing',
        fetchFn: async (url, init) => {
          const method = String(url).split('/').pop();
          calls.push({ method, body: JSON.parse(String(init.body)) });
          if (method === 'agents.sessions.setStatus') {
            return makeSlackResponse({ ok: false, error: 'not_allowed_token_type' });
          }
          if (method === 'assistant.threads.setStatus') {
            return makeSlackResponse({ ok: true });
          }
          throw new Error(`Unexpected: ${url}`);
        },
      }
    );
    assert.equal(fallbackRes.ok, true);
    assert.equal(fallbackRes.method, 'assistant.threads.setStatus');
    assert.equal(calls[1].body.status, '正在思考并处理...');

    for (const errCode of ['missing_scope', 'not_allowed_token_type', 'not_authorized']) {
      const degraded = await slackAdapter.setAssistantStatus(
        { botToken: 'xoxb-old-bot' },
        {
          channelId: 'C_PROG_1',
          threadId: '1700000200.000100',
          status: 'processing',
          fetchFn: async () =>
            makeSlackResponse({
              ok: false,
              error: errCode,
              ...(errCode === 'missing_scope' ? { needed: 'assistant:write' } : {}),
            }),
        }
      );
      assert.equal(degraded.ok, false);
      assert.equal(degraded.skipped, true);
    }

    // Old Bot without assistant:write still delivers messages normally without calling setStatus
    const oldAcct = { ...account, scopes: ['channels:read', 'channels:history', 'chat:write', 'reactions:write'] };
    const oldCfg = upsertChannelAccount(cfg, oldAcct).config;
    const oldCalls = [];
    const oldDeliver = await dispatchInboundChannelMessage({
      db: env2.db,
      cfg: oldCfg,
      subscription: sub,
      account: oldAcct,
      provider: slackAdapter,
      msg: {
        messageId: '1700000300.000100',
        threadId: '',
        channelId: 'C_PROG_1',
        senderId: 'U_HUMAN',
        senderName: 'Bob',
        isBot: false,
        text: '<@U_BOT_CTRL> hello',
      },
      nowMs: 20_000,
      execFn: async () => ({ stdout: 'ok', stderr: '' }),
      fetchFn: async (url) => {
        oldCalls.push(String(url));
        return makeSlackResponse({ ok: true });
      },
      secretsPath: env2.secretsPath,
    });
    assert.equal(oldDeliver.dispatched, true);
    assert.equal(oldCalls.some((u) => u.includes('setStatus')), false);
  } finally {
    env2.cleanup();
  }
});

test('assistant status cleanup keeps the shared activity marker when Slack temporarily rejects the clear call', async () => {
  const env = makeTempEnv('gtd-assist-retry-');
  try {
    const { cfg, account, sub } = makeSetup(env);
    let clearFailures = 1;
    const calls = [];
    const fetchFn = async (url, init) => {
      const method = String(url).split('/').pop();
      const body = JSON.parse(String(init?.body || '{}'));
      calls.push({ method, body });
      if (method === 'agents.sessions.setStatus' && body.status === 'active' && clearFailures > 0) {
        clearFailures -= 1;
        return makeSlackResponse({ ok: false, error: 'ratelimited' });
      }
      if (method === 'assistant.threads.setStatus' && clearFailures === 0) {
        return makeSlackResponse({ ok: false, error: 'ratelimited' });
      }
      if (method === 'agents.sessions.setStatus' || method === 'reactions.add' || method === 'reactions.remove') {
        return makeSlackResponse({ ok: true });
      }
      if (method === 'chat.postMessage') {
        return makeSlackResponse({
          ok: true,
          channel: body.channel,
          ts: `1700000400.${calls.length}`,
          message: { thread_ts: body.thread_ts || '' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    await dispatchInboundChannelMessage({
      db: env.db,
      cfg,
      subscription: sub,
      account,
      provider: slackAdapter,
      msg: {
        messageId: '1700000400.000100',
        threadId: '',
        channelId: 'C_PROG_1',
        senderId: 'U_HUMAN',
        senderName: 'Alice',
        isBot: false,
        text: '<@U_BOT_CTRL> retry status cleanup',
      },
      nowMs: 30_000,
      execFn: async () => ({ stdout: 'delivered', stderr: '' }),
      fetchFn,
      secretsPath: env.secretsPath,
    });

    await sendControlChannelMessage(env.db, cfg, {
      subscriptionId: sub.id,
      threadId: '1700000400.000100',
      text: 'first reply',
      fetchFn,
      secretsPath: env.secretsPath,
    });
    const activeAfterFailure = env.db.getKv('slack_active_assistant_threads', {});
    assert.ok(Object.keys(activeAfterFailure).some((key) => key.endsWith('::1700000400.000100')));

    await sendControlChannelMessage(env.db, cfg, {
      subscriptionId: sub.id,
      threadId: '1700000400.000100',
      text: 'retry reply',
      fetchFn,
      secretsPath: env.secretsPath,
    });
    const activeAfterRetry = env.db.getKv('slack_active_assistant_threads', {});
    assert.equal(Object.keys(activeAfterRetry).some((key) => key.endsWith('::1700000400.000100')), false);
    assert.equal(
      calls.filter((call) => call.method === 'agents.sessions.setStatus' && call.body.status === 'active').length,
      2
    );
  } finally {
    env.cleanup();
  }
});

test('Progress card: creates 1 card in anchored thread, updates in-place via chat.update across stages, skips identical hash, and ignores unanchored tasks', async () => {
  const env = makeTempEnv('gtd-card-lifecycle-');
  try {
    const { cfg } = makeSetup(env, { notifyOnEscalation: false });

    // Seed #10 (anchored) and #11 (unanchored)
    const scopeKey = 'github.com|default|acme/app';
    env.db.upsertTaskChannelThread({
      scopeKey,
      repo: 'acme/app',
      number: 10,
      subscriptionId: 'sub:acme__app:control',
      provider: 'slack',
      channelId: 'C_PROG_1',
      threadId: '1700000010.000100',
    });
    env.db.upsertChannelMessages('sub:acme__app:control', 'slack', 'C_PROG_1', [
      {
        messageId: '1700000010.000100',
        threadId: '',
        channelId: 'C_PROG_1',
        senderId: 'U_HUMAN',
        senderName: 'Alice',
        isBot: false,
        direction: 'inbound',
        text: 'Ship feature #10',
        createdAtMs: 1000,
      },
    ]);

    const posts = [];
    const updates = [];
    const reactions = [];
    const mockFetch = async (url, init) => {
      const u = String(url);
      const body = JSON.parse(String(init?.body || '{}'));
      if (u.endsWith('/chat.postMessage')) {
        posts.push(body);
        return makeSlackResponse({
          ok: true,
          channel: body.channel,
          ts: '1700000010.000900',
          message: { thread_ts: body.thread_ts || '' },
        });
      }
      if (u.endsWith('/chat.update')) {
        updates.push(body);
        return makeSlackResponse({ ok: true, channel: body.channel, ts: body.ts });
      }
      if (u.endsWith('/reactions.add') || u.endsWith('/reactions.remove')) {
        reactions.push({ endpoint: u.split('/').pop(), body });
        return makeSlackResponse({ ok: true });
      }
      throw new Error(`Unexpected URL: ${u}`);
    };
    const mockExec = async () => ({ stdout: 'ok', stderr: '' });

    // Unanchored #11 in stage:work must NEVER post to main channel
    env.db.upsertRepoItem({
      scopeKey,
      repo: 'acme/app',
      number: 11,
      kind: 'issue',
      title: 'Unanchored background task',
      state: 'open',
      stage: 'stage:work',
      labels: ['stage:work'],
      updated_at_iso: '2026-12-18T10:00:00Z',
      updated_at_ms: 1000,
    });

    // Stage 1: stage:plan -> creates 1 progress card inside thread 1700000010.000100
    env.db.upsertRepoItem({
      scopeKey,
      repo: 'acme/app',
      number: 10,
      kind: 'issue',
      title: 'Lightweight Slack progress card',
      state: 'open',
      stage: 'stage:plan',
      labels: ['stage:plan'],
      updated_at_iso: '2026-12-18T10:01:00Z',
      updated_at_ms: 2000,
    });

    await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 10_000,
      execFn: mockExec,
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });

    assert.equal(posts.length, 1);
    assert.equal(updates.length, 0);
    assert.equal(posts[0].thread_ts, '1700000010.000100');
    assert.equal(posts[0].reply_broadcast, undefined);
    assert.equal(posts[0].blocks.length, 1);
    assert.equal(posts[0].blocks[0].type, 'plan');
    assert.equal(posts[0].blocks.some((b) => b.type === 'task_card'), false);
    assert.equal(posts[0].blocks[0].tasks[0].task_id, 'plan');
    assert.equal(posts[0].blocks[0].tasks[0].status, 'in_progress');
    assert.match(posts[0].blocks[0].tasks[0].title, /方案规划 \(stage:plan\)/);
    const anchorAfterPlan = env.db.getTaskChannelThread({ scopeKey, repo: 'acme/app', number: 10 });
    assert.equal(anchorAfterPlan.progress_message_id, '1700000010.000900');
    assert.ok(anchorAfterPlan.progress_state_hash);

    // Identical state on next tick -> zero chat.update or chat.postMessage calls
    await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 11_000,
      execFn: mockExec,
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });
    assert.equal(posts.length, 1);
    assert.equal(updates.length, 0);

    // Stage 2: stage:work -> chat.update on same ts
    env.db.upsertRepoItem({
      ...env.db.getRepoItem(scopeKey, 10),
      stage: 'stage:work',
      labels: ['stage:work'],
      updated_at_ms: 3000,
    });
    await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 12_000,
      execFn: mockExec,
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });
    assert.equal(posts.length, 1);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].ts, '1700000010.000900');
    assert.equal(updates[0].blocks[0].tasks.find((t) => t.task_id === 'work').status, 'in_progress');

    // Stage 3: stage:judge -> chat.update on same ts
    env.db.upsertRepoItem({
      ...env.db.getRepoItem(scopeKey, 10),
      stage: 'stage:judge',
      labels: ['stage:judge'],
      updated_at_ms: 4000,
    });
    await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 13_000,
      execFn: mockExec,
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });
    assert.equal(posts.length, 1);
    assert.equal(updates.length, 2);
    assert.equal(updates[1].ts, '1700000010.000900');
    assert.equal(updates[1].blocks[0].tasks.find((t) => t.task_id === 'judge').status, 'in_progress');

    // Stage 4: stage:done -> chat.update on same ts + white_check_mark reaction
    env.db.upsertRepoItem({
      ...env.db.getRepoItem(scopeKey, 10),
      state: 'closed',
      stage: 'stage:done',
      labels: ['stage:done'],
      updated_at_ms: 5000,
    });
    await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 14_000,
      execFn: mockExec,
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });
    assert.equal(posts.length, 1);
    assert.equal(updates.length, 3);
    assert.equal(updates[2].ts, '1700000010.000900');
    assert.ok(updates[2].blocks[0].tasks.every((t) => t.status === 'complete'));
    assert.ok(
      reactions.some((r) => r.endpoint === 'reactions.add' && r.body.name === 'white_check_mark')
    );
  } finally {
    env.cleanup();
  }
});

test('Progress card boundaries: invalid_blocks falls back to unified context block with sanitized fallbackReason, message_not_found clears stale ts and rebuilds cleanly, and blocked adds warning emoji non-fatally', async () => {
  const env = makeTempEnv('gtd-card-edge-');
  try {
    const { cfg } = makeSetup(env, { notifyOnEscalation: false });

    const scopeKey = 'github.com|default|acme/app';
    env.db.upsertTaskChannelThread({
      scopeKey,
      repo: 'acme/app',
      number: 20,
      subscriptionId: 'sub:acme__app:control',
      provider: 'slack',
      channelId: 'C_PROG_1',
      threadId: '1700000020.000100',
    });
    env.db.upsertRepoItem({
      scopeKey,
      repo: 'acme/app',
      number: 20,
      kind: 'issue',
      title: 'Handle fallback and deleted progress card',
      state: 'open',
      stage: 'stage:plan',
      labels: ['stage:plan'],
      updated_at_ms: 1000,
    });

    // 1. invalid_blocks on plan automatically falls back to unified grey context block with fallbackReason
    let rejectPlanBlocks = true;
    let simulateDeleted = false;
    let failReactions = true;
    let postSeq = 0;
    const seenPosts = [];
    const seenUpdates = [];

    const mockFetch = async (url, init) => {
      const u = String(url);
      const body = JSON.parse(String(init?.body || '{}'));
      if (u.endsWith('/chat.postMessage')) {
        seenPosts.push(body);
        if (rejectPlanBlocks && body.blocks?.[0]?.type === 'plan') {
          return makeSlackResponse({
            ok: false,
            error: 'invalid_blocks',
            response_metadata: {
              messages: ['[ERROR] Workspace does not support plan blocks [json-pointer:/blocks/0]'],
            },
          });
        }
        postSeq += 1;
        return makeSlackResponse({
          ok: true,
          channel: body.channel,
          ts: `1700000020.00050${postSeq}`,
          message: { thread_ts: body.thread_ts || '' },
        });
      }
      if (u.endsWith('/chat.update')) {
        seenUpdates.push(body);
        if (simulateDeleted) {
          return makeSlackResponse({ ok: false, error: 'message_not_found' });
        }
        if (rejectPlanBlocks && body.blocks?.[0]?.type === 'plan') {
          return makeSlackResponse({ ok: false, error: 'invalid_blocks' });
        }
        return makeSlackResponse({ ok: true, channel: body.channel, ts: body.ts });
      }
      if (u.endsWith('/reactions.add') || u.endsWith('/reactions.remove')) {
        if (failReactions) {
          return makeSlackResponse({ ok: false, error: 'missing_scope', needed: 'reactions:write' });
        }
        return makeSlackResponse({ ok: true });
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    const res1 = await syncControlProgressCardsForRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 10_000,
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });
    assert.equal(res1.length, 1);
    assert.equal(res1[0].status, 'created');
    assert.equal(res1[0].usedFallbackBlocks, true);
    assert.match(res1[0].fallbackReason, /invalid_blocks/);
    assert.match(res1[0].fallbackReason, /json-pointer:\/blocks\/0/);
    assert.equal(seenPosts.length, 2); // 1 rejected plan + 1 fallback context block
    assert.equal(seenPosts[1].blocks.length, 1);
    assert.equal(seenPosts[1].blocks[0].type, 'context');
    assert.equal(seenPosts[1].blocks.some((b) => b.type === 'section'), false);
    assert.equal(
      env.db.getTaskChannelThread({ scopeKey, repo: 'acme/app', number: 20 }).progress_message_id,
      '1700000020.000501'
    );

    // 2. message_not_found on chat.update clears stale progress_message_id without infinite loop
    simulateDeleted = true;
    env.db.upsertRepoItem({
      ...env.db.getRepoItem(scopeKey, 20),
      stage: 'stage:work',
      labels: ['stage:work'],
      updated_at_ms: 2000,
    });
    const resDeleted = await syncControlProgressCardsForRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 11_000,
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });
    assert.equal(resDeleted.length, 1);
    assert.equal(resDeleted[0].status, 'cleared_missing_message');
    assert.equal(seenUpdates.length, 1);
    const clearedAnchor = env.db.getTaskChannelThread({ scopeKey, repo: 'acme/app', number: 20 });
    assert.equal(clearedAnchor.progress_message_id, '');
    assert.equal(clearedAnchor.progress_state_hash, '');

    // 3. Next tick/change safely rebuilds 1 card and handles blocked warning reaction non-fatally
    simulateDeleted = false;
    rejectPlanBlocks = false;
    env.db.upsertRepoItem({
      ...env.db.getRepoItem(scopeKey, 20),
      stage: 'stage:blocked',
      labels: ['stage:blocked'],
      updated_at_ms: 3000,
    });
    const resRebuilt = await syncControlProgressCardsForRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 12_000,
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });
    assert.equal(resRebuilt.length, 1);
    assert.equal(resRebuilt[0].status, 'created');
    assert.equal(resRebuilt[0].usedFallbackBlocks, false);
    assert.equal(resRebuilt[0].fallbackReason, '');
    assert.equal(
      env.db.getTaskChannelThread({ scopeKey, repo: 'acme/app', number: 20 }).progress_message_id,
      '1700000020.000502'
    );
  } finally {
    env.cleanup();
  }
});

test('slackApiCall & buildTaskProgressCardPayload: preserves redacted response_metadata.messages, avoids plan+task_card collision, and prevents non-block errors from falling back', async () => {
  await assert.rejects(
    () =>
      slackApiCall(
        'chat.postMessage',
        'xoxb-mock-token',
        { channel: 'C_1', text: 'hi', blocks: [] },
        {
          httpMethod: 'POST',
          retries: 0,
          fetchFn: async () =>
            makeSlackResponse({
              ok: false,
              error: 'invalid_blocks',
              errors: ['[ERROR] invalid field with user@example.com'],
              response_metadata: {
                messages: [
                  '[ERROR] Plan block and task blocks are mutually exclusive token=secret123',
                  '[ERROR] leak xoxb-mock-secret-value-123456 [json-pointer:/blocks/0]',
                ],
              },
            }),
        }
      ),
    (err) => {
      assert.equal(err.slackError, 'invalid_blocks');
      assert.ok(Array.isArray(err.slackMessages));
      assert.equal(err.slackMessages.length, 3);
      assert.deepEqual(err.responseMetadata, { messages: err.slackMessages });
      assert.match(err.message, /Plan block and task blocks are mutually exclusive/);
      assert.match(err.message, /json-pointer:\/blocks\/0/);
      assert.equal(err.message.includes('xoxb-mock-secret-value-123456'), false);
      assert.equal(err.message.includes('secret123'), false);
      assert.equal(err.message.includes('user@example.com'), false);
      assert.ok(err.message.includes('[REDACTED_TOKEN]'));
      assert.ok(err.message.includes('[REDACTED_EMAIL]'));
      return true;
    }
  );

  // Payload compliance: plan only, active task holds rich_text details, fallback is pure context
  const card = buildTaskProgressCardPayload(
    { repo: 'acme/app', number: 97, kind: 'issue', title: 'Fix native plan card', stage: 'stage:work', state: 'open' },
    { stage: 'stage:work', activeLeases: { default: { unit: 'Worker-B' } } },
    [{ body: 'Verified plan block details payload' }]
  );
  assert.equal(card.primaryBlocks.length, 1);
  assert.equal(card.primaryBlocks[0].type, 'plan');
  assert.equal(card.primaryBlocks.some((b) => b.type === 'task_card'), false);
  const workTask = card.primaryBlocks[0].tasks.find((t) => t.task_id === 'work');
  assert.equal(workTask.status, 'in_progress');
  assert.match(workTask.title, /研发实现 \(stage:work\) - Worker-B/);
  assert.deepEqual(workTask.details, {
    type: 'rich_text',
    elements: [
      {
        type: 'rich_text_section',
        elements: [{ type: 'text', text: 'Verified plan block details payload' }],
      },
    ],
  });
  assert.equal(card.primaryBlocks[0].tasks.find((t) => t.task_id === 'plan').details, undefined);
  assert.equal(card.fallbackBlocks.length, 1);
  assert.equal(card.fallbackBlocks[0].type, 'context');
  assert.equal(card.fallbackBlocks[0].elements[0].type, 'mrkdwn');

  // Non-block error (e.g. not_in_channel even if message mentions "block") must NOT fall back
  const env = makeTempEnv('gtd-non-block-err-');
  try {
    const { cfg } = makeSetup(env, { notifyOnEscalation: false });
    env.db.upsertTaskChannelThread({
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number: 30,
      subscriptionId: 'sub:acme__app:control',
      provider: 'slack',
      channelId: 'C_PROG_1',
      threadId: '1700000030.000100',
    });
    env.db.upsertRepoItem({
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number: 30,
      kind: 'issue',
      title: 'Non-block error check',
      state: 'open',
      stage: 'stage:work',
      labels: ['stage:work'],
      updated_at_ms: 1000,
    });
    let postCount = 0;
    const res = await syncControlProgressCardsForRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 10_000,
      secretsPath: env.secretsPath,
      fetchFn: async () => {
        postCount += 1;
        return makeSlackResponse({
          ok: false,
          error: 'not_in_channel',
          response_metadata: { messages: ['Bot is not in channel blocklist check'] },
        });
      },
    });
    assert.equal(postCount, 1);
    assert.equal(res.length, 1);
    assert.equal(res[0].status, 'failed');
    assert.equal(res[0].slackError, 'not_in_channel');
    assert.ok(res[0].slackMessages[0].includes('Bot is not in channel'));
  } finally {
    env.cleanup();
  }
});
