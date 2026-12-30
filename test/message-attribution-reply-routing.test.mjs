import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerChannelMessageActions } from '../src/server/actions/channel-messages.mjs';
import { createStateRuntime } from '../src/server/state.mjs';
import {
  dispatchInboundChannelMessage,
  drainChannelInbox,
  parseControlChannelRef,
  sendControlChannelMessage,
  setChannelSecret,
  slackAdapter,
  slackUserSecretKey,
} from '../src/shared/channels/index.mjs';
import { createDefaultConfig, saveConfig, upsertChannelAccount } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import { createUiTestHarness } from './helpers/ui-harness.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const stubHostAdapter = {
  id: 'antigravity',
  capabilities: { livenessProbe: 'none', dispatchTransport: 'cli-session' },
  parseConversationId: (v) => String(v || ''),
  extractMetaConversationId: (meta) => String(meta?.conversationId || ''),
};

function makeTempEnv(prefix = 'gtd-msg-attr-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const cfgPath = path.join(dir, 'config.json');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  return {
    dir,
    dbPath,
    cfgPath,
    secretsPath,
    cleanup: () => {
      closeSharedDb();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function setupSlackTestConfig(env, { dispatchEnabled = true } = {}) {
  setChannelSecret(
    'acct-1',
    { botToken: 'xoxb-mock-attr-token', appId: 'A_ATTR', teamId: 'T_ATTR' },
    env.secretsPath
  );
  setChannelSecret(
    slackUserSecretKey('T_ATTR'),
    {
      userToken: 'xoxp-mock-user-token',
      userId: 'U_BOSS',
      userName: 'boss',
      displayName: 'Boss',
      teamId: 'T_ATTR',
      scopes: ['chat:write', 'files:write'],
    },
    env.secretsPath
  );

  let cfg = createDefaultConfig();
  cfg.dispatchEnabled = dispatchEnabled;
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
    id: 'acct-1',
    provider: 'slack',
    label: 'Acme Slack',
    workspaceId: 'T_ATTR',
    workspaceName: 'Acme',
    accountId: 'U_BOT',
    botId: 'B_BOT',
    appId: 'A_ATTR',
    accountName: 'Control',
    tokenMask: 'xoxb-***oken',
    scopes: ['channels:history', 'chat:write', 'reactions:write'],
  }).config;
  cfg.subscriptions.push({
    id: 'sub:acme__app:control',
    repo: 'acme/app',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    routeMode: 'per-role',
    conversationId: 'conv-ctrl',
    maxConcurrent: 1,
    humanChannel: {
      enabled: true,
      provider: 'slack',
      accountId: 'acct-1',
      channelId: 'C_CTRL',
      channelName: 'ctrl-acme-app',
      triggerMode: 'mention',
      notifyOnEscalation: true,
    },
  });
  saveConfig(cfg, env.cfgPath);
  return cfg;
}

function seedRepoItem(db, repo, number, { title, stage = 'stage:human-gate', kind = 'issue', state = 'open' }) {
  db.upsertRepoItem({
    scopeKey: `github.com|default|${repo}`,
    repo,
    number,
    kind,
    title,
    body: '',
    state,
    is_draft: false,
    is_merged: false,
    author_login: 'alice',
    html_url: `https://github.com/${repo}/issues/${number}`,
    labels: [stage, 'P1'],
    assignees: [],
    reviewers: [],
    stage,
    priority: 'P1',
    priority_rank: 1,
    track: 'track:full',
    is_best_of_2: false,
    has_winner: false,
    has_human_override: false,
    active_leases: {},
    updated_at_iso: new Date().toISOString(),
    updated_at_ms: Date.now(),
  });
}

function createActionRegistry(stateRuntime) {
  const actions = new Map();
  registerChannelMessageActions(
    (name, _schema, handler) => {
      actions.set(name, handler);
    },
    { stateRuntime }
  );
  return actions;
}

