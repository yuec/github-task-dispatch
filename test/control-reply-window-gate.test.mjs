import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createControlServer } from '../src/control/server.mjs';
import { loadOrCreateNodeIdentity } from '../src/shared/cluster/identity.mjs';
import { registerChannelMessageActions } from '../src/server/actions/channel-messages.mjs';
import { createStateRuntime } from '../src/server/state.mjs';
import {
  SLACK_BOT_SCOPES,
  sendControlChannelMessage,
  setChannelSecret,
  slackUserSecretKey,
} from '../src/shared/channels/index.mjs';
import { createDefaultConfig, saveConfig, upsertChannelAccount } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import { createUiTestHarness } from './helpers/ui-harness.mjs';
import { pairNode } from './helpers/thin-client-ui-harness.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

const stubHostAdapter = {
  id: 'antigravity',
  capabilities: { livenessProbe: 'none', dispatchTransport: 'cli-session' },
  parseConversationId: (v) => String(v || ''),
  extractMetaConversationId: (meta) => String(meta?.conversationId || ''),
};

function makeTempEnv(prefix = 'gtd-ctrl-reply-gate-') {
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

function wrapProviders(ui, child) {
  return ui.createElement(
    ui.ToastProvider,
    null,
    ui.createElement(ui.TooltipProvider, null, child)
  );
}

async function flushUi(mounted, rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
    mounted.settle();
  }
}

function setupServerEnv(env, { controlConvId = 'conv-ctrl', nodeId = '', hostId = '' } = {}) {
  setChannelSecret(
    'acct-1',
    { botToken: 'xoxb-mock-gate-token', appId: 'A_GATE', teamId: 'T_GATE' },
    env.secretsPath
  );
  setChannelSecret(
    slackUserSecretKey('T_GATE'),
    {
      userToken: 'xoxp-mock-gate-user',
      userId: 'U_BOSS',
      userName: 'boss',
      displayName: 'Boss',
      teamId: 'T_GATE',
      scopes: ['chat:write', 'files:write'],
    },
    env.secretsPath
  );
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
    id: 'acct-1',
    provider: 'slack',
    label: 'CtrlSlack',
    workspaceId: 'T_GATE',
    workspaceName: 'Acme',
    accountId: 'U_BOT',
    botId: 'B_BOT',
    appId: 'A_GATE',
    accountName: 'CtrlBot',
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
    conversationId: controlConvId,
    ...(nodeId ? { nodeId } : {}),
    ...(hostId ? { hostId } : {}),
    maxConcurrent: 1,
    humanChannel: {
      enabled: true,
      provider: 'slack',
      accountId: 'acct-1',
      channelId: 'C_CTRL',
      channelName: 'ctrl-app',
      triggerMode: 'all',
      triggerKeywords: [],
      notifyOnEscalation: true,
      maxAutomatedHops: 8,
    },
  });
  saveConfig(cfg, env.cfgPath);
  return cfg;
}

function startMcpStdioClient({ dataDir, preloadPath = '', env = {} }) {
  const serverPath = path.join(PROJECT_ROOT, 'src', 'server', 'mcp-server.mjs');
  const nodeArgs = preloadPath
    ? ['--import', pathToFileURL(preloadPath).href, serverPath]
    : [serverPath];
  const childEnv = {
    ...process.env,
    GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
    GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN: '1',
    ...env,
  };
  for (const key of [
    'ANTIGRAVITY_CONVERSATION_ID',
    'ANTIGRAVITY_PROJECT_ID',
    'CLAUDE_CODE_SESSION_ID',
    'CODEX_THREAD_ID',
    'GTD_CONVERSATION_ID',
    'MCP_CONVERSATION_ID',
  ]) {
    if (!Object.prototype.hasOwnProperty.call(env, key)) {
      delete childEnv[key];
    }
  }
  if (!Object.prototype.hasOwnProperty.call(env, 'GTD_HOST')) {
    delete childEnv.GTD_HOST;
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
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg);
      }
    }
  });

  const rpc = (id, method, params) =>
    new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  return {
    init: async () => {
      await rpc(1, 'initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0.0' },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    },
    rpc,
    close: async () => {
      child.kill('SIGTERM');
      await new Promise((r) => child.once('exit', r));
    },
  };
}

test('UI unit: canReplyInControlChannel handles bound, cross-host Thin Client, same-host other window, and unbound Control', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-can-reply-' });
  const ui = await harness.loadBundle({
    entryCode: `
      export { canReplyInControlChannel } from '@/lib/status';
    `,
  });

  const centerNodeId = 'node:center000011112222';
  const thinNodeId = 'node:codex0000011112222';

  // 1. Center bound window matches -> allowed
  const centerSub = {
    id: 'sub:acme__app:control',
    repo: 'acme/app',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    routeMode: 'per-role',
    conversationId: 'conv-ctrl-1',
    windowBound: true,
    boundNodeId: centerNodeId,
    boundHostId: 'antigravity',
    nodeId: centerNodeId,
    hostId: 'antigravity',
    poolMembers: [],
  };
  assert.deepEqual(
    ui.canReplyInControlChannel({
      controlSub: centerSub,
      convId: 'conv-ctrl-1',
      localNodeId: centerNodeId,
      centerNodeId,
      centerHostId: 'antigravity',
      isThinClient: false,
    }),
    { allowed: true, reason: 'ok', targetHostLabel: 'antigravity', hint: '' }
  );

  // 2. Same host, another window (or unidentified window) -> other_window
  const sameHostOther = ui.canReplyInControlChannel({
    controlSub: centerSub,
    convId: 'conv-other-2',
    localNodeId: centerNodeId,
    centerNodeId,
    centerHostId: 'antigravity',
    isThinClient: false,
  });
  assert.equal(sameHostOther.allowed, false);
  assert.equal(sameHostOther.reason, 'other_window');
  assert.equal(sameHostOther.targetHostLabel, 'antigravity');
  assert.equal(sameHostOther.hint, '当前为只读视图，仅 antigravity 的 Control 绑定窗口可回复');

  const unidentified = ui.canReplyInControlChannel({
    controlSub: centerSub,
    convId: '',
    localNodeId: centerNodeId,
    centerNodeId,
    centerHostId: 'antigravity',
    isThinClient: false,
  });
  assert.equal(unidentified.allowed, false);
  assert.equal(unidentified.reason, 'other_window');

  // 3. Thin Client (codex) viewing redacted Center Control binding -> other_window with antigravity label
  const redactedRemoteSub = {
    ...centerSub,
    conversationId: '',
    windowBound: true,
    boundNodeId: centerNodeId,
    boundHostId: 'antigravity',
  };
  const thinRemote = ui.canReplyInControlChannel({
    controlSub: redactedRemoteSub,
    convId: 'conv-codex-1',
    localNodeId: thinNodeId,
    centerNodeId,
    centerHostId: 'antigravity',
    isThinClient: true,
  });
  assert.equal(thinRemote.allowed, false);
  assert.equal(thinRemote.reason, 'other_window');
  assert.equal(thinRemote.targetHostLabel, 'antigravity');
  assert.match(thinRemote.hint, /仅 antigravity 的 Control 绑定窗口可回复/);

  // 4. Thin Client owning Control window -> allowed
  const thinLocalSub = {
    ...centerSub,
    conversationId: 'conv-codex-ctrl',
    windowBound: true,
    boundNodeId: thinNodeId,
    boundHostId: 'codex',
    nodeId: thinNodeId,
    hostId: 'codex',
  };
  assert.deepEqual(
    ui.canReplyInControlChannel({
      controlSub: thinLocalSub,
      convId: 'conv-codex-ctrl',
      localNodeId: thinNodeId,
      centerNodeId,
      centerHostId: 'antigravity',
      isThinClient: true,
    }),
    { allowed: true, reason: 'ok', targetHostLabel: 'codex', hint: '' }
  );

  // 5. Unbound Control -> unbound
  const unboundSub = {
    ...centerSub,
    conversationId: '',
    windowBound: false,
    boundNodeId: '',
    boundHostId: '',
    nodeId: '',
    hostId: '',
  };
  const unboundRes = ui.canReplyInControlChannel({
    controlSub: unboundSub,
    convId: 'conv-ctrl-1',
    localNodeId: centerNodeId,
    centerNodeId,
    centerHostId: 'antigravity',
    isThinClient: false,
  });
  assert.deepEqual(unboundRes, {
    allowed: false,
    reason: 'unbound',
    targetHostLabel: '',
    hint: 'Control 尚未绑定窗口，请先绑定 Control 窗口后再回复',
  });

  // 6. Missing controlSub -> unbound
  assert.equal(
    ui.canReplyInControlChannel({ controlSub: null, convId: 'conv-ctrl-1' }).reason,
    'unbound'
  );
});

