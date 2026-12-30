import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { countFileLines } from '../scripts/static-hygiene.mjs';
import { parseArgs } from '../src/cli/commands.mjs';
import { runCli } from '../src/cli/run-cli.mjs';
import {
  DECISION_OPTIONS_MATRIX,
  MAX_QUICK_REPLY_LENGTH,
  MAX_SLACK_INITIAL_COMMENT_LENGTH,
  UNKNOWN_BLOCK_NOTICE,
  appendNumberedOptionsToText,
  assertDecisionOptions,
  formatControlEscalationMessage,
  getDefaultDecisionOptions,
  isPlaceholderOption,
  normalizeQuickReplies,
  pushControlEscalationsForRepo,
  relayAssistantChannelReply,
  resolveDecisionSplitLabel,
  sendControlChannelMessage,
  setChannelSecret,
} from '../src/shared/channels/index.mjs';
import { createDefaultConfig, normalizeConfig, saveConfig, upsertChannelAccount } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import { buildFactoryScaffoldFiles } from '../src/shared/factory-init.mjs';
import { githubSecretKey } from '../src/shared/github-accounts.mjs';
import { evaluateAndDispatchRepo } from '../src/shared/orchestrator.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function makeTempEnv(prefix = 'gtd-dec-opts-') {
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

function setupSlackControlEnv(env, repo = 'acme/guard-repo', { notifyOnEscalation = true } = {}) {
  const scopeKey = `github.com|default|${repo}`;
  setChannelSecret('acct-guard', { botToken: 'xoxb-mock-guard-token', appId: 'A_GUARD' }, env.secretsPath);
  let cfg = createDefaultConfig();
  cfg.dispatchEnabled = false;
  cfg.notifyDesktop = false;
  cfg.repos.push({
    id: `repo:${repo}`,
    repo,
    scopeKey,
    gitHost: 'github.com',
    accountId: 'default',
    alias: 'guard',
    localPath: '',
    enabled: true,
    factoryConfigPath: '',
    allowSelfWakeMarkers: true,
  });
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-guard',
    provider: 'slack',
    label: 'Guard Slack',
    accountId: 'U_BOT',
    botId: 'B_BOT',
    appId: 'A_GUARD',
    accountName: 'Control',
    tokenMask: 'xoxb-***oken',
    scopes: ['channels:history', 'chat:write', 'files:write'],
  }).config;
  const sub = {
    id: `sub:${repo.replace('/', '__')}:control`,
    repo,
    scopeKey,
    gitHost: 'github.com',
    accountId: 'default',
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
      accountId: 'acct-guard',
      channelId: 'C_GUARD',
      channelName: 'ctrl-guard',
      triggerMode: 'mention',
      notifyOnEscalation,
    },
  };
  cfg.subscriptions.push(sub);
  cfg = normalizeConfig(cfg);
  saveConfig(cfg, env.cfgPath);
  const db = new DispatchDb(env.dbPath);
  return { db, cfg, sub, repo, scopeKey };
}

test('AC-1: decision-options matrix covers all alert kinds/stages/aliases and unknown fallback with zero placeholders or U+00B7', () => {
  const keys = [
    'rework_limit_exceeded',
    'inflight_dependency_added',
    'pr_misplaced_work',
    'dependency_cycle',
    'cycle',
    'github_identity_mismatch',
    'identity_audit',
    'lease_watchdog_exhausted',
    'lease_watchdog',
    'stage:human-gate',
    'stage:blocked',
    'unknown',
    'totally_unrecognized_kind',
  ];

  for (const key of keys) {
    const opts = getDefaultDecisionOptions(key, {
      item: { number: 88 },
      branchHint: 'work/issue-88',
      extra: {
        number: 88,
        blockedByOpen: [{ number: 87 }],
        linkedIssueNumbers: [86],
      },
    });
    assert.ok(opts.length >= 2 && opts.length <= 4, `${key} must return 2-4 options`);
    assert.equal(opts[0].startsWith('[推荐]'), true, `${key} first option must start with [推荐]`);
    for (const opt of opts) {
      assert.ok(Array.from(opt).length <= MAX_QUICK_REPLY_LENGTH, `${key} option exceeds 60 chars: ${opt}`);
      assert.equal(isPlaceholderOption(opt), false, `${key} option must not be placeholder: ${opt}`);
      assert.equal(opt.includes('\u00b7'), false, `${key} option must not contain U+00B7`);
    }
  }

  for (const canonical of Object.keys(DECISION_OPTIONS_MATRIX)) {
    const list = DECISION_OPTIONS_MATRIX[canonical];
    assert.ok(list.length >= 2 && list.length <= 4, `matrix.${canonical} must have 2-4 entries`);
    assert.equal(list[0].startsWith('[推荐]'), true, `matrix.${canonical}[0] must start with [推荐]`);
  }

  assert.equal(resolveDecisionSplitLabel('lease_watchdog_exhausted'), '租约看门狗熔断告警');
  assert.equal(resolveDecisionSplitLabel('lease_watchdog'), '租约看门狗熔断告警');
  assert.equal(resolveDecisionSplitLabel('cycle'), 'DAG 循环依赖告警');
  assert.equal(resolveDecisionSplitLabel('identity_audit'), 'GitHub 身份校验异常');

  // Unknown escalation message explicitly notes Control context diagnosis needed
  const unknownMsg = formatControlEscalationMessage(
    { repo: 'acme/guard-repo', number: 99, kind: 'issue', title: 'Mystery block' },
    { stage: 'stage:blocked' },
    []
  );
  assert.match(unknownMsg, new RegExp(UNKNOWN_BLOCK_NOTICE));
  assert.equal(unknownMsg.includes('\u00b7'), false);
});

