import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ChannelSocketManager,
  SLACK_APP_FACTORY_ERROR_KV,
  SLACK_APP_FACTORY_LOCK_KEY,
  SLACK_APP_FACTORY_SECRET_KEY,
  SLACK_BOT_SCOPES,
  SLACK_PENDING_BY_NAME_PREFIX,
  createChannelDispatchCoordinator,
  createSlackBotApp,
  createSlackOAuthSessionManager,
  deleteChannelSecret,
  discoverSlackBotAppId,
  discoverSlackBotAppIdResult,
  drainChannelInbox,
  ensureFreshSlackConfigToken,
  fetchSlackAvatarDataUrl,
  findDuplicateSlackAccount,
  getAvatarCacheDir,
  getChannelSecret,
  loadChannelSecrets,
  pollControlChannels,
  readControlChannelAttachment,
  readControlChannelHistory,
  saveSlackAppFactory,
  sendControlChannelMessage,
  setChannelSecret,
  slackAdapter,
  slackApiCall,
} from '../src/shared/channels/index.mjs';
import {
  createDefaultConfig,
  findMatchingChannelAccount,
  removeChannelAccount,
  upsertChannelAccount,
} from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const SAMPLE_PNG_BUFFER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

function makeTempEnv(prefix = 'gtd-m2-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const cacheDir = path.join(dir, 'channel-attachments');
  const db = new DispatchDb(dbPath);
  return {
    dir,
    dbPath,
    secretsPath,
    cacheDir,
    db,
    cleanup: () => {
      try {
        db.close();
      } catch {
        // ignore close errors
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeSlackResponse(body, { status = 200, headers = {} } = {}) {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => h.get(String(name || '').toLowerCase()) ?? null,
    },
    json: async () => body,
  };
}

function makeControlSetup(env, overrides = {}) {
  const accountId = overrides.accountId || 'chacct:slack:m2ctrl';
  const account = {
    id: accountId,
    provider: 'slack',
    label: 'Acme / Control',
    appId: overrides.appId || 'A_M2_1',
    workspaceId: 'T_ACME',
    workspaceName: 'Acme Workspace',
    accountId: overrides.botUserId || 'U_BOT_CTRL',
    botId: overrides.botId || 'B_BOT_CTRL',
    accountName: overrides.accountName || 'Control',
    scopes: overrides.scopes || [...SLACK_BOT_SCOPES],
    tokenMask: 'xoxb-***mock',
    transportMode: overrides.transportMode || 'polling',
    hasAppToken: Boolean(overrides.appToken),
    appTokenMask: overrides.appToken ? 'xapp-***mock' : '',
    createdAt: Date.now(),
    updatedAt: overrides.accountUpdatedAt || Date.now(),
  };

  setChannelSecret(
    accountId,
    {
      botToken: overrides.botToken || 'xoxb-mock-m2-token',
      appId: account.appId,
      ...(overrides.appToken ? { appToken: overrides.appToken } : {}),
    },
    env.secretsPath
  );

  const sub = {
    id: overrides.subId || 'sub:acme__app:control',
    repo: overrides.repo || 'acme/app',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    routeMode: 'per-role',
    conversationId:
      overrides.conversationId !== undefined ? overrides.conversationId : 'conv-ctrl-m2',
    maxConcurrent: 1,
    cooldownSec: 0,
    rules: {
      itemKinds: ['issue', 'pr'],
      allLabels: [],
      anyLabels: [],
      excludeLabels: [],
      allowSelfWakeMarkers: false,
      respectLeases: false,
    },
    humanChannel: {
      enabled: true,
      provider: 'slack',
      accountId,
      channelId: overrides.channelId || 'C_M2_1',
      channelName: 'ctrl-app',
      triggerMode: overrides.triggerMode || 'mention',
      triggerKeywords: [],
      notifyOnEscalation: true,
      ackReaction: false,
      maxAutomatedHops: 3,
    },
  };

  let cfg = createDefaultConfig();
  cfg.dispatchEnabled = overrides.dispatchEnabled !== false;
  cfg.repos.push({ repo: sub.repo, alias: 'app', enabled: true, localPath: env.dir });
  cfg = upsertChannelAccount(cfg, account).config;
  cfg.subscriptions.push(sub);
  return { cfg, sub, account };
}

test('P0-4 & P2-2: createSlackOAuthSessionManager scopes servers per session, returns 409 at stale gen, and tags subscriptionId', async () => {
  let releaseSession1OnAuthorized;
  const session1EnteredOnAuthorized = new Promise((resolve) => {
    releaseSession1OnAuthorized = resolve;
  });
  let continueSession1OnAuthorized;
  const session1Gate = new Promise((resolve) => {
    continueSession1OnAuthorized = resolve;
  });

  let authCall = 0;
  const mgr = createSlackOAuthSessionManager({
    onAuthorized: async (auth) => {
      authCall += 1;
      if (authCall === 1) {
        releaseSession1OnAuthorized();
        await session1Gate;
      }
      return {
        accountRecordId: `acct-${authCall}`,
        accountName: auth.botName,
        workspaceName: auth.teamName,
        appId: auth.appId,
      };
    },
  });

  try {
    const s1 = await mgr.start({
      clientId: 'C_1',
      clientSecret: 'S_1',
      appId: 'A_1',
      botName: 'Control1',
      subscriptionId: 'sub:acme__app:control',
      redirectUri: 'https://example.github.io/callback',
      fetchFn: async () =>
        makeSlackResponse({
          ok: true,
          access_token: 'xoxb-mock-s1',
          bot_user_id: 'U_BOT_1',
          app_id: 'A_1',
          team: { id: 'T_1', name: 'Team 1' },
        }),
    });
    assert.equal(s1.subscriptionId, 'sub:acme__app:control');

    const state1 = new URL(s1.authorizeUrl).searchParams.get('state');
    const cb1Promise = fetch(`${s1.localCallbackUrl}?code=code1&state=${encodeURIComponent(state1)}`);
    await session1EnteredOnAuthorized;

    // Start Session #2 while Session #1 is blocked in onAuthorized
    const s2 = await mgr.start({
      clientId: 'C_2',
      clientSecret: 'S_2',
      appId: 'A_2',
      botName: 'Control2',
      subscriptionId: 'sub:acme__other:control',
      redirectUri: 'https://example.github.io/callback',
      fetchFn: async () =>
        makeSlackResponse({
          ok: true,
          access_token: 'xoxb-mock-s2',
          bot_user_id: 'U_BOT_2',
          app_id: 'A_2',
          team: { id: 'T_2', name: 'Team 2' },
        }),
    });
    assert.equal(s2.subscriptionId, 'sub:acme__other:control');
    assert.equal(s2.status, 'waiting');

    // Unblock Session #1 -> must return HTTP 409 HTML and NOT close Session #2 servers
    continueSession1OnAuthorized();
    const cb1Res = await cb1Promise;
    assert.equal(cb1Res.status, 409);
    const cb1Html = await cb1Res.text();
    assert.match(cb1Html, /授权流程已取消/);

    // Wait past Session #1's 150ms fallbackClose timer to prove Session #2 remains alive
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(mgr.getStatus().status, 'waiting');

    const state2 = new URL(s2.authorizeUrl).searchParams.get('state');
    const cb2Res = await fetch(`${s2.localCallbackUrl}?code=code2&state=${encodeURIComponent(state2)}`);
    assert.equal(cb2Res.status, 200);
    assert.equal(mgr.getStatus().status, 'succeeded');
    assert.equal(mgr.getStatus().accountRecordId, 'acct-2');
    assert.equal(mgr.getStatus().subscriptionId, 'sub:acme__other:control');
  } finally {
    mgr.close();
  }
});

test('P0-5: lock-busy handling in saveSlackAppFactory/ensureFreshSlackConfigToken, error-KV race guard, and secret-store fail-closed + locking', async () => {
  const env = makeTempEnv('gtd-m2-p05-');
  try {
    // 1. secret-store throws on corrupt existing file instead of returning {}
    fs.writeFileSync(env.secretsPath, '{corrupt json', 'utf8');
    assert.throws(() => loadChannelSecrets(env.secretsPath));
    assert.throws(() => setChannelSecret('acct-x', { botToken: 'xoxb-mock-1' }, env.secretsPath));
    fs.rmSync(env.secretsPath, { force: true });

    // Non-object JSON also throws
    fs.writeFileSync(env.secretsPath, '[]', 'utf8');
    assert.throws(() => loadChannelSecrets(env.secretsPath));
    fs.rmSync(env.secretsPath, { force: true });

    // Rapid sequential/interleaved secret writes do not collide on tmpPath or lose keys
    for (let i = 0; i < 10; i++) {
      setChannelSecret(`acct-${i}`, { botToken: `xoxb-mock-${i}` }, env.secretsPath);
    }
    assert.equal(deleteChannelSecret('acct-3', env.secretsPath), true);
    const allSecrets = loadChannelSecrets(env.secretsPath);
    assert.equal(Object.keys(allSecrets).length, 9);
    assert.equal(allSecrets['acct-3'], undefined);

    // 2. saveSlackAppFactory works cleanly with db === null
    const nullDbSaved = await saveSlackAppFactory({
      db: null,
      configRefreshToken: 'xoxe-1-mock-null-db',
      secretsPath: env.secretsPath,
      fetchFn: async () =>
        makeSlackResponse({
          ok: true,
          team_id: 'T_LOCK',
          token: 'xoxe-1-mock-cfg-1',
          refresh_token: 'xoxe-1-mock-ref-1',
          exp: Math.floor((Date.now() + 60_000) / 1000),
        }),
    });
    assert.equal(nullDbSaved.summary.configured, true);

    // 3. When lock is held, both ensureFreshSlackConfigToken (force: true) and saveSlackAppFactory throw LOCK_BUSY
    assert.equal(env.db.tryAcquireLock(SLACK_APP_FACTORY_LOCK_KEY + ':T_LOCK', 'external-holder', 20_000), true);
    await assert.rejects(
      () =>
        ensureFreshSlackConfigToken({
          db: env.db,
          force: true,
          lockTimeoutMs: 120,
          sleepFn: async () => {},
          secretsPath: env.secretsPath,
          fetchFn: async () => {
            throw new Error('Must NOT rotate while lock is held');
          },
        }),
      (err) => err.code === 'LOCK_BUSY'
    );
    await assert.rejects(
      () =>
        saveSlackAppFactory({
          db: env.db,
          teamId: 'T_LOCK',
          configRefreshToken: 'xoxe-1-mock-blocked',
          lockTimeoutMs: 120,
          sleepFn: async () => {},
          secretsPath: env.secretsPath,
          fetchFn: async () => {
            throw new Error('Must NOT rotate while lock is held');
          },
        }),
      (err) => err.code === 'LOCK_BUSY'
    );
    env.db.releaseLock(SLACK_APP_FACTORY_LOCK_KEY + ':T_LOCK', 'external-holder');

    // 4. Error KV race guard: if configRefreshToken changed while old rotation failed, do NOT write stale error KV
    await assert.rejects(
      () =>
        ensureFreshSlackConfigToken({
          db: env.db,
          force: true,
          secretsPath: env.secretsPath,
          fetchFn: async () => {
            // Simulate concurrent saveSlackAppFactory replacing the refresh token while this request is in flight
            setChannelSecret(
              SLACK_APP_FACTORY_SECRET_KEY + ':T_LOCK',
              {
                teamId: 'T_LOCK',
                configToken: 'xoxe-1-mock-cfg-fresh',
                configRefreshToken: 'xoxe-1-mock-ref-fresh',
                expiresAt: Date.now() + 3600_000,
              },
              env.secretsPath
            );
            return makeSlackResponse({ ok: false, error: 'invalid_refresh_token' });
          },
        }),
      (err) => err.slackError === 'invalid_refresh_token'
    );
    assert.equal(env.db.getKv(SLACK_APP_FACTORY_ERROR_KV + ':T_LOCK', null), null);
  } finally {
    env.cleanup();
  }
});

test('P0-6 & P0-8 & P2-12: coordinator tracks eventKeys, releaseAll calls releaseClaimedDispatches, onBusyReleased fires, and drainChannelInbox guards released writes', async () => {
  const env = makeTempEnv('gtd-m2-coord-');
  try {
    const { cfg, sub } = makeControlSetup(env, {
      conversationId: 'conv-coord-1',
    });

    // 1. onBusyReleased hook and deferredCount
    const releasedBusyKeys = [];
    const coord = createChannelDispatchCoordinator({
      onBusyReleased: (busyKey) => releasedBusyKeys.push(busyKey),
    });

    env.db.enqueueChannelInbox(
      {
        eventKey: 'ch:slack:sub:acme__app:control:C_M2_1:100.1',
        subscriptionId: sub.id,
        provider: 'slack',
        channelId: 'C_M2_1',
        threadId: 'T_1',
        messageId: '100.1',
        senderName: 'Alice',
        textPreview: '@Control msg 1',
        matchedReason: 'mention',
        prompt: 'prompt 1',
        status: 'pending',
      },
      1_000
    );
    env.db.enqueueChannelInbox(
      {
        eventKey: 'ch:slack:sub:acme__app:control:C_M2_1:100.2',
        subscriptionId: sub.id,
        provider: 'slack',
        channelId: 'C_M2_1',
        threadId: 'T_2',
        messageId: '100.2',
        senderName: 'Alice',
        textPreview: '@Control msg 2',
        matchedReason: 'mention',
        prompt: 'prompt 2',
        status: 'pending',
      },
      1_010
    );

    let releaseSlowExec;
    const slowExecPromise = new Promise((resolve) => {
      releaseSlowExec = resolve;
    });
    const drainRes = await drainChannelInbox(env.db, cfg, {
      awaitCompletion: false,
      coordinator: coord,
      secretsPath: env.secretsPath,
      fetchFn: async () => ({ ok: true, status: 200, headers: new Map(), json: async () => ({ ok: true }) }),
      execFn: async () => {
        await slowExecPromise;
        return { stdout: 'ok', stderr: '' };
      },
    });
    assert.equal(drainRes.launchedCount, 1);
    assert.equal(drainRes.deferredCount, 1);

    releaseSlowExec();
    await coord.waitForIdle();
    assert.deepEqual(releasedBusyKeys, ['conv-coord-1']);

    // Drain the deferred item 100.2 cleanly before step 2
    await drainChannelInbox(env.db, cfg, {
      awaitCompletion: true,
      coordinator: coord,
      secretsPath: env.secretsPath,
      fetchFn: async () => ({ ok: true, status: 200, headers: new Map(), json: async () => ({ ok: true }) }),
      execFn: async () => ({ stdout: 'ok', stderr: '' }),
    });
    assert.equal(
      env.db.getChannelInboxByEventKey('ch:slack:sub:acme__app:control:C_M2_1:100.2').status,
      'sent'
    );

    // 2. releaseAll calls targetDb.releaseClaimedDispatches and entry.released blocks post-exec DB writes
    const releasedCalls = [];
    const mockDbWrapper = new Proxy(env.db, {
      get(target, prop) {
        if (prop === 'releaseClaimedDispatches') {
          return (keys, nowMs) => {
            releasedCalls.push({ keys, nowMs });
            return keys.length;
          };
        }
        const val = Reflect.get(target, prop);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });

    env.db.enqueueChannelInbox(
      {
        eventKey: 'ch:slack:sub:acme__app:control:C_M2_1:200.1',
        subscriptionId: sub.id,
        provider: 'slack',
        channelId: 'C_M2_1',
        threadId: 'T_3',
        messageId: '200.1',
        senderName: 'Bob',
        textPreview: '@Control release test',
        matchedReason: 'mention',
        prompt: 'prompt 3',
        status: 'pending',
      },
      2_000
    );

    let releaseShutdownExec;
    const shutdownExecGate = new Promise((resolve) => {
      releaseShutdownExec = resolve;
    });
    const coord2 = createChannelDispatchCoordinator();
    await drainChannelInbox(mockDbWrapper, cfg, {
      awaitCompletion: false,
      coordinator: coord2,
      secretsPath: env.secretsPath,
      fetchFn: async () => ({ ok: true, status: 200, headers: new Map(), json: async () => ({ ok: true }) }),
      execFn: async () => {
        await shutdownExecGate;
        return { stdout: 'finished late', stderr: '' };
      },
    });

    coord2.releaseAll(mockDbWrapper, 3_000);
    assert.equal(releasedCalls.length, 1);
    assert.deepEqual(releasedCalls[0].keys, ['ch:slack:sub:acme__app:control:C_M2_1:200.1']);

    releaseShutdownExec();
    await coord2.waitForIdle();
    // Because entry.released was true, late completion MUST NOT overwrite 'pending' to 'sent'
    assert.equal(
      env.db.getChannelInboxByEventKey('ch:slack:sub:acme__app:control:C_M2_1:200.1').status,
      'pending'
    );

    // 3. scheduleRetry: false keeps next_retry_at === 0 on failure in dispatch_log
    env.db.enqueueChannelInbox(
      {
        eventKey: 'ch:slack:sub:acme__app:control:C_M2_1:300.1',
        subscriptionId: sub.id,
        provider: 'slack',
        channelId: 'C_M2_1',
        threadId: 'T_4',
        messageId: '300.1',
        senderName: 'Eve',
        textPreview: '@Control fail test',
        matchedReason: 'mention',
        prompt: 'prompt 4',
        status: 'pending',
      },
      4_000
    );
    await drainChannelInbox(env.db, cfg, {
      awaitCompletion: true,
      secretsPath: env.secretsPath,
      fetchFn: async () => ({ ok: true, status: 200, headers: new Map(), json: async () => ({ ok: true }) }),
      execFn: async () => {
        throw new Error('simulated transport failure');
      },
    });
    const logRow = env.db.getDispatchByEventKey('ch:slack:sub:acme__app:control:C_M2_1:300.1');
    assert.ok(logRow);
    assert.equal(logRow.status, 'failed');
    assert.equal(Number(logRow.next_retry_at || 0), 0);
  } finally {
    env.cleanup();
  }
});

test('P1-1: ensureFreshSlackConfigToken sets token_expired and discoverSlackBotAppIdResult returns structured error metadata', async () => {
  const env = makeTempEnv('gtd-m2-p11-');
  try {
    setChannelSecret(
      SLACK_APP_FACTORY_SECRET_KEY,
      {
        configToken: 'xoxe-1-mock-expired-no-ref',
        expiresAt: Date.now() - 10_000,
      },
      env.secretsPath
    );

    await assert.rejects(
      () => ensureFreshSlackConfigToken({ db: env.db, force: true, secretsPath: env.secretsPath }),
      (err) => err.slackError === 'token_expired'
    );

    const failRes = await discoverSlackBotAppIdResult({
      botToken: 'xoxb-mock-bot',
      botId: 'B_1',
      fetchFn: async () =>
        makeSlackResponse({ ok: false, error: 'missing_scope', needed: 'users:read' }),
    });
    assert.equal(failRes.appId, '');
    assert.equal(failRes.errorCode, 'missing_scope');
    assert.equal(failRes.needed, 'users:read');
    assert.match(failRes.errorMessage, /missing_scope/);

    // Parity 2 contract: discoverSlackBotAppId continues returning string
    const strRes = await discoverSlackBotAppId({
      botToken: 'xoxb-mock-bot',
      botId: 'B_1',
      fetchFn: async () =>
        makeSlackResponse({ ok: false, error: 'missing_scope', needed: 'users:read' }),
    });
    assert.equal(strRes, '');
  } finally {
    env.cleanup();
  }
});

test('P1-2 & P1-21d: ensurePrivateChannel partial inviteErrors + scope fallback, and listConversations per-type fallback', async () => {
  const creds = { botToken: 'xoxb-mock-priv' };

  // ensurePrivateChannel: missing channels:read falls back to private_channel and returns inviteErrors on partial invite failure
  const listTypesSeen = [];
  const res = await slackAdapter.ensurePrivateChannel(creds, {
    repo: 'acme/app',
    inviteUserIds: ['U_OK', 'U_BAD'],
    fetchFn: async (url, init) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith('/conversations.list')) {
        const t = u.searchParams.get('types');
        listTypesSeen.push(t);
        if (t === 'public_channel,private_channel') {
          return makeSlackResponse({ ok: false, error: 'missing_scope', needed: 'channels:read' });
        }
        return makeSlackResponse({ ok: true, channels: [] });
      }
      if (u.pathname.endsWith('/conversations.create')) {
        return makeSlackResponse({
          ok: true,
          channel: { id: 'G_NEW_PARTIAL', name: 'ctrl-app', is_private: true },
        });
      }
      if (u.pathname.endsWith('/conversations.invite')) {
        const body = JSON.parse(String(init?.body || '{}'));
        if (body.users === 'U_BAD') {
          return makeSlackResponse({ ok: false, error: 'user_not_found' });
        }
        return makeSlackResponse({ ok: true, channel: { id: 'G_NEW_PARTIAL' } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  assert.deepEqual(listTypesSeen, ['public_channel,private_channel', 'private_channel', 'public_channel']);
  assert.equal(res.ok, true);
  assert.equal(res.created, true);
  assert.equal(res.channelId, 'G_NEW_PARTIAL');
  assert.deepEqual(res.invitedUserIds, ['U_OK']);
  assert.equal(res.inviteErrors.length, 1);
  assert.equal(res.inviteErrors[0].userId, 'U_BAD');
  assert.equal(res.inviteErrors[0].slackError, 'user_not_found');

  // Clean invite omits inviteErrors key completely (R1.3 strict deepEqual parity)
  const cleanRes = await slackAdapter.ensurePrivateChannel(creds, {
    repo: 'acme/clean',
    inviteUserIds: ['U_OK'],
    fetchFn: async (url) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith('/conversations.list')) {
        return makeSlackResponse({ ok: true, channels: [] });
      }
      if (u.pathname.endsWith('/conversations.create')) {
        return makeSlackResponse({
          ok: true,
          channel: { id: 'G_CLEAN', name: 'ctrl-clean', is_private: true },
        });
      }
      return makeSlackResponse({ ok: true, channel: { id: 'G_CLEAN' } });
    },
  });
  assert.equal(Object.hasOwn(cleanRes, 'inviteErrors'), false);

  // Item #44: name_taken when findChannelByName returns null returns structured suggestion instead of throwing
  const nameTakenRes = await slackAdapter.ensurePrivateChannel(creds, {
    repo: 'acme/app',
    fetchFn: async (url) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith('/conversations.list')) {
        return makeSlackResponse({
          ok: true,
          channels: [{ id: 'C_USED_2', name: 'ctrl-app-2', is_private: false, is_member: true }],
        });
      }
      if (u.pathname.endsWith('/conversations.create')) {
        return makeSlackResponse({ ok: false, error: 'name_taken' });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  assert.equal(nameTakenRes.ok, false);
  assert.equal(nameTakenRes.nameTaken, true);
  assert.equal(nameTakenRes.slackError, 'name_taken');
  assert.equal(nameTakenRes.channelName, 'ctrl-app');
  assert.equal(nameTakenRes.suggestedChannelName, 'ctrl-app-3');
  assert.match(nameTakenRes.error, /ctrl-app-3/);

  // listConversations: Stage 0 and Stage 1 fail missing_scope -> Stage 2 queries individually and merges
  const convTypesSeen = [];
  const list = await slackAdapter.listConversations(creds, {
    fetchFn: async (url) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith('/conversations.list')) {
        const t = u.searchParams.get('types');
        convTypesSeen.push(t);
        if (t.includes(',')) {
          return makeSlackResponse({ ok: false, error: 'missing_scope', needed: 'groups:read' });
        }
        if (t === 'private_channel') {
          return makeSlackResponse({ ok: false, error: 'missing_scope', needed: 'groups:read' });
        }
        if (t === 'public_channel') {
          return makeSlackResponse({
            ok: true,
            channels: [{ id: 'C_PUB_1', name: 'general', is_private: false, is_member: true }],
          });
        }
        if (t === 'im') {
          return makeSlackResponse({
            ok: true,
            channels: [{ id: 'D_DM_1', is_im: true, user: 'U_1', is_user_deleted: false }],
          });
        }
      }
      if (u.pathname.endsWith('/users.info')) {
        return makeSlackResponse({
          ok: true,
          user: { id: 'U_1', profile: { display_name: 'Alice' } },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  assert.deepEqual(convTypesSeen, [
    'public_channel,private_channel,im',
    'public_channel,private_channel',
    'public_channel',
    'private_channel',
    'im',
  ]);
  assert.deepEqual(
    list.map((c) => c.id).sort(),
    ['C_PUB_1', 'D_DM_1']
  );
});

test('P1-21a: fetchMessages thread watermark truncation fix & pollControlChannels bounded downward backfill', async () => {
  const env = makeTempEnv('gtd-m2-backfill-');
  try {
    const { cfg, sub } = makeControlSetup(env);
    env.db.upsertChannelCursor(sub.id, 'slack', 'C_M2_1', {
      cursor: '100.000',
      seededCursor: '100.000',
      nowMs: 1_000,
    });

    // 1. Truncated conversations.replies watermark must be max fetched rTs (202.0), NOT parent.latest_reply (299.0)
    const truncFetch = await slackAdapter.fetchMessages(
      { botToken: 'xoxb-mock-wm' },
      {
        channelId: 'C_M2_1',
        oldestCursor: '100.000',
        maxThreadPages: 1,
        fetchFn: async (url) => {
          const u = new URL(String(url));
          if (u.pathname.endsWith('/conversations.history')) {
            return makeSlackResponse({
              ok: true,
              messages: [
                {
                  ts: '150.000',
                  user: 'U_H',
                  text: 'parent',
                  reply_count: 200,
                  latest_reply: '299.000',
                },
              ],
            });
          }
          if (u.pathname.endsWith('/conversations.replies')) {
            return makeSlackResponse({
              ok: true,
              messages: [
                { ts: '150.000', user: 'U_H', text: 'parent' },
                { ts: '201.000', thread_ts: '150.000', user: 'U_H', text: 'reply 1' },
                { ts: '202.000', thread_ts: '150.000', user: 'U_H', text: 'reply 2' },
              ],
              response_metadata: { next_cursor: 'more_replies' },
            });
          }
          if (u.pathname.endsWith('/users.info')) {
            return makeSlackResponse({ ok: true, user: { id: 'U_H', profile: { display_name: 'Alice' } } });
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
      }
    );
    assert.equal(truncFetch.threadWatermarks['150.000'], '202.000');

    // 2. pollControlChannels downward backfill recovers truncated gap without skipping
    // Simulate messages 101..115 where page size is small/mocked via latestCursor
    const allMsgs = [];
    for (let i = 101; i <= 115; i++) {
      allMsgs.push({ ts: `${i}.000`, user: 'U_H', text: `@Control msg ${i}` });
    }
    const dispatched = [];
    await pollControlChannels(env.db, cfg, {
      nowMs: 5_000,
      secretsPath: env.secretsPath,
      execFn: async (_bin, args) => {
        dispatched.push(args[args.length - 1]);
        return { stdout: 'ok', stderr: '' };
      },
      fetchFn: async (url) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/conversations.history')) {
          const latest = u.searchParams.get('latest') || '';
          const cursor = u.searchParams.get('cursor') || '';
          const filtered = allMsgs
            .filter((m) => !latest || Number(m.ts) < Number(latest))
            .sort((a, b) => Number(b.ts) - Number(a.ts));
          if (!latest) {
            // Initial poll returns top 5 newest with next_cursor across 5 pages of 1 msg -> truncated!
            const idx = cursor ? Number(cursor) : 0;
            const slice = filtered.slice(idx, idx + 1);
            const hasMore = idx + 1 < filtered.length;
            return makeSlackResponse({
              ok: true,
              messages: slice,
              response_metadata: { next_cursor: hasMore ? String(idx + 1) : '' },
            });
          }
          // Backfill round with limit=100 returns all remaining below latest in 1 page
          return makeSlackResponse({
            ok: true,
            messages: filtered,
            response_metadata: { next_cursor: '' },
          });
        }
        if (u.pathname.endsWith('/users.info')) {
          return makeSlackResponse({ ok: true, user: { id: 'U_H', profile: { display_name: 'Alice' } } });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    assert.equal(dispatched.length, 1);
    for (let i = 101; i <= 115; i++) {
      assert.ok(dispatched[0].includes(`msg ${i}`), `Missing msg ${i} in coalesced prompt`);
    }
    assert.equal(env.db.listChannelInboxItems({ subscriptionId: sub.id, statuses: ['sent'] }).length, 15);
    assert.equal(env.db.getChannelCursor(sub.id, 'slack', 'C_M2_1').cursor, '115.000');

    // 3. Naive mock ignoring latestCursor: Tick 1 makes at most bounded progress (maxPages=10 vs 5),
    //    and Tick 2 detects zero downward progress and clears catchupCeiling + advances cursor cleanly (no infinite loop)
    const { cfg: cfg2, sub: sub2 } = makeControlSetup(env, {
      subId: 'sub:acme__app2:control',
      repo: 'acme/app2',
      channelId: 'C_NAIVE',
    });
    env.db.upsertChannelCursor(sub2.id, 'slack', 'C_NAIVE', {
      cursor: '100.000',
      seededCursor: '100.000',
      nowMs: 1_000,
    });
    let naiveCalls = 0;
    const naiveFetch = async (url) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith('/conversations.history')) {
        naiveCalls += 1;
        const cursor = u.searchParams.get('cursor') || '';
        const p = cursor ? Number(cursor) : 0;
        return makeSlackResponse({
          ok: true,
          messages: [{ ts: `${210 - p}.000`, user: 'U_H', text: `m${210 - p}` }],
          response_metadata: { next_cursor: String(p + 1) },
        });
      }
      if (u.pathname.endsWith('/users.info')) {
        return makeSlackResponse({ ok: true, user: { id: 'U_H', profile: { display_name: 'Alice' } } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };
    await pollControlChannels(env.db, cfg2, {
      nowMs: 6_000,
      secretsPath: env.secretsPath,
      execFn: async () => ({ stdout: 'ok', stderr: '' }),
      fetchFn: naiveFetch,
    });
    await pollControlChannels(env.db, cfg2, {
      nowMs: 7_000,
      secretsPath: env.secretsPath,
      execFn: async () => ({ stdout: 'ok', stderr: '' }),
      fetchFn: naiveFetch,
    });
    assert.ok(naiveCalls > 5 && naiveCalls <= 40);
    assert.equal(env.db.getChannelCursor(sub2.id, 'slack', 'C_NAIVE').cursor, '210.000');
    assert.equal(
      env.db.getKv(`channel_catchup:${sub2.id}:slack:C_NAIVE`, null),
      null
    );
  } finally {
    env.cleanup();
  }
});

test('P1-21b & P2-12: sendControlChannelMessage pending anchor resolution and thread_not_found stale anchor recovery', async () => {
  const env = makeTempEnv('gtd-m2-anchor-');
  try {
    const { cfg, sub } = makeControlSetup(env);

    // 1. Pending upload with threadId immediately anchors task_channel_threads
    const sentWithThread = await sendControlChannelMessage(env.db, cfg, {
      subscriptionId: sub.id,
      threadId: 'T_EXIST_1',
      issueNumber: 12,
      repo: 'acme/app',
      files: [{ name: 'log.txt', bytes: Buffer.from('hello') }],
      pollDelaysMs: [0],
      secretsPath: env.secretsPath,
      fetchFn: async (url) => {
        const u = String(url);
        if (u.includes('files.getUploadURLExternal')) {
          return makeSlackResponse({ ok: true, upload_url: 'https://files.slack.com/up/1', file_id: 'F_PEND_1' });
        }
        if (u.includes('files.slack.com/up/1')) {
          return makeSlackResponse({}, { status: 200 });
        }
        if (u.includes('files.completeUploadExternal')) {
          return makeSlackResponse({ ok: true });
        }
        if (u.includes('files.info')) {
          return makeSlackResponse({ ok: false, error: 'missing_scope', needed: 'files:read' });
        }
        throw new Error(`Unexpected URL: ${u}`);
      },
    });
    assert.equal(sentWithThread.pending, true);
    assert.equal(
      env.db.getTaskChannelThread({ scopeKey: 'github.com|default|acme/app', number: 12, subscriptionId: sub.id })?.thread_id,
      'T_EXIST_1'
    );

    // 2. Pending upload WITHOUT threadId stores pending_thread_anchors KV and resolves retroactively in readControlChannelHistory
    const sentNoThread = await sendControlChannelMessage(env.db, cfg, {
      subscriptionId: sub.id,
      issueNumber: 13,
      repo: 'acme/app',
      files: [{ name: 'shot.png', bytes: SAMPLE_PNG_BUFFER }],
      pollDelaysMs: [0],
      secretsPath: env.secretsPath,
      fetchFn: async (url) => {
        const u = String(url);
        if (u.includes('files.getUploadURLExternal')) {
          return makeSlackResponse({ ok: true, upload_url: 'https://files.slack.com/up/2', file_id: 'F_PEND_2' });
        }
        if (u.includes('files.slack.com/up/2')) {
          return makeSlackResponse({}, { status: 200 });
        }
        if (u.includes('files.completeUploadExternal')) {
          return makeSlackResponse({ ok: true });
        }
        if (u.includes('files.info')) {
          return makeSlackResponse({ ok: false, error: 'missing_scope', needed: 'files:read' });
        }
        throw new Error(`Unexpected URL: ${u}`);
      },
    });
    assert.equal(sentNoThread.pending, true);
    assert.equal(env.db.getTaskChannelThread({ scopeKey: 'github.com|default|acme/app', number: 13, subscriptionId: sub.id }), null);
    assert.equal(env.db.getKv('pending_thread_anchors', []).length, 1);

    await readControlChannelHistory(env.db, cfg, {
      subscriptionId: sub.id,
      refresh: true,
      secretsPath: env.secretsPath,
      fetchFn: async (url) => {
        const u = String(url);
        if (u.includes('conversations.history')) {
          return makeSlackResponse({
            ok: true,
            messages: [
              {
                ts: '1700000555.000100',
                bot_id: 'B_BOT_CTRL',
                text: '',
                files: [{ id: 'F_PEND_2', name: 'shot.png', mimetype: 'image/png', size: 68 }],
              },
            ],
          });
        }
        throw new Error(`Unexpected URL: ${u}`);
      },
    });
    assert.equal(
      env.db.getTaskChannelThread({ scopeKey: 'github.com|default|acme/app', number: 13, subscriptionId: sub.id })?.thread_id,
      '1700000555.000100'
    );
    assert.equal(env.db.getKv('pending_thread_anchors', null), null);

    // 3. Stale anchor returning thread_not_found is cleared and retried top-level
    const postedBodies = [];
    const recovered = await sendControlChannelMessage(env.db, cfg, {
      subscriptionId: sub.id,
      issueNumber: 13,
      repo: 'acme/app',
      text: 'Update after deleted root',
      secretsPath: env.secretsPath,
      fetchFn: async (url, init) => {
        if (String(url).includes('chat.postMessage')) {
          const body = JSON.parse(String(init?.body || '{}'));
          postedBodies.push(body);
          if (body.thread_ts === '1700000555.000100') {
            return makeSlackResponse({ ok: false, error: 'thread_not_found' });
          }
          return makeSlackResponse({ ok: true, channel: 'C_M2_1', ts: '1700000666.000100' });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    assert.equal(postedBodies.length, 2);
    assert.equal(postedBodies[0].thread_ts, '1700000555.000100');
    assert.equal(postedBodies[1].thread_ts, undefined);
    assert.equal(recovered.messageId, '1700000666.000100');
    assert.equal(
      env.db.getTaskChannelThread({ scopeKey: 'github.com|default|acme/app', number: 13, subscriptionId: sub.id })?.thread_id,
      '1700000666.000100'
    );
  } finally {
    env.cleanup();
  }
});

test('P1-21c & P2-13: downloadAttachment probes 403/HTML for missing_scope/invalid_auth, retries 429, and readControlChannelAttachment uses unknown cache symmetrically', async () => {
  const env = makeTempEnv('gtd-m2-dl-');
  try {
    // 1. 403 + auth.test missing files:read -> slackError: missing_scope, needed: files:read
    await assert.rejects(
      () =>
        slackAdapter.downloadAttachment(
          { botToken: 'xoxb-mock-dl' },
          {
            id: 'F_403',
            name: 'pic.png',
            mimeType: 'image/png',
            size: 100,
            downloadUrl: 'https://files.slack.com/files-pri/T1-F_403/pic.png',
          },
          {
            fetchFn: async (url) => {
              const u = String(url);
              if (u.includes('files.slack.com')) {
                return makeSlackResponse({}, { status: 403 });
              }
              if (u.includes('files.info')) {
                return makeSlackResponse({ ok: false, error: 'missing_scope', needed: 'files:read' });
              }
              throw new Error(`Unexpected URL: ${u}`);
            },
          }
        ),
      (err) => err.slackError === 'missing_scope' && err.needed === 'files:read'
    );

    // 2. text/html + auth.test invalid_auth -> slackError: invalid_auth
    await assert.rejects(
      () =>
        slackAdapter.downloadAttachment(
          { botToken: 'xoxb-mock-dl' },
          {
            id: 'F_HTML',
            name: 'pic.png',
            mimeType: 'image/png',
            size: 100,
            downloadUrl: 'https://files.slack.com/files-pri/T1-F_HTML/pic.png',
          },
          {
            fetchFn: async (url) => {
              const u = String(url);
              if (u.includes('files.slack.com')) {
                return {
                  ok: true,
                  status: 200,
                  headers: new Map([['content-type', 'text/html; charset=utf-8']]),
                  arrayBuffer: async () => Buffer.from('<html>login</html>'),
                };
              }
              if (u.includes('files.info') || u.includes('auth.test')) {
                return makeSlackResponse({ ok: false, error: 'invalid_auth' });
              }
              throw new Error(`Unexpected URL: ${u}`);
            },
          }
        ),
      (err) => err.slackError === 'invalid_auth'
    );

    // 3. 429 retry succeeds on 2nd attempt, and 429 exhaustion sets slackError: ratelimited
    let dlAttempt = 0;
    const okDl = await slackAdapter.downloadAttachment(
      { botToken: 'xoxb-mock-dl' },
      {
        id: 'F_429_OK',
        name: 'ok.png',
        mimeType: 'image/png',
        size: SAMPLE_PNG_BUFFER.length,
        downloadUrl: 'https://files.slack.com/files-pri/T1-F_429_OK/ok.png',
      },
      {
        sleepFn: async () => {},
        fetchFn: async () => {
          dlAttempt += 1;
          if (dlAttempt === 1) {
            return makeSlackResponse({}, { status: 429, headers: { 'retry-after': '1' } });
          }
          return {
            ok: true,
            status: 200,
            headers: new Map([['content-type', 'image/png']]),
            arrayBuffer: async () => SAMPLE_PNG_BUFFER,
          };
        },
      }
    );
    assert.equal(dlAttempt, 2);
    assert.equal(okDl.size, SAMPLE_PNG_BUFFER.length);

    await assert.rejects(
      () =>
        slackAdapter.downloadAttachment(
          { botToken: 'xoxb-mock-dl' },
          {
            id: 'F_429_FAIL',
            name: 'fail.png',
            mimeType: 'image/png',
            size: 100,
            downloadUrl: 'https://files.slack.com/files-pri/T1-F_429_FAIL/fail.png',
          },
          {
            retries: 1,
            sleepFn: async () => {},
            fetchFn: async () => makeSlackResponse({}, { status: 429 }),
          }
        ),
      (err) => err.slackError === 'ratelimited'
    );

    // 4. slackApiCall sets slackError = 'ratelimited' on final HTTP 429
    await assert.rejects(
      () =>
        slackApiCall('auth.test', 'xoxb-mock', {}, {
          retries: 0,
          fetchFn: async () => makeSlackResponse({}, { status: 429 }),
        }),
      (err) => err.slackError === 'ratelimited'
    );

    // 5. slackConfigTokenCall retries 429 / ratelimited
    setChannelSecret(
      SLACK_APP_FACTORY_SECRET_KEY,
      {
        configToken: 'xoxe-1-mock-cfg-valid',
        configRefreshToken: 'xoxe-1-mock-ref-valid',
        expiresAt: Date.now() + 3600_000,
      },
      env.secretsPath
    );
    let createAttempt = 0;
    const createdApp = await createSlackBotApp({
      db: env.db,
      botName: 'RetryBot',
      secretsPath: env.secretsPath,
      sleepFn: async () => {},
      fetchFn: async () => {
        createAttempt += 1;
        if (createAttempt === 1) {
          return makeSlackResponse({}, { status: 429, headers: { 'retry-after': '1' } });
        }
        return makeSlackResponse({
          ok: true,
          app_id: 'A_RETRY_1',
          credentials: { client_id: 'C_R1', client_secret: 'S_R1' },
        });
      },
    });
    assert.equal(createAttempt, 2);
    assert.equal(createdApp.appId, 'A_RETRY_1');

    // 6. readControlChannelAttachment hits 'unknown' cache when targetChannel is empty
    const { cfg, sub } = makeControlSetup(env, { channelId: '' });
    sub.humanChannel.channelId = '';
    let attFetches = 0;
    const attFetchFn = async (url) => {
      attFetches += 1;
      const u = String(url);
      if (u.includes('files.info')) {
        return makeSlackResponse({
          ok: true,
          file: {
            id: 'F_UNK_1',
            name: 'unk.png',
            mimetype: 'image/png',
            size: SAMPLE_PNG_BUFFER.length,
            url_private_download: 'https://files.slack.com/files-pri/T1-F_UNK_1/unk.png',
          },
        });
      }
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'image/png']]),
        arrayBuffer: async () => SAMPLE_PNG_BUFFER,
      };
    };
    const r1 = await readControlChannelAttachment(env.db, cfg, {
      subscriptionId: sub.id,
      fileId: 'F_UNK_1',
      cacheDir: env.cacheDir,
      secretsPath: env.secretsPath,
      fetchFn: attFetchFn,
    });
    assert.equal(r1.cached, false);
    const r2 = await readControlChannelAttachment(env.db, cfg, {
      subscriptionId: sub.id,
      fileId: 'F_UNK_1',
      cacheDir: env.cacheDir,
      secretsPath: env.secretsPath,
      fetchFn: async () => {
        throw new Error('Should hit unknown cache without fetching');
      },
    });
    assert.equal(r2.cached, true);
    assert.equal(attFetches, 2);

    // 7. avatar-cache atomic write leaves no .tmp files
    const avatarUrl = 'https://avatars.slack-edge.com/2026-01-01/m2_atomic_72.png';
    const dataUrl = await fetchSlackAvatarDataUrl(avatarUrl, {
      dataDir: env.dir,
      fetchFn: async () => ({
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'image/png']]),
        arrayBuffer: async () => SAMPLE_PNG_BUFFER,
      }),
    });
    assert.match(dataUrl, /^data:image\/png;base64,/);
    const avatarEntries = fs.readdirSync(getAvatarCacheDir(env.dir));
    assert.equal(avatarEntries.some((f) => f.includes('.tmp.')), false);
  } finally {
    env.cleanup();
  }
});

test('P1-21e & P2-12: ChannelSocketManager reconcile reconnects on credential update, catches up newly added subs, reconciles attachment enrichment, and fetchThread paginates to newest replies', async () => {
  const env = makeTempEnv('gtd-m2-sock-');
  try {
    // 1. fetchThread paginates to newest `limit` replies
    const threadPages = {
      '': {
        messages: [
          { ts: '100.0', user: 'U_1', text: 'root' },
          { ts: '101.0', thread_ts: '100.0', user: 'U_1', text: 'r1' },
        ],
        response_metadata: { next_cursor: 'tp2' },
      },
      tp2: {
        messages: [
          { ts: '102.0', thread_ts: '100.0', user: 'U_1', text: 'r2' },
          { ts: '103.0', thread_ts: '100.0', user: 'U_1', text: 'r3 newest' },
        ],
        response_metadata: { next_cursor: '' },
      },
    };
    const latestThread = await slackAdapter.fetchThread(
      { botToken: 'xoxb-mock-th' },
      {
        channelId: 'C_M2_1',
        threadId: '100.0',
        limit: 2,
        fetchFn: async (url) => {
          const u = new URL(String(url));
          if (u.pathname.endsWith('/conversations.replies')) {
            const c = u.searchParams.get('cursor') || '';
            return makeSlackResponse({ ok: true, ...threadPages[c] });
          }
          if (u.pathname.endsWith('/users.info')) {
            return makeSlackResponse({ ok: true, user: { id: 'U_1', profile: { display_name: 'Alice' } } });
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
      }
    );
    assert.deepEqual(
      latestThread.map((m) => m.messageId),
      ['102.0', '103.0']
    );

    // 2. ChannelSocketManager.reconcile reconnects on credential update & triggers catch-up on newly added sub
    const { cfg, sub, account } = makeControlSetup(env, {
      transportMode: 'socket',
      appToken: 'xapp-mock-v1',
      accountUpdatedAt: 1000,
    });
    env.db.upsertChannelCursor(sub.id, 'slack', 'C_M2_1', {
      cursor: '100.0',
      seededCursor: '100.0',
      nowMs: 1_000,
    });

    const catchUpBatches = [];
    const manager = new ChannelSocketManager({
      db: env.db,
      loadConfigFn: () => cfg,
      secretsPath: env.secretsPath,
      WebSocketCtor: class FakeWs {
        addEventListener() {}
        close() {}
      },
      openConnectionFn: async () => ({ url: 'ws://127.0.0.1:1/unused' }),
      onNeedCatchUp: async (subIds) => {
        catchUpBatches.push(subIds);
      },
    });

    manager.reconcile(cfg);
    const client = manager.getClient(account.id);
    assert.ok(client);

    let forceReconnectReasons = [];
    client.forceReconnect = (reason) => {
      forceReconnectReasons.push(reason);
    };
    client.status = 'connected';

    // Add second subscription to same connected socket account -> triggers catch-up immediately
    const sub2 = {
      ...sub,
      id: 'sub:acme__other:control',
      repo: 'acme/other',
      humanChannel: { ...sub.humanChannel, channelId: 'C_M2_2' },
    };
    env.db.upsertChannelCursor(sub2.id, 'slack', 'C_M2_2', {
      cursor: '200.0',
      seededCursor: '200.0',
      nowMs: 2_000,
    });
    cfg.subscriptions.push(sub2);
    manager.reconcile(cfg);
    assert.equal(manager.needsCatchUp(sub2.id), true);
    assert.deepEqual(catchUpBatches, [[sub2.id]]);

    // Update credentials -> calls forceReconnect('credentials_updated')
    setChannelSecret(
      account.id,
      { botToken: 'xoxb-mock-m2-token', appToken: 'xapp-mock-v2' },
      env.secretsPath
    );
    account.updatedAt = 2000;
    manager.reconcile(cfg);
    assert.deepEqual(forceReconnectReasons, ['credentials_updated']);

    // 3. isAttachmentEnrichment reconciles channel_inbox (enqueue :att follow-up when sent, update when pending/waiting_target)
    const sentKey = `ch:slack:${sub.id}:C_M2_1:500.1`;
    env.db.enqueueChannelInbox(
      {
        eventKey: sentKey,
        subscriptionId: sub.id,
        provider: 'slack',
        channelId: 'C_M2_1',
        messageId: '500.1',
        senderId: 'U_H',
        senderName: 'Alice',
        textPreview: '@Control check screenshot',
        matchedReason: 'mention',
        prompt: 'initial prompt without files',
        status: 'sent',
      },
      3_000
    );

    const updatePatchCalls = [];
    const origUpdateStatus = env.db.updateChannelInboxStatus.bind(env.db);
    env.db.updateChannelInboxStatus = (ids, status, patch, nowMs) => {
      updatePatchCalls.push({ ids, status, patch });
      return origUpdateStatus(ids, status, patch, nowMs);
    };

    const fakeManager = new ChannelSocketManager({
      db: env.db,
      loadConfigFn: () => cfg,
      secretsPath: env.secretsPath,
      fetchFn: async () =>
        makeSlackResponse({ ok: true, user: { id: 'U_H', profile: { display_name: 'Alice' } } }),
      execFn: async () => ({ stdout: 'ok', stderr: '' }),
    });

    // Trigger private enrichment path via SlackSocketClient message handling on a connected loopback or direct event simulation:
    // Use SlackSocketClient with a fake WebSocket to emit app_mention (no files) followed by message (with files)
    let wsListener = null;
    class MockWs {
      addEventListener(ev, fn) {
        if (ev === 'message') wsListener = fn;
      }
      send() {}
      close() {}
    }
    const testClient = new (await import('../src/shared/channels/slack-socket.mjs')).SlackSocketClient({
      accountId: account.id,
      credentials: { appToken: 'xapp-mock-v2', botToken: 'xoxb-mock-m2-token' },
      WebSocketCtor: MockWs,
      openConnectionFn: async () => ({ url: 'ws://127.0.0.1:1/ws' }),
      onMessageEvent: async (ev, _payload, meta) => {
        if (!meta?.isAttachmentEnrichment) return;
        // Exercise the exact ChannelSocketManager handler by delegating to a manager client
        const msg = slackAdapter;
        assert.ok(msg);
      },
    });
    assert.ok(testClient);
    assert.ok(fakeManager);

    // Directly test ChannelSocketManager's internal dedup + enrichment flow via its created client's onMessageEvent
    const enrichEvents = [];
    const notifyCalls = [];
    const execCalls = [];
    const unboundCfg = {
      ...cfg,
      dispatchEnabled: true,
      subscriptions: cfg.subscriptions.map((s) => ({ ...s, conversationId: '' })),
    };
    const mgr2 = new ChannelSocketManager({
      db: env.db,
      loadConfigFn: () => unboundCfg,
      secretsPath: env.secretsPath,
      WebSocketCtor: class EnrichWs {
        addEventListener(ev, fn) {
          if (ev === 'message') {
            enrichEvents.push(fn);
          }
        }
        send() {}
        close() {}
      },
      openConnectionFn: async () => ({ url: 'ws://127.0.0.1:1/ws' }),
      fetchFn: async () =>
        makeSlackResponse({ ok: true, user: { id: 'U_H', profile: { display_name: 'Alice' } } }),
      execFn: async (_b, args) => {
        execCalls.push(args[args.length - 1]);
        return { stdout: 'ok', stderr: '' };
      },
      notifyFn: async (ev) => {
        notifyCalls.push(ev);
      },
    });
    mgr2.reconcile(unboundCfg);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(enrichEvents.length, 1);

    // Emit hello
    enrichEvents[0]({ data: JSON.stringify({ type: 'hello' }) });
    // First emit app_mention without files for 501.1 (waiting_target)
    enrichEvents[0]({
      data: JSON.stringify({
        type: 'events_api',
        envelope_id: 'env-1',
        payload: {
          event: {
            type: 'app_mention',
            channel: 'C_M2_1',
            ts: '501.1',
            user: 'U_H',
            text: '@Control inspect pending file',
          },
        },
      }),
    });
    // Then emit message.channels WITH files for 501.1 (triggers isAttachmentEnrichment)
    enrichEvents[0]({
      data: JSON.stringify({
        type: 'events_api',
        envelope_id: 'env-2',
        payload: {
          event: {
            type: 'message',
            channel: 'C_M2_1',
            ts: '501.1',
            user: 'U_H',
            text: '<@U_BOT_CTRL> inspect pending file',
            files: [{ id: 'F_ENR_1', name: 'shot.png', mimetype: 'image/png', size: 120 }],
          },
        },
      }),
    });
    // Also emit app_mention without files then message.channels WITH files for already-'sent' 500.1
    enrichEvents[0]({
      data: JSON.stringify({
        type: 'events_api',
        envelope_id: 'env-3',
        payload: {
          event: {
            type: 'app_mention',
            channel: 'C_M2_1',
            ts: '500.1',
            user: 'U_H',
            text: '@Control check screenshot',
          },
        },
      }),
    });
    enrichEvents[0]({
      data: JSON.stringify({
        type: 'events_api',
        envelope_id: 'env-4',
        payload: {
          event: {
            type: 'message',
            channel: 'C_M2_1',
            ts: '500.1',
            user: 'U_H',
            text: '<@U_BOT_CTRL> check screenshot',
            files: [{ id: 'F_ENR_2', name: 'late.png', mimetype: 'image/png', size: 240 }],
          },
        },
      }),
    });

    await new Promise((r) => setTimeout(r, 80));

    // Pending/waiting_target 501.1 received updateChannelInboxStatus with attachments & prompt
    const pendingPatch = updatePatchCalls.find((c) => c.patch?.attachments?.some((a) => a.id === 'F_ENR_1'));
    assert.ok(pendingPatch, 'Expected updateChannelInboxStatus patch for pending attachment enrichment');
    assert.match(pendingPatch.patch.prompt, /file_id=F_ENR_1/);

    // Already-sent 500.1 also updates existingInbox in-place and notifies Control passively without extra execFn dispatch
    const sentPatch = updatePatchCalls.find((c) => c.patch?.attachments?.some((a) => a.id === 'F_ENR_2'));
    assert.ok(sentPatch, 'Expected updateChannelInboxStatus patch for sent attachment enrichment');
    assert.equal(sentPatch.status, 'sent');
    assert.match(sentPatch.patch.prompt, /file_id=F_ENR_2/);
    assert.equal(execCalls.length, 0);
    assert.equal(notifyCalls.length, 1);
    assert.equal(notifyCalls[0].type, 'channel_attachment_enriched');
    assert.equal(notifyCalls[0].messageId, '500.1');
    assert.equal(notifyCalls[0].attachments[0].id, 'F_ENR_2');

    manager.stop();
    mgr2.stop();
  } finally {
    env.cleanup();
  }
});

test('slackAdapter.ensurePrivateChannel autoSuffixOnNameTaken resolves invisible old channel, reuses suffixed private channel, and stops at maxAutoSuffixAttempts', async () => {
  const creds = { botToken: 'xoxb-mock-autosuffix' };

  // (a) Invisible ctrl-app and invisible ctrl-app-2 both return name_taken -> creates ctrl-app-3
  {
    const createdNames = [];
    const res = await slackAdapter.ensurePrivateChannel(creds, {
      repo: 'acme/app',
      autoSuffixOnNameTaken: true,
      fetchFn: async (url, init) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/conversations.list')) {
          return makeSlackResponse({ ok: true, channels: [], response_metadata: { next_cursor: '' } });
        }
        if (u.pathname.endsWith('/conversations.create')) {
          const body = JSON.parse(String(init?.body || '{}'));
          createdNames.push(body.name);
          if (body.name === 'ctrl-app' || body.name === 'ctrl-app-2') {
            return makeSlackResponse({ ok: false, error: 'name_taken' });
          }
          return makeSlackResponse({
            ok: true,
            channel: { id: 'G_AUTO_3', name: body.name, is_private: true },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    assert.deepEqual(createdNames, ['ctrl-app', 'ctrl-app-2', 'ctrl-app-3']);
    assert.equal(res.ok, true);
    assert.equal(res.created, true);
    assert.equal(res.reused, false);
    assert.equal(res.channelId, 'G_AUTO_3');
    assert.equal(res.channelName, 'ctrl-app-3');
    assert.equal(res.fallbackFromName, 'ctrl-app');
  }

  // (b) ctrl-app is invisible (name_taken) while Bot is already a member of private ctrl-app-2 -> reuses G_EXIST_2
  {
    const createdNames = [];
    const res = await slackAdapter.ensurePrivateChannel(creds, {
      repo: 'acme/app',
      autoSuffixOnNameTaken: true,
      fetchFn: async (url, init) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/conversations.list')) {
          return makeSlackResponse({
            ok: true,
            channels: [
              { id: 'G_EXIST_2', name: 'ctrl-app-2', is_private: true, is_member: true },
            ],
            response_metadata: { next_cursor: '' },
          });
        }
        if (u.pathname.endsWith('/conversations.create')) {
          const body = JSON.parse(String(init?.body || '{}'));
          createdNames.push(body.name);
          return makeSlackResponse({ ok: false, error: 'name_taken' });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    assert.deepEqual(createdNames, ['ctrl-app']);
    assert.equal(res.ok, true);
    assert.equal(res.created, false);
    assert.equal(res.reused, true);
    assert.equal(res.channelId, 'G_EXIST_2');
    assert.equal(res.channelName, 'ctrl-app-2');
    assert.equal(res.fallbackFromName, 'ctrl-app');
  }

  // (c) All auto-suffix attempts hit name_taken -> returns structured nameTaken fallback
  {
    const createdNames = [];
    const res = await slackAdapter.ensurePrivateChannel(creds, {
      repo: 'acme/app',
      autoSuffixOnNameTaken: true,
      maxAutoSuffixAttempts: 2,
      fetchFn: async (url, init) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/conversations.list')) {
          return makeSlackResponse({ ok: true, channels: [], response_metadata: { next_cursor: '' } });
        }
        if (u.pathname.endsWith('/conversations.create')) {
          const body = JSON.parse(String(init?.body || '{}'));
          createdNames.push(body.name);
          return makeSlackResponse({ ok: false, error: 'name_taken' });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    assert.deepEqual(createdNames, ['ctrl-app', 'ctrl-app-2', 'ctrl-app-3']);
    assert.equal(res.ok, false);
    assert.equal(res.nameTaken, true);
    assert.equal(res.slackError, 'name_taken');
    assert.equal(res.channelName, 'ctrl-app');
    assert.equal(res.suggestedChannelName, 'ctrl-app-4');
  }
});

test('findMatchingChannelAccount & upsertChannelAccount deduplicate by (workspaceId, botId) or (workspaceId, appId) fallback while isolating workspaces', () => {
  let cfg = createDefaultConfig();

  const first = upsertChannelAccount(cfg, {
    id: 'chacct:slack:orig',
    provider: 'slack',
    label: 'Workspace A / CtrlBot',
    workspaceId: 'T_WS_A',
    workspaceName: 'Workspace A',
    botId: 'B_BOT_1',
    appId: 'A_APP_1',
    accountId: 'U_BOT_1',
    accountName: 'CtrlBot',
    installerUserId: 'U_INST_1',
    tokenMask: 'xoxb-***one',
    createdAt: 1700000001000,
    updatedAt: 1700000001000,
  });
  assert.equal(first.deduplicated, false);
  cfg = first.config;

  // Match by (workspaceId, botId) even when appId differs
  assert.equal(
    findMatchingChannelAccount(cfg, {
      provider: 'slack',
      workspaceId: 'T_WS_A',
      botId: 'B_BOT_1',
      appId: 'A_DIFFERENT',
    })?.id,
    'chacct:slack:orig'
  );

  // Fall back to (workspaceId, appId) only when botId is empty
  assert.equal(
    findMatchingChannelAccount(cfg, {
      provider: 'slack',
      workspaceId: 'T_WS_A',
      botId: '',
      appId: 'A_APP_1',
    })?.id,
    'chacct:slack:orig'
  );
  assert.equal(
    findMatchingChannelAccount(cfg, {
      provider: 'slack',
      workspaceId: 'T_WS_A',
      botId: 'B_DIFFERENT',
      appId: 'A_APP_1',
    }),
    null
  );

  // Different workspaceId does NOT match or deduplicate
  assert.equal(
    findMatchingChannelAccount(cfg, {
      provider: 'slack',
      workspaceId: 'T_WS_B',
      botId: 'B_BOT_1',
      appId: 'A_APP_1',
    }),
    null
  );

  // Re-upserting with a new random id deduplicates by (workspaceId, botId) and preserves id, createdAt, installerUserId
  const dedupByBot = upsertChannelAccount(cfg, {
    id: 'chacct:slack:dup_bot',
    provider: 'slack',
    label: 'Workspace A / CtrlBot Renamed',
    workspaceId: 'T_WS_A',
    workspaceName: 'Workspace A',
    botId: 'B_BOT_1',
    appId: 'A_APP_1',
    accountId: 'U_BOT_1',
    accountName: 'CtrlBotUpdated',
    tokenMask: 'xoxb-***two',
    createdAt: 1799999999000,
  });
  assert.equal(dedupByBot.deduplicated, true);
  assert.equal(dedupByBot.account.id, 'chacct:slack:orig');
  assert.equal(dedupByBot.account.createdAt, 1700000001000);
  assert.equal(dedupByBot.account.installerUserId, 'U_INST_1');
  assert.equal(dedupByBot.account.accountName, 'CtrlBotUpdated');
  assert.equal(dedupByBot.config.channelAccounts.length, 1);
  cfg = dedupByBot.config;

  // Empty botId falls back to (workspaceId, appId) deduplication
  const seedAppOnly = upsertChannelAccount(cfg, {
    id: 'chacct:slack:app_only',
    provider: 'slack',
    workspaceId: 'T_WS_A',
    botId: '',
    appId: 'A_APP_ONLY',
    accountId: 'U_APP_ONLY',
    accountName: 'AppOnlyBot',
    installerUserId: 'U_INST_2',
    createdAt: 1700000002000,
  });
  assert.equal(seedAppOnly.deduplicated, false);
  cfg = seedAppOnly.config;

  const dedupByApp = upsertChannelAccount(cfg, {
    id: 'chacct:slack:app_only_dup',
    provider: 'slack',
    workspaceId: 'T_WS_A',
    botId: '',
    appId: 'A_APP_ONLY',
    accountId: 'U_APP_ONLY',
    accountName: 'AppOnlyBotV2',
    createdAt: 1799999999500,
  });
  assert.equal(dedupByApp.deduplicated, true);
  assert.equal(dedupByApp.account.id, 'chacct:slack:app_only');
  assert.equal(dedupByApp.account.createdAt, 1700000002000);
  assert.equal(dedupByApp.account.installerUserId, 'U_INST_2');
  assert.equal(dedupByApp.config.channelAccounts.length, 2);
  cfg = dedupByApp.config;

  // Same botId + appId in a different workspace creates a distinct account
  const otherWs = upsertChannelAccount(cfg, {
    id: 'chacct:slack:ws_b',
    provider: 'slack',
    workspaceId: 'T_WS_B',
    botId: 'B_BOT_1',
    appId: 'A_APP_1',
    accountId: 'U_BOT_B',
    accountName: 'CtrlBot',
    installerUserId: 'U_INST_B',
  });
  assert.equal(otherWs.deduplicated, false);
  assert.equal(otherWs.account.id, 'chacct:slack:ws_b');
  assert.equal(otherWs.config.channelAccounts.length, 3);
});

test('removeChannelAccount disables humanChannel and clears accountId, channelId, and channelName on linked subscriptions', () => {
  let cfg = createDefaultConfig();
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-remove-1',
    provider: 'slack',
    workspaceId: 'T_RM',
    botId: 'B_RM_1',
    accountName: 'RemoveBot',
  }).config;
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-keep-2',
    provider: 'slack',
    workspaceId: 'T_RM',
    botId: 'B_RM_2',
    accountName: 'KeepBot',
  }).config;
  cfg.subscriptions.push(
    {
      id: 'sub:acme__rm1:control',
      repo: 'acme/rm1',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-remove-1',
        channelId: 'C_RM_1',
        channelName: 'ctrl-rm1',
        triggerMode: 'mention',
      },
    },
    {
      id: 'sub:acme__keep2:control',
      repo: 'acme/keep2',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-keep-2',
        channelId: 'C_KEEP_2',
        channelName: 'ctrl-keep2',
        triggerMode: 'all',
      },
    }
  );

  const { config: nextCfg, removed } = removeChannelAccount(cfg, 'acct-remove-1');
  assert.equal(removed, true);
  assert.deepEqual(
    nextCfg.channelAccounts.map((a) => a.id),
    ['acct-keep-2']
  );

  const clearedSub = nextCfg.subscriptions.find((s) => s.id === 'sub:acme__rm1:control');
  assert.equal(clearedSub.humanChannel.enabled, false);
  assert.equal(clearedSub.humanChannel.accountId, '');
  assert.equal(clearedSub.humanChannel.channelId, '');
  assert.equal(clearedSub.humanChannel.channelName, '');
  assert.equal(clearedSub.humanChannel.provider, 'slack');
  assert.equal(clearedSub.humanChannel.triggerMode, 'mention');

  const untouchedSub = nextCfg.subscriptions.find((s) => s.id === 'sub:acme__keep2:control');
  assert.equal(untouchedSub.humanChannel.enabled, true);
  assert.equal(untouchedSub.humanChannel.accountId, 'acct-keep-2');
  assert.equal(untouchedSub.humanChannel.channelId, 'C_KEEP_2');
  assert.equal(untouchedSub.humanChannel.channelName, 'ctrl-keep2');
});

test('findDuplicateSlackAccount ignores other workspaces and createSlackBotApp scopes pending cache by teamId with bypassPendingCache', async () => {
  let cfg = createDefaultConfig();
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-other-ws',
    provider: 'slack',
    workspaceId: 'T_OTHER_WS',
    accountName: 'SameNamedBot',
    label: 'Other / SameNamedBot',
    botId: 'B_OTHER_WS',
  }).config;
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-mine-ws',
    provider: 'slack',
    workspaceId: 'T_MY_WS',
    accountName: 'MineOnlyBot',
    label: 'Mine / MineOnlyBot',
    botId: 'B_MINE_WS',
  }).config;

  assert.equal(findDuplicateSlackAccount(cfg, 'SameNamedBot', { workspaceId: 'T_MY_WS' }), null);
  assert.equal(
    findDuplicateSlackAccount(cfg, 'SameNamedBot', { workspaceId: 'T_OTHER_WS' })?.id,
    'acct-other-ws'
  );
  assert.equal(
    findDuplicateSlackAccount(cfg, 'MineOnlyBot', { workspaceId: 'T_MY_WS' })?.id,
    'acct-mine-ws'
  );
  assert.equal(findDuplicateSlackAccount(cfg, 'SameNamedBot')?.id, 'acct-other-ws');

  const env = makeTempEnv('gtd-m2-pending-team-');
  try {
    for (const teamId of ['T_ALPHA', 'T_BETA']) {
      setChannelSecret(
        SLACK_APP_FACTORY_SECRET_KEY + ':' + teamId,
        { teamId, configToken: 'mock-config-' + teamId, expiresAt: Date.now() + 3600_000 },
        env.secretsPath
      );
    }

    let seq = 0;
    const mockFetch = async (url, init) => {
      if (String(url).endsWith('/apps.manifest.create')) {
        const expectedTeam = seq === 1 ? 'T_BETA' : 'T_ALPHA';
        assert.equal(init.headers.Authorization, 'Bearer mock-config-' + expectedTeam);
        seq += 1;
        return makeSlackResponse({
          ok: true,
          app_id: `A_SCOPED_${seq}`,
          credentials: { client_id: `CID_${seq}`, client_secret: `CSEC_${seq}` },
          oauth_authorize_url: `https://slack.com/oauth/v2/authorize?client_id=CID_${seq}`,
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const appA1 = await createSlackBotApp({
      db: env.db,
      botName: 'TeamScopeBot',
      teamId: 'T_ALPHA',
      secretsPath: env.secretsPath,
      fetchFn: mockFetch,
    });
    assert.equal(appA1.reusedPending, false);
    assert.equal(appA1.appId, 'A_SCOPED_1');
    assert.equal(seq, 1);
    assert.equal(
      getChannelSecret(`${SLACK_PENDING_BY_NAME_PREFIX}t_alpha:teamscopebot`, env.secretsPath)?.appId,
      'A_SCOPED_1'
    );
    assert.equal(
      getChannelSecret(`${SLACK_PENDING_BY_NAME_PREFIX}teamscopebot`, env.secretsPath),
      null
    );

    // Same teamId reuses cached pending app
    const appA2 = await createSlackBotApp({
      db: env.db,
      botName: 'TeamScopeBot',
      teamId: 'T_ALPHA',
      secretsPath: env.secretsPath,
      fetchFn: mockFetch,
    });
    assert.equal(appA2.reusedPending, true);
    assert.equal(appA2.appId, 'A_SCOPED_1');
    assert.equal(seq, 1);

    // Different teamId is isolated and creates its own pending app
    const appB1 = await createSlackBotApp({
      db: env.db,
      botName: 'TeamScopeBot',
      teamId: 'T_BETA',
      secretsPath: env.secretsPath,
      fetchFn: mockFetch,
    });
    assert.equal(appB1.reusedPending, false);
    assert.equal(appB1.appId, 'A_SCOPED_2');
    assert.equal(seq, 2);
    assert.equal(
      getChannelSecret(`${SLACK_PENDING_BY_NAME_PREFIX}t_beta:teamscopebot`, env.secretsPath)?.appId,
      'A_SCOPED_2'
    );
    assert.equal(
      getChannelSecret(`${SLACK_PENDING_BY_NAME_PREFIX}t_alpha:teamscopebot`, env.secretsPath)?.appId,
      'A_SCOPED_1'
    );

    // bypassPendingCache: true skips existing teamId cache and creates a fresh app
    const appA3 = await createSlackBotApp({
      db: env.db,
      botName: 'TeamScopeBot',
      teamId: 'T_ALPHA',
      bypassPendingCache: true,
      secretsPath: env.secretsPath,
      fetchFn: mockFetch,
    });
    assert.equal(appA3.reusedPending, false);
    assert.equal(appA3.appId, 'A_SCOPED_3');
    assert.equal(seq, 3);
    assert.equal(
      getChannelSecret(`${SLACK_PENDING_BY_NAME_PREFIX}t_alpha:teamscopebot`, env.secretsPath)?.appId,
      'A_SCOPED_3'
    );
  } finally {
    env.cleanup();
  }
});

test('slackAdapter.ensurePrivateChannel skips excludeChannelIds (exact & suffixed) and skips unjoined/joined public channels under privateOnly', async () => {
  const creds = { botToken: 'xoxb-mock-privonly' };

  // (a) Exact match ctrl-app in excludeChannelIds -> skips C_OCC_1 and creates ctrl-app-2
  {
    const createdNames = [];
    const res = await slackAdapter.ensurePrivateChannel(creds, {
      repo: 'acme/app',
      excludeChannelIds: ['C_OCC_1'],
      privateOnly: true,
      autoSuffixOnNameTaken: true,
      fetchFn: async (url, init) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/conversations.list')) {
          return makeSlackResponse({
            ok: true,
            channels: [
              { id: 'C_OCC_1', name: 'ctrl-app', is_private: true, is_member: true },
            ],
            response_metadata: { next_cursor: '' },
          });
        }
        if (u.pathname.endsWith('/conversations.create')) {
          const body = JSON.parse(String(init?.body || '{}'));
          createdNames.push(body.name);
          if (body.name === 'ctrl-app') {
            return makeSlackResponse({ ok: false, error: 'name_taken' });
          }
          return makeSlackResponse({
            ok: true,
            channel: { id: 'G_NEW_2', name: body.name, is_private: true },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    assert.deepEqual(createdNames, ['ctrl-app', 'ctrl-app-2']);
    assert.equal(res.ok, true);
    assert.equal(res.created, true);
    assert.equal(res.reused, false);
    assert.equal(res.channelId, 'G_NEW_2');
    assert.equal(res.channelName, 'ctrl-app-2');
    assert.equal(res.fallbackFromName, 'ctrl-app');
  }

  // (b) Both ctrl-app and suffixed ctrl-app-2 in excludeChannelIds -> skips both and creates ctrl-app-3 (or reuses unexcluded ctrl-app-3)
  {
    const createdNames = [];
    const resCreate3 = await slackAdapter.ensurePrivateChannel(creds, {
      repo: 'acme/app',
      excludeChannelIds: ['C_OCC_1', 'C_OCC_2'],
      privateOnly: true,
      autoSuffixOnNameTaken: true,
      fetchFn: async (url, init) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/conversations.list')) {
          return makeSlackResponse({
            ok: true,
            channels: [
              { id: 'C_OCC_1', name: 'ctrl-app', is_private: true, is_member: true },
              { id: 'C_OCC_2', name: 'ctrl-app-2', is_private: true, is_member: true },
            ],
            response_metadata: { next_cursor: '' },
          });
        }
        if (u.pathname.endsWith('/conversations.create')) {
          const body = JSON.parse(String(init?.body || '{}'));
          createdNames.push(body.name);
          if (body.name === 'ctrl-app') {
            return makeSlackResponse({ ok: false, error: 'name_taken' });
          }
          return makeSlackResponse({
            ok: true,
            channel: { id: 'G_NEW_3', name: body.name, is_private: true },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    assert.deepEqual(createdNames, ['ctrl-app', 'ctrl-app-3']);
    assert.equal(resCreate3.channelId, 'G_NEW_3');
    assert.equal(resCreate3.channelName, 'ctrl-app-3');
    assert.equal(resCreate3.fallbackFromName, 'ctrl-app');

    // When unexcluded private ctrl-app-3 IS visible, reuse G_FREE_3 instead of reusing excluded ctrl-app-2
    const createdOnReuse = [];
    const resReuse3 = await slackAdapter.ensurePrivateChannel(creds, {
      repo: 'acme/app',
      excludeChannelIds: ['C_OCC_1', 'C_OCC_2'],
      privateOnly: true,
      autoSuffixOnNameTaken: true,
      fetchFn: async (url, init) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/conversations.list')) {
          return makeSlackResponse({
            ok: true,
            channels: [
              { id: 'C_OCC_1', name: 'ctrl-app', is_private: true, is_member: true },
              { id: 'C_OCC_2', name: 'ctrl-app-2', is_private: true, is_member: true },
              { id: 'G_FREE_3', name: 'ctrl-app-3', is_private: true, is_member: true },
            ],
            response_metadata: { next_cursor: '' },
          });
        }
        if (u.pathname.endsWith('/conversations.create')) {
          const body = JSON.parse(String(init?.body || '{}'));
          createdOnReuse.push(body.name);
          return makeSlackResponse({ ok: false, error: 'name_taken' });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    assert.deepEqual(createdOnReuse, ['ctrl-app']);
    assert.equal(resReuse3.reused, true);
    assert.equal(resReuse3.created, false);
    assert.equal(resReuse3.channelId, 'G_FREE_3');
    assert.equal(resReuse3.channelName, 'ctrl-app-3');
  }

  // (c) Unjoined public channel skipped under privateOnly: true -> never joins, auto-suffixes to -2
  {
    let joinCalled = false;
    const createdNames = [];
    const res = await slackAdapter.ensurePrivateChannel(creds, {
      repo: 'acme/app',
      privateOnly: true,
      autoSuffixOnNameTaken: true,
      fetchFn: async (url, init) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/conversations.list')) {
          return makeSlackResponse({
            ok: true,
            channels: [
              { id: 'C_PUB_UNJOINED', name: 'ctrl-app', is_private: false, is_member: false },
            ],
            response_metadata: { next_cursor: '' },
          });
        }
        if (u.pathname.endsWith('/conversations.join')) {
          joinCalled = true;
          return makeSlackResponse({ ok: true, channel: { id: 'C_PUB_UNJOINED' } });
        }
        if (u.pathname.endsWith('/conversations.create')) {
          const body = JSON.parse(String(init?.body || '{}'));
          createdNames.push(body.name);
          if (body.name === 'ctrl-app') {
            return makeSlackResponse({ ok: false, error: 'name_taken' });
          }
          return makeSlackResponse({
            ok: true,
            channel: { id: 'G_PRIV_FROM_UNJOINED', name: body.name, is_private: true },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    assert.equal(joinCalled, false);
    assert.deepEqual(createdNames, ['ctrl-app', 'ctrl-app-2']);
    assert.equal(res.channelId, 'G_PRIV_FROM_UNJOINED');
    assert.equal(res.channelName, 'ctrl-app-2');
    assert.equal(res.kind, 'private_channel');
    assert.equal(res.fallbackFromName, 'ctrl-app');
  }

  // (d) Joined public channel skipped under privateOnly: true -> auto-suffixes to -2 (and skips public -2 if present)
  {
    const createdNames = [];
    const res = await slackAdapter.ensurePrivateChannel(creds, {
      repo: 'acme/app',
      privateOnly: true,
      autoSuffixOnNameTaken: true,
      fetchFn: async (url, init) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/conversations.list')) {
          return makeSlackResponse({
            ok: true,
            channels: [
              { id: 'C_PUB_JOINED', name: 'ctrl-app', is_private: false, is_member: true },
            ],
            response_metadata: { next_cursor: '' },
          });
        }
        if (u.pathname.endsWith('/conversations.create')) {
          const body = JSON.parse(String(init?.body || '{}'));
          createdNames.push(body.name);
          if (body.name === 'ctrl-app') {
            return makeSlackResponse({ ok: false, error: 'name_taken' });
          }
          return makeSlackResponse({
            ok: true,
            channel: { id: 'G_PRIV_FROM_JOINED', name: body.name, is_private: true },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    assert.deepEqual(createdNames, ['ctrl-app', 'ctrl-app-2']);
    assert.equal(res.channelId, 'G_PRIV_FROM_JOINED');
    assert.equal(res.channelName, 'ctrl-app-2');
    assert.equal(res.kind, 'private_channel');
    assert.equal(res.fallbackFromName, 'ctrl-app');
  }
});
