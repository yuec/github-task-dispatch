import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../src/cli/run-cli.mjs';
import { registerChannelMessageActions } from '../src/server/actions/channel-messages.mjs';
import { sendControlChannelMessage, setChannelSecret } from '../src/shared/channels/index.mjs';
import { createDefaultConfig, saveConfig, upsertChannelAccount } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import { createUiTestHarness } from './helpers/ui-harness.mjs';

function makeTempEnv(prefix = 'gtd-quick-replies-') {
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

function makeBotMsg(text, extra = {}) {
  return {
    subscription_id: 'sub:acme__app:control',
    provider: 'slack',
    channel_id: 'C_CTRL',
    message_id: '1700.001',
    thread_id: '1700.001',
    sender_id: 'B_BOT',
    sender_name: 'CtrlBot',
    bot_id: 'B_BOT',
    is_bot: true,
    isSelfBot: true,
    direction: 'outbound',
    text,
    created_at_ms: 1000,
    replyCount: 0,
    latestReplyAtMs: 0,
    linkedTask: null,
    inboxStatus: '',
    inboxId: null,
    inboxError: '',
    attachments: [],
    ...extra,
  };
}

function makeHumanMsg(text, extra = {}) {
  return {
    subscription_id: 'sub:acme__app:control',
    provider: 'slack',
    channel_id: 'C_CTRL',
    message_id: '1700.002',
    thread_id: '1700.001',
    sender_id: 'U_BOSS',
    sender_name: 'Boss',
    bot_id: '',
    is_bot: false,
    isSelfBot: false,
    direction: 'inbound',
    text,
    created_at_ms: 2000,
    replyCount: 0,
    latestReplyAtMs: 0,
    linkedTask: null,
    inboxStatus: '',
    inboxId: null,
    inboxError: '',
    attachments: [],
    ...extra,
  };
}

async function loadQuickReplyUiBundle(session) {
  return session.loadBundle({
    exports: [
      `export { ToastProvider } from '@/components/ui/toaster';`,
      `export { TooltipProvider } from '@/components/ui/tooltip';`,
      `export { ChannelThreadSheet } from '@/components/ChannelMessageShared';`,
      `export { deriveThreadQuickReplies, normalizeQuickReplyOptions } from '@/components/channel/quick-replies';`,
    ],
  });
}

test('deriveThreadQuickReplies: structured priority, human hide, deterministic extraction, closed hide, dedupe/cap, and safe fallback', async (t) => {
  const session = createUiTestHarness(t, { installGlobals: false, installTimers: false });
  const ui = await loadQuickReplyUiBundle(session);
  const { deriveThreadQuickReplies, normalizeQuickReplyOptions } = ui;

  // 1. Structured quickReplies takes top priority over text extraction and fallback
  assert.deepEqual(
    deriveThreadQuickReplies({
      messages: [
        makeBotMsg('请明确回复「文本选项A」或「文本选项B」', {
          quickReplies: ['强制先开 #129', '按前置顺序等待 #126'],
        }),
      ],
      taskContext: { stage: 'stage:blocked', category: 'blocked' },
    }),
    ['强制先开 #129', '按前置顺序等待 #126']
  );

  // Supports raw.quickReplies as well, with deduplication, whitespace trim, length <= 60, max 4 cap
  const over60 = 'A'.repeat(70);
  const resCap = deriveThreadQuickReplies({
    messages: [
      makeBotMsg('决策', {
        raw: {
          quickReplies: ['  选项一  ', '选项一', '', '选项二', '选项三', over60, '选项五'],
        },
      }),
    ],
  });
  assert.equal(resCap.length, 4);
  assert.deepEqual(resCap.slice(0, 3), ['选项一', '选项二', '选项三']);
  assert.equal(resCap[3].length, 60);

  // 2. Latest valid message from human hides quick replies (even under approval/blocked stage)
  assert.deepEqual(
    deriveThreadQuickReplies({
      messages: [
        makeBotMsg('请审批', { quickReplies: ['同意方案 A', '暂缓'] }),
        makeHumanMsg('已按方案 A 处理', { created_at_ms: 2000 }),
      ],
      taskContext: { stage: 'stage:human-gate', category: 'approval' },
    }),
    []
  );

  // Also hides when latest message has raw.source === 'ui_sent' even if is_bot flag was legacy true
  assert.deepEqual(
    deriveThreadQuickReplies({
      messages: [
        makeBotMsg('请审批', { quickReplies: ['同意方案 A'] }),
        makeBotMsg('确认', {
          message_id: '1700.003',
          created_at_ms: 3000,
          raw: { source: 'ui_sent' },
        }),
      ],
      taskContext: { stage: 'stage:human-gate', category: 'approval' },
    }),
    []
  );

  // Trailing blank message without attachments/text is ignored; earlier human/bot message governs
  assert.deepEqual(
    deriveThreadQuickReplies({
      messages: [
        makeBotMsg('请确认是否继续', { quickReplies: ['继续推进'] }),
        makeHumanMsg('   ', { message_id: '1700.004', created_at_ms: 4000, attachments: [] }),
      ],
    }),
    ['继续推进']
  );

  // Slack-synced Bot message (is_bot: true, direction: 'inbound', no ui_sent source) is still treated as Bot message
  assert.deepEqual(
    deriveThreadQuickReplies({
      messages: [
        makeBotMsg('请明确回复「继续」或「暂停」', {
          direction: 'inbound',
          is_bot: true,
          isSelfBot: true,
        }),
      ],
    }),
    ['继续', '暂停']
  );

  // 3. Quoted reply commands extraction & placeholder filtering
  assert.deepEqual(
    deriveThreadQuickReplies({
      messages: [
        makeBotMsg('请明确回复「强制先开 #129」或「按前置顺序推进」'),
      ],
    }),
    ['强制先开 #129', '按前置顺序推进']
  );

  assert.deepEqual(
    deriveThreadQuickReplies({
      messages: [
        makeBotMsg('确认发布请回复“确认合并”，如有修改请回复“暂缓：<说明>”'),
      ],
    }),
    ['确认合并', '暂缓：<说明>']
  );

  assert.deepEqual(
    deriveThreadQuickReplies({
      messages: [
        makeBotMsg('如需补充原因请回复「...」或回复「<你的意见>」，否则回复「无需修改」'),
      ],
    }),
    ['无需修改']
  );

  // Past-tense "已回复「...」" must not trigger extraction
  assert.deepEqual(
    deriveThreadQuickReplies({
      messages: [makeBotMsg('我已回复「收到」给研发同学，当前无需人工决策。')],
      taskContext: { stage: 'stage:human-gate', category: 'approval' },
    }),
    []
  );

  // 4. Enumerated paired options extraction (1A/1B, 选项 1/2, 方案 1/2)
  assert.deepEqual(
    deriveThreadQuickReplies({
      messages: [
        makeBotMsg('前置依赖 #126 尚未合入，请选择：\n- 1A：按前置顺序等待 #126 合入\n- 1B：强制跳过依赖先开 #128'),
      ],
      taskContext: { stage: 'stage:blocked', category: 'blocked' },
    }),
    ['1A：按前置顺序等待 #126 合入', '1B：强制跳过依赖先开 #128']
  );

  assert.deepEqual(
    deriveThreadQuickReplies({
      messages: [
        makeBotMsg('请拍板：1A / 1B'),
      ],
    }),
    ['1A', '1B']
  );

  assert.deepEqual(
    deriveThreadQuickReplies({
      messages: [
        makeBotMsg('当前有两个方案：\n- 方案 1：仅更新 UI 逻辑\n- 方案 2：同步调整 CLI 参数'),
      ],
    }),
    ['方案 1：仅更新 UI 逻辑', '方案 2：同步调整 CLI 参数']
  );

  // 5. No-decision / closed phrases hide quick replies even when taskContext is stale
  for (const closedText of [
    '该 PR 已完成验证，无需人工决策。',
    '问题已自动恢复，无需介入。',
    'PR #128 已合入 main 分支。',
    '本任务已完结。',
  ]) {
    assert.deepEqual(
      deriveThreadQuickReplies({
        messages: [makeBotMsg(closedText)],
        taskContext: { stage: 'stage:human-gate', category: 'approval' },
      }),
      [],
      `Expected [] for closed phrase: ${closedText}`
    );
  }

  // 6. Minimal safe fallback (no obsolete hardcoded buttons)
  const gateFallback = deriveThreadQuickReplies({
    messages: [makeBotMsg('Task #118 等待确认。')],
    taskContext: { stage: 'stage:human-gate', category: 'approval' },
  });
  assert.deepEqual(gateFallback, ['按当前建议推进', '补充说明：']);
  assert.equal(gateFallback.includes('打回返工：'), false);
  assert.equal(gateFallback.includes('同意推进'), false);

  const blockedFallback = deriveThreadQuickReplies({
    messages: [makeBotMsg('被上游 PR 阻塞。')],
    taskContext: { stage: 'stage:blocked', category: 'blocked' },
  });
  assert.deepEqual(blockedFallback, ['补充说明：']);
  assert.equal(blockedFallback.includes('打回返工：'), false);
  assert.equal(blockedFallback.includes('已解除阻塞，继续推进'), false);

  // Non-actionable stage without extraction returns []
  assert.deepEqual(
    deriveThreadQuickReplies({
      messages: [makeBotMsg('正在运行单元测试。')],
      taskContext: { stage: 'stage:work' },
    }),
    []
  );

  // 7. noDecision flag suppresses both structured quickReplies and earlier Bot options (even under human-gate)
  assert.deepEqual(
    deriveThreadQuickReplies({
      messages: [
        makeBotMsg('请决策', { quickReplies: ['方案A', '方案B'], created_at_ms: 1000 }),
        makeBotMsg('已自动解除，无需介入', {
          message_id: '1700.005',
          created_at_ms: 2000,
          noDecision: true,
        }),
      ],
      taskContext: { stage: 'stage:human-gate', category: 'approval', statusLabel: '需人工审批' },
    }),
    []
  );

  // 8. Narrowed isHumanGateContext: pending-choice category:'approval' without human-gate must NOT inject fallback chips on empty/failed load
  assert.deepEqual(
    deriveThreadQuickReplies({
      messages: [],
      taskContext: { category: 'approval', statusLabel: '待选择' },
    }),
    []
  );
  assert.deepEqual(
    deriveThreadQuickReplies({
      messages: [],
      taskContext: { category: 'approval', statusLabel: '需人工审批' },
    }),
    ['按当前建议推进', '补充说明：']
  );

  // 9. Placeholder parity with decision-options.mjs (including numbered prefixes & U+00B7)
  assert.deepEqual(
    deriveThreadQuickReplies({
      messages: [
        makeBotMsg('选择', {
          quickReplies: ['文案', '选项', '[推荐]', '<xxx>', '...', '具体执行方案'],
        }),
      ],
    }),
    ['具体执行方案']
  );
  const { normalizeQuickReplies } = await import('../src/shared/channels/engine/decision-options.mjs');
  const driftSample = ['1. 文案', '2. 选项', '1) ...', 'foo\u00b7bar'];
  assert.deepEqual(normalizeQuickReplyOptions(driftSample), ['foo | bar']);
  assert.deepEqual(normalizeQuickReplyOptions(driftSample), normalizeQuickReplies(driftSample));

  // 10. Pure channel thread (effectiveTargetNum === 0) backtracks past plain Bot follow-up notes,
  //     stopping on human reply, noDecision: true, or NO_DECISION_RE
  assert.deepEqual(
    deriveThreadQuickReplies({
      messages: [
        makeBotMsg('请确认是否启用巡检', {
          message_id: '400.1',
          thread_id: '400.1',
          created_at_ms: 1000,
          quickReplies: ['Yes', 'No'],
        }),
        makeBotMsg('补充说明：当前巡检频率为每小时一次', {
          message_id: '400.2',
          thread_id: '400.1',
          created_at_ms: 2000,
        }),
      ],
    }),
    ['Yes', 'No']
  );
  assert.deepEqual(
    deriveThreadQuickReplies({
      messages: [
        makeBotMsg('请确认是否启用巡检', {
          message_id: '400.1',
          thread_id: '400.1',
          created_at_ms: 1000,
          quickReplies: ['Yes', 'No'],
        }),
        makeHumanMsg('已确认', {
          message_id: '400.2',
          thread_id: '400.1',
          created_at_ms: 2000,
        }),
        makeBotMsg('后续状态补充', {
          message_id: '400.3',
          thread_id: '400.1',
          created_at_ms: 3000,
        }),
      ],
    }),
    []
  );
  assert.deepEqual(
    deriveThreadQuickReplies({
      messages: [
        makeBotMsg('请确认是否启用巡检', {
          message_id: '400.1',
          thread_id: '400.1',
          created_at_ms: 1000,
          quickReplies: ['Yes', 'No'],
        }),
        makeBotMsg('自动恢复', {
          message_id: '400.2',
          thread_id: '400.1',
          created_at_ms: 2000,
          noDecision: true,
        }),
        makeBotMsg('后续状态补充', {
          message_id: '400.3',
          thread_id: '400.1',
          created_at_ms: 3000,
        }),
      ],
    }),
    []
  );

  // 11. Task thread (#701) dismisses when subsequent unnumbered Bot message carries noDecision: true
  assert.deepEqual(
    deriveThreadQuickReplies({
      messages: [
        makeBotMsg('请选择 #701 方案', {
          message_id: '500.1',
          thread_id: '500.1',
          issueNumber: 701,
          created_at_ms: 1000,
          quickReplies: ['Opt A', 'Opt B'],
        }),
        makeBotMsg('整条线程已完结', {
          message_id: '500.2',
          thread_id: '500.1',
          created_at_ms: 2000,
          noDecision: true,
        }),
      ],
      taskContext: { number: 701, category: 'approval', statusLabel: '待选择' },
    }),
    []
  );
  assert.deepEqual(
    deriveThreadQuickReplies({
      messages: [
        makeBotMsg('请选择 #701 方案', {
          message_id: '500.1',
          thread_id: '500.1',
          issueNumber: 701,
          created_at_ms: 1000,
          quickReplies: ['Opt A', 'Opt B'],
        }),
        makeBotMsg('整条线程已完结', {
          message_id: '500.2',
          thread_id: '500.1',
          created_at_ms: 2000,
          noDecision: true,
        }),
        makeBotMsg('补充日志 #701', {
          message_id: '500.3',
          thread_id: '500.1',
          issueNumber: 701,
          created_at_ms: 3000,
        }),
      ],
      taskContext: { number: 701, category: 'approval', statusLabel: '待选择' },
    }),
    []
  );
  assert.deepEqual(
    deriveThreadQuickReplies({
      messages: [
        makeBotMsg('旧消息无需决策', {
          message_id: '500.0',
          thread_id: '500.1',
          created_at_ms: 500,
          noDecision: true,
        }),
        makeBotMsg('请选择 #701 新方案', {
          message_id: '500.1',
          thread_id: '500.1',
          issueNumber: 701,
          created_at_ms: 1000,
          quickReplies: ['Opt A', 'Opt B'],
        }),
      ],
      taskContext: { number: 701, category: 'approval', statusLabel: '待选择' },
    }),
    ['Opt A', 'Opt B']
  );
});

test('channel send --option syncs numbered options to Slack text idempotently, persists raw.quickReplies, survives refresh, and exposes sanitized quickReplies to UI', async (t) => {
  const env = makeTempEnv('gtd-opt-cli-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dir;
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    env.cleanup();
  });

  setChannelSecret('acct-opt', { botToken: 'xoxb-mock-opt-token', appId: 'A_OPT' }, env.secretsPath);
  let cfg = createDefaultConfig();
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
    id: 'acct-opt',
    provider: 'slack',
    label: 'Acme Slack',
    accountId: 'U_BOT',
    botId: 'B_BOT',
    appId: 'A_OPT',
    accountName: 'Control',
    tokenMask: 'xoxb-***oken',
    scopes: ['channels:history', 'chat:write'],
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
      accountId: 'acct-opt',
      channelId: 'C_OPT',
      channelName: 'ctrl-acme-app',
      triggerMode: 'mention',
      notifyOnEscalation: true,
    },
  });
  saveConfig(cfg, env.cfgPath);

  const db = new DispatchDb(env.dbPath);
  t.after(() => db.close());

  // 1. CLI --option dry-run appends numbered options to outbound text and preserves comma-containing options
  const dryRes = await runCli(
    [
      'channel',
      'send',
      '--sub',
      'sub:acme__app:control',
      '--text',
      '请确认 #128 处理策略',
      '--option',
      '方案A，先等 #126',
      '--option',
      '方案B：强制先开 #128',
      '--option',
      '方案A，先等 #126',
      '--dry-run',
    ],
    { configPath: env.cfgPath, secretsPath: env.secretsPath }
  );
  assert.equal(dryRes.data.dryRun, true);
  assert.equal(
    dryRes.data.text,
    '请确认 #128 处理策略\n\n1. 方案A，先等 #126\n2. 方案B：强制先开 #128'
  );
  assert.deepEqual(dryRes.data.quickReplies, ['方案A，先等 #126', '方案B：强制先开 #128']);

  // Idempotent when body already ends with identical numbered block
  const dryIdempotent = await runCli(
    [
      'channel',
      'send',
      '--sub',
      'sub:acme__app:control',
      '--text',
      '请确认 #128 处理策略\n\n1. 方案A，先等 #126\n2. 方案B：强制先开 #128',
      '--option',
      '1. 方案A，先等 #126',
      '--option',
      '2. 方案B：强制先开 #128',
      '--dry-run',
    ],
    { configPath: env.cfgPath, secretsPath: env.secretsPath }
  );
  assert.equal(
    dryIdempotent.data.text,
    '请确认 #128 处理策略\n\n1. 方案A，先等 #126\n2. 方案B：强制先开 #128'
  );

  // 2. Engine sendControlChannelMessage sends clean text to Slack API and persists raw.quickReplies locally
  const postedPayloads = [];
  const mockFetch = async (url, init) => {
    const u = String(url);
    if (u.includes('chat.postMessage')) {
      const body = JSON.parse(String(init?.body || '{}'));
      postedPayloads.push(body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          channel: 'C_OPT',
          ts: '1700000900.000100',
          message: {
            ts: '1700000900.000100',
            thread_ts: '1700000900.000100',
            text: body.text,
            bot_id: 'B_BOT',
          },
        }),
      };
    }
    throw new Error(`Unexpected fetch URL: ${u}`);
  };

  const sentRes = await sendControlChannelMessage(db, cfg, {
    subscriptionId: 'sub:acme__app:control',
    text: '请决策是否先开 #128',
    options: [
      '先等 #126 合入',
      '强制先开 #128',
      '先等 #126 合入',
      '暂缓处理',
      '关闭此单',
      '第五个应被截断',
    ],
    fetchFn: mockFetch,
    secretsPath: env.secretsPath,
  });

  assert.equal(sentRes.ok, true);
  assert.equal(postedPayloads.length, 1);
  assert.equal(
    postedPayloads[0].text,
    '请决策是否先开 #128\n\n1. 先等 #126 合入\n2. 强制先开 #128\n3. 暂缓处理\n4. 关闭此单'
  );
  assert.equal(postedPayloads[0].text.includes('第五个应被截断'), false);
  assert.equal(postedPayloads[0].quickReplies, undefined);

  // Subsequent Slack sync upsert lacking quickReplies must preserve raw.quickReplies
  db.upsertChannelMessages('sub:acme__app:control', 'slack', 'C_OPT', [
    {
      messageId: '1700000900.000100',
      threadId: '1700000900.000100',
      senderId: 'U_BOT',
      senderName: 'Control',
      botId: 'B_BOT',
      isBot: true,
      direction: 'inbound',
      text: '请决策是否先开 #128',
      raw: { ts: '1700000900.000100', bot_id: 'B_BOT' },
      createdAtMs: 1700000900100,
    },
  ]);

  const stored = db.listChannelMessages({
    subscriptionId: 'sub:acme__app:control',
    provider: 'slack',
    channelId: 'C_OPT',
  });
  assert.equal(stored.length, 1);
  assert.deepEqual(stored[0].raw.quickReplies, [
    '先等 #126 合入',
    '强制先开 #128',
    '暂缓处理',
    '关闭此单',
  ]);
  assert.equal(stored[0].raw.source, 'agent_sent');

  // 3. ui_channel_list_messages exposes sanitized quickReplies & source without leaking raw object
  const actions = new Map();
  registerChannelMessageActions(
    (name, _meta, handler) => {
      actions.set(name, handler);
    },
    {
      stateRuntime: {
        resolveCallConversationIdentity: () => ({ convId: '' }),
        detectWorkspaceContext: async () => null,
        buildStateForCall: async () => ({}),
      },
    }
  );
  const listHandler = actions.get('ui_channel_list_messages');
  assert.ok(listHandler);

  // Put a token-shaped string into raw.quickReplies to confirm safeChannelText redacts it
  db.upsertChannelMessages('sub:acme__app:control', 'slack', 'C_OPT', [
    {
      messageId: '1700000900.000200',
      threadId: '1700000900.000100',
      senderId: 'U_BOT',
      senderName: 'Control',
      botId: 'B_BOT',
      isBot: true,
      direction: 'outbound',
      text: '安全测试',
      raw: {
        source: 'agent_sent',
        secretLeak: 'do-not-expose',
        quickReplies: ['同意', '忽略 xoxb-mock-token-value'],
      },
      createdAtMs: Date.now() + 1000,
    },
  ]);

  const uiRes = await listHandler({
    subscriptionId: 'sub:acme__app:control',
    threadId: '1700000900.000100',
    refresh: false,
  });
  const payload = JSON.parse(uiRes.content[0].text);
  assert.equal(payload.messages.length, 2);
  assert.deepEqual(payload.messages[0].quickReplies, [
    '先等 #126 合入',
    '强制先开 #128',
    '暂缓处理',
    '关闭此单',
  ]);
  assert.deepEqual(payload.messages[1].quickReplies, ['同意', '忽略 [REDACTED_TOKEN]']);
  assert.equal(payload.messages[0].source, 'agent_sent');
  assert.equal(payload.messages[0].raw, undefined);
  assert.equal(payload.messages[1].raw, undefined);
  assert.equal(JSON.stringify(payload.messages[1]).includes('do-not-expose'), false);
  assert.equal(JSON.stringify(payload.messages[1]).includes('xoxb-mock-token-value'), false);
  assert.equal(payload.messages[0].noDecision, undefined);

  // Verify raw.noDecision === true is exposed cleanly as noDecision: true
  db.upsertChannelMessages('sub:acme__app:control', 'slack', 'C_OPT', [
    {
      messageId: '1700000900.000300',
      threadId: '1700000900.000100',
      senderId: 'U_BOT',
      senderName: 'Control',
      botId: 'B_BOT',
      isBot: true,
      direction: 'outbound',
      text: '已恢复，无需决策',
      raw: { source: 'agent_sent', noDecision: true },
      createdAtMs: Date.now() + 2000,
    },
  ]);
  const uiResNoDecision = await listHandler({
    subscriptionId: 'sub:acme__app:control',
    threadId: '1700000900.000100',
    refresh: false,
  });
  const payloadNoDecision = JSON.parse(uiResNoDecision.content[0].text);
  assert.equal(payloadNoDecision.messages[2].noDecision, true);
});