test('AC-2 & AC-3: fail-closed MISSING_DECISION_OPTIONS, exemptions, --no-decision vs --decision=false, and parameter conflicts', async (t) => {
  const env = makeTempEnv('gtd-dec-gate-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dir;
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    env.cleanup();
  });

  const { db, cfg, sub, repo, scopeKey } = setupSlackControlEnv(env);
  db.upsertRepoItem({
    scopeKey,
    repo,
    number: 10,
    kind: 'issue',
    title: 'Normal work item',
    state: 'open',
    stage: 'stage:work',
    labels: ['stage:work'],
  });
  db.upsertRepoItem({
    scopeKey,
    repo,
    number: 11,
    kind: 'issue',
    title: 'Blocked item',
    state: 'open',
    stage: 'stage:blocked',
    labels: ['stage:blocked'],
  });
  db.upsertRepoItem({
    scopeKey,
    repo,
    number: 12,
    kind: 'issue',
    title: 'Gate item',
    state: 'open',
    stage: 'stage:human-gate',
    labels: ['stage:human-gate'],
  });

  let fetchCalls = 0;
  const postedBodies = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    fetchCalls += 1;
    const u = String(url);
    if (u.includes('chat.postMessage')) {
      const body = JSON.parse(String(init.body || '{}'));
      postedBodies.push(body);
      return new Response(
        JSON.stringify({
          ok: true,
          channel: body.channel,
          ts: `1700.99.${fetchCalls}`,
          message: { ts: `1700.99.${fetchCalls}`, thread_ts: body.thread_ts || '' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u.includes('assistant.threads.setStatus')) {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected fetch URL: ${u}`);
  };
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  // Placeholder detection keeps "暂缓：<说明>" and rejects bare placeholders
  assert.equal(isPlaceholderOption('暂缓：<说明>'), false);
  for (const bad of ['', '...', '文案', '<xxx>', '[选项]', '1. 文案', '具体意见']) {
    assert.equal(isPlaceholderOption(bad), true, `Expected placeholder for "${bad}"`);
  }

  // AC-2: 0, 1, placeholder-only, or numeric-prefixed duplicate options fail closed before dryRun & live send
  for (const dupOpts of [
    ['1. 方案 A', '方案 A'],
    ['1. 方案 A', '2. 方案 A'],
  ]) {
    assert.deepEqual(normalizeQuickReplies(dupOpts), ['方案 A']);
    assert.throws(
      () => assertDecisionOptions(dupOpts, { stage: 'stage:blocked', issueNumber: 11 }),
      (err) => err?.code === 'MISSING_DECISION_OPTIONS' && err?.validCount === 1
    );
  }

  for (const badOpts of [
    [],
    ['仅一个选项'],
    ['文案', '<xxx>', '[选项]', '1. 文案'],
    ['1. 方案 A', '方案 A'],
    ['1. 方案 A', '2. 方案 A'],
  ]) {
    for (const dryRun of [true, false]) {
      await assert.rejects(
        () =>
          sendControlChannelMessage(db, cfg, {
            subscriptionId: sub.id,
            repo,
            issueNumber: 11,
            text: '需要确认阻塞处置',
            options: badOpts,
            dryRun,
            secretsPath: env.secretsPath,
          }),
        (err) => err?.code === 'MISSING_DECISION_OPTIONS' && /--no-decision/.test(err.message)
      );
    }
  }

  // AC-1 & AC-2: prefixed distinct options normalize identically across quickReplies and Slack text (1:1 parity)
  assert.deepEqual(assertDecisionOptions(['1. 同意', '2. 暂缓']), ['同意', '暂缓']);
  const parityRes = await sendControlChannelMessage(db, cfg, {
    subscriptionId: sub.id,
    repo,
    issueNumber: 11,
    text: '请拍板处理',
    options: ['1. 同意', '2. 暂缓'],
    secretsPath: env.secretsPath,
  });
  assert.equal(parityRes.ok, true);
  assert.equal(postedBodies.length, 1);
  assert.equal(postedBodies[0].text, '请拍板处理\n\n1. 同意\n2. 暂缓');
  const storedParity = db.getChannelMessage({
    subscriptionId: sub.id,
    provider: 'slack',
    channelId: 'C_GUARD',
    messageId: parityRes.messageId,
  });
  assert.equal(storedParity?.text, '请拍板处理\n\n1. 同意\n2. 暂缓');
  assert.deepEqual(storedParity?.raw?.quickReplies, ['同意', '暂缓']);
  // Reset counters before remaining AC-3 checks
  fetchCalls = 0;
  postedBodies.length = 0;
  // Labels-only blocked item (when item.stage is stale/empty), targetIssueNumber, and non-first --issues item
  await assert.rejects(
    () =>
      sendControlChannelMessage(db, cfg, {
        subscriptionId: sub.id,
        repo,
        item: { number: 999, stage: '', labels: ['stage:blocked'] },
        text: '仅 labels 含 stage:blocked',
        dryRun: true,
        secretsPath: env.secretsPath,
      }),
    (err) => err?.code === 'MISSING_DECISION_OPTIONS'
  );
  await assert.rejects(
    () =>
      sendControlChannelMessage(db, cfg, {
        subscriptionId: sub.id,
        repo,
        issueNumber: 10,
        targetIssueNumber: 12,
        text: 'targetIssueNumber 命中 human-gate',
        dryRun: true,
        secretsPath: env.secretsPath,
      }),
    (err) => err?.code === 'MISSING_DECISION_OPTIONS'
  );
  await assert.rejects(
    () =>
      runCli(
        ['channel', 'send', '--sub', sub.id, '--issues', '10,11', '--text', '多单第二项阻塞', '--dry-run'],
        { configPath: env.cfgPath, secretsPath: env.secretsPath }
      ),
    (err) => err?.code === 'MISSING_DECISION_OPTIONS'
  );
  assert.equal(fetchCalls, 0, 'Fail-closed gate must happen before any external Slack request');

  // AC-3: parseArgs separates --no-decision from --decision=false
  const parsedNoDec = parseArgs(['channel', 'send', '--no-decision']);
  assert.equal(parsedNoDec.flags['no-decision'], true);
  assert.equal(parsedNoDec.flags.decision, undefined);
  const parsedNoDecFalse = parseArgs(['channel', 'send', '--no-decision=false']);
  assert.equal(parsedNoDecFalse.flags['no-decision'], false);
  const parsedDecFalse = parseArgs(['channel', 'send', '--decision=false']);
  assert.equal(parsedDecFalse.flags.decision, false);
  assert.equal(parsedDecFalse.flags['no-decision'], undefined);

  // --no-decision=false does NOT exempt stage:human-gate
  await assert.rejects(
    () =>
      runCli(
        ['channel', 'send', '--sub', sub.id, '--issue', '12', '--text', '同步', '--no-decision=false', '--dry-run'],
        { configPath: env.cfgPath, secretsPath: env.secretsPath }
      ),
    (err) => err?.code === 'MISSING_DECISION_OPTIONS'
  );

  // Mutual exclusion checks
  for (const args of [
    ['channel', 'send', '--sub', sub.id, '--issue', '12', '--text', '冲突', '--decision', '--no-decision'],
    ['channel', 'send', '--sub', sub.id, '--issue', '12', '--text', '冲突', '--approval', '--no-decision'],
    ['channel', 'send', '--sub', sub.id, '--issue', '12', '--text', '冲突', '--no-decision', '--option', '方案 A'],
  ]) {
    await assert.rejects(
      () => runCli(args, { configPath: env.cfgPath, secretsPath: env.secretsPath }),
      /Parameter conflict/
    );
  }
  assert.equal(fetchCalls, 0);

  // AC-3: Exempt sources bypass gate on blocked/human-gate threads
  for (const exemptSource of ['decision_split_notice', 'progress_card', 'project_sync_warning']) {
    const res = await sendControlChannelMessage(db, cfg, {
      subscriptionId: sub.id,
      repo,
      issueNumber: 11,
      source: exemptSource,
      text: `exempt ${exemptSource}`,
      secretsPath: env.secretsPath,
    });
    assert.equal(res.ok, true);
  }
  const relayRes = await relayAssistantChannelReply(db, cfg, {
    subscriptionId: sub.id,
    channelId: 'C_GUARD',
    threadId: '1700.99.1',
    repo,
    issueNumber: 11,
    text: 'assistant_relay exempt reply',
    secretsPath: env.secretsPath,
  });
  assert.equal(relayRes.ok, true);

  // --no-decision succeeds, sets raw.noDecision = true (boolean), leaves quickReplies empty, and does not advance baseline
  const noDecRes = await runCli(
    ['channel', 'send', '--sub', sub.id, '--issue', '12', '--text', '纯进度同步', '--no-decision'],
    { configPath: env.cfgPath, secretsPath: env.secretsPath }
  );
  assert.equal(noDecRes.data.ok, true);
  assert.equal(noDecRes.data.noDecision, true);
  const storedNoDec = db.getChannelMessage({
    subscriptionId: sub.id,
    provider: 'slack',
    channelId: 'C_GUARD',
    messageId: noDecRes.data.messageId,
  });
  assert.strictEqual(storedNoDec?.raw?.noDecision, true);
  assert.equal(storedNoDec?.raw?.quickReplies, undefined);
  const anchor12 = db.getTaskChannelThread({ scopeKey, number: 12, subscriptionId: sub.id });
  assert.equal(Number(anchor12?.decision_baseline_at || 0), 0);
});

test('AC-4: idempotent numbering, initial_comment length cap, raw.repo on unanchored threads, and JSON boolean echo fidelity', async (t) => {
  const env = makeTempEnv('gtd-dec-echo-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dir;
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    env.cleanup();
  });

  const { db, cfg, sub, repo } = setupSlackControlEnv(env);

  // 1. appendNumberedOptionsToText strips duplicate leading numeric prefixes & is idempotent
  const once = appendNumberedOptionsToText('请选择方案', ['1. 方案一', '2) 方案二', '3、方案三']);
  assert.equal(once, '请选择方案\n\n1. 方案一\n2. 方案二\n3. 方案三');
  const twice = appendNumberedOptionsToText(once, ['方案一', '方案二', '方案三']);
  assert.equal(twice, once);

  // 2. MAX_SLACK_INITIAL_COMMENT_LENGTH protection preserves core prompt head & options
  const longText = `核心提示：请处理阻塞问题\n${'x'.repeat(MAX_SLACK_INITIAL_COMMENT_LENGTH + 200)}`;
  const capped = appendNumberedOptionsToText(longText, ['[推荐] 选项 A', '选项 B'], {
    maxLength: MAX_SLACK_INITIAL_COMMENT_LENGTH,
  });
  assert.ok(Array.from(capped).length <= MAX_SLACK_INITIAL_COMMENT_LENGTH);
  assert.equal(capped.startsWith('核心提示：请处理阻塞问题'), true);
  assert.match(capped, /1\. \[推荐\] 选项 A\n2\. 选项 B$/);

  // 3. Outbound unanchored message writes raw.repo and files upload enforces initial_comment cap
  const uploadedComments = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('chat.postMessage')) {
      const body = JSON.parse(String(init.body || '{}'));
      return new Response(
        JSON.stringify({ ok: true, channel: body.channel, ts: '1700.200.1', message: { ts: '1700.200.1' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u.includes('files.getUploadURLExternal')) {
      return new Response(
        JSON.stringify({ ok: true, upload_url: 'https://files.slack.com/upload/v1/abc', file_id: 'F_CAP' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u.includes('files.slack.com/upload')) {
      return new Response('ok', { status: 200 });
    }
    if (u.includes('files.completeUploadExternal')) {
      const body = JSON.parse(String(init.body || '{}'));
      uploadedComments.push(body.initial_comment);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.includes('files.info')) {
      return new Response(
        JSON.stringify({
          ok: true,
          file: {
            id: 'F_CAP',
            name: 'report.txt',
            shares: { private: { C_GUARD: [{ ts: '1700.200.2' }] } },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    throw new Error(`Unexpected fetch URL: ${u}`);
  };
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  const unanchored = await sendControlChannelMessage(db, cfg, {
    subscriptionId: sub.id,
    text: '纯频道线程决策',
    decisionRequest: true,
    stage: 'stage:human-gate',
    originThreadId: '1700.100.0',
    options: ['[推荐] 批准执行', '暂缓执行'],
    secretsPath: env.secretsPath,
  });
  assert.equal(unanchored.ok, true);

  // Slack echo upsert lacking stage / originThreadId / decisionRequest / quickReplies / repo must preserve exact JSON types
  db.upsertChannelMessages(sub.id, 'slack', 'C_GUARD', [
    {
      messageId: '1700.200.1',
      threadId: '1700.200.1',
      senderId: 'U_BOT',
      senderName: 'Control',
      botId: 'B_BOT',
      isBot: true,
      direction: 'inbound',
      text: '纯频道线程决策\n\n1. [推荐] 批准执行\n2. 暂缓执行',
      raw: { ts: '1700.200.1', bot_id: 'B_BOT' },
      createdAtMs: 1_700_200_100,
    },
  ]);

  const echoed = db.getChannelMessage({
    subscriptionId: sub.id,
    provider: 'slack',
    channelId: 'C_GUARD',
    messageId: '1700.200.1',
  });
  assert.equal(echoed?.raw?.repo, repo);
  assert.equal(echoed?.raw?.stage, 'stage:human-gate');
  assert.equal(echoed?.raw?.originThreadId, '1700.100.0');
  assert.strictEqual(echoed?.raw?.decisionRequest, true);
  assert.deepEqual(echoed?.raw?.quickReplies, ['[推荐] 批准执行', '暂缓执行']);

  // Explicit false in excluded must overwrite preserved true
  db.upsertChannelMessages(sub.id, 'slack', 'C_GUARD', [
    {
      messageId: '1700.200.1',
      threadId: '1700.200.1',
      senderId: 'U_BOT',
      senderName: 'Control',
      botId: 'B_BOT',
      isBot: true,
      direction: 'inbound',
      text: 'override false',
      raw: { ts: '1700.200.1', decisionRequest: false, noDecision: false },
      createdAtMs: 1_700_200_100,
    },
  ]);
  const overridden = db.getChannelMessage({
    subscriptionId: sub.id,
    provider: 'slack',
    channelId: 'C_GUARD',
    messageId: '1700.200.1',
  });
  assert.strictEqual(overridden?.raw?.decisionRequest, false);
  assert.strictEqual(overridden?.raw?.noDecision, false);
  // Subsequent echo lacking keys preserves explicit false as boolean false (not 0)
  db.upsertChannelMessages(sub.id, 'slack', 'C_GUARD', [
    {
      messageId: '1700.200.1',
      threadId: '1700.200.1',
      senderId: 'U_BOT',
      senderName: 'Control',
      botId: 'B_BOT',
      isBot: true,
      direction: 'inbound',
      text: 'override false',
      raw: { ts: '1700.200.1' },
      createdAtMs: 1_700_200_100,
    },
  ]);
  const preservedFalse = db.getChannelMessage({
    subscriptionId: sub.id,
    provider: 'slack',
    channelId: 'C_GUARD',
    messageId: '1700.200.1',
  });
  assert.strictEqual(preservedFalse?.raw?.decisionRequest, false);
  assert.strictEqual(preservedFalse?.raw?.noDecision, false);

  // Attachment upload respects MAX_SLACK_INITIAL_COMMENT_LENGTH
  const fileUploadRes = await sendControlChannelMessage(db, cfg, {
    subscriptionId: sub.id,
    text: longText,
    decisionRequest: true,
    options: ['[推荐] 确认附件处理', '暂缓处理'],
    files: [{ name: 'report.txt', bytes: Buffer.from('hello', 'utf8') }],
    pollDelaysMs: [0],
    secretsPath: env.secretsPath,
  });
  assert.equal(fileUploadRes.ok, true);
  assert.equal(uploadedComments.length, 1);
  assert.ok(Array.from(uploadedComments[0]).length <= MAX_SLACK_INITIAL_COMMENT_LENGTH);
  assert.equal(uploadedComments[0].startsWith('核心提示：请处理阻塞问题'), true);
});

test('AC-1 & AC-5: orchestrator alerts carry options, lease_watchdog_exhausted splits shared threads, and rework/identity avoid double stage:blocked alerts', async (t) => {
  const env = makeTempEnv('gtd-dec-orch-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dir;
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    env.cleanup();
  });

  const { db, cfg, sub: controlSub, repo, scopeKey } = setupSlackControlEnv(env);
  cfg.dispatchEnabled = true;
  cfg.githubAccounts = [
    { id: 'gh-work', label: 'Work', source: 'token', gitHost: 'github.com', login: 'bot-worker', verified: true },
  ];
  setChannelSecret(githubSecretKey('gh-work'), { token: 'test-scoped-token-value' }, env.secretsPath);

  const workerSub = {
    id: `sub:${repo.replace('/', '__')}:worker`,
    repo,
    scopeKey,
    gitHost: 'github.com',
    accountId: 'default',
    name: 'Worker',
    unit: 'Worker',
    role: 'worker',
    enabled: true,
    routeMode: 'ephemeral',
    cooldownSec: 0,
    maxConcurrent: 2,
    githubAccountId: 'gh-work',
    rules: {
      itemKinds: ['issue'],
      allLabels: ['stage:work'],
      excludeLabels: ['stage:blocked', 'stage:human-gate', 'stage:done'],
      respectLeases: true,
      maxRework: 1,
    },
  };
  cfg.subscriptions.push(workerSub);
  saveConfig(cfg, env.cfgPath);

  const slackPosts = [];
  let seq = 0;
  const fetchFn = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('chat.postMessage')) {
      seq += 1;
      const body = JSON.parse(String(init.body || '{}'));
      slackPosts.push(body);
      return new Response(
        JSON.stringify({
          ok: true,
          channel: body.channel,
          ts: `1700.300.${seq}`,
          message: { ts: `1700.300.${seq}`, thread_ts: body.thread_ts || '' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u.includes('chat.getPermalink')) {
      return new Response(JSON.stringify({ ok: true, permalink: 'https://example.slack.com/p1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected fetch URL: ${u}`);
  };
  const execFn = async (bin, args) => {
    const binName = path.basename(String(bin || ''));
    if (binName === 'gh' || String(bin).endsWith('/gh')) {
      if (args.includes('/user') || args.includes('user')) {
        return { stdout: JSON.stringify({ login: 'bot-worker', name: 'Bot' }), stderr: '' };
      }
      return { stdout: JSON.stringify({ id: 901, user: { login: 'bot-worker' } }), stderr: '' };
    }
    if (args[0] === 'new-conversation') {
      return { stdout: JSON.stringify({ conversationId: `conv-w-${seq + 1}` }), stderr: '' };
    }
    return { stdout: 'ok', stderr: '' };
  };

  // 1. Shared thread #301 & #302; #301 hits lease_watchdog_exhausted -> MUST split & send numbered options
  const t0 = 1_750_000_000_000;
  db.upsertRepoItem(
    { scopeKey, repo, number: 301, kind: 'issue', title: 'Watchdog split task', state: 'open', stage: 'stage:work', labels: ['stage:work'], updated_at_ms: t0 },
    t0
  );
  db.upsertRepoItem(
    { scopeKey, repo, number: 302, kind: 'issue', title: 'Co-anchored task', state: 'open', stage: 'stage:plan', labels: ['stage:plan'], updated_at_ms: t0 },
    t0
  );
  db.upsertTaskChannelThread(
    { scopeKey, repo, number: 301, subscriptionId: controlSub.id, provider: 'slack', channelId: 'C_GUARD', threadId: '1700.shared' },
    t0
  );
  db.upsertTaskChannelThread(
    { scopeKey, repo, number: 302, subscriptionId: controlSub.id, provider: 'slack', channelId: 'C_GUARD', threadId: '1700.shared' },
    t0
  );
  db.claimDispatchEvent({
    eventKey: `rule:${workerSub.id}:${scopeKey}#301:e1`,
    subscriptionId: workerSub.id,
    scopeKey,
    repo,
    number: 301,
    unit: 'Worker',
    slot: 'default',
    nowMs: t0,
  });
  db.updateDispatchStatus(
    `rule:${workerSub.id}:${scopeKey}#301:e1`,
    'sent',
    { targetConversationId: 'conv-dead-1', retryCount: 2 },
    t0
  );
  db.setLabelEpoch(workerSub.id, scopeKey, 301, 'stage_rule', { isActive: true, epoch: 1 }, t0);
  db.upsertRepoEvents(scopeKey, 301, [
    {
      event_uid: 'lease-wd-301',
      author_login: 'bot-worker',
      body: `<!-- factory:lease {"issue":301,"slot":"default","unit":"Worker","nonce":"wd301","acquiredAt":"${new Date(t0).toISOString()}","expiresAt":"${new Date(t0 + 60_000).toISOString()}","status":"active"} -->`,
      created_at_ms: t0,
    },
  ]);

  const wdTick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
    nowMs: t0 + 120_000,
    execFn,
    fetchFn,
    secretsPath: env.secretsPath,
    maxLeaseRetries: 0,
  });
  assert.equal(wdTick.escalations.filter((e) => e.kind === 'lease_watchdog_exhausted').length, 1);
  const wdPrimary = slackPosts.find((p) => /租约看门狗熔断告警/.test(p.text));
  const wdSplitNotice = slackPosts.find((p) => /决策已分流/.test(p.text) && /租约看门狗熔断告警/.test(p.text));
  assert.ok(wdPrimary, 'watchdog primary post must exist');
  assert.equal(wdPrimary.thread_ts, undefined, 'shared thread must split to new 1:1 thread');
  assert.match(wdPrimary.text, /1\. \[推荐\] 检查 .* 后释放槽位重新派发/);
  assert.ok(wdSplitNotice, 'split notice must be posted back to origin shared thread');
  assert.equal(wdSplitNotice.thread_ts, '1700.shared');

  // 2. rework_limit_exceeded on #303 -> sends options AND prevents same/next tick generic stage:blocked double alert
  slackPosts.length = 0;
  db.upsertRepoItem(
    { scopeKey, repo, number: 303, kind: 'issue', title: 'Rework circuit break', state: 'open', stage: 'stage:work', labels: ['stage:work'], updated_at_ms: t0 + 200_000 },
    t0 + 200_000
  );
  // e1 -> judge -> e2 -> judge -> e3 trips maxRework=1
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 201_000, execFn, fetchFn, secretsPath: env.secretsPath });
  db.upsertRepoItem({ scopeKey, repo, number: 303, kind: 'issue', title: 'Rework circuit break', state: 'open', stage: 'stage:judge', labels: ['stage:judge'], updated_at_ms: t0 + 202_000 }, t0 + 202_000);
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 202_000, execFn, fetchFn, secretsPath: env.secretsPath });
  db.upsertRepoItem({ scopeKey, repo, number: 303, kind: 'issue', title: 'Rework circuit break', state: 'open', stage: 'stage:work', labels: ['stage:work'], updated_at_ms: t0 + 203_000 }, t0 + 203_000);
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 203_000, execFn, fetchFn, secretsPath: env.secretsPath });
  db.upsertRepoItem({ scopeKey, repo, number: 303, kind: 'issue', title: 'Rework circuit break', state: 'open', stage: 'stage:judge', labels: ['stage:judge'], updated_at_ms: t0 + 204_000 }, t0 + 204_000);
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 204_000, execFn, fetchFn, secretsPath: env.secretsPath });

  slackPosts.length = 0;
  db.upsertRepoItem({ scopeKey, repo, number: 303, kind: 'issue', title: 'Rework circuit break', state: 'open', stage: 'stage:work', labels: ['stage:work'], updated_at_ms: t0 + 205_000 }, t0 + 205_000);
  const cbTick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 205_000, execFn, fetchFn, secretsPath: env.secretsPath });
  assert.equal(cbTick.circuitBreaks.length, 1);
  const cbPosts = slackPosts.filter((p) => p.text.includes('#303'));
  assert.equal(cbPosts.length, 1, 'must NOT emit duplicate generic stage:blocked alert in same tick');
  assert.match(cbPosts[0].text, /\[返工熔断告警\]/);
  assert.match(cbPosts[0].text, /1\. \[推荐\] 复位 #303 返工计数并带明确根因打回重写/);
  const blockedEpoch = db.getLabelEpoch(controlSub.id, scopeKey, 303, 'escalation:stage:blocked');
  assert.equal(Boolean(blockedEpoch.is_active), true);
  assert.equal(blockedEpoch.epoch, 1);

  // Next tick while still stage:blocked must also remain silent (no duplicate alert)
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 206_000, execFn, fetchFn, secretsPath: env.secretsPath });
  assert.equal(slackPosts.filter((p) => p.text.includes('#303')).length, 1);

  // 3. github_identity_mismatch on #304 -> sends options AND prevents double stage:blocked alert
  slackPosts.length = 0;
  db.upsertRepoItem(
    { scopeKey, repo, number: 304, kind: 'issue', title: 'Identity mismatch', state: 'open', stage: 'stage:work', labels: ['stage:work'], updated_at_ms: t0 + 300_000 },
    t0 + 300_000
  );
  db.upsertRepoEvents(scopeKey, 304, [
    {
      event_uid: 'lease-bad-user',
      author_login: 'wrong-user',
      body: `<!-- factory:lease {"issue":304,"slot":"default","unit":"Worker","nonce":"bad304","acquiredAt":"${new Date(t0 + 300_000).toISOString()}","expiresAt":"${new Date(t0 + 900_000).toISOString()}","status":"active"} -->`,
      created_at_ms: t0 + 300_000,
    },
  ]);
  const idTick = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 301_000, execFn, fetchFn, secretsPath: env.secretsPath });
  assert.equal(idTick.identityMismatches.length, 1);
  const idPosts = slackPosts.filter((p) => p.text.includes('#304'));
  assert.equal(idPosts.length, 1, 'identity mismatch must NOT double-post generic stage:blocked in same tick');
  assert.match(idPosts[0].text, /\[身份回读硬断言告警\]/);
  assert.match(idPosts[0].text, /1\. \[推荐\] 切换正确绑定账号重跑并解除 stage:blocked/);
  assert.equal(Boolean(db.getLabelEpoch(controlSub.id, scopeKey, 304, 'escalation:stage:blocked').is_active), true);

  // 4. Negative: if Slack send fails, escalation:stage:blocked epoch must NOT be activated prematurely
  db.upsertRepoItem(
    { scopeKey, repo, number: 305, kind: 'issue', title: 'Slack fail mismatch', state: 'open', stage: 'stage:work', labels: ['stage:work'], updated_at_ms: t0 + 400_000 },
    t0 + 400_000
  );
  db.upsertRepoEvents(scopeKey, 305, [
    {
      event_uid: 'lease-bad-user-305',
      author_login: 'wrong-user',
      body: `<!-- factory:lease {"issue":305,"slot":"default","unit":"Worker","nonce":"bad305","acquiredAt":"${new Date(t0 + 400_000).toISOString()}","expiresAt":"${new Date(t0 + 900_000).toISOString()}","status":"active"} -->`,
      created_at_ms: t0 + 400_000,
    },
  ]);
  const failingFetch = async () => {
    throw new Error('Slack network down');
  };
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 401_000, execFn, fetchFn: failingFetch, secretsPath: env.secretsPath });
  assert.equal(Boolean(db.getLabelEpoch(controlSub.id, scopeKey, 305, 'escalation:stage:blocked').is_active), false);

  // 5. pushControlEscalationsForRepo attaches default options to stage:human-gate & stage:blocked, NOT stage:done
  slackPosts.length = 0;
  db.upsertRepoItem({ scopeKey, repo, number: 306, kind: 'issue', title: 'Gate push', state: 'open', stage: 'stage:human-gate', labels: ['stage:human-gate'], updated_at_ms: t0 + 500_000 }, t0 + 500_000);
  db.upsertRepoItem({ scopeKey, repo, number: 307, kind: 'issue', title: 'Done push', state: 'closed', stage: 'stage:done', labels: ['stage:done'], updated_at_ms: t0 + 500_000 }, t0 + 500_000);
  const escRes = await pushControlEscalationsForRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 501_000, fetchFn, secretsPath: env.secretsPath });
  assert.equal(escRes.filter((r) => r.number === 306 && r.status === 'sent').length, 1);
  assert.equal(escRes.filter((r) => r.number === 307 && r.status === 'sent').length, 1);
  const post306 = slackPosts.find((p) => p.text.includes('#306'));
  const post307 = slackPosts.find((p) => p.text.includes('#307'));
  assert.match(post306.text, /1\. \[推荐\] 同意按当前方案推进并解除 stage:human-gate/);
  assert.equal(/\n1\. /.test(post307.text), false, 'stage:done must not force numbered decision options');

  // Verify normalizeQuickReplies sanity check
  assert.deepEqual(normalizeQuickReplies(['  选项 A  ', '文案', '选项 B']), ['选项 A', '选项 B']);
});