test('UI integration (AC-1 & AC-2): App + BossDesk + BossInboxSheet + ChannelThreadSheet + ChannelMessagesView enforce Control window read-only gate', async (t) => {
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = () => 0;
  t.after(() => {
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
  });

  const harness = createUiTestHarness(t, { prefix: 'gtd-app-reply-gate-' });
  const ui = await harness.loadBundle({
    entryCode: `
      export { ToastProvider } from '@/components/ui/toaster';
      export { TooltipProvider } from '@/components/ui/tooltip';
      export { App } from '@/App';
    `,
  });

  const now = Date.now();
  const repo = 'acme/app';
  const centerNodeId = 'node:center000011112222';
  const thinNodeId = 'node:codex0000011112222';
  let mode = 'thin_remote_control'; // 'bound_control' | 'thin_remote_control' | 'unbound_control'
  const sendCalls = [];

  const makeState = () => {
    const isThin = mode === 'thin_remote_control';
    const isUnbound = mode === 'unbound_control';
    const controlSub = {
      id: 'sub:acme__app:control',
      repo,
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      routeMode: 'per-role',
      conversationId: isThin || isUnbound ? '' : 'conv-ctrl-win',
      windowBound: !isUnbound,
      boundNodeId: isUnbound ? '' : centerNodeId,
      boundHostId: isUnbound ? '' : 'antigravity',
      nodeId: isUnbound ? '' : centerNodeId,
      hostId: isUnbound ? '' : 'antigravity',
      maxConcurrent: 1,
      model: 'inherit',
      fallbackModels: [],
      cooldownSec: 15,
      rules: {
        itemKinds: ['issue', 'pr'],
        allLabels: [],
        anyLabels: ['stage:human-gate', 'stage:blocked'],
        excludeLabels: [],
        wakeAgentIds: [],
        watchMentions: [],
        allowSelfWakeMarkers: true,
        respectLeases: true,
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
        triggerMode: 'all',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 8,
      },
    };
    return {
      version: '1.0.0',
      controlMode: isThin ? 'thin-client' : 'standalone',
      connectionState: 'online',
      controlOnline: true,
      readonlySnapshot: false,
      localNodeId: isThin ? thinNodeId : centerNodeId,
      centerNodeId,
      centerHostId: 'antigravity',
      currentConversationId: mode === 'bound_control' ? 'conv-ctrl-win' : 'conv-other-win',
      sessionRepo: repo,
      workspaceContext: { localPath: '/tmp/app', repo, hasFactoryConfig: false, factoryConfigPath: '' },
      config: {
        version: 3,
        dispatchEnabled: true,
        pollIntervalSec: 10,
        channelPollIntervalSec: 3,
        defaultModel: 'inherit',
        defaultFallbackModels: ['flash'],
        notifyDesktop: false,
        defaultOccupancyTtlMin: 30,
        repos: [{ id: 'repo:acme/app', repo, alias: 'app', localPath: '/tmp/app', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true }],
        subscriptions: [controlSub],
        channelAccounts: [{
          id: 'acct-1',
          provider: 'slack',
          label: 'CtrlBot',
          workspaceId: 'T_1',
          workspaceName: 'Acme',
          accountId: 'U_BOT',
          botId: 'B_BOT',
          accountName: 'CtrlBot',
          scopes: ['channels:history', 'chat:write'],
          tokenMask: 'xoxb-***',
          createdAt: 1000,
          updatedAt: 1000,
        }],
      },
      channelProviders: [{ id: 'slack', label: 'Slack', configured: true }],
      channelAccountAvatars: {},
      channelScopeGaps: {},
      channelUserAuth: isThin
        ? { slack: {} }
        : {
            slack: {
              T_1: {
                authorized: true,
                userId: 'U_BOSS',
                displayName: 'Boss',
                teamId: 'T_1',
                scopes: ['chat:write', 'files:write'],
              },
            },
          },
      channelOAuthStatus: null,
      channelCursors: [],
      channelRuntimeStatus: {},
      channelInboxSummary: { pendingCount: 0, waitingTargetCount: 0, failedCount: 0, items: [] },
      channelPreview: null,
      taskChannelThreads: [
        {
          repo,
          number: 296,
          subscription_id: 'sub:acme__app:control',
          provider: 'slack',
          channel_id: 'C_CTRL',
          thread_id: '1700.296',
          created_at: now - 120_000,
          updated_at: now - 120_000,
        },
      ],
      sidecar: { running: true, status: 'running', lastTickAt: now, lastError: '', updatedAt: now, stale: false },
      auth: { ok: true, login: 'octocat', error: '' },
      toolchain: { gh: { bin: 'gh', found: true }, git: { bin: 'git', found: true }, agentapi: { bin: 'agentapi', found: true } },
      syncStates: { [repo]: { repo, last_poll_at: now, last_error: '' } },
      tasks: [
        {
          repo,
          number: 296,
          kind: 'issue',
          title: 'Control window reply gate',
          state: 'open',
          stage: 'stage:human-gate',
          priority: 'P2',
          priority_rank: 2,
          labels: ['stage:human-gate', 'P2'],
          updated_at_ms: now - 120_000,
        },
      ],
      occupancies: [],
      dispatchLogs: [],
    };
  };

  const threadMsg = {
    subscription_id: 'sub:acme__app:control',
    provider: 'slack',
    channel_id: 'C_CTRL',
    message_id: '1700.296',
    thread_id: '1700.296',
    sender_id: 'B_BOT',
    sender_name: 'CtrlBot',
    bot_id: 'B_BOT',
    is_bot: true,
    isSelfBot: true,
    direction: 'outbound',
    text: '请确认 #296 方案',
    quickReplies: ['方案 1（只读防误触）', '方案 2（隐藏）'],
    created_at_ms: now - 120_000,
    replyCount: 0,
    latestReplyAtMs: 0,
    linkedTask: { repo, number: 296, kind: 'issue', title: 'Control window reply gate', state: 'open' },
    inboxStatus: '',
    inboxId: null,
    inboxError: '',
    attachments: [],
  };

  ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
    if (name === 'ui_get_state') {
      return { content: [{ type: 'text', text: JSON.stringify(makeState()) }] };
    }
    if (name === 'ui_channel_action' && args?.action === 'ui_channel_list_messages') {
      return { content: [{ type: 'text', text: JSON.stringify({ messages: [threadMsg], knownUsers: [] }) }] };
    }
    if (name === 'ui_channel_action' && args?.action === 'ui_channel_send_message') {
      sendCalls.push(args.params);
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, state: makeState() }) }] };
    }
    return { content: [{ type: 'text', text: '{}' }] };
  };

  let mounted = await harness.mount(() => wrapProviders(ui, ui.createElement(ui.App, null)), {}, { ui });
  try {
    await flushUi(mounted, 20);

    // A. Thin Client (codex) when Control is bound on antigravity:
    // 1) BossDesk keeps 待办 1 visible!
    const bossDesk = mounted.findAll((el) => el.props?.['data-slot'] === 'boss-desk')[0];
    assert.ok(bossDesk, 'BossDesk must stay visible on non-Control host');
    assert.ok(mounted.textOf(bossDesk).includes('待办 1'));
    assert.ok(mounted.textOf(bossDesk).includes('#296 Control window reply gate'));

    // 2) BossInboxSheet opens and allows browsing todo list
    const todoBadgeBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).includes('待办 1'),
      bossDesk
    )[0];
    mounted.clickElement(todoBadgeBtn);
    await flushUi(mounted);
    const inboxSheet = mounted.findAll(
      (el) => el.props?.['data-slot'] === 'sheet-content' && mounted.textOf(el).includes('老板待办收件箱')
    )[0];
    assert.ok(inboxSheet, 'BossInboxSheet must open for read-only browsing');
    assert.ok(mounted.textOf(inboxSheet).includes('Control window reply gate'));

    // 3) Click todo to open ChannelThreadSheet -> read-only browsing allowed, all reply writes locked
    const openTodoBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).includes('打开 Thread'),
      inboxSheet
    )[0];
    mounted.clickElement(openTodoBtn);
    await flushUi(mounted, 20);

    const threadSheet = mounted.findAll(
      (el) => el.props?.['data-slot'] === 'sheet-content' && mounted.textOf(el).includes('线程讨论')
    )[0];
    assert.ok(threadSheet, 'ChannelThreadSheet must open on non-Control window');
    assert.ok(mounted.textOf(threadSheet).includes('请确认 #296 方案'));

    // Read-only Alert appears with antigravity host label; unauthorized Slack OAuth banner does NOT clutter UI
    const roAlert = mounted.findAll(
      (el) => el.props?.['data-slot'] === 'control-reply-readonly-alert',
      threadSheet
    )[0];
    assert.ok(roAlert, 'Read-only alert must be shown in ChannelThreadSheet');
    assert.equal(
      mounted.textOf(roAlert).trim(),
      '当前为只读视图，仅 antigravity 的 Control 绑定窗口可回复'
    );
    assert.equal(
      mounted.textOf(threadSheet).includes('尚未授权个人 Slack 身份'),
      false,
      'Must NOT stack personal Slack OAuth warning on top of Control read-only lock'
    );

    // Refresh button remains enabled for reading updates; quickReplies / reply-to-message / textarea / attach / mention / send are locked
    const refreshBtn = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === '同步 Slack 线程',
      threadSheet
    )[0];
    assert.equal(Boolean(refreshBtn?.props?.disabled), false, 'Refresh button must stay enabled in read-only mode');

    assert.equal(
      mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '回复此条', threadSheet).length,
      0,
      'Per-message quote reply button must be hidden in read-only mode'
    );

    const chip1 = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).trim() === '方案 1（只读防误触）',
      threadSheet
    )[0];
    assert.ok(chip1, 'Quick reply chip text stays visible for context');
    assert.equal(Boolean(chip1.props?.disabled), true, 'Quick reply chip must be disabled');
    mounted.clickElement(chip1);
    const textarea = mounted.findAll((el) => el.tag === 'textarea', threadSheet)[0];
    assert.equal(Boolean(textarea?.props?.disabled), true, 'Textarea must be disabled');
    assert.equal(textarea?.props?.value, '', 'Clicking disabled quick reply must NOT prefill textarea');

    const attachBtn = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === '添加附件',
      threadSheet
    )[0];
    const mentionBtn = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label'] === '@提及成员',
      threadSheet
    )[0];
    const sendBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).trim() === '发送',
      threadSheet
    )[0];
    assert.equal(Boolean(attachBtn?.props?.disabled), true, 'Attachment button must be disabled');
    assert.equal(Boolean(mentionBtn?.props?.disabled), true, 'Mention button must be disabled');
    assert.equal(Boolean(sendBtn?.props?.disabled), true, 'Send button must be disabled');

    // Drop & Paste must NOT attach files when locked
    const dropContainer = mounted.findAll((el) => typeof el.props?.onDrop === 'function', threadSheet)[0];
    await dropContainer.props.onDrop({
      preventDefault: () => {},
      dataTransfer: { files: [{ name: 'blocked.png', size: 100, type: 'image/png' }] },
    });
    await flushUi(mounted);
    assert.equal(mounted.textOf(threadSheet).includes('blocked.png'), false);
    assert.equal(sendCalls.length, 0);

    // B. ChannelMessagesView also enforces read-only gate on bottom composer & thread sheet
    for (const btn of mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭')) {
      mounted.clickElement(btn);
    }
    await flushUi(mounted);
    const msgBtn = mounted.findAll((el) => el.tag === 'button' && el.props?.value === 'messages')[0];
    mounted.clickElement(msgBtn);
    await flushUi(mounted, 20);
    const viewRoAlert = mounted.findAll((el) => el.props?.['data-slot'] === 'control-reply-readonly-alert')[0];
    assert.ok(viewRoAlert, 'ChannelMessagesView bottom composer must also enforce Control window gate');
    assert.equal(
      mounted.textOf(viewRoAlert).trim(),
      '当前为只读视图，仅 antigravity 的 Control 绑定窗口可回复'
    );
    mounted.unmount();

    // C. Unbound Control -> shows unbound hint
    mode = 'unbound_control';
    mounted = await harness.mount(() => wrapProviders(ui, ui.createElement(ui.App, null)), {}, { ui });
    await flushUi(mounted, 20);
    const topBtn2 = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).includes('#296 Control window reply gate')
    )[0];
    mounted.clickElement(topBtn2);
    await flushUi(mounted, 20);
    const unboundSheet = mounted.findAll(
      (el) => el.props?.['data-slot'] === 'sheet-content' && mounted.textOf(el).includes('线程讨论')
    )[0];
    const unboundAlert = mounted.findAll(
      (el) => el.props?.['data-slot'] === 'control-reply-readonly-alert',
      unboundSheet
    )[0];
    assert.ok(unboundAlert);
    assert.equal(
      mounted.textOf(unboundAlert).trim(),
      'Control 尚未绑定窗口，请先绑定 Control 窗口后再回复'
    );
    mounted.unmount();

    // D. Matching Control bound window -> unlocked! Quick reply prefills and controls are enabled
    mode = 'bound_control';
    mounted = await harness.mount(() => wrapProviders(ui, ui.createElement(ui.App, null)), {}, { ui });
    await flushUi(mounted, 20);
    const topBtn3 = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).includes('#296 Control window reply gate')
    )[0];
    mounted.clickElement(topBtn3);
    await flushUi(mounted, 20);
    const boundSheet = mounted.findAll(
      (el) => el.props?.['data-slot'] === 'sheet-content' && mounted.textOf(el).includes('线程讨论')
    )[0];
    assert.equal(
      mounted.findAll((el) => el.props?.['data-slot'] === 'control-reply-readonly-alert', boundSheet).length,
      0,
      'Control bound window must NOT show read-only alert'
    );
    const boundChip = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).trim() === '方案 1（只读防误触）',
      boundSheet
    )[0];
    assert.equal(Boolean(boundChip?.props?.disabled), false);
    mounted.clickElement(boundChip);
    await flushUi(mounted);
    const updatedBoundSheet = mounted.findAll(
      (el) => el.props?.['data-slot'] === 'sheet-content' && mounted.textOf(el).includes('线程讨论')
    )[0];
    const boundTextarea = mounted.findAll((el) => el.tag === 'textarea', updatedBoundSheet)[0];
    assert.equal(Boolean(boundTextarea?.props?.disabled), false);
    assert.equal(boundTextarea?.props?.value, '方案 1（只读防误触）');
    const boundSendBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).trim() === '发送',
      updatedBoundSheet
    )[0];
    assert.equal(Boolean(boundSendBtn?.props?.disabled), false);
  } finally {
    mounted.unmount();
  }
});