test('shared thread: message-level raw.issueNumber overrides thread anchor for linkedTask, persists across Slack sync, and ui_channel_send_message persists replyTo/targetIssueNumber + [ #X ] prefix', async (t) => {
  const env = makeTempEnv('gtd-attr-enrich-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  const prevFetch = globalThis.fetch;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dir;

  const postedMessages = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('chat.postMessage')) {
      const body = JSON.parse(String(init?.body || '{}'));
      postedMessages.push(body);
      const ts = `170000100${postedMessages.length}.000100`;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          channel: 'C_CTRL',
          ts,
          message: {
            ts,
            thread_ts: body.thread_ts || ts,
            text: body.text,
            user: 'U_BOSS',
          },
        }),
      };
    }
    throw new Error(`Unexpected fetch URL: ${u}`);
  };

  t.after(() => {
    globalThis.fetch = prevFetch;
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    env.cleanup();
  });

  const cfg = setupSlackTestConfig(env);
  const db = new DispatchDb(env.dbPath);
  t.after(() => db.close());

  seedRepoItem(db, 'acme/app', 101, { title: 'Task Alpha' });
  seedRepoItem(db, 'acme/app', 102, { title: 'Task Beta' });

  // Both #101 and #102 share thread 1700.001, with #101 updated last (would win getTaskByChannelThread LIMIT 1)
  db.upsertTaskChannelThread(
    {
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number: 102,
      subscriptionId: 'sub:acme__app:control',
      provider: 'slack',
      channelId: 'C_CTRL',
      threadId: '1700.001',
    },
    1000
  );
  db.upsertTaskChannelThread(
    {
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number: 101,
      subscriptionId: 'sub:acme__app:control',
      provider: 'slack',
      channelId: 'C_CTRL',
      threadId: '1700.001',
    },
    2000
  );

  // Send #102 escalation message into shared thread -> raw.issueNumber=102 & raw.repo persisted
  const escB = await sendControlChannelMessage(db, cfg, {
    subscriptionId: 'sub:acme__app:control',
    channelId: 'C_CTRL',
    threadId: '1700.001',
    repo: 'acme/app',
    issueNumber: 102,
    source: 'escalation_push',
    text: 'Task Beta 等待确认',
    options: ['同意 Beta', '暂缓 Beta'],
    secretsPath: env.secretsPath,
  });
  assert.equal(escB.ok, true);

  // Simulate subsequent Slack history upsert lacking raw.issueNumber/repo/quickReplies
  db.upsertChannelMessages('sub:acme__app:control', 'slack', 'C_CTRL', [
    {
      messageId: escB.messageId,
      threadId: '1700.001',
      senderId: 'U_BOT',
      senderName: 'Control',
      botId: 'B_BOT',
      isBot: true,
      direction: 'inbound',
      text: 'Task Beta 等待确认',
      raw: { ts: escB.messageId, bot_id: 'B_BOT' },
      createdAtMs: 3000,
    },
  ]);

  const persistedEscB = db.getChannelMessage({
    subscriptionId: 'sub:acme__app:control',
    provider: 'slack',
    channelId: 'C_CTRL',
    messageId: escB.messageId,
  });
  assert.equal(persistedEscB?.raw?.issueNumber, 102);
  assert.equal(persistedEscB?.raw?.repo, 'acme/app');
  assert.deepEqual(persistedEscB?.raw?.quickReplies, ['同意 Beta', '暂缓 Beta']);

  // Re-anchor #101 with a newer timestamp so getTaskByChannelThread(LIMIT 1) returns #101
  db.upsertTaskChannelThread(
    {
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number: 101,
      subscriptionId: 'sub:acme__app:control',
      provider: 'slack',
      channelId: 'C_CTRL',
      threadId: '1700.001',
    },
    Date.now() + 5000
  );

  // Seed root message for #101 (explicit issueNumber=101) and an unattributed native Slack message
  db.upsertChannelMessages('sub:acme__app:control', 'slack', 'C_CTRL', [
    {
      messageId: '1700.001',
      threadId: '',
      senderId: 'U_BOT',
      senderName: 'Control',
      botId: 'B_BOT',
      isBot: true,
      direction: 'outbound',
      text: 'Task Alpha 等待确认',
      raw: { source: 'escalation_push', repo: 'acme/app', issueNumber: 101 },
      createdAtMs: 1000,
    },
    {
      messageId: '1700.002',
      threadId: '1700.001',
      senderId: 'U_ALICE',
      senderName: 'Alice',
      botId: '',
      isBot: false,
      direction: 'inbound',
      text: '原生线程补充讨论',
      raw: { ts: '1700.002' },
      createdAtMs: 2500,
    },
  ]);

  const stateRuntime = createStateRuntime({
    hostAdapter: stubHostAdapter,
    sidecarWatch: { health: () => ({ running: false, status: 'stopped', lastTickAt: 0, lastError: '', updatedAt: 0, stale: false }) },
    slackOAuthManager: { getStatus: () => null },
    server: null,
  });
  const actions = createActionRegistry(stateRuntime);
  const listAction = actions.get('ui_channel_list_messages');
  const sendAction = actions.get('ui_channel_send_message');

  // ui_channel_list_messages must attribute escB to #102 (NOT #101!), while fallback message 1700.002 gets #101
  const listRes = await listAction({
    subscriptionId: 'sub:acme__app:control',
    channelId: 'C_CTRL',
    threadId: '1700.001',
    refresh: false,
  });
  const listed = JSON.parse(listRes.content[0].text);
  const msg101 = listed.messages.find((m) => m.message_id === '1700.001');
  const msg102 = listed.messages.find((m) => m.message_id === escB.messageId);
  const msgNative = listed.messages.find((m) => m.message_id === '1700.002');
  assert.equal(msg101?.linkedTask?.number, 101);
  assert.equal(msg102?.linkedTask?.number, 102, 'Message with raw.issueNumber=102 must NOT be overwritten by thread anchor #101');
  assert.equal(msg102?.linkedTask?.title, 'Task Beta');
  assert.equal(msg102?.issueNumber, 102);
  assert.equal(msgNative?.linkedTask?.number, 101);

  // Send targeted UI reply referencing msg102 & targetIssueNumber=102
  const sendRes = await sendAction(
    {
      subscriptionId: 'sub:acme__app:control',
      channelId: 'C_CTRL',
      threadId: '1700.001',
      text: '同意，继续推进',
      replyToMessageId: escB.messageId,
      targetIssueNumber: 102,
    },
    { _gtdIdentifyNonce: 'pane-nonce-1', _meta: { conversationId: 'conv-ctrl' } }
  );
  const sentPayload = JSON.parse(sendRes.content[0].text);
  assert.equal(sentPayload.ok, true);
  assert.equal(sentPayload.sent.targetIssueNumber, 102);
  assert.equal(sentPayload.sent.replyToMessageId, escB.messageId);
  assert.equal(postedMessages.at(-1).text, '[#102] 同意，继续推进');

  // Verify no double [#102] prefix when text already starts with [#102]
  await sendAction(
    {
      subscriptionId: 'sub:acme__app:control',
      channelId: 'C_CTRL',
      threadId: '1700.001',
      text: '[#102] 已有编号前缀',
      targetIssueNumber: 102,
    },
    { _gtdIdentifyNonce: 'pane-nonce-1', _meta: { conversationId: 'conv-ctrl' } }
  );
  assert.equal(postedMessages.at(-1).text, '[#102] 已有编号前缀');

  // Simulate Slack echo clearing pendingEcho and verify raw.targetIssueNumber & raw.replyToMessageId survive
  db.upsertChannelMessages(
    'sub:acme__app:control',
    'slack',
    'C_CTRL',
    [
      {
        messageId: sentPayload.sent.messageId,
        threadId: '1700.001',
        senderId: 'U_BOSS',
        senderName: 'Boss',
        botId: '',
        isBot: false,
        direction: 'inbound',
        text: '[#102] 同意，继续推进',
        raw: { ts: sentPayload.sent.messageId, user: 'U_BOSS' },
        createdAtMs: 4000,
      },
    ],
    { clearPendingEcho: true }
  );

  const echoed = db.getChannelMessage({
    subscriptionId: 'sub:acme__app:control',
    provider: 'slack',
    channelId: 'C_CTRL',
    messageId: sentPayload.sent.messageId,
  });
  assert.equal(echoed?.raw?.source, 'ui_sent');
  assert.equal(echoed?.raw?.targetIssueNumber, 102);
  assert.equal(echoed?.raw?.replyToMessageId, escB.messageId);
  assert.equal(echoed?.raw?.pendingEcho, undefined);

  // Listed UI message also includes replyTo metadata & linkedTask=#102
  const listAfter = JSON.parse(
    (
      await listAction({
        subscriptionId: 'sub:acme__app:control',
        channelId: 'C_CTRL',
        threadId: '1700.001',
        refresh: false,
      })
    ).content[0].text
  );
  const sentListed = listAfter.messages.find((m) => m.message_id === sentPayload.sent.messageId);
  assert.equal(sentListed?.linkedTask?.number, 102);
  assert.equal(sentListed?.targetIssueNumber, 102);
  assert.equal(sentListed?.replyToMessageId, escB.messageId);
  assert.equal(sentListed?.replyTo?.messageId, escB.messageId);
  assert.equal(sentListed?.replyTo?.issueNumber, 102);
});