test('AC-5 negative: notifyOnEscalation === false must NOT activate escalation:stage:blocked epoch for rework or identity mismatch', async (t) => {
  const env = makeTempEnv('gtd-dec-noesc-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dir;
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    env.cleanup();
  });

  const { db, cfg, sub: controlSub, repo, scopeKey } = setupSlackControlEnv(env, 'acme/guard-no-esc', {
    notifyOnEscalation: false,
  });
  cfg.dispatchEnabled = true;
  cfg.githubAccounts = [
    { id: 'gh-work', label: 'Work', source: 'token', gitHost: 'github.com', login: 'bot-worker', verified: true },
  ];
  setChannelSecret(githubSecretKey('gh-work'), { token: 'test-scoped-token-value' }, env.secretsPath);

  cfg.subscriptions.push({
    id: `sub:${repo.replace('/', '__')}:worker`,
    repo,
    scopeKey,
    gitHost: 'github.com',
    accountId: 'default',
    name: 'Worker',
    unit: 'Worker',
    role: 'worker',
    enabled: true,
    routeMode: 'ephemeral',
    cooldownSec: 0,
    maxConcurrent: 2,
    githubAccountId: 'gh-work',
    rules: {
      itemKinds: ['issue'],
      allLabels: ['stage:work'],
      excludeLabels: ['stage:blocked', 'stage:human-gate', 'stage:done'],
      respectLeases: true,
      maxRework: 1,
    },
  });
  saveConfig(cfg, env.cfgPath);

  let slackPostCalls = 0;
  const fetchFn = async () => {
    slackPostCalls += 1;
    throw new Error('Slack should not be called when notifyOnEscalation is false');
  };
  const execFn = async (bin, args) => {
    const binName = path.basename(String(bin || ''));
    if (binName === 'gh' || String(bin).endsWith('/gh')) {
      if (args.includes('/user') || args.includes('user')) {
        return { stdout: JSON.stringify({ login: 'bot-worker', name: 'Bot' }), stderr: '' };
      }
      return { stdout: JSON.stringify({ id: 902, user: { login: 'bot-worker' } }), stderr: '' };
    }
    if (args[0] === 'new-conversation') {
      return { stdout: JSON.stringify({ conversationId: 'conv-noesc-1' }), stderr: '' };
    }
    return { stdout: 'ok', stderr: '' };
  };

  const t0 = 1_750_100_000_000;
  // 1. rework_limit_exceeded with notifyOnEscalation === false
  db.upsertRepoItem(
    { scopeKey, repo, number: 308, kind: 'issue', title: 'No-esc rework', state: 'open', stage: 'stage:work', labels: ['stage:work'], updated_at_ms: t0 },
    t0
  );
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 1000, execFn, fetchFn, secretsPath: env.secretsPath });
  db.upsertRepoItem({ scopeKey, repo, number: 308, kind: 'issue', title: 'No-esc rework', state: 'open', stage: 'stage:judge', labels: ['stage:judge'], updated_at_ms: t0 + 2000 }, t0 + 2000);
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 2000, execFn, fetchFn, secretsPath: env.secretsPath });
  db.upsertRepoItem({ scopeKey, repo, number: 308, kind: 'issue', title: 'No-esc rework', state: 'open', stage: 'stage:work', labels: ['stage:work'], updated_at_ms: t0 + 3000 }, t0 + 3000);
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 3000, execFn, fetchFn, secretsPath: env.secretsPath });
  db.upsertRepoItem({ scopeKey, repo, number: 308, kind: 'issue', title: 'No-esc rework', state: 'open', stage: 'stage:judge', labels: ['stage:judge'], updated_at_ms: t0 + 4000 }, t0 + 4000);
  await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 4000, execFn, fetchFn, secretsPath: env.secretsPath });
  db.upsertRepoItem({ scopeKey, repo, number: 308, kind: 'issue', title: 'No-esc rework', state: 'open', stage: 'stage:work', labels: ['stage:work'], updated_at_ms: t0 + 5000 }, t0 + 5000);
  const cbRes = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 5000, execFn, fetchFn, secretsPath: env.secretsPath });
  assert.equal(cbRes.circuitBreaks.length, 1);
  assert.equal(Boolean(db.getLabelEpoch(controlSub.id, scopeKey, 308, 'escalation:stage:blocked').is_active), false);

  // 2. github_identity_mismatch with notifyOnEscalation === false
  db.upsertRepoItem(
    { scopeKey, repo, number: 309, kind: 'issue', title: 'No-esc mismatch', state: 'open', stage: 'stage:work', labels: ['stage:work'], updated_at_ms: t0 + 10_000 },
    t0 + 10_000
  );
  db.upsertRepoEvents(scopeKey, 309, [
    {
      event_uid: 'lease-bad-user-309',
      author_login: 'wrong-user',
      body: `<!-- factory:lease {"issue":309,"slot":"default","unit":"Worker","nonce":"bad309","acquiredAt":"${new Date(t0 + 10_000).toISOString()}","expiresAt":"${new Date(t0 + 600_000).toISOString()}","status":"active"} -->`,
      created_at_ms: t0 + 10_000,
    },
  ]);
  const idRes = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], { nowMs: t0 + 11_000, execFn, fetchFn, secretsPath: env.secretsPath });
  assert.equal(idRes.identityMismatches.length, 1);
  assert.equal(Boolean(db.getLabelEpoch(controlSub.id, scopeKey, 309, 'escalation:stage:blocked').is_active), false);
  assert.equal(slackPostCalls, 0);
});