test('Server (AC-3): ui_channel_send_message fails closed with CONTROL_WINDOW_REQUIRED for non-Control ui_sent without blocking agent_sent', async (t) => {
  const prevFetch = globalThis.fetch;
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  const env = makeTempEnv('gtd-server-reply-gate-');
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dir;

  const slackCalls = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('chat.postMessage')) {
      const body = JSON.parse(String(init?.body || '{}'));
      slackCalls.push(body);
      const ts = `170000200${slackCalls.length}.000100`;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          channel: 'C_CTRL',
          ts,
          message: { ts, thread_ts: body.thread_ts || ts, text: body.text, user: 'U_BOSS' },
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

  const cfg = setupServerEnv(env, { controlConvId: '', hostId: 'antigravity' });
  const db = new DispatchDb(env.dbPath);
  t.after(() => db.close());

  const stateRuntime = createStateRuntime({
    hostAdapter: stubHostAdapter,
    sidecarWatch: { health: () => ({ running: false, status: 'stopped', lastTickAt: 0, lastError: '', updatedAt: 0, stale: false }) },
    slackOAuthManager: { getStatus: () => null },
    server: null,
  });
  const actions = new Map();
  registerChannelMessageActions((name, _schema, handler) => actions.set(name, handler), { stateRuntime });
  const sendAction = actions.get('ui_channel_send_message');

  // 1. Control unbound + ui_sent -> CONTROL_WINDOW_REQUIRED, zero Slack calls
  const unboundRes = JSON.parse(
    (await sendAction(
      { subscriptionId: 'sub:acme__app:control', channelId: 'C_CTRL', text: 'must block unbound' },
      { _gtdIdentifyNonce: 'pane-nonce-1', _meta: { conversationId: 'conv-other' } }
    )).content[0].text
  );
  assert.equal(unboundRes.ok, false);
  assert.equal(unboundRes.code, 'CONTROL_WINDOW_REQUIRED');
  assert.match(unboundRes.error, /Control 尚未绑定窗口/);
  assert.equal(slackCalls.length, 0);

  // 2. Bind Control to conv-ctrl; call with empty callerConvId & mismatched conv-other -> CONTROL_WINDOW_REQUIRED
  cfg.subscriptions[0].conversationId = 'conv-ctrl';
  saveConfig(cfg, env.cfgPath);

  const emptyCallerRes = JSON.parse(
    (await sendAction(
      { subscriptionId: 'sub:acme__app:control', channelId: 'C_CTRL', text: 'must block empty caller' },
      { _gtdIdentifyNonce: 'pane-nonce-1' }
    )).content[0].text
  );
  assert.equal(emptyCallerRes.ok, false);
  assert.equal(emptyCallerRes.code, 'CONTROL_WINDOW_REQUIRED');
  assert.match(emptyCallerRes.error, /仅 antigravity 的 Control 绑定窗口可回复/);
  assert.equal(slackCalls.length, 0);

  const wrongWinRes = JSON.parse(
    (await sendAction(
      { subscriptionId: 'sub:acme__app:control', channelId: 'C_CTRL', text: 'must block wrong win' },
      { _gtdIdentifyNonce: 'pane-nonce-1', _meta: { conversationId: 'conv-other' } }
    )).content[0].text
  );
  assert.equal(wrongWinRes.ok, false);
  assert.equal(wrongWinRes.code, 'CONTROL_WINDOW_REQUIRED');
  assert.equal(slackCalls.length, 0);

  // 3. Remote nodeId mismatch even with matching convId -> CONTROL_WINDOW_REQUIRED
  db.initOrGetClusterState({ clusterId: 'cluster:test', centerNodeId: 'node:0000111122223333' });
  cfg.subscriptions[0].nodeId = 'node:aaaa111122223333';
  saveConfig(cfg, env.cfgPath);
  const wrongNodeRes = JSON.parse(
    (await sendAction(
      { subscriptionId: 'sub:acme__app:control', channelId: 'C_CTRL', text: 'must block wrong node' },
      { _gtdIdentifyNonce: 'pane-nonce-1', _meta: { conversationId: 'conv-ctrl' } }
    )).content[0].text
  );
  assert.equal(wrongNodeRes.ok, false);
  assert.equal(wrongNodeRes.code, 'CONTROL_WINDOW_REQUIRED');
  assert.equal(slackCalls.length, 0);

  // 3b. Whitespace-padded equivalent subscriptionId on mismatched window MUST fail closed with 0 Slack calls; missing/blank subscriptionId MUST fail closed on ui_sent
  const paddedWrongRes = JSON.parse(
    (await sendAction(
      { subscriptionId: ' sub:acme__app:control ', channelId: 'C_CTRL', text: 'must block padded id' },
      { _gtdIdentifyNonce: 'pane-nonce-1', _meta: { conversationId: 'conv-other' } }
    )).content[0].text
  );
  assert.equal(paddedWrongRes.ok, false);
  assert.equal(paddedWrongRes.code, 'CONTROL_WINDOW_REQUIRED');
  assert.equal(slackCalls.length, 0);

  const missingSubRes = JSON.parse(
    (await sendAction(
      { subscriptionId: 'sub:acme__app:missing', channelId: 'C_CTRL', text: 'must block missing sub' },
      { _gtdIdentifyNonce: 'pane-nonce-1', _meta: { conversationId: 'conv-other' } }
    )).content[0].text
  );
  assert.equal(missingSubRes.ok, false);
  assert.equal(missingSubRes.code, 'CONTROL_WINDOW_REQUIRED');
  assert.equal(slackCalls.length, 0);

  const blankSubRes = JSON.parse(
    (await sendAction(
      { subscriptionId: '   ', channelId: 'C_CTRL', text: 'must block blank sub' },
      { _gtdIdentifyNonce: 'pane-nonce-1', _meta: { conversationId: 'conv-ctrl' } }
    )).content[0].text
  );
  assert.equal(blankSubRes.ok, false);
  assert.equal(blankSubRes.code, 'CONTROL_WINDOW_REQUIRED');
  assert.equal(slackCalls.length, 0);

  // 4. Matching nodeId & convId -> succeeds (including whitespace-padded equivalent subscriptionId)!
  cfg.subscriptions[0].nodeId = 'node:0000111122223333';
  saveConfig(cfg, env.cfgPath);
  const okUiRes = JSON.parse(
    (await sendAction(
      { subscriptionId: ' sub:acme__app:control ', channelId: 'C_CTRL', text: 'allowed from control window' },
      { _gtdIdentifyNonce: 'pane-nonce-1', _meta: { conversationId: 'conv-ctrl' } }
    )).content[0].text
  );
  assert.equal(okUiRes.ok, true);
  assert.equal(slackCalls.length, 1);
  assert.equal(slackCalls[0].text, 'allowed from control window');

  // 5. agent_sent (no _gtdIdentifyNonce) & CLI sendControlChannelMessage remain unaffected even when Control is unbound/other
  cfg.subscriptions[0].conversationId = '';
  saveConfig(cfg, env.cfgPath);
  const okAgentRes = JSON.parse(
    (await sendAction(
      { subscriptionId: 'sub:acme__app:control', channelId: 'C_CTRL', text: 'assistant reply ok' },
      {}
    )).content[0].text
  );
  assert.equal(okAgentRes.ok, true);
  assert.equal(slackCalls.length, 2);

  const cliSend = await sendControlChannelMessage(db, cfg, {
    subscriptionId: 'sub:acme__app:control',
    channelId: 'C_CTRL',
    text: 'cli reply ok',
    source: 'agent_sent',
    secretsPath: env.secretsPath,
  });
  assert.equal(cliSend.ok, true);
  assert.equal(slackCalls.length, 3);
});