test('inbound routing: routes wakeup envelope task: by targetIssueNumber or replyToMessageId, rejects cross-repo spoofing, and preserves native fallback', async (t) => {
  const env = makeTempEnv('gtd-inbound-route-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dir;
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    env.cleanup();
  });

  const cfg = setupSlackTestConfig(env, { dispatchEnabled: true });
  const db = new DispatchDb(env.dbPath);
  t.after(() => db.close());

  const sub = cfg.subscriptions[0];
  const account = cfg.channelAccounts[0];
  seedRepoItem(db, 'acme/app', 101, { title: 'Task A' });
  seedRepoItem(db, 'acme/app', 102, { title: 'Task B' });
  seedRepoItem(db, 'other/repo', 999, { title: 'Cross Repo Task' });

  db.upsertTaskChannelThread(
    {
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number: 101,
      subscriptionId: sub.id,
      provider: 'slack',
      channelId: 'C_CTRL',
      threadId: '1700.001',
    },
    5000
  );

  // Parent bot message belonging to #102
  db.upsertChannelMessages(sub.id, 'slack', 'C_CTRL', [
    {
      messageId: '1700.001',
      threadId: '',
      senderId: 'U_BOT',
      senderName: 'Control',
      botId: 'B_BOT',
      isBot: true,
      direction: 'outbound',
      text: 'Task A',
      raw: { source: 'escalation_push', repo: 'acme/app', issueNumber: 101 },
      createdAtMs: 1000,
    },
    {
      messageId: '1700.002',
      threadId: '1700.001',
      senderId: 'U_BOT',
      senderName: 'Control',
      botId: 'B_BOT',
      isBot: true,
      direction: 'outbound',
      text: 'Task B',
      raw: { source: 'escalation_push', repo: 'acme/app', issueNumber: 102 },
      createdAtMs: 2000,
    },
  ]);

  // 1. Pre-persisted ui_sent message (targetIssueNumber=102, replyToMessageId=1700.002) followed by Slack echo without raw metadata
  db.upsertChannelMessages(sub.id, 'slack', 'C_CTRL', [
    {
      messageId: '1700.003',
      threadId: '1700.001',
      senderId: 'U_BOSS',
      senderName: 'Boss',
      botId: '',
      isBot: false,
      direction: 'inbound',
      text: '[#102] 按建议推进',
      raw: {
        source: 'ui_sent',
        pendingEcho: true,
        repo: 'acme/app',
        targetIssueNumber: 102,
        replyToMessageId: '1700.002',
      },
      createdAtMs: 3000,
    },
  ]);

  const resDirect = await dispatchInboundChannelMessage({
    db,
    cfg,
    subscription: sub,
    account,
    provider: slackAdapter,
    msg: {
      channelId: 'C_CTRL',
      messageId: '1700.003',
      threadId: '1700.001',
      senderId: 'U_BOSS',
      senderName: 'Boss',
      botId: '',
      isBot: false,
      text: '[#102] 按建议推进',
      raw: { ts: '1700.003', user: 'U_BOSS' },
      createdAtMs: 3000,
    },
    drain: false,
  });
  assert.equal(resDirect.matched, true);
  const inboxDirect = db.getChannelInboxByEventKey(`ch:slack:${sub.id}:C_CTRL:1700.003`);
  assert.equal(parseControlChannelRef(inboxDirect.prompt)?.task, 'acme/app#102');
  assert.match(inboxDirect.prompt, /\nreply_to: 1700\.002\n/);

  // 2. Message carrying ONLY replyToMessageId=1700.002 (whose parent has raw.issueNumber=102) routes to acme/app#102
  await dispatchInboundChannelMessage({
    db,
    cfg,
    subscription: sub,
    account,
    provider: slackAdapter,
    msg: {
      channelId: 'C_CTRL',
      messageId: '1700.004',
      threadId: '1700.001',
      senderId: 'U_BOSS',
      senderName: 'Boss',
      botId: '',
      isBot: false,
      text: '就按这条推进',
      raw: { replyToMessageId: '1700.002' },
      createdAtMs: 4000,
    },
    drain: false,
  });
  const inboxReplyTo = db.getChannelInboxByEventKey(`ch:slack:${sub.id}:C_CTRL:1700.004`);
  assert.equal(parseControlChannelRef(inboxReplyTo.prompt)?.task, 'acme/app#102');
  assert.match(inboxReplyTo.prompt, /\nreply_to: 1700\.002\n/);

  // 3. Cross-repo target spoofing (other/repo #999) is strictly rejected and falls back to same-repo anchor (#101)
  await dispatchInboundChannelMessage({
    db,
    cfg,
    subscription: sub,
    account,
    provider: slackAdapter,
    msg: {
      channelId: 'C_CTRL',
      messageId: '1700.005',
      threadId: '1700.001',
      senderId: 'U_BOSS',
      senderName: 'Boss',
      botId: '',
      isBot: false,
      text: '跨仓测试',
      raw: { repo: 'other/repo', targetIssueNumber: 999 },
      createdAtMs: 5000,
    },
    drain: false,
  });
  const inboxCrossRepo = db.getChannelInboxByEventKey(`ch:slack:${sub.id}:C_CTRL:1700.005`);
  assert.equal(parseControlChannelRef(inboxCrossRepo.prompt)?.task, 'acme/app#101');
  assert.equal(inboxCrossRepo.prompt.includes('other/repo#999'), false);

  // 4. Native Slack reply without targetIssueNumber/replyToMessageId falls back to thread anchor (#101)
  await dispatchInboundChannelMessage({
    db,
    cfg,
    subscription: sub,
    account,
    provider: slackAdapter,
    msg: {
      channelId: 'C_CTRL',
      messageId: '1700.006',
      threadId: '1700.001',
      senderId: 'U_BOSS',
      senderName: 'Boss',
      botId: '',
      isBot: false,
      text: 'Slack 原生回复',
      raw: { ts: '1700.006' },
      createdAtMs: 6000,
    },
    drain: false,
  });
  const inboxNative = db.getChannelInboxByEventKey(`ch:slack:${sub.id}:C_CTRL:1700.006`);
  assert.equal(parseControlChannelRef(inboxNative.prompt)?.task, 'acme/app#101');
  assert.equal(inboxNative.prompt.includes('reply_to:'), false);

  // 5. Coalesced drainChannelInbox resolves target from queued messages in the thread
  const promptsDelivered = [];
  // Add a fresh targeted message so multiple pending items coalesce
  await dispatchInboundChannelMessage({
    db,
    cfg,
    subscription: sub,
    account,
    provider: slackAdapter,
    msg: {
      channelId: 'C_CTRL',
      messageId: '1700.007',
      threadId: '1700.001',
      senderId: 'U_BOSS',
      senderName: 'Boss',
      botId: '',
      isBot: false,
      text: '再补一条针对 102',
      raw: { repo: 'acme/app', targetIssueNumber: 102, replyToMessageId: '1700.002' },
      createdAtMs: 7000,
    },
    drain: false,
  });

  const drainRes = await drainChannelInbox(db, cfg, {
    subscriptionId: sub.id,
    secretsPath: env.secretsPath,
    fetchFn: async () => ({ ok: true, status: 200, headers: new Map(), json: async () => ({ ok: true }) }),
    execFn: async (_bin, args) => {
      const promptArg = (Array.isArray(args) ? args : []).find(
        (a) => typeof a === 'string' && a.includes('gtd: channel')
      );
      if (promptArg) promptsDelivered.push(promptArg);
      return { stdout: 'ok', stderr: '' };
    },
  });
  assert.equal(drainRes.dispatchedCount, 1);
  assert.equal(promptsDelivered.length, 1);
  assert.equal(parseControlChannelRef(promptsDelivered[0])?.task, 'acme/app#102');
  assert.match(promptsDelivered[0], /\nreply_to: 1700\.002\n/);
});