test('AC-6: playbooks, dispatch-channel SKILL.md, line budgets, and pure-JS isolation hold', () => {
  const files = buildFactoryScaffoldFiles('acme/contract-demo', {
    authLogin: 'octo',
    cliCommand: 'node /opt/gtd/bin/dispatch.mjs',
  });
  const controlMd = files.find((f) => f.relPath === 'factory/playbooks/control.md')?.content || '';
  const plannerMd = files.find((f) => f.relPath === 'factory/playbooks/planner.md')?.content || '';

  assert.match(controlMd, /禁止裸阻塞\/裸决策（Must-Provide-Options）/);
  assert.match(controlMd, /根因判断 -> 首选推荐方案与理由 -> 2-4 个可直接回复的 --option/);
  assert.match(controlMd, /--no-decision.*已解除\/纯结项\/纯进度同步/);

  assert.match(plannerMd, /防建单抢跑顺序（Link-Before-Label）/);
  const linkBeforeIdx = plannerMd.indexOf('Link-Before-Label 三步建单顺序');
  const parentCloseIdx = plannerMd.indexOf('6. **父跟踪单收口与下游核对**');
  const singleEntityIdx = plannerMd.indexOf('## 状态机单一实体契约');
  assert.ok(linkBeforeIdx > 0 && parentCloseIdx > linkBeforeIdx && singleEntityIdx > parentCloseIdx);

  const skillContent = fs.readFileSync(path.join(ROOT, 'skills/dispatch-channel/SKILL.md'), 'utf8');
  assert.match(skillContent, /MISSING_DECISION_OPTIONS/);
  assert.match(skillContent, /1\. \.\.\./);
  assert.match(skillContent, /--no-decision/);
  assert.equal(skillContent.includes('\u00b7'), false);

  const decisionOptionsSrc = fs.readFileSync(
    path.join(ROOT, 'src/shared/channels/engine/decision-options.mjs'),
    'utf8'
  );
  assert.ok(countFileLines(decisionOptionsSrc) <= 800);
  assert.equal(/['"]node:/.test(decisionOptionsSrc), false, 'decision-options.mjs must have zero node:* imports');
  assert.equal(/\bdb\b/i.test(decisionOptionsSrc), false, 'decision-options.mjs must have zero DB dependency');

  const notificationsSrc = fs.readFileSync(
    path.join(ROOT, 'src/shared/channels/engine/notifications.mjs'),
    'utf8'
  );
  assert.ok(countFileLines(notificationsSrc) <= 1000, `notifications.mjs must stay <= 1000 lines`);
});