test('MCP stdio Thin Client (AC-3): ui_channel_send_message with identifyNonce returns CONTROL_WINDOW_REQUIRED', async (t) => {
  const centerEnv = makeTempEnv('gtd-thin-gate-center-');
  const thinEnv = makeTempEnv('gtd-thin-gate-client-');
  t.after(() => {
    centerEnv.cleanup();
    thinEnv.cleanup();
  });

  const center = loadOrCreateNodeIdentity(centerEnv.dir);
  const clientId = loadOrCreateNodeIdentity(thinEnv.dir);
  const centerDb = new DispatchDb(centerEnv.dbPath);
  centerDb.initOrGetClusterState({ clusterId: 'cluster:gate-test', centerNodeId: center.nodeId, nowMs: Date.now() });
  pairNode(centerDb, 'cluster:gate-test', center, clientId, 'codex-thin');
  let centerCfg = createDefaultConfig();
  centerCfg.repos.push({
    id: 'repo:acme/app',
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    enabled: true,
  });
  centerCfg.subscriptions.push({
    id: 'sub:acme__app:control',
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    routeMode: 'per-role',
    conversationId: 'conv-center-ctrl',
  });
  saveConfig(centerCfg, centerEnv.cfgPath);

  const srv = await createControlServer({
    db: centerDb,
    identity: center,
    clusterId: centerDb.getClusterState().clusterId,
    host: '127.0.0.1',
    port: 0,
    configPath: centerEnv.cfgPath,
  });
  t.after(async () => {
    await srv.close();
    centerDb.close();
  });

  const thinCfg = createDefaultConfig();
  thinCfg.controlClient = {
    discoveryMode: 'manual',
    manualUrl: srv.url,
    expectedPubKeyFp: center.pubKeyFp,
    registryUrl: '',
    remoteDispatchEnabled: true,
  };
  saveConfig(thinCfg, thinEnv.cfgPath);

  const mcp = startMcpStdioClient({ dataDir: thinEnv.dir });
  try {
    await mcp.init();
    await mcp.rpc(2, 'tools/call', {
      name: 'ui_get_state',
      arguments: { scopeKey: 'github.com|default|acme/app' },
    });
    const res = await mcp.rpc(3, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_send_message',
        identifyNonce: 'pane-thin-nonce-1',
        params: { subscriptionId: 'sub:acme__app:control', text: 'blocked thin ui send' },
      },
    });
    assert.equal(res.result?.structuredContent?.ok, false);
    assert.equal(res.result?.structuredContent?.code, 'CONTROL_WINDOW_REQUIRED');
    assert.equal(res.result?.structuredContent?.errorCode, 'CONTROL_WINDOW_REQUIRED');
  } finally {
    await mcp.close();
  }
});