test('human-gate dismissal: targeted reply dismisses ONLY #A while leaving #B active, and untargeted Slack reply dismisses both', async (t) => {
  const env = makeTempEnv('gtd-gate-dismiss-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dir;
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    env.cleanup();
  });

  const cfg = setupSlackTestConfig(env);
  const db = new DispatchDb(env.dbPath);
  t.after(() => db.close());

  const sub = cfg.subscriptions[0];
  seedRepoItem(db, 'acme/app', 201, { title: 'Gate Sub-Issue A' });
  seedRepoItem(db, 'acme/app', 202, { title: 'Gate Sub-Issue B' });

  const T1 = 10_000;
  const T2 = 20_000;
  const T3 = 30_000;

  db.setLabelEpoch(sub.id, 'github.com|default|acme/app', 201, 'escalation:stage:human-gate', { isActive: true, epoch: 1 }, T1);
  db.setLabelEpoch(sub.id, 'github.com|default|acme/app', 202, 'escalation:stage:human-gate', { isActive: true, epoch: 1 }, T1);

  db.upsertTaskChannelThread({ scopeKey: 'github.com|default|acme/app', repo: 'acme/app', number: 201, subscriptionId: sub.id, provider: 'slack', channelId: 'C_CTRL', threadId: '1700.200' }, T1);
  db.upsertTaskChannelThread({ scopeKey: 'github.com|default|acme/app', repo: 'acme/app', number: 202, subscriptionId: sub.id, provider: 'slack', channelId: 'C_CTRL', threadId: '1700.200' }, T1 + 100);

  // Human replies specifically to #201 at T2
  db.upsertChannelMessages(sub.id, 'slack', 'C_CTRL', [
    {
      messageId: '1700.201',
      threadId: '1700.200',
      senderId: 'U_BOSS',
      senderName: 'Boss',
      botId: '',
      isBot: false,
      direction: 'inbound',
      text: '[#201] 同意推进 A',
      raw: { source: 'ui_sent', targetIssueNumber: 201, replyToMessageId: '1700.200' },
      createdAtMs: T2,
    },
  ]);

  const stateRuntime = createStateRuntime({
    hostAdapter: stubHostAdapter,
    sidecarWatch: { health: () => ({ running: false, status: 'stopped', lastTickAt: 0, lastError: '', updatedAt: 0, stale: false }) },
    slackOAuthManager: { getStatus: () => null },
    server: null,
  });

  const uiHarness = createUiTestHarness(t, { installGlobals: false, installTimers: false });
  const { buildBossTodos } = await uiHarness.loadBundle({
    exports: [`export { buildBossTodos } from '@/lib/boss-todos';`],
  });

  const state1 = stateRuntime.buildUiState(db, cfg, {});
  const t201 = state1.tasks.find((item) => item.number === 201);
  const t202 = state1.tasks.find((item) => item.number === 202);
  assert.equal(t201?.lastHumanReplyAt, T2, '#201 must record targeted reply timestamp T2');
  assert.equal(t202?.lastHumanReplyAt, 0, '#202 must NOT be dismissed by reply targeting #201');

  const todos1 = buildBossTodos({
    repo: 'acme/app',
    tasks: state1.tasks,
    subscriptions: cfg.subscriptions,
    taskChannelThreads: state1.taskChannelThreads,
  });
  assert.equal(todos1.some((td) => td.number === 201), false, '#201 should fade out from Boss Inbox');
  assert.equal(todos1.some((td) => td.number === 202), true, '#202 must remain in Boss Inbox');

  // Native Slack reply without targetIssueNumber at T3 dismisses remaining #202 as well
  db.upsertChannelMessages(sub.id, 'slack', 'C_CTRL', [
    {
      messageId: '1700.202',
      threadId: '1700.200',
      senderId: 'U_BOSS',
      senderName: 'Boss',
      botId: '',
      isBot: false,
      direction: 'inbound',
      text: '全部确认通过',
      raw: { ts: '1700.202' },
      createdAtMs: T3,
    },
  ]);

  const state2 = stateRuntime.buildUiState(db, cfg, {});
  assert.equal(state2.tasks.find((item) => item.number === 202)?.lastHumanReplyAt, T3);
  const todos2 = buildBossTodos({
    repo: 'acme/app',
    tasks: state2.tasks,
    subscriptions: cfg.subscriptions,
    taskChannelThreads: state2.taskChannelThreads,
  });
  assert.equal(todos2.some((td) => td.number === 202), false);
});