test('UI: ChannelThreadSheet renders dynamic quickReplies, hides bar when empty/human-replied, and prefills without auto-send', async (t) => {
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = () => 0;
  t.after(() => {
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
  });
  const session = createUiTestHarness(t);
  const ui = await loadQuickReplyUiBundle(session);

  let currentMessages = [
    makeBotMsg('请拍板 #128 处理方案', {
      quickReplies: ['按前置顺序等待 #126', '强制先开 #128'],
    }),
  ];
  const sendCalls = [];

  const callUiTool = async (name, args) => {
    if (name === 'ui_channel_list_messages') {
      return {
        messages: currentMessages,
        hasMore: false,
        knownUsers: [],
      };
    }
    if (name === 'ui_channel_send_message') {
      sendCalls.push(args);
      return { ok: true };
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
      taskContext: {
        repo: 'acme/app',
        number: 128,
        kind: 'issue',
        title: 'Dynamic quick replies',
        stage: 'stage:blocked',
        category: 'blocked',
        statusLabel: '阻塞',
      },
      previews: {},
      onLoadAttachment: () => {},
      onPreviewImage: () => {},
      onEnsurePreviews: () => {},
      callUiTool,
    },
    { ui }
  );

  async function settleAsync(rounds = 6) {
    for (let i = 0; i < rounds; i += 1) {
      await Promise.resolve();
      mounted.settle();
    }
  }

  await settleAsync();

  // 1. Dynamic structured options render (replacing old hardcoded buttons)
  const chipA = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).trim() === '按前置顺序等待 #126'
  )[0];
  const chipB = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).trim() === '强制先开 #128'
  )[0];
  assert.ok(chipA, 'Structured quick reply chip A should render');
  assert.ok(chipB, 'Structured quick reply chip B should render');
  assert.equal(mounted.textOf().includes('打回返工：'), false);
  assert.equal(mounted.textOf().includes('已解除阻塞，继续推进'), false);

  // 2. Clicking chip ONLY prefills textarea, never auto-sends
  mounted.clickElement(chipB);
  assert.equal(sendCalls.length, 0, 'Clicking dynamic quick reply chip must NOT auto-send');
  const textarea = mounted.findAll((el) => el.tag === 'textarea')[0];
  assert.ok(textarea);
  assert.equal(textarea.props?.value, '强制先开 #128');

  // 3. When human sends a reply (latest message is human), quick reply bar hides automatically
  currentMessages = [
    ...currentMessages,
    makeHumanMsg('强制先开 #128', { raw: { source: 'ui_sent' } }),
  ];
  const refreshBtn = mounted.findAll(
    (el) => el.tag === 'button' && el.props?.['aria-label'] === '同步 Slack 线程'
  )[0];
  assert.ok(refreshBtn);
  mounted.clickElement(refreshBtn);
  await settleAsync();

  assert.equal(
    mounted.textOf().includes('快捷回复'),
    false,
    'Quick reply bar must hide when latest thread message is from human'
  );
  assert.equal(
    mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '强制先开 #128').length,
    0
  );

  // 4. When Bot follows up with quoted reply instructions, chips re-appear from text extraction
  currentMessages = [
    ...currentMessages,
    makeBotMsg('请确认：回复「合并 PR #128」或「延后发布」', {
      message_id: '1700.003',
      created_at_ms: 3000,
    }),
  ];
  const refreshBtn2 = mounted.findAll(
    (el) => el.tag === 'button' && el.props?.['aria-label'] === '同步 Slack 线程'
  )[0];
  mounted.clickElement(refreshBtn2);
  await settleAsync();

  assert.ok(
    mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '合并 PR #128')[0],
    'Extracted quick reply chip 合并 PR #128 should render'
  );
  assert.ok(
    mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '延后发布')[0],
    'Extracted quick reply chip 延后发布 should render'
  );

  // 5. When Bot marks thread closed / no decision needed, quick reply bar hides again
  currentMessages = [
    ...currentMessages,
    makeBotMsg('PR #128 已合入 main，无需人工决策。', {
      message_id: '1700.004',
      created_at_ms: 4000,
    }),
  ];
  const refreshBtn3 = mounted.findAll(
    (el) => el.tag === 'button' && el.props?.['aria-label'] === '同步 Slack 线程'
  )[0];
  mounted.clickElement(refreshBtn3);
  await settleAsync();

  assert.equal(
    mounted.textOf().includes('快捷回复'),
    false,
    'Quick reply bar must hide when latest Bot message indicates no decision / closed'
  );
});