test('MCP stdio Thin Client (AC-1 & AC-2): online Thin Client reads real cached thread with redaction, rejects unbound/other window, and allows bound Codex & Antigravity Control windows', async (t) => {
  const prevFetch = globalThis.fetch;
  const slackPosts = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('chat.postMessage')) {
      const body = JSON.parse(String(init?.body || '{}'));
      slackPosts.push(body);
      const ts = `170000300${slackPosts.length}.000100`;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          channel: 'C_CTRL',
          ts,
          message: { ts, thread_ts: body.thread_ts || ts, text: body.text, user: 'U_BOSS' },
        }),
      };
    }
    throw new Error(`Unexpected fetch URL: ${u}`);
  };
  t.after(() => {
    globalThis.fetch = prevFetch;
  });

  const centerEnv = makeTempEnv('gtd-thin-e2e-center-');
  const codexEnv = makeTempEnv('gtd-thin-e2e-codex-');
  const agyEnv = makeTempEnv('gtd-thin-e2e-agy-');
  t.after(() => {
    centerEnv.cleanup();
    codexEnv.cleanup();
    agyEnv.cleanup();
  });

  const center = loadOrCreateNodeIdentity(centerEnv.dir);
  const codexId = loadOrCreateNodeIdentity(codexEnv.dir);
  const agyId = loadOrCreateNodeIdentity(agyEnv.dir);
  const centerDb = new DispatchDb(centerEnv.dbPath);
  const now = Date.now();
  centerDb.initOrGetClusterState({ clusterId: 'cluster:thin-e2e', centerNodeId: center.nodeId, nowMs: now });
  pairNode(centerDb, 'cluster:thin-e2e', center, codexId, 'codex-thin');
  pairNode(centerDb, 'cluster:thin-e2e', center, agyId, 'agy-thin');

  setChannelSecret(
    'acct-1',
    { botToken: 'xoxb-mock-center-bot-secret', appId: 'A_E2E', teamId: 'T_E2E' },
    centerEnv.secretsPath
  );
  setChannelSecret(
    slackUserSecretKey('T_E2E'),
    {
      userToken: 'xoxp-mock-center-user-secret',
      userId: 'U_BOSS',
      userName: 'boss',
      displayName: 'Boss',
      teamId: 'T_E2E',
      scopes: ['chat:write', 'files:write'],
    },
    centerEnv.secretsPath
  );

  let centerCfg = createDefaultConfig();
  centerCfg.repos.push({
    id: 'repo:acme/app',
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    localPath: '/Users/example/private-workspace/app',
    enabled: true,
  });
  centerCfg = upsertChannelAccount(centerCfg, {
    id: 'acct-1',
    provider: 'slack',
    label: 'CtrlSlack',
    workspaceId: 'T_E2E',
    workspaceName: 'Acme',
    accountId: 'U_BOT',
    botId: 'B_BOT',
    appId: 'A_E2E',
    accountName: 'CtrlBot',
    scopes: [...SLACK_BOT_SCOPES],
  }).config;
  centerCfg.subscriptions.push({
    id: 'sub:acme__app:control',
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    routeMode: 'per-role',
    nodeId: center.nodeId,
    hostId: 'antigravity',
    conversationId: 'conv-center-ctrl',
    humanChannel: {
      enabled: true,
      provider: 'slack',
      accountId: 'acct-1',
      channelId: 'C_CTRL',
      channelName: 'ctrl-app',
      triggerMode: 'all',
      triggerKeywords: [],
      notifyOnEscalation: true,
      maxAutomatedHops: 8,
    },
  });
  saveConfig(centerCfg, centerEnv.cfgPath);

  centerDb.upsertRepoItem({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 296,
    kind: 'issue',
    title: 'Control window reply gate',
    state: 'open',
    stage: 'stage:human-gate',
    labels: ['stage:human-gate', 'P2'],
    updatedAtMs: now - 60_000,
  });
  centerDb.upsertTaskChannelThread({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 296,
    subscriptionId: 'sub:acme__app:control',
    provider: 'slack',
    channelId: 'C_CTRL',
    threadId: '1700.296',
  });
  centerDb.upsertChannelMessages('sub:acme__app:control', 'slack', 'C_CTRL', [
    {
      messageId: '1700.296',
      threadId: '1700.296',
      senderId: 'B_BOT',
      senderName: 'CtrlBot',
      botId: 'B_BOT',
      isBot: true,
      direction: 'outbound',
      text: '审批 #296，详见 /Users/example/private-workspace/app/secret.txt api_key=sk-secret-123456',
      createdAtMs: now - 60_000,
      raw: {
        quickReplies: ['批准', '退回修改'],
        issueNumber: 296,
      },
    },
  ]);

  const srv = await createControlServer({
    db: centerDb,
    identity: center,
    clusterId: centerDb.getClusterState().clusterId,
    host: '127.0.0.1',
    port: 0,
    configPath: centerEnv.cfgPath,
    centerHostId: 'antigravity',
  });
  t.after(async () => {
    await srv.close();
    centerDb.close();
  });

  const writeThinCfg = (cfgPath) => {
    const c = createDefaultConfig();
    c.controlClient = {
      discoveryMode: 'manual',
      manualUrl: srv.url,
      expectedPubKeyFp: center.pubKeyFp,
      registryUrl: '',
      remoteDispatchEnabled: false,
    };
    saveConfig(c, cfgPath);
  };
  writeThinCfg(codexEnv.cfgPath);
  writeThinCfg(agyEnv.cfgPath);

  const codexMcp = startMcpStdioClient({ dataDir: codexEnv.dir, env: { GTD_HOST: 'codex' } });
  const agyMcp = startMcpStdioClient({ dataDir: agyEnv.dir, env: { GTD_HOST: 'antigravity' } });
  t.after(async () => {
    await codexMcp.close().catch(() => {});
    await agyMcp.close().catch(() => {});
  });

  await codexMcp.init();
  await agyMcp.init();

  // 1. Fresh online Thin Client (without prior ui_get_state scopeKey!) reads real cached thread message & redacts tokens/paths
  const listRes = await codexMcp.rpc(2, 'tools/call', {
    name: 'ui_channel_action',
    arguments: {
      action: 'ui_channel_list_messages',
      params: {
        subscriptionId: 'sub:acme__app:control',
        channelId: 'C_CTRL',
        threadId: '1700.296',
        refresh: false,
      },
    },
  });
  const listPayload = listRes.result?.structuredContent;
  assert.equal(listPayload?.ok, true);
  assert.equal(listPayload?.messages?.length, 1);
  assert.equal(listPayload?.messages?.[0]?.message_id, '1700.296');
  assert.deepEqual(listPayload?.messages?.[0]?.quickReplies, ['批准', '退回修改']);
  const serializedList = JSON.stringify(listPayload);
  assert.equal(serializedList.includes('sk-secret-123456'), false, 'Must redact secret tokens');
  assert.equal(serializedList.includes('/Users/example/private-workspace'), false, 'Must redact Center local paths');
  assert.equal(serializedList.includes('xoxp-mock-center-user-secret'), false, 'Must never expose userToken');

  // Also verify ui_get_state exposes sanitized channelUserAuth metadata (without userToken)
  const stateRes = await codexMcp.rpc(3, 'tools/call', {
    name: 'ui_get_state',
    arguments: { scopeKey: 'github.com|default|acme/app' },
  });
  const thinUiState = stateRes.result?.structuredContent;
  assert.equal(thinUiState?.channelUserAuth?.slack?.T_E2E?.authorized, true);
  assert.equal(JSON.stringify(thinUiState).includes('xoxp-mock-center-user-secret'), false);

  // 2. When Control is bound on Center, Codex Thin Client write is rejected with CONTROL_WINDOW_REQUIRED & 0 Slack calls
  const rejectRemoteRes = await codexMcp.rpc(4, 'tools/call', {
    name: 'ui_channel_action',
    arguments: {
      action: 'ui_channel_send_message',
      identifyNonce: 'pane-codex-1',
      conversationId: 'conv-codex-other',
      params: {
        subscriptionId: 'sub:acme__app:control',
        channelId: 'C_CTRL',
        threadId: '1700.296',
        text: 'must reject remote',
      },
    },
  });
  assert.equal(rejectRemoteRes.result?.structuredContent?.ok, false);
  assert.equal(rejectRemoteRes.result?.structuredContent?.code, 'CONTROL_WINDOW_REQUIRED');
  assert.match(rejectRemoteRes.result?.structuredContent?.error || '', /仅 antigravity 的 Control 绑定窗口可回复/);
  assert.equal(slackPosts.length, 0);

  // 3. Rebind Control to Codex Thin Client -> matching node+conv sends 1 Slack message, mismatched conv on Codex still rejected
  centerCfg.subscriptions[0].nodeId = codexId.nodeId;
  centerCfg.subscriptions[0].hostId = 'codex';
  centerCfg.subscriptions[0].conversationId = 'conv-codex-ctrl';
  saveConfig(centerCfg, centerEnv.cfgPath);

  const rejectWrongConvCodex = await codexMcp.rpc(5, 'tools/call', {
    name: 'ui_channel_action',
    arguments: {
      action: 'ui_channel_send_message',
      identifyNonce: 'pane-codex-2',
      conversationId: 'conv-codex-other',
      params: {
        subscriptionId: 'sub:acme__app:control',
        channelId: 'C_CTRL',
        threadId: '1700.296',
        text: 'must reject wrong conv on same node',
      },
    },
  });
  assert.equal(rejectWrongConvCodex.result?.structuredContent?.code, 'CONTROL_WINDOW_REQUIRED');
  assert.equal(slackPosts.length, 0);

  const allowCodexRes = await codexMcp.rpc(6, 'tools/call', {
    name: 'ui_channel_action',
    arguments: {
      action: 'ui_channel_send_message',
      identifyNonce: 'pane-codex-3',
      conversationId: 'conv-codex-ctrl',
      params: {
        subscriptionId: 'sub:acme__app:control',
        channelId: 'C_CTRL',
        threadId: '1700.296',
        text: 'approved from codex control',
      },
    },
  });
  assert.equal(allowCodexRes.result?.structuredContent?.ok, true, `Codex send failed: ${JSON.stringify(allowCodexRes.result)}`);
  assert.equal(slackPosts.length, 1);
  assert.equal(slackPosts[0].text, 'approved from codex control');

  // 4. Rebind Control to Antigravity Thin Client -> matching node+conv sends 1 Slack message; Codex now rejected
  centerCfg.subscriptions[0].nodeId = agyId.nodeId;
  centerCfg.subscriptions[0].hostId = 'antigravity';
  centerCfg.subscriptions[0].conversationId = 'conv-agy-ctrl';
  saveConfig(centerCfg, centerEnv.cfgPath);

  const allowAgyRes = await agyMcp.rpc(7, 'tools/call', {
    name: 'ui_channel_action',
    arguments: {
      action: 'ui_channel_send_message',
      identifyNonce: 'pane-agy-1',
      conversationId: 'conv-agy-ctrl',
      params: {
        subscriptionId: 'sub:acme__app:control',
        channelId: 'C_CTRL',
        threadId: '1700.296',
        text: 'approved from agy thin control',
      },
    },
  });
  assert.equal(allowAgyRes.result?.structuredContent?.ok, true, `Agy thin send failed: ${JSON.stringify(allowAgyRes.result)}`);
  assert.equal(slackPosts.length, 2);
  assert.equal(slackPosts[1].text, 'approved from agy thin control');
});