test('deriveThreadQuickReplies + ChannelThreadSheet UI: target-scoped quick replies, 回复此条 quote bar, cancel target, and auto-clear after send', async (t) => {
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = () => 0;
  t.after(() => {
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
  });

  const session = createUiTestHarness(t);
  const ui = await session.loadBundle({
    exports: [
      `export { ToastProvider } from '@/components/ui/toaster';`,
      `export { TooltipProvider } from '@/components/ui/tooltip';`,
      `export { ChannelThreadSheet } from '@/components/ChannelMessageShared';`,
      `export { deriveThreadQuickReplies } from '@/components/channel/quick-replies';`,
    ],
  });

  const msgA = {
    subscription_id: 'sub:acme__app:control',
    provider: 'slack',
    channel_id: 'C_CTRL',
    message_id: '1700.001',
    thread_id: '1700.001',
    sender_id: 'U_BOT',
    sender_name: 'Control',
    bot_id: 'B_BOT',
    is_bot: true,
    isSelfBot: true,
    direction: 'outbound',
    text: '子单 #301 需要确认方案',
    created_at_ms: 1000,
    replyCount: 1,
    latestReplyAtMs: 2000,
    linkedTask: { repo: 'acme/app', number: 301, kind: 'issue', title: 'Sub-Issue A', state: 'open' },
    inboxStatus: '',
    inboxId: null,
    inboxError: '',
    attachments: [],
    issueNumber: 301,
    quickReplies: ['推进 #301', '暂缓 #301'],
  };

  const msgB = {
    ...msgA,
    message_id: '1700.002',
    text: '子单 #302 出现审批阻塞，请拍板处理方案',
    created_at_ms: 2000,
    linkedTask: { repo: 'acme/app', number: 302, kind: 'issue', title: 'Sub-Issue B', state: 'open' },
    issueNumber: 302,
    quickReplies: ['批准 #302', '打回 #302'],
  };

  // Unit check: targetIssueNumber=301 picks #301 options even though #302 is newer
  assert.deepEqual(
    ui.deriveThreadQuickReplies({
      messages: [msgA, msgB],
      targetIssueNumber: 301,
      taskContext: { number: 301, stage: 'stage:human-gate', category: 'approval' },
    }),
    ['推进 #301', '暂缓 #301']
  );

  // Human reply targeting #302 hides #302 chips without hiding #301 chips
  const humanReplyB = {
    ...msgB,
    message_id: '1700.003',
    sender_id: 'U_BOSS',
    sender_name: 'Boss',
    bot_id: '',
    is_bot: false,
    isSelfBot: false,
    direction: 'inbound',
    text: '[#302] 批准 #302',
    created_at_ms: 3000,
    issueNumber: undefined,
    targetIssueNumber: 302,
    quickReplies: undefined,
    source: 'ui_sent',
  };
  assert.deepEqual(
    ui.deriveThreadQuickReplies({
      messages: [msgA, msgB, humanReplyB],
      targetIssueNumber: 302,
    }),
    []
  );
  assert.deepEqual(
    ui.deriveThreadQuickReplies({
      messages: [msgA, msgB, humanReplyB],
      targetIssueNumber: 301,
    }),
    ['推进 #301', '暂缓 #301']
  );

  // Mount ChannelThreadSheet with taskContext.number=301 in shared thread containing msgA (#301) and msgB (#302)
  const sendCalls = [];
  const callUiTool = async (name, args) => {
    if (name === 'ui_channel_list_messages') {
      return {
        messages: [msgA, msgB],
        hasMore: false,
        knownUsers: [],
      };
    }
    if (name === 'ui_channel_send_message') {
      sendCalls.push(args);
      return { ok: true, sent: { messageId: '1700.099', ...args } };
    }
    return {};
  };

  const mounted = await session.mount(
    (props) =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(
          ui.TooltipProvider,
          null,
          ui.createElement(ui.ChannelThreadSheet, props)
        )
      ),
    {
      open: true,
      onOpenChange: () => {},
      subscriptionId: 'sub:acme__app:control',
      channelId: 'C_CTRL',
      channelName: 'ctrl-acme-app',
      threadId: '1700.001',
      repo: 'acme/app',
      knownUsers: [],
      userAuth: {
        authorized: true,
        userId: 'U_BOSS',
        displayName: 'Boss',
        teamId: 'T_ATTR',
        scopes: ['chat:write'],
      },
      taskContext: {
        repo: 'acme/app',
        number: 301,
        kind: 'issue',
        title: 'Sub-Issue A',
        stage: 'stage:human-gate',
        category: 'approval',
        statusLabel: '待审批',
      },
      previews: {},
      onLoadAttachment: () => {},
      onPreviewImage: () => {},
      onEnsurePreviews: () => {},
      callUiTool,
    },
    { ui }
  );

  async function settleAsync(rounds = 8) {
    for (let i = 0; i < rounds; i += 1) {
      await Promise.resolve();
      mounted.settle();
    }
  }

  await settleAsync();

  // Initially scoped to #301: shows 针对 #301 回复 target badge & #301 quick replies
  assert.ok(mounted.textOf().includes('针对 #301 回复'));
  assert.ok(
    mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '推进 #301')[0],
    'Initial quick replies must match taskContext #301'
  );
  assert.equal(
    mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '批准 #302').length,
    0
  );

  // Click 回复此条 on msgB (#302) -> shows quote bar for #302 and switches quick replies to #302
  const replyButtons = mounted.findAll(
    (el) => el.tag === 'button' && el.props?.['aria-label'] === '回复此条'
  );
  assert.equal(replyButtons.length, 2, 'Each message row must render 回复此条 button');
  mounted.clickElement(replyButtons[1]);
  await settleAsync();

  const quoteBar = mounted.findAll((el) => el.props?.['data-slot'] === 'composer-reply-target')[0];
  assert.ok(quoteBar, 'Quote bar should appear above textarea after clicking 回复此条');
  assert.ok(mounted.textOf(quoteBar).includes('回复 #302:'));
  assert.ok(
    mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '批准 #302')[0],
    'Quick replies should switch to #302 when replyTarget is msgB'
  );

  // Cancel quote bar -> clears quote bar and returns to #301 target badge; cancel target badge too
  const clearQuoteBtn = mounted.findAll(
    (el) => el.tag === 'button' && el.props?.['aria-label'] === '取消引用回复'
  )[0];
  assert.ok(clearQuoteBtn);
  mounted.clickElement(clearQuoteBtn);
  await settleAsync();
  assert.equal(mounted.findAll((el) => el.props?.['data-slot'] === 'composer-reply-target').length, 0);

  const clearTargetBtn = mounted.findAll(
    (el) => el.tag === 'button' && el.props?.['aria-label'] === '取消目标任务'
  )[0];
  assert.ok(clearTargetBtn);
  mounted.clickElement(clearTargetBtn);
  await settleAsync();
  assert.equal(mounted.findAll((el) => el.props?.['data-slot'] === 'composer-target-issue').length, 0);

  // Re-select 回复此条 on msgB, type reply, send -> passes replyToMessageId & targetIssueNumber=302, then auto-clears quote bar
  const replyButtonsAgain = mounted.findAll(
    (el) => el.tag === 'button' && el.props?.['aria-label'] === '回复此条'
  );
  mounted.clickElement(replyButtonsAgain[1]);
  await settleAsync();

  const textarea = mounted.findAll((el) => el.tag === 'textarea')[0];
  mounted.changeValue(textarea, '确认按 B 方案执行');
  const sendBtn = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).includes('发送')
  )[0];
  assert.ok(sendBtn);
  mounted.clickElement(sendBtn);
  await settleAsync();

  assert.equal(sendCalls.length, 1);
  assert.equal(sendCalls[0].replyToMessageId, '1700.002');
  assert.equal(sendCalls[0].targetIssueNumber, 302);
  assert.equal(sendCalls[0].threadId, '1700.001');
  assert.equal(
    mounted.findAll((el) => el.props?.['data-slot'] === 'composer-reply-target').length,
    0,
    'Quote bar must auto-clear after successful send'
  );
});