test('UI regression (AC-2): Boss Todo Worker-thread fallback enforces Control gate in both BossDesk & ChannelMessagesView while keeping normal non-todo channels unlocked, and separates read failure from empty thread', async (t) => {
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = () => 0;
  t.after(() => {
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
  });

  const harness = createUiTestHarness(t, { prefix: 'gtd-worker-fallback-gate-' });
  const ui = await harness.loadBundle({
    entryCode: `
      export { ToastProvider } from '@/components/ui/toaster';
      export { TooltipProvider } from '@/components/ui/tooltip';
      export { App } from '@/App';
    `,
  });

  const now = Date.now();
  const repo = 'acme/app';
  const centerNodeId = 'node:center000011112222';
  const thinNodeId = 'node:codex0000011112222';
  let currentConvId = 'conv-other-win';
  let listMode = 'ok'; // 'ok' | 'fail' | 'empty'
  const sendCalls = [];

  const makeState = () => ({
    version: '1.0.0',
    controlMode: 'standalone',
    connectionState: 'online',
    controlOnline: true,
    readonlySnapshot: false,
    localNodeId: centerNodeId,
    centerNodeId,
    centerHostId: 'antigravity',
    currentConversationId: currentConvId,
    sessionRepo: repo,
    workspaceContext: { localPath: '/tmp/app', repo, hasFactoryConfig: false, factoryConfigPath: '' },
    config: {
      version: 3,
      dispatchEnabled: true,
      pollIntervalSec: 10,
      channelPollIntervalSec: 3,
      defaultModel: 'inherit',
      defaultFallbackModels: ['flash'],
      notifyDesktop: false,
      defaultOccupancyTtlMin: 30,
      repos: [{ id: 'repo:acme/app', repo, alias: 'app', localPath: '/tmp/app', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true }],
      subscriptions: [
        {
          id: 'sub:acme__app:control',
          repo,
          name: 'Control',
          unit: 'Control',
          role: 'control',
          enabled: true,
          routeMode: 'per-role',
          conversationId: 'conv-ctrl-bound',
          windowBound: true,
          boundNodeId: thinNodeId,
          boundHostId: 'antigravity',
          nodeId: thinNodeId,
          hostId: 'antigravity',
          maxConcurrent: 1,
          model: 'inherit',
          fallbackModels: [],
          cooldownSec: 15,
          rules: { itemKinds: ['issue'], allLabels: [], anyLabels: ['stage:human-gate'], excludeLabels: [], wakeAgentIds: [], watchMentions: [], allowSelfWakeMarkers: true, respectLeases: true, bestOf2Enabled: false, bestOf2Slots: [] },
          poolMembers: [],
          humanChannel: { enabled: false, provider: 'slack', accountId: '', channelId: '', channelName: '', triggerMode: 'all', triggerKeywords: [], notifyOnEscalation: true, maxAutomatedHops: 8 },
        },
        {
          id: 'sub:acme__app:worker',
          repo,
          name: 'Worker',
          unit: 'Worker',
          role: 'worker',
          enabled: true,
          routeMode: 'per-role',
          conversationId: 'conv-worker-win',
          windowBound: true,
          boundNodeId: centerNodeId,
          boundHostId: 'antigravity',
          nodeId: centerNodeId,
          hostId: 'antigravity',
          maxConcurrent: 1,
          model: 'inherit',
          fallbackModels: [],
          cooldownSec: 15,
          rules: { itemKinds: ['issue'], allLabels: [], anyLabels: ['stage:work'], excludeLabels: [], wakeAgentIds: [], watchMentions: [], allowSelfWakeMarkers: true, respectLeases: true, bestOf2Enabled: false, bestOf2Slots: [] },
          poolMembers: [],
          humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-1', channelId: 'C_WORKER', channelName: 'worker-app', triggerMode: 'all', triggerKeywords: [], notifyOnEscalation: true, maxAutomatedHops: 8 },
        },
      ],
      channelAccounts: [{
        id: 'acct-1',
        provider: 'slack',
        label: 'WorkerBot',
        workspaceId: 'T_1',
        workspaceName: 'Acme',
        accountId: 'U_BOT',
        botId: 'B_BOT',
        accountName: 'WorkerBot',
        scopes: ['channels:history', 'chat:write'],
        tokenMask: 'xoxb-***',
        createdAt: 1000,
        updatedAt: 1000,
      }],
    },
    channelProviders: [{ id: 'slack', label: 'Slack', configured: true }],
    channelAccountAvatars: {},
    channelScopeGaps: {},
    channelUserAuth: { slack: { T_1: { authorized: true, userId: 'U_BOSS', displayName: 'Boss', teamId: 'T_1', scopes: ['chat:write', 'files:write'] } } },
    channelOAuthStatus: null,
    channelCursors: [],
    channelRuntimeStatus: {},
    channelInboxSummary: { pendingCount: 0, waitingTargetCount: 0, failedCount: 0, items: [] },
    channelPreview: null,
    taskChannelThreads: [
      { repo, number: 296, subscription_id: 'sub:acme__app:worker', provider: 'slack', channel_id: 'C_WORKER', thread_id: '1700.296', created_at: now - 120_000, updated_at: now - 120_000 },
    ],
    sidecar: { running: true, status: 'running', lastTickAt: now, lastError: '', updatedAt: now, stale: false },
    auth: { ok: true, login: 'octocat', error: '' },
    toolchain: { gh: { bin: 'gh', found: true }, git: { bin: 'git', found: true }, agentapi: { bin: 'agentapi', found: true } },
    syncStates: { [repo]: { repo, last_poll_at: now, last_error: '' } },
    tasks: [
      { repo, number: 296, kind: 'issue', title: 'Fallback worker todo', state: 'open', stage: 'stage:human-gate', priority: 'P2', priority_rank: 2, labels: ['stage:human-gate', 'P2'], updated_at_ms: now - 120_000 },
    ],
    occupancies: [],
    dispatchLogs: [],
  });

  const workerTodoMsg = {
    subscription_id: 'sub:acme__app:worker',
    provider: 'slack',
    channel_id: 'C_WORKER',
    message_id: '1700.296',
    thread_id: '1700.296',
    sender_id: 'B_BOT',
    sender_name: 'WorkerBot',
    bot_id: 'B_BOT',
    is_bot: true,
    isSelfBot: true,
    direction: 'outbound',
    text: 'Worker thread escalation for #296',
    quickReplies: ['批准继续', '暂停'],
    created_at_ms: now - 120_000,
    replyCount: 0,
    latestReplyAtMs: 0,
    linkedTask: { repo, number: 296, kind: 'issue', title: 'Fallback worker todo', state: 'open' },
    inboxStatus: '',
    inboxId: null,
    inboxError: '',
    attachments: [],
  };
  const normalWorkerMsg = {
    subscription_id: 'sub:acme__app:worker',
    provider: 'slack',
    channel_id: 'C_WORKER',
    message_id: '1700.100',
    thread_id: '',
    sender_id: 'B_BOT',
    sender_name: 'WorkerBot',
    bot_id: 'B_BOT',
    is_bot: true,
    isSelfBot: true,
    direction: 'outbound',
    text: 'Normal non-todo worker message',
    created_at_ms: now - 240_000,
    replyCount: 0,
    latestReplyAtMs: 0,
    linkedTask: null,
    inboxStatus: '',
    inboxId: null,
    inboxError: '',
    attachments: [],
  };

  ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
    if (name === 'ui_get_state') {
      return { content: [{ type: 'text', text: JSON.stringify(makeState()) }] };
    }
    if (name === 'ui_channel_action' && args?.action === 'ui_channel_list_messages') {
      if (listMode === 'fail') {
        return { content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'CONTROL_WRITE_PENDING', error: 'Thin Client read failed' }) }] };
      }
      if (listMode === 'empty') {
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, messages: [], knownUsers: [] }) }] };
      }
      if (args?.params?.threadId === '1700.296') {
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, messages: [workerTodoMsg], knownUsers: [] }) }] };
      }
      if (args?.params?.threadId === '1700.100') {
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, messages: [normalWorkerMsg], knownUsers: [] }) }] };
      }
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, messages: [workerTodoMsg, normalWorkerMsg], knownUsers: [] }) }] };
    }
    if (name === 'ui_channel_action' && args?.action === 'ui_channel_send_message') {
      sendCalls.push(args.params);
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, state: makeState() }) }] };
    }
    return { content: [{ type: 'text', text: '{}' }] };
  };

  let mounted = await harness.mount(() => wrapProviders(ui, ui.createElement(ui.App, null)), {}, { ui });
  try {
    await flushUi(mounted, 20);

    // 1. Entry 1 (BossDesk -> ChannelThreadSheet): Boss Todo fell back to Worker thread, Control is bound elsewhere -> MUST lock!
    const topTodoBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).includes('#296 Fallback worker todo')
    )[0];
    assert.ok(topTodoBtn);
    mounted.clickElement(topTodoBtn);
    await flushUi(mounted, 20);

    const bossSheet = mounted.findAll(
      (el) => el.props?.['data-slot'] === 'sheet-content' && mounted.textOf(el).includes('线程讨论')
    )[0];
    assert.ok(bossSheet);
    const bossAlert = mounted.findAll((el) => el.props?.['data-slot'] === 'control-reply-readonly-alert', bossSheet)[0];
    assert.ok(bossAlert, 'Boss Todo Worker fallback must still enforce Control gate');
    assert.equal(mounted.textOf(bossAlert).trim(), '当前为只读视图，仅 antigravity 的 Control 绑定窗口可回复');
    const chip = mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '批准继续', bossSheet)[0];
    assert.equal(Boolean(chip?.props?.disabled), true, 'Quick reply chip must be disabled on Worker fallback');
    assert.equal(Boolean(mounted.findAll((el) => el.tag === 'textarea', bossSheet)[0]?.props?.disabled), true);
    assert.equal(Boolean(mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '添加附件', bossSheet)[0]?.props?.disabled), true);
    assert.equal(Boolean(mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '发送', bossSheet)[0]?.props?.disabled), true);
    assert.equal(sendCalls.length, 0);

    // Close Boss thread sheet
    for (const btn of mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭')) {
      mounted.clickElement(btn);
    }
    await flushUi(mounted);

    // 2. Entry 2 (ChannelMessagesView):
    // 2a. Worker main feed (non-Control channel) remains UNLOCKED!
    const msgBtn = mounted.findAll((el) => el.tag === 'button' && el.props?.value === 'messages')[0];
    mounted.clickElement(msgBtn);
    await flushUi(mounted, 20);
    assert.equal(
      mounted.findAll((el) => el.props?.['data-slot'] === 'control-reply-readonly-alert').length,
      0,
      'Normal non-Control channel feed must remain unlocked'
    );

    // 2b. Opening normal non-todo thread (1700.100) in Worker channel remains UNLOCKED!
    const historyFeed = mounted.findAll((el) => el.props?.['data-history-feed'] !== undefined)[0];
    assert.ok(historyFeed);
    const threadBtns = mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '回复', historyFeed);
    assert.equal(threadBtns.length, 2);
    mounted.clickElement(threadBtns[1]);
    await flushUi(mounted, 20);
    const normalThreadSheet = mounted.findAll((el) => el.props?.['data-slot'] === 'sheet-content' && mounted.textOf(el).includes('线程讨论'))[0];
    assert.ok(mounted.textOf(normalThreadSheet).includes('Normal non-todo worker message'));
    assert.equal(
      mounted.findAll((el) => el.props?.['data-slot'] === 'control-reply-readonly-alert', normalThreadSheet).length,
      0,
      'Normal non-todo Worker thread must remain unlocked'
    );
    for (const btn of mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '关闭')) {
      mounted.clickElement(btn);
    }
    await flushUi(mounted);

    // 2c. Opening Boss Todo fallback thread (1700.296) in Worker channel MUST lock!
    const historyFeed2 = mounted.findAll((el) => el.props?.['data-history-feed'] !== undefined)[0];
    const threadBtns2 = mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '回复', historyFeed2);
    mounted.clickElement(threadBtns2[0]);
    await flushUi(mounted, 20);
    const todoThreadSheet = mounted.findAll((el) => el.props?.['data-slot'] === 'sheet-content' && mounted.textOf(el).includes('线程讨论'))[0];
    assert.ok(mounted.textOf(todoThreadSheet).includes('Worker thread escalation for #296'));
    const viewTodoAlert = mounted.findAll((el) => el.props?.['data-slot'] === 'control-reply-readonly-alert', todoThreadSheet)[0];
    assert.ok(viewTodoAlert, 'Boss Todo fallback thread inside ChannelMessagesView must enforce Control gate');
    mounted.unmount();

    // 3. Read failure vs empty thread separation in read-only ChannelThreadSheet
    listMode = 'fail';
    mounted = await harness.mount(() => wrapProviders(ui, ui.createElement(ui.App, null)), {}, { ui });
    await flushUi(mounted, 20);
    mounted.clickElement(mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).includes('#296 Fallback worker todo'))[0]);
    await flushUi(mounted, 20);
    const failSheet = mounted.findAll((el) => el.props?.['data-slot'] === 'sheet-content' && mounted.textOf(el).includes('线程讨论'))[0];
    const failText = mounted.textOf(failSheet);
    assert.equal(failText.includes('读取线程消息失败'), true, 'Failed read must display failure state');
    assert.equal(failText.includes('暂无线程消息'), false, 'Failed read must NOT masquerade as empty thread');
    assert.equal(failText.includes('直接在下方回复'), false, 'Read-only failed state must NOT invite direct reply');
    mounted.unmount();

    listMode = 'empty';
    mounted = await harness.mount(() => wrapProviders(ui, ui.createElement(ui.App, null)), {}, { ui });
    await flushUi(mounted, 20);
    mounted.clickElement(mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).includes('#296 Fallback worker todo'))[0]);
    await flushUi(mounted, 20);
    const emptySheet = mounted.findAll((el) => el.props?.['data-slot'] === 'sheet-content' && mounted.textOf(el).includes('线程讨论'))[0];
    const emptyText = mounted.textOf(emptySheet);
    assert.equal(emptyText.includes('暂无线程消息'), true);
    assert.equal(emptyText.includes('当前为只读视图'), true);
    assert.equal(emptyText.includes('直接在下方回复'), false, 'Read-only empty thread must NOT tell user to reply below');
  } finally {
    mounted.unmount();
  }
});
