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
  if (!Object.prototype.hasOwnProperty.call(env, 'GTD_HOST_ID')) {
    delete childEnv.GTD_HOST_ID;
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
      export { canReplyInControlChannel, isBoundToLocalWindow } from '@/lib/status';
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

  // 7. Explicit hostId conflict on same convId & same/empty nodeId -> other_window; legacy missing hostId -> allowed
  const codexExplicitSub = {
    ...centerSub,
    nodeId: '',
    boundNodeId: '',
    hostId: 'codex',
    boundHostId: 'codex',
    conversationId: 'conv-shared',
  };
  assert.equal(
    ui.isBoundToLocalWindow(codexExplicitSub, 'conv-shared', '', false, 'antigravity'),
    false,
    'Conflicting localHostId=antigravity must reject explicit hostId=codex even with identical convId'
  );
  assert.equal(
    ui.isBoundToLocalWindow(codexExplicitSub, 'conv-shared', '', false, 'codex'),
    true,
    'Matching localHostId=codex with identical convId must allow'
  );
  const hostConflictGate = ui.canReplyInControlChannel({
    controlSub: codexExplicitSub,
    convId: 'conv-shared',
    localNodeId: '',
    localHostId: 'antigravity',
    centerNodeId: '',
    centerHostId: 'antigravity',
    isThinClient: false,
  });
  assert.equal(hostConflictGate.allowed, false);
  assert.equal(hostConflictGate.reason, 'other_window');
  assert.equal(hostConflictGate.hint, '当前为只读视图，仅 codex 的 Control 绑定窗口可回复');

  const legacyMissingHostSub = {
    ...centerSub,
    nodeId: '',
    boundNodeId: '',
    hostId: '',
    boundHostId: '',
    conversationId: 'conv-shared',
  };
  assert.equal(
    ui.isBoundToLocalWindow(legacyMissingHostSub, 'conv-shared', '', false, 'antigravity'),
    true,
    'Legacy config missing hostId must remain allowed when convId matches'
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

  const codexMcp = startMcpStdioClient({ dataDir: codexEnv.dir, env: { GTD_HOST_ID: 'codex' } });
  const agyMcp = startMcpStdioClient({ dataDir: agyEnv.dir, env: { GTD_HOST_ID: 'antigravity' } });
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

test('Local Server & UI (AC-2 & AC-3): explicit hostId conflict with same convId & empty nodeId rejects ui_sent while preserving legacy missing hostId', async (t) => {
  const prevFetch = globalThis.fetch;
  const slackCalls = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('chat.postMessage')) {
      slackCalls.push(JSON.parse(String(init?.body || '{}')));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          channel: 'C_CTRL',
          ts: `170000400${slackCalls.length}.000100`,
          message: { ts: `170000400${slackCalls.length}.000100`, text: 'ok', user: 'U_BOSS' },
        }),
      };
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };
  t.after(() => {
    globalThis.fetch = prevFetch;
  });

  const env = makeTempEnv('gtd-host-conflict-local-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dir;
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    env.cleanup();
  });

  // Single-host config without explicit nodeId, Control bound to hostId='codex' & convId='conv-shared'
  let cfg = setupServerEnv(env, { controlConvId: 'conv-shared', nodeId: '', hostId: 'codex' });
  const db = new DispatchDb(env.dbPath);
  const stateRuntime = createStateRuntime({
    hostAdapter: stubHostAdapter, // id: 'antigravity'
    sidecarWatch: { health: () => ({ running: true, status: 'ok', lastTickAt: Date.now(), lastError: '', updatedAt: Date.now(), stale: false }) },
    slackOAuthManager: { getStatus: () => null },
    server: null,
  });
  const handlers = new Map();
  registerChannelMessageActions((name, _meta, handler) => handlers.set(name, handler), {
    stateRuntime,
    hostAdapter: stubHostAdapter,
  });
  const sendAction = handlers.get('ui_channel_send_message');

  // 1. Antigravity adapter with SAME convId='conv-shared' & hostId='codex' -> MUST reject CONTROL_WINDOW_REQUIRED, 0 Slack calls
  const conflictRes = JSON.parse(
    (await sendAction(
      { subscriptionId: 'sub:acme__app:control', channelId: 'C_CTRL', threadId: '1700.296', text: 'cross host same conv' },
      { _gtdIdentifyNonce: 'pane-nonce-hc-1', _meta: { conversationId: 'conv-shared' } }
    )).content[0].text
  );
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.code, 'CONTROL_WINDOW_REQUIRED');
  assert.match(conflictRes.error || '', /仅 codex 的 Control 绑定窗口可回复/);
  assert.equal(slackCalls.length, 0);

  // 2. Same host (hostId='antigravity') & same convId -> 1 Slack call
  cfg.subscriptions[0].hostId = 'antigravity';
  saveConfig(cfg, env.cfgPath);
  const sameHostOkRes = JSON.parse(
    (await sendAction(
      { subscriptionId: 'sub:acme__app:control', channelId: 'C_CTRL', threadId: '1700.296', text: 'same host ok' },
      { _gtdIdentifyNonce: 'pane-nonce-hc-1', _meta: { conversationId: 'conv-shared' } }
    )).content[0].text
  );
  assert.equal(sameHostOkRes.ok, true);
  assert.equal(slackCalls.length, 1);

  // 3. Same host & different convId, or padded subId on wrong convId -> 0 Slack calls
  const diffConvRes = JSON.parse(
    (await sendAction(
      { subscriptionId: ' sub:acme__app:control ', channelId: 'C_CTRL', threadId: '1700.296', text: 'diff conv blocked' },
      { _gtdIdentifyNonce: 'pane-nonce-hc-1', _meta: { conversationId: 'conv-other' } }
    )).content[0].text
  );
  assert.equal(diffConvRes.ok, false);
  assert.equal(diffConvRes.code, 'CONTROL_WINDOW_REQUIRED');
  assert.equal(slackCalls.length, 1);

  // 4. Legacy config missing hostId (hostId='') & matching convId -> allowed (1 additional Slack call = 2)
  cfg.subscriptions[0].hostId = '';
  saveConfig(cfg, env.cfgPath);
  const legacyOkRes = JSON.parse(
    (await sendAction(
      { subscriptionId: 'sub:acme__app:control', channelId: 'C_CTRL', threadId: '1700.296', text: 'legacy ok' },
      { _gtdIdentifyNonce: 'pane-nonce-hc-1', _meta: { conversationId: 'conv-shared' } }
    )).content[0].text
  );
  assert.equal(legacyOkRes.ok, true);
  assert.equal(slackCalls.length, 2);

  // 5. UI mount check: same convId & same nodeId, explicit boundHostId='codex' vs hostInfo.id='antigravity' -> locked!
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = () => 0;
  t.after(() => {
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
  });
  const harness = createUiTestHarness(t, { prefix: 'gtd-app-host-conflict-' });
  const ui = await harness.loadBundle({
    entryCode: `
      export { ToastProvider } from '@/components/ui/toaster';
      export { TooltipProvider } from '@/components/ui/tooltip';
      export { App } from '@/App';
    `,
  });
  const now = Date.now();
  const makeConflictUiState = () => ({
    version: '1.0.0',
    controlMode: 'local',
    connectionState: 'online',
    readonlySnapshot: false,
    controlOnline: true,
    localNodeId: 'node:same000011112222',
    centerNodeId: 'node:same000011112222',
    centerHostId: 'antigravity',
    hostInfo: { id: 'antigravity', name: 'Antigravity', capabilities: {} },
    currentConversationId: 'conv-shared',
    config: {
      ...cfg,
      subscriptions: [
        {
          ...cfg.subscriptions[0],
          nodeId: 'node:same000011112222',
          boundNodeId: 'node:same000011112222',
          hostId: 'codex',
          boundHostId: 'codex',
          windowBound: true,
          conversationId: 'conv-shared',
        },
      ],
    },
    channelProviders: [{ id: 'slack', label: 'Slack', configured: true }],
    channelUserAuth: { slack: { T_GATE: { authorized: true, userId: 'U_BOSS', displayName: 'Boss', teamId: 'T_GATE', scopes: ['chat:write', 'files:write'] } } },
    taskChannelThreads: [
      { repo: 'acme/app', number: 296, subscription_id: 'sub:acme__app:control', provider: 'slack', channel_id: 'C_CTRL', thread_id: '1700.296', created_at: now - 60_000, updated_at: now - 60_000 },
    ],
    tasks: [
      { repo: 'acme/app', number: 296, kind: 'issue', title: 'Host conflict UI check', state: 'open', stage: 'stage:human-gate', priority: 'P2', priority_rank: 2, labels: ['stage:human-gate', 'P2'], updated_at_ms: now - 60_000 },
    ],
    occupancies: [],
    dispatchLogs: [],
    syncStates: { 'acme/app': { repo: 'acme/app', last_poll_at: now, last_error: '' } },
    sidecar: { running: true, status: 'running', lastTickAt: now, lastError: '', updatedAt: now, stale: false },
    auth: { ok: true, login: 'octocat', error: '' },
    toolchain: { gh: { bin: 'gh', found: true }, git: { bin: 'git', found: true }, agentapi: { bin: 'agentapi', found: true } },
  });
  ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
    if (name === 'ui_get_state') return { content: [{ type: 'text', text: JSON.stringify(makeConflictUiState()) }] };
    if (name === 'ui_channel_action' && args?.action === 'ui_channel_list_messages') {
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: true,
            messages: [{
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
              text: 'Approval needed',
              quickReplies: ['批准', '退回'],
              created_at_ms: now - 60_000,
              replyCount: 0,
              latestReplyAtMs: 0,
              linkedTask: { repo: 'acme/app', number: 296, kind: 'issue', title: 'Host conflict UI check', state: 'open' },
              attachments: [],
            }],
            knownUsers: [],
          }),
        }],
      };
    }
    return { content: [{ type: 'text', text: '{}' }] };
  };
  const mounted = await harness.mount(() => wrapProviders(ui, ui.createElement(ui.App, null)), {}, { ui });
  try {
    await flushUi(mounted, 20);
    mounted.clickElement(mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).includes('#296 Host conflict UI check'))[0]);
    await flushUi(mounted, 20);
    const sheet = mounted.findAll((el) => el.props?.['data-slot'] === 'sheet-content' && mounted.textOf(el).includes('线程讨论'))[0];
    const alert = mounted.findAll((el) => el.props?.['data-slot'] === 'control-reply-readonly-alert', sheet)[0];
    assert.ok(alert, 'UI must show read-only alert when boundHostId=codex conflicts with hostInfo.id=antigravity even with identical convId & nodeId');
    assert.equal(mounted.textOf(alert).trim(), '当前为只读视图，仅 codex 的 Control 绑定窗口可回复');
    assert.equal(Boolean(mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '批准', sheet)[0]?.props?.disabled), true);
    assert.equal(Boolean(mounted.findAll((el) => el.tag === 'textarea', sheet)[0]?.props?.disabled), true);
    assert.equal(Boolean(mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '添加附件', sheet)[0]?.props?.disabled), true);
    assert.equal(Boolean(mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '发送', sheet)[0]?.props?.disabled), true);
  } finally {
    mounted.unmount();
  }
});

test('Local & Paired Thin Client + Center (AC-1..AC-3): Boss Todo Worker-thread fallback authorizes via scoped Control, delivers to Worker thread, and keeps normal Worker channels isolated', async (t) => {
  const prevFetch = globalThis.fetch;
  const slackPosts = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('chat.postMessage')) {
      const body = JSON.parse(String(init?.body || '{}'));
      slackPosts.push(body);
      const ts = `170000500${slackPosts.length}.000100`;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          channel: body.channel,
          ts,
          message: { ts, thread_ts: body.thread_ts || ts, text: body.text, user: 'U_BOSS' },
        }),
      };
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };
  t.after(() => {
    globalThis.fetch = prevFetch;
  });

  // --- Part A: Local server path ---
  const localEnv = makeTempEnv('gtd-worker-todo-local-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = localEnv.dir;
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    localEnv.cleanup();
  });

  let localCfg = setupServerEnv(localEnv, { controlConvId: 'conv-local-ctrl', hostId: 'antigravity' });
  localCfg.subscriptions.push({
    id: 'sub:acme__app:worker',
    repo: 'acme/app',
    name: 'Worker',
    unit: 'Worker',
    role: 'worker',
    enabled: true,
    routeMode: 'per-role',
    conversationId: 'conv-local-worker',
    maxConcurrent: 1,
    humanChannel: {
      enabled: true,
      provider: 'slack',
      accountId: 'acct-1',
      channelId: 'C_WORKER',
      channelName: 'worker-app',
      triggerMode: 'all',
      triggerKeywords: [],
      notifyOnEscalation: true,
      maxAutomatedHops: 8,
    },
  });
  saveConfig(localCfg, localEnv.cfgPath);
  const localDb = new DispatchDb(localEnv.dbPath);
  const now = Date.now();
  localDb.upsertRepoItem({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 296,
    kind: 'issue',
    title: 'Worker-anchored human gate todo',
    state: 'open',
    stage: 'stage:human-gate',
    labels: ['stage:human-gate', 'P2'],
    updatedAtMs: now - 60_000,
  });
  localDb.upsertRepoItem({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 100,
    kind: 'issue',
    title: 'Normal work issue',
    state: 'open',
    stage: 'stage:work',
    labels: ['stage:work', 'P2'],
    updatedAtMs: now - 120_000,
  });
  localDb.upsertTaskChannelThread({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 296,
    subscriptionId: 'sub:acme__app:worker',
    provider: 'slack',
    channelId: 'C_WORKER',
    threadId: '1700.296',
  });
  localDb.upsertTaskChannelThread({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 100,
    subscriptionId: 'sub:acme__app:worker',
    provider: 'slack',
    channelId: 'C_WORKER',
    threadId: '1700.100',
  });

  const stateRuntime = createStateRuntime({
    hostAdapter: stubHostAdapter,
    sidecarWatch: { health: () => ({ running: true, status: 'ok', lastTickAt: now, lastError: '', updatedAt: now, stale: false }) },
    slackOAuthManager: { getStatus: () => null },
    server: null,
  });
  const localHandlers = new Map();
  registerChannelMessageActions((name, _meta, handler) => localHandlers.set(name, handler), {
    stateRuntime,
    hostAdapter: stubHostAdapter,
  });
  const localSend = localHandlers.get('ui_channel_send_message');

  // Local non-Control window MUST be rejected on Worker Boss Todo thread (both with and without targetIssueNumber)
  const localNonCtrlTodoReject = JSON.parse(
    (await localSend(
      { subscriptionId: 'sub:acme__app:worker', channelId: 'C_WORKER', threadId: '1700.296', targetIssueNumber: 296, text: '批准' },
      { _gtdIdentifyNonce: 'pane-loc-1', _meta: { conversationId: 'conv-local-worker' } }
    )).content[0].text
  );
  assert.equal(localNonCtrlTodoReject.ok, false);
  assert.equal(localNonCtrlTodoReject.code, 'CONTROL_WINDOW_REQUIRED');
  assert.equal(slackPosts.length, 0);

  const localNonCtrlNoTargetReject = JSON.parse(
    (await localSend(
      { subscriptionId: 'sub:acme__app:worker', channelId: 'C_WORKER', threadId: '1700.296', text: '批准 without target' },
      { _gtdIdentifyNonce: 'pane-loc-1', _meta: { conversationId: 'conv-local-worker' } }
    )).content[0].text
  );
  assert.equal(localNonCtrlNoTargetReject.ok, false);
  assert.equal(localNonCtrlNoTargetReject.code, 'CONTROL_WINDOW_REQUIRED');
  assert.equal(slackPosts.length, 0);

  // Local bound Control window MUST succeed and deliver to original Worker thread (C_WORKER / 1700.296)
  const localCtrlTodoOk = JSON.parse(
    (await localSend(
      { subscriptionId: 'sub:acme__app:worker', channelId: 'C_WORKER', threadId: '1700.296', targetIssueNumber: 296, text: '批准' },
      { _gtdIdentifyNonce: 'pane-loc-2', _meta: { conversationId: 'conv-local-ctrl' } }
    )).content[0].text
  );
  assert.equal(localCtrlTodoOk.ok, true);
  assert.equal(slackPosts.length, 1);
  assert.equal(slackPosts[0].channel, 'C_WORKER');
  assert.equal(slackPosts[0].thread_ts, '1700.296');
  assert.equal(slackPosts[0].text, '[#296] 批准');

  // Local normal Worker channel message (non-todo thread & top-level) remains allowed
  const localNormalWorkerOk = JSON.parse(
    (await localSend(
      { subscriptionId: 'sub:acme__app:worker', channelId: 'C_WORKER', threadId: '1700.100', text: 'normal worker reply' },
      { _gtdIdentifyNonce: 'pane-loc-1', _meta: { conversationId: 'conv-local-worker' } }
    )).content[0].text
  );
  assert.equal(localNormalWorkerOk.ok, true);
  assert.equal(slackPosts.length, 2);
  assert.equal(slackPosts[1].channel, 'C_WORKER');
  assert.equal(slackPosts[1].thread_ts, '1700.100');

  // --- Part B: Paired Center + Codex Thin Client + Antigravity Thin Client ---
  const centerEnv = makeTempEnv('gtd-worker-todo-center-');
  const codexEnv = makeTempEnv('gtd-worker-todo-codex-');
  const agyEnv = makeTempEnv('gtd-worker-todo-agy-');
  t.after(() => {
    centerEnv.cleanup();
    codexEnv.cleanup();
    agyEnv.cleanup();
  });

  const center = loadOrCreateNodeIdentity(centerEnv.dir);
  const codexId = loadOrCreateNodeIdentity(codexEnv.dir);
  const agyId = loadOrCreateNodeIdentity(agyEnv.dir);
  const centerDb = new DispatchDb(centerEnv.dbPath);
  centerDb.initOrGetClusterState({ clusterId: 'cluster:worker-todo-e2e', centerNodeId: center.nodeId, nowMs: now });
  pairNode(centerDb, 'cluster:worker-todo-e2e', center, codexId, 'codex-thin');
  pairNode(centerDb, 'cluster:worker-todo-e2e', center, agyId, 'agy-thin');

  setChannelSecret('acct-1', { botToken: 'xoxb-mock-wt-bot', appId: 'A_WT', teamId: 'T_WT' }, centerEnv.secretsPath);
  setChannelSecret(
    slackUserSecretKey('T_WT'),
    { userToken: 'xoxp-mock-wt-user', userId: 'U_BOSS', userName: 'boss', displayName: 'Boss', teamId: 'T_WT', scopes: ['chat:write', 'files:write'] },
    centerEnv.secretsPath
  );

  let centerCfg = createDefaultConfig();
  centerCfg.repos.push({ id: 'repo:acme/app', scopeKey: 'github.com|default|acme/app', repo: 'acme/app', enabled: true });
  centerCfg = upsertChannelAccount(centerCfg, {
    id: 'acct-1',
    provider: 'slack',
    label: 'CtrlSlack',
    workspaceId: 'T_WT',
    workspaceName: 'Acme',
    accountId: 'U_BOT',
    botId: 'B_BOT',
    appId: 'A_WT',
    accountName: 'CtrlBot',
    scopes: [...SLACK_BOT_SCOPES],
  }).config;
  centerCfg.subscriptions.push(
    {
      id: 'sub:acme__app:control',
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      routeMode: 'per-role',
      nodeId: codexId.nodeId,
      hostId: 'codex',
      conversationId: 'conv-codex-ctrl',
      humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-1', channelId: 'C_CTRL', channelName: 'ctrl-app', triggerMode: 'all', triggerKeywords: [], notifyOnEscalation: true, maxAutomatedHops: 8 },
    },
    {
      id: 'sub:acme__app:worker',
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      name: 'Worker',
      unit: 'Worker',
      role: 'worker',
      enabled: true,
      routeMode: 'per-role',
      nodeId: center.nodeId,
      hostId: 'antigravity',
      conversationId: 'conv-center-worker',
      humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-1', channelId: 'C_WORKER', channelName: 'worker-app', triggerMode: 'all', triggerKeywords: [], notifyOnEscalation: true, maxAutomatedHops: 8 },
    }
  );
  saveConfig(centerCfg, centerEnv.cfgPath);

  centerDb.upsertRepoItem({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 296,
    kind: 'issue',
    title: 'Worker-anchored human gate todo',
    state: 'open',
    stage: 'stage:human-gate',
    labels: ['stage:human-gate', 'P2'],
    updatedAtMs: now - 60_000,
  });
  centerDb.upsertRepoItem({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 100,
    kind: 'issue',
    title: 'Normal work issue',
    state: 'open',
    stage: 'stage:work',
    labels: ['stage:work', 'P2'],
    updatedAtMs: now - 120_000,
  });
  centerDb.upsertTaskChannelThread({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 296,
    subscriptionId: 'sub:acme__app:worker',
    provider: 'slack',
    channelId: 'C_WORKER',
    threadId: '1700.296',
  });
  centerDb.upsertTaskChannelThread({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 100,
    subscriptionId: 'sub:acme__app:worker',
    provider: 'slack',
    channelId: 'C_WORKER',
    threadId: '1700.100',
  });
  centerDb.upsertChannelMessages('sub:acme__app:worker', 'slack', 'C_WORKER', [
    {
      messageId: '1700.296',
      threadId: '1700.296',
      senderId: 'B_BOT',
      senderName: 'WorkerBot',
      botId: 'B_BOT',
      isBot: true,
      direction: 'outbound',
      text: 'Worker escalation #296',
      createdAtMs: now - 60_000,
      raw: { quickReplies: ['批准', '退回'], targetIssueNumber: 296 },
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

  const writeThin = (cfgPath) => {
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
  writeThin(codexEnv.cfgPath);
  writeThin(agyEnv.cfgPath);

  const codexMcp = startMcpStdioClient({ dataDir: codexEnv.dir, env: { GTD_HOST_ID: 'codex' } });
  const agyMcp = startMcpStdioClient({ dataDir: agyEnv.dir, env: { GTD_HOST_ID: 'antigravity' } });
  t.after(async () => {
    await codexMcp.close().catch(() => {});
    await agyMcp.close().catch(() => {});
  });
  await codexMcp.init();
  await agyMcp.init();

  const stRes = await codexMcp.rpc(99, 'tools/call', {
    name: 'ui_get_state',
    arguments: { scopeKey: 'github.com|default|acme/app' },
  });
  assert.equal(stRes.result?.structuredContent?.controlOnline, true, `Codex state not online: ${JSON.stringify(stRes.result)}`);

  // B1. Bound Codex Control window sends directly to Control thread -> succeeds (slackPosts = 3)
  const directCtrlRes = await codexMcp.rpc(2, 'tools/call', {
    name: 'ui_channel_action',
    arguments: {
      action: 'ui_channel_send_message',
      identifyNonce: 'pane-wt-codex-1',
      conversationId: 'conv-codex-ctrl',
      params: { subscriptionId: 'sub:acme__app:control', channelId: 'C_CTRL', threadId: '1700.999', text: 'direct control ok' },
    },
  });
  assert.equal(directCtrlRes.result?.structuredContent?.ok, true, `Direct Ctrl failed: ${JSON.stringify(directCtrlRes.result)}`);
  assert.equal(slackPosts.length, 3);
  assert.equal(slackPosts[2].channel, 'C_CTRL');

  // B2. Bound Codex Control window replies to Worker-anchored Boss Todo thread -> succeeds & delivers to C_WORKER / 1700.296 (slackPosts = 4)
  const workerTodoOkRes = await codexMcp.rpc(3, 'tools/call', {
    name: 'ui_channel_action',
    arguments: {
      action: 'ui_channel_send_message',
      identifyNonce: 'pane-wt-codex-2',
      conversationId: 'conv-codex-ctrl',
      params: {
        subscriptionId: 'sub:acme__app:worker',
        channelId: 'C_WORKER',
        threadId: '1700.296',
        targetIssueNumber: 296,
        text: '批准',
      },
    },
  });
  assert.equal(workerTodoOkRes.result?.structuredContent?.ok, true, `Bound Codex Worker-todo failed: ${JSON.stringify(workerTodoOkRes.result)}`);
  assert.equal(slackPosts.length, 4);
  assert.equal(slackPosts[3].channel, 'C_WORKER');
  assert.equal(slackPosts[3].thread_ts, '1700.296');
  assert.equal(slackPosts[3].text, '[#296] 批准');

  // B3. Other window on Codex OR remote Antigravity Thin Client replaying exact Worker Boss Todo params -> CONTROL_WINDOW_REQUIRED, 0 new sends
  const otherCodexTodoReject = await codexMcp.rpc(4, 'tools/call', {
    name: 'ui_channel_action',
    arguments: {
      action: 'ui_channel_send_message',
      identifyNonce: 'pane-wt-codex-3',
      conversationId: 'conv-codex-other',
      params: {
        subscriptionId: 'sub:acme__app:worker',
        channelId: 'C_WORKER',
        threadId: '1700.296',
        targetIssueNumber: 296,
        text: '批准',
      },
    },
  });
  assert.equal(otherCodexTodoReject.result?.structuredContent?.ok, false);
  assert.equal(otherCodexTodoReject.result?.structuredContent?.code, 'CONTROL_WINDOW_REQUIRED');
  assert.equal(slackPosts.length, 4);

  const agyRemoteTodoReject = await agyMcp.rpc(5, 'tools/call', {
    name: 'ui_channel_action',
    arguments: {
      action: 'ui_channel_send_message',
      identifyNonce: 'pane-wt-agy-1',
      conversationId: 'conv-codex-ctrl', // even with identical convId, wrong node & wrong host!
      params: {
        subscriptionId: 'sub:acme__app:worker',
        channelId: 'C_WORKER',
        threadId: '1700.296',
        targetIssueNumber: 296,
        text: '批准',
      },
    },
  });
  assert.equal(agyRemoteTodoReject.result?.structuredContent?.ok, false);
  assert.equal(agyRemoteTodoReject.result?.structuredContent?.code, 'CONTROL_WINDOW_REQUIRED');
  assert.equal(slackPosts.length, 4);

  // B4. Normal non-todo Worker thread (or spoofed targetIssueNumber on non-todo thread) on Thin Client -> remains CONTROL_WRITE_PENDING (never opens all Worker writes!)
  const normalWorkerPending = await codexMcp.rpc(6, 'tools/call', {
    name: 'ui_channel_action',
    arguments: {
      action: 'ui_channel_send_message',
      identifyNonce: 'pane-wt-codex-4',
      conversationId: 'conv-codex-ctrl',
      params: {
        subscriptionId: 'sub:acme__app:worker',
        channelId: 'C_WORKER',
        threadId: '1700.100',
        targetIssueNumber: 296, // spoofed todo number on non-todo thread 1700.100!
        text: 'must stay pending',
      },
    },
  });
  assert.equal(normalWorkerPending.result?.structuredContent?.ok, false);
  assert.equal(normalWorkerPending.result?.structuredContent?.code, 'CONTROL_WRITE_PENDING');
  assert.equal(slackPosts.length, 4);

  // B5. Assistant / CLI sendControlChannelMessage to Worker thread remains unaffected (slackPosts = 5)
  const assistantSend = await sendControlChannelMessage(centerDb, centerCfg, {
    subscriptionId: 'sub:acme__app:worker',
    channelId: 'C_WORKER',
    threadId: '1700.296',
    text: 'assistant worker reply ok',
    source: 'agent_sent',
    secretsPath: centerEnv.secretsPath,
  });
  assert.equal(assistantSend.ok, true);
  assert.equal(slackPosts.length, 5);
});

test('stalled-only Worker Boss Todo uses authoritative liveness across local and Center+ThinClient, and restores normal Worker behavior upon recovery', async (t) => {
  const now = Date.now();
  const slackPosts = [];
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url || '');
    if (u.includes('slack.com/api/chat.postMessage')) {
      const body = JSON.parse(String(init.body || '{}'));
      slackPosts.push(body);
      const ts = `170000900${slackPosts.length}.000100`;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          channel: body.channel,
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

  // --- Part A: Local server with authoritative liveness ---
  const localEnv = makeTempEnv('gtd-stalled-todo-local-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = localEnv.dir;
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    localEnv.cleanup();
  });

  setChannelSecret('acct-1', { botToken: 'xoxb-mock-st-bot', appId: 'A_ST', teamId: 'T_ST' }, localEnv.secretsPath);
  setChannelSecret(
    slackUserSecretKey('T_ST'),
    { userToken: 'xoxp-mock-st-user', userId: 'U_BOSS', userName: 'boss', displayName: 'Boss', teamId: 'T_ST', scopes: ['chat:write', 'files:write'] },
    localEnv.secretsPath
  );

  let localCfg = createDefaultConfig();
  localCfg.repos.push({ id: 'repo:acme/app', scopeKey: 'github.com|default|acme/app', repo: 'acme/app', enabled: true });
  localCfg = upsertChannelAccount(localCfg, {
    id: 'acct-1',
    provider: 'slack',
    label: 'CtrlSlack',
    workspaceId: 'T_ST',
    workspaceName: 'Acme',
    accountId: 'U_BOT',
    botId: 'B_BOT',
    appId: 'A_ST',
    accountName: 'CtrlBot',
    scopes: [...SLACK_BOT_SCOPES],
  }).config;
  localCfg.subscriptions.push(
    {
      id: 'sub:acme__app:control',
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      routeMode: 'per-role',
      hostId: 'antigravity',
      conversationId: 'conv-local-ctrl',
      humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-1', channelId: 'C_CTRL', channelName: 'ctrl-app', triggerMode: 'all', triggerKeywords: [], notifyOnEscalation: true, maxAutomatedHops: 8 },
    },
    {
      id: 'sub:acme__app:worker',
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      name: 'Worker',
      unit: 'Worker',
      role: 'worker',
      enabled: true,
      routeMode: 'per-role',
      hostId: 'antigravity',
      conversationId: 'conv-worker-stalled',
      humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-1', channelId: 'C_WORKER', channelName: 'worker-app', triggerMode: 'all', triggerKeywords: [], notifyOnEscalation: true, maxAutomatedHops: 8 },
    }
  );
  saveConfig(localCfg, localEnv.cfgPath);

  const localDb = new DispatchDb(localEnv.dbPath);
  t.after(() => localDb.close());
  // Pure stage:work open issue (NO human-gate, NO blocked, NO quick-replies)
  localDb.upsertRepoItem({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 296,
    kind: 'issue',
    title: 'Stalled work issue',
    state: 'open',
    stage: 'stage:work',
    labels: ['stage:work', 'P2'],
    updatedAtMs: now - 300_000,
  });
  localDb.upsertRepoItem({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 100,
    kind: 'issue',
    title: 'Normal work issue',
    state: 'open',
    stage: 'stage:work',
    labels: ['stage:work', 'P2'],
    updatedAtMs: now - 60_000,
  });
  localDb.upsertTaskChannelThread({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 296,
    subscriptionId: 'sub:acme__app:worker',
    provider: 'slack',
    channelId: 'C_WORKER',
    threadId: '1700.296',
  });
  localDb.upsertTaskChannelThread({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 100,
    subscriptionId: 'sub:acme__app:worker',
    provider: 'slack',
    channelId: 'C_WORKER',
    threadId: '1700.100',
  });
  localDb.conn
    .prepare(
      `INSERT INTO worker_occupancy (scope_key, subscription_id, member_id, unit, repo, number, slot, conversation_id, target_node_id, target_host_id, status, acquired_at, expires_at)
       VALUES (?, ?, '', ?, ?, ?, 'default', ?, '', 'antigravity', 'busy', ?, ?)`
    )
    .run('github.com|default|acme/app', 'sub:acme__app:worker', 'Worker', 'acme/app', 296, 'conv-worker-stalled', now - 300_000, now + 600_000);
  // Production format key: `${convId}:${nonce}`
  localDb.setKv('lease_liveness_observations', {
    'conv-worker-stalled:nonce-296': {
      lastBusyAt: now - 360_000,
      firstInactiveAt: now - 300_000,
      updatedAt: now - 60_000,
    },
  });

  let localWorkerRunState = 'RUN_STATE_IDLE';
  let localWorkerUpdateTime = new Date(now - 300_000).toISOString();
  const livenessHostAdapter = {
    id: 'antigravity',
    capabilities: { livenessProbe: 'api', dispatchTransport: 'cli-session' },
    parseConversationId: (v) => String(v || ''),
    extractMetaConversationId: (meta) => String(meta?.conversationId || ''),
    listSessions: async () => ({
      available: true,
      sessions: [
        { id: 'conv-worker-stalled', runState: localWorkerRunState, updateTime: localWorkerUpdateTime },
      ],
    }),
  };

  const stateRuntime = createStateRuntime({
    hostAdapter: livenessHostAdapter,
    sidecarWatch: { health: () => ({ running: true, status: 'ok', lastTickAt: now, lastError: '', updatedAt: now, stale: false }) },
    slackOAuthManager: { getStatus: () => null },
    server: null,
  });
  const localUiState = await stateRuntime.buildStateForCall(localDb, localCfg, { _meta: { conversationId: 'conv-local-other' } });
  const localWorkerAgent = (localUiState.agentStates['github.com|default|acme/app'] || []).find((a) => a.subscriptionId === 'sub:acme__app:worker');
  assert.equal(localWorkerAgent?.isStalled, true);

  const localHandlers = new Map();
  registerChannelMessageActions((name, _meta, handler) => localHandlers.set(name, handler), {
    stateRuntime,
    hostAdapter: livenessHostAdapter,
  });
  const localSend = localHandlers.get('ui_channel_send_message');

  // A1. Local non-Control window on stalled-only Worker todo -> CONTROL_WINDOW_REQUIRED, 0 Slack sends
  const localRejectStalled = JSON.parse(
    (await localSend(
      { subscriptionId: 'sub:acme__app:worker', channelId: 'C_WORKER', threadId: '1700.296', text: 'nudge stalled' },
      { _gtdIdentifyNonce: 'pane-st-loc-1', _meta: { conversationId: 'conv-local-other' } }
    )).content[0].text
  );
  assert.equal(localRejectStalled.ok, false);
  assert.equal(localRejectStalled.code, 'CONTROL_WINDOW_REQUIRED');
  assert.equal(slackPosts.length, 0);

  // A2. Local bound Control window on stalled-only Worker todo -> ok, 1 Slack send to C_WORKER / 1700.296
  const localAllowStalled = JSON.parse(
    (await localSend(
      { subscriptionId: 'sub:acme__app:worker', channelId: 'C_WORKER', threadId: '1700.296', text: '继续处理' },
      { _gtdIdentifyNonce: 'pane-st-loc-2', _meta: { conversationId: 'conv-local-ctrl' } }
    )).content[0].text
  );
  assert.equal(localAllowStalled.ok, true);
  assert.equal(slackPosts.length, 1);
  assert.equal(slackPosts[0].channel, 'C_WORKER');
  assert.equal(slackPosts[0].thread_ts, '1700.296');

  // A3. Local non-Control window on normal Worker thread 1700.100 -> ok (slackPosts = 2)
  const localNormalOk = JSON.parse(
    (await localSend(
      { subscriptionId: 'sub:acme__app:worker', channelId: 'C_WORKER', threadId: '1700.100', text: 'normal worker msg' },
      { _gtdIdentifyNonce: 'pane-st-loc-3', _meta: { conversationId: 'conv-local-other' } }
    )).content[0].text
  );
  assert.equal(localNormalOk.ok, true);
  assert.equal(slackPosts.length, 2);

  // A4. Worker resumes running -> no longer stalled -> local non-Control window can reply normally to 1700.296 (slackPosts = 3)
  localWorkerRunState = 'RUN_STATE_RUNNING';
  localWorkerUpdateTime = new Date(Date.now()).toISOString();
  const localRecoveredState = await stateRuntime.buildStateForCall(
    localDb,
    localCfg,
    { _meta: { conversationId: 'conv-local-other' } },
    { forceRefreshSessions: true }
  );
  const localRecoveredWorker = (localRecoveredState.agentStates['github.com|default|acme/app'] || []).find((a) => a.subscriptionId === 'sub:acme__app:worker');
  assert.equal(localRecoveredWorker?.isStalled, false);

  const localRecoveredSend = JSON.parse(
    (await localSend(
      { subscriptionId: 'sub:acme__app:worker', channelId: 'C_WORKER', threadId: '1700.296', text: 'after recovery' },
      { _gtdIdentifyNonce: 'pane-st-loc-4', _meta: { conversationId: 'conv-local-other' } }
    )).content[0].text
  );
  assert.equal(localRecoveredSend.ok, true);
  assert.equal(slackPosts.length, 3);
  assert.equal(slackPosts[2].channel, 'C_WORKER');
  assert.equal(slackPosts[2].thread_ts, '1700.296');

  // --- Part B: Paired Center + Codex Thin Client + Antigravity Thin Client ---
  const centerEnv = makeTempEnv('gtd-stalled-center-');
  const codexEnv = makeTempEnv('gtd-stalled-codex-');
  const agyEnv = makeTempEnv('gtd-stalled-agy-');
  t.after(() => {
    centerEnv.cleanup();
    codexEnv.cleanup();
    agyEnv.cleanup();
  });

  const center = loadOrCreateNodeIdentity(centerEnv.dir);
  const codexId = loadOrCreateNodeIdentity(codexEnv.dir);
  const agyId = loadOrCreateNodeIdentity(agyEnv.dir);
  const centerDb = new DispatchDb(centerEnv.dbPath);
  centerDb.initOrGetClusterState({ clusterId: 'cluster:stalled-todo-e2e', centerNodeId: center.nodeId, nowMs: now });
  pairNode(centerDb, 'cluster:stalled-todo-e2e', center, codexId, 'codex-thin');
  pairNode(centerDb, 'cluster:stalled-todo-e2e', center, agyId, 'agy-thin');

  setChannelSecret('acct-1', { botToken: 'xoxb-mock-st-cbot', appId: 'A_ST', teamId: 'T_ST' }, centerEnv.secretsPath);
  setChannelSecret(
    slackUserSecretKey('T_ST'),
    { userToken: 'xoxp-mock-st-cuser', userId: 'U_BOSS', userName: 'boss', displayName: 'Boss', teamId: 'T_ST', scopes: ['chat:write', 'files:write'] },
    centerEnv.secretsPath
  );

  let centerCfg = createDefaultConfig();
  centerCfg.repos.push({ id: 'repo:acme/app', scopeKey: 'github.com|default|acme/app', repo: 'acme/app', enabled: true });
  centerCfg = upsertChannelAccount(centerCfg, {
    id: 'acct-1',
    provider: 'slack',
    label: 'CtrlSlack',
    workspaceId: 'T_ST',
    workspaceName: 'Acme',
    accountId: 'U_BOT',
    botId: 'B_BOT',
    appId: 'A_ST',
    accountName: 'CtrlBot',
    scopes: [...SLACK_BOT_SCOPES],
  }).config;
  centerCfg.subscriptions.push(
    {
      id: 'sub:acme__app:control',
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      routeMode: 'per-role',
      nodeId: codexId.nodeId,
      hostId: 'codex',
      conversationId: 'conv-codex-ctrl',
      humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-1', channelId: 'C_CTRL', channelName: 'ctrl-app', triggerMode: 'all', triggerKeywords: [], notifyOnEscalation: true, maxAutomatedHops: 8 },
    },
    {
      id: 'sub:acme__app:worker',
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      name: 'Worker',
      unit: 'Worker',
      role: 'worker',
      enabled: true,
      routeMode: 'per-role',
      nodeId: center.nodeId,
      hostId: 'antigravity',
      conversationId: 'conv-center-worker',
      humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-1', channelId: 'C_WORKER', channelName: 'worker-app', triggerMode: 'all', triggerKeywords: [], notifyOnEscalation: true, maxAutomatedHops: 8 },
    }
  );
  saveConfig(centerCfg, centerEnv.cfgPath);

  centerDb.upsertRepoItem({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 296,
    kind: 'issue',
    title: 'Center stalled work issue',
    state: 'open',
    stage: 'stage:work',
    labels: ['stage:work', 'P2'],
    updatedAtMs: now - 300_000,
  });
  centerDb.upsertRepoItem({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 100,
    kind: 'issue',
    title: 'Normal work issue',
    state: 'open',
    stage: 'stage:work',
    labels: ['stage:work', 'P2'],
    updatedAtMs: now - 60_000,
  });
  centerDb.upsertTaskChannelThread({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 296,
    subscriptionId: 'sub:acme__app:worker',
    provider: 'slack',
    channelId: 'C_WORKER',
    threadId: '1700.296',
  });
  centerDb.upsertTaskChannelThread({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 100,
    subscriptionId: 'sub:acme__app:worker',
    provider: 'slack',
    channelId: 'C_WORKER',
    threadId: '1700.100',
  });
  centerDb.conn
    .prepare(
      `INSERT INTO worker_occupancy (scope_key, subscription_id, member_id, unit, repo, number, slot, conversation_id, target_node_id, target_host_id, status, acquired_at, expires_at)
       VALUES (?, ?, '', ?, ?, ?, 'default', ?, ?, 'antigravity', 'busy', ?, ?)`
    )
    .run('github.com|default|acme/app', 'sub:acme__app:worker', 'Worker', 'acme/app', 296, 'conv-center-worker', center.nodeId, now - 300_000, now + 600_000);
  centerDb.setKv('lease_liveness_observations', {
    'conv-center-worker:nonce-center-296': {
      lastBusyAt: now - 360_000,
      firstInactiveAt: now - 300_000,
      updatedAt: now - 60_000,
    },
  });

  let centerWorkerRunState = 'RUN_STATE_IDLE';
  let centerWorkerUpdateTime = new Date(now - 300_000).toISOString();
  const centerSessionLiveness = {
    getSnapshot: async () => ({
      livenessProbe: 'api',
      localConversations: [
        { id: 'conv-center-worker', runState: centerWorkerRunState, updateTime: centerWorkerUpdateTime },
      ],
    }),
  };

  const srv = await createControlServer({
    db: centerDb,
    identity: center,
    clusterId: centerDb.getClusterState().clusterId,
    host: '127.0.0.1',
    port: 0,
    configPath: centerEnv.cfgPath,
    centerHostId: 'antigravity',
    sessionLiveness: centerSessionLiveness,
  });
  t.after(async () => {
    await srv.close();
    centerDb.close();
  });

  const writeThin = (cfgPath) => {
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
  writeThin(codexEnv.cfgPath);
  writeThin(agyEnv.cfgPath);

  const codexMcp = startMcpStdioClient({ dataDir: codexEnv.dir, env: { GTD_HOST_ID: 'codex' } });
  const agyMcp = startMcpStdioClient({ dataDir: agyEnv.dir, env: { GTD_HOST_ID: 'antigravity' } });
  t.after(async () => {
    await codexMcp.close().catch(() => {});
    await agyMcp.close().catch(() => {});
  });
  await codexMcp.init();
  await agyMcp.init();

  let agyStRes = await agyMcp.rpc(1011, 'tools/call', {
    name: 'ui_get_state',
    arguments: { scopeKey: 'github.com|default|acme/app' },
  });
  if (!agyStRes.result?.structuredContent?.agentStates?.['github.com|default|acme/app']) {
    agyStRes = await agyMcp.rpc(1012, 'tools/call', {
      name: 'ui_get_state',
      arguments: { scopeKey: 'github.com|default|acme/app' },
    });
  }
  assert.equal(agyStRes.result?.structuredContent?.controlOnline, true);

  let stRes = await codexMcp.rpc(101, 'tools/call', {
    name: 'ui_get_state',
    arguments: { scopeKey: 'github.com|default|acme/app' },
  });
  if (!stRes.result?.structuredContent?.agentStates?.['github.com|default|acme/app']) {
    stRes = await codexMcp.rpc(1010, 'tools/call', {
      name: 'ui_get_state',
      arguments: { scopeKey: 'github.com|default|acme/app' },
    });
  }
  assert.equal(stRes.result?.structuredContent?.controlOnline, true);
  const codexWorkerState = (stRes.result?.structuredContent?.agentStates?.['github.com|default|acme/app'] || []).find(
    (a) => a.subscriptionId === 'sub:acme__app:worker'
  );
  assert.equal(codexWorkerState?.isStalled, true);

  // B1. Bound Codex Control window replies to stalled-only Worker todo -> ok, 1 Slack send to C_WORKER / 1700.296 (slackPosts = 4)
  const codexAllowStalled = await codexMcp.rpc(102, 'tools/call', {
    name: 'ui_channel_action',
    arguments: {
      action: 'ui_channel_send_message',
      identifyNonce: 'pane-st-codex-1',
      conversationId: 'conv-codex-ctrl',
      params: {
        subscriptionId: 'sub:acme__app:worker',
        channelId: 'C_WORKER',
        threadId: '1700.296',
        text: '恢复并继续',
      },
    },
  });
  assert.equal(codexAllowStalled.result?.structuredContent?.ok, true, `Bound Codex stalled-todo failed: ${JSON.stringify(codexAllowStalled.result)}`);
  assert.equal(slackPosts.length, 4);
  assert.equal(slackPosts[3].channel, 'C_WORKER');
  assert.equal(slackPosts[3].thread_ts, '1700.296');

  // B2. Other Codex window & remote Antigravity window -> CONTROL_WINDOW_REQUIRED, 0 new Slack sends
  const otherCodexReject = await codexMcp.rpc(103, 'tools/call', {
    name: 'ui_channel_action',
    arguments: {
      action: 'ui_channel_send_message',
      identifyNonce: 'pane-st-codex-2',
      conversationId: 'conv-codex-other',
      params: {
        subscriptionId: 'sub:acme__app:worker',
        channelId: 'C_WORKER',
        threadId: '1700.296',
        text: 'should reject',
      },
    },
  });
  assert.equal(otherCodexReject.result?.structuredContent?.ok, false);
  assert.equal(otherCodexReject.result?.structuredContent?.code, 'CONTROL_WINDOW_REQUIRED');
  assert.equal(slackPosts.length, 4);

  const remoteAgyReject = await agyMcp.rpc(104, 'tools/call', {
    name: 'ui_channel_action',
    arguments: {
      action: 'ui_channel_send_message',
      identifyNonce: 'pane-st-agy-1',
      conversationId: 'conv-codex-ctrl',
      params: {
        subscriptionId: 'sub:acme__app:worker',
        channelId: 'C_WORKER',
        threadId: '1700.296',
        text: 'should reject cross-host',
      },
    },
  });
  assert.equal(remoteAgyReject.result?.structuredContent?.ok, false);
  assert.equal(remoteAgyReject.result?.structuredContent?.code, 'CONTROL_WINDOW_REQUIRED');
  assert.equal(slackPosts.length, 4);

  // B3. Normal Worker thread 1700.100 on Thin Client -> CONTROL_WRITE_PENDING
  const normalPending = await codexMcp.rpc(105, 'tools/call', {
    name: 'ui_channel_action',
    arguments: {
      action: 'ui_channel_send_message',
      identifyNonce: 'pane-st-codex-3',
      conversationId: 'conv-codex-ctrl',
      params: {
        subscriptionId: 'sub:acme__app:worker',
        channelId: 'C_WORKER',
        threadId: '1700.100',
        text: 'normal pending',
      },
    },
  });
  assert.equal(normalPending.result?.structuredContent?.ok, false);
  assert.equal(normalPending.result?.structuredContent?.code, 'CONTROL_WRITE_PENDING');
  assert.equal(slackPosts.length, 4);

  // B4. Worker resumes running on Center -> Thin Client sees isStalled=false and reverts 1700.296 to normal Worker thread (CONTROL_WRITE_PENDING)
  centerWorkerRunState = 'RUN_STATE_RUNNING';
  centerWorkerUpdateTime = new Date(Date.now()).toISOString();
  const recoveredSt = await codexMcp.rpc(106, 'tools/call', {
    name: 'ui_get_state',
    arguments: { scopeKey: 'github.com|default|acme/app' },
  });
  const recoveredWorker = (recoveredSt.result?.structuredContent?.agentStates?.['github.com|default|acme/app'] || []).find(
    (a) => a.subscriptionId === 'sub:acme__app:worker'
  );
  assert.equal(recoveredWorker?.isStalled, false);

  const recoveredThinSend = await codexMcp.rpc(107, 'tools/call', {
    name: 'ui_channel_action',
    arguments: {
      action: 'ui_channel_send_message',
      identifyNonce: 'pane-st-codex-4',
      conversationId: 'conv-codex-ctrl',
      params: {
        subscriptionId: 'sub:acme__app:worker',
        channelId: 'C_WORKER',
        threadId: '1700.296',
        text: 'recovered back to normal worker thread',
      },
    },
  });
  assert.equal(recoveredThinSend.result?.structuredContent?.ok, false);
  assert.equal(recoveredThinSend.result?.structuredContent?.code, 'CONTROL_WRITE_PENDING');
  assert.equal(slackPosts.length, 4);

  // B5. Assistant / CLI sendControlChannelMessage remains unaffected (slackPosts = 5)
  const assistantStalledSend = await sendControlChannelMessage(centerDb, centerCfg, {
    subscriptionId: 'sub:acme__app:worker',
    channelId: 'C_WORKER',
    threadId: '1700.296',
    text: 'assistant stalled ok',
    source: 'agent_sent',
    secretsPath: centerEnv.secretsPath,
  });
  assert.equal(assistantStalledSend.ok, true);
  assert.equal(slackPosts.length, 5);
});

test('UI regression (AC-1 & AC-2): ChannelMessagesView linking an anchored Boss Todo in Worker composer enforces read-only gate and unlocks upon unlink', async (t) => {
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = () => 0;
  t.after(() => {
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
  });

  const harness = createUiTestHarness(t, { prefix: 'gtd-link-todo-ui-' });
  const ui = await harness.loadBundle({
    entryCode: `
      export { App } from '@/App';
      export { ToastProvider } from '@/components/ui/toaster';
      export { TooltipProvider } from '@/components/ui/tooltip';
    `,
  });

  const now = Date.now();
  const centerNodeId = 'node:center000011112222';
  let currentConvId = 'conv-other';
  const sendCalls = [];

  const makeState = () => ({
    controlMode: 'standalone',
    connectionState: 'online',
    controlOnline: true,
    readonlySnapshot: false,
    localNodeId: centerNodeId,
    centerNodeId,
    centerHostId: 'antigravity',
    currentConversationId: currentConvId,
    sessionRepo: 'acme/app',
    hostInfo: { id: 'antigravity', label: 'Antigravity', sessionSupport: 'full' },
    hostRuntimes: [{ nodeId: centerNodeId, hostId: 'antigravity', status: 'online', online: true }],
    identifiedSession: { conversationId: currentConvId, host: 'antigravity' },
    workspaceRepo: 'acme/app',
    activeRepo: 'acme/app',
    activeScopeKey: 'github.com|default|acme/app',
    sidecar: { running: true, status: 'running', lastTickAt: now, lastError: '', updatedAt: now, stale: false },
    auth: { ok: true, login: 'boss', error: '' },
    channelProviders: [{ id: 'slack', label: 'Slack', configured: true }],
    channelAccounts: [
      {
        id: 'acct-1',
        provider: 'slack',
        label: 'CtrlSlack',
        workspaceId: 'T_GATE',
        workspaceName: 'Acme',
        accountId: 'U_BOT',
        botId: 'B_BOT',
        appId: 'A_GATE',
        accountName: 'CtrlBot',
        scopes: ['chat:write', 'files:write'],
      },
    ],
    channelAccountAvatars: {},
    channelUserAuth: {
      slack: {
        T_GATE: {
          authorized: true,
          userId: 'U_BOSS',
          userName: 'boss',
          displayName: 'Boss',
          teamId: 'T_GATE',
          scopes: ['chat:write', 'files:write'],
        },
      },
    },
    channelOAuthStatus: null,
    channelScopeGaps: {},
    channelCursors: [],
    channelRuntimeStatus: {},
    channelInboxSummary: { pendingCount: 0, waitingTargetCount: 0, failedCount: 0, items: [] },
    channelInboxItems: [],
    toolchain: { gh: { bin: 'gh', found: true }, git: { bin: 'git', found: true }, agentapi: { bin: 'agentapi', found: true } },
    syncStates: { 'github.com|default|acme/app': { repo: 'acme/app', scope_key: 'github.com|default|acme/app', last_poll_at: now, last_error: '' } },
    tasks: [
      {
        scope_key: 'github.com|default|acme/app',
        repo: 'acme/app',
        number: 296,
        kind: 'issue',
        title: 'Human gate todo anchored in Worker',
        state: 'open',
        stage: 'stage:human-gate',
        labels: ['stage:human-gate', 'P1'],
        priority: 'P1',
        priority_rank: 1,
        updated_at_ms: now - 60_000,
      },
      {
        scope_key: 'github.com|default|acme/app',
        repo: 'acme/app',
        number: 297,
        kind: 'issue',
        title: 'Stalled todo anchored in Worker',
        state: 'open',
        stage: 'stage:work',
        labels: ['stage:work', 'P2'],
        priority: 'P2',
        priority_rank: 2,
        updated_at_ms: now - 90_000,
      },
      {
        scope_key: 'github.com|default|acme/app',
        repo: 'acme/app',
        number: 100,
        kind: 'issue',
        title: 'Anchored normal work issue',
        state: 'open',
        stage: 'stage:work',
        labels: ['stage:work', 'P2'],
        priority: 'P2',
        priority_rank: 2,
        updated_at_ms: now - 120_000,
      },
      {
        scope_key: 'github.com|default|acme/app',
        repo: 'acme/app',
        number: 999,
        kind: 'issue',
        title: 'Unanchored human gate issue',
        state: 'open',
        stage: 'stage:human-gate',
        labels: ['stage:human-gate', 'P2'],
        priority: 'P2',
        priority_rank: 2,
        updated_at_ms: now - 150_000,
      },
    ],
    taskChannelThreads: [
      {
        scope_key: 'github.com|default|acme/app',
        repo: 'acme/app',
        number: 296,
        subscription_id: 'sub:acme__app:worker',
        provider: 'slack',
        channel_id: 'C_WORKER',
        thread_id: '1700.296',
        created_at: now - 60_000,
        updated_at: now - 60_000,
      },
      {
        scope_key: 'github.com|default|acme/app',
        repo: 'acme/app',
        number: 297,
        subscription_id: 'sub:acme__app:worker',
        provider: 'slack',
        channel_id: 'C_WORKER',
        thread_id: '1700.297',
        created_at: now - 90_000,
        updated_at: now - 90_000,
      },
      {
        scope_key: 'github.com|default|acme/app',
        repo: 'acme/app',
        number: 100,
        subscription_id: 'sub:acme__app:worker',
        provider: 'slack',
        channel_id: 'C_WORKER',
        thread_id: '1700.100',
        created_at: now - 120_000,
        updated_at: now - 120_000,
      },
    ],
    agentStates: {
      'github.com|default|acme/app': [
        {
          subscriptionId: 'sub:acme__app:worker',
          role: 'worker',
          unit: 'Worker',
          name: 'Worker',
          isStalled: true,
          activeTasks: [{ number: 297, title: 'Stalled todo anchored in Worker', isStalled: true, liveness: 'stalled' }],
          pendingTasks: [],
          memberStates: [],
        },
      ],
    },
    pendingQuickReplyThreads: [],
    occupancies: [],
    dispatchLogs: [],
    config: {
      dispatchEnabled: true,
      repos: [{ id: 'repo:acme/app', scopeKey: 'github.com|default|acme/app', repo: 'acme/app', alias: 'app', enabled: true }],
      channelAccounts: [
        {
          id: 'acct-1',
          provider: 'slack',
          label: 'CtrlSlack',
          workspaceId: 'T_GATE',
          workspaceName: 'Acme',
          accountId: 'U_BOT',
          botId: 'B_BOT',
          appId: 'A_GATE',
          accountName: 'CtrlBot',
          scopes: ['chat:write', 'files:write'],
        },
      ],
      subscriptions: [
        {
          id: 'sub:acme__app:worker',
          scopeKey: 'github.com|default|acme/app',
          repo: 'acme/app',
          name: 'Worker',
          unit: 'Worker',
          role: 'worker',
          enabled: true,
          routeMode: 'per-role',
          conversationId: 'conv-worker-1',
          boundNodeId: centerNodeId,
          boundHostId: 'antigravity',
          windowBound: true,
          poolMembers: [],
          rules: { itemKinds: ['issue'], allLabels: [], anyLabels: ['stage:work'], excludeLabels: [], wakeAgentIds: [], watchMentions: [], allowSelfWakeMarkers: true, respectLeases: true, bestOf2Enabled: false, bestOf2Slots: [] },
          humanChannel: {
            enabled: true,
            provider: 'slack',
            accountId: 'acct-1',
            channelId: 'C_WORKER',
            channelName: 'worker-app',
            triggerMode: 'all',
          },
        },
        {
          id: 'sub:acme__app:control',
          scopeKey: 'github.com|default|acme/app',
          repo: 'acme/app',
          name: 'Control',
          unit: 'Control',
          role: 'control',
          enabled: true,
          routeMode: 'per-role',
          conversationId: 'conv-ctrl',
          boundNodeId: centerNodeId,
          boundHostId: 'antigravity',
          windowBound: true,
          poolMembers: [],
          rules: { itemKinds: ['issue'], allLabels: [], anyLabels: ['stage:human-gate'], excludeLabels: [], wakeAgentIds: [], watchMentions: [], allowSelfWakeMarkers: true, respectLeases: true, bestOf2Enabled: false, bestOf2Slots: [] },
          humanChannel: {
            enabled: true,
            provider: 'slack',
            accountId: 'acct-1',
            channelId: 'C_CTRL',
            channelName: 'ctrl-app',
            triggerMode: 'all',
          },
        },
      ],
    },
  });

  ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
    if (name === 'ui_get_state') {
      return { content: [{ type: 'text', text: JSON.stringify(makeState()) }] };
    }
    if (name === 'ui_channel_action' && args?.action === 'ui_channel_list_messages') {
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, messages: [], knownUsers: [] }) }] };
    }
    if (name === 'ui_channel_action' && args?.action === 'ui_channel_send_message') {
      sendCalls.push(args.params);
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, state: makeState() }) }] };
    }
    return { content: [{ type: 'text', text: '{}' }] };
  };

  const pickIssueInComposer = async (mounted, issueNum) => {
    const linkBtn = mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '关联 GitHub 任务')[0];
    assert.ok(linkBtn, 'Issue picker trigger button should exist');
    assert.equal(Boolean(linkBtn.props?.disabled), false, 'Issue picker button must be enabled when unlocked');
    mounted.clickElement(linkBtn);
    await flushUi(mounted, 10);
    const pickerContent = mounted.findAll(
      (el) => el.props?.['data-stub-content'] === '1' && mounted.textOf(el).includes('发送并关联到 GitHub Issue/PR')
    )[0];
    assert.ok(pickerContent, 'Issue picker popover content should open');
    const optionBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).includes(`#${issueNum}`),
      pickerContent
    )[0];
    assert.ok(optionBtn, `Issue #${issueNum} option should appear in picker`);
    mounted.clickElement(optionBtn);
    await flushUi(mounted, 12);
  };

  const selectWorkerChannel = async (mounted) => {
    const workerOpt = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.['data-value'] === 'sub:acme__app:worker'
    )[0];
    assert.ok(workerOpt, 'Worker channel option should exist in selector');
    mounted.clickElement(workerOpt);
    await flushUi(mounted, 12);
  };

  // 1. Non-Control window in Worker channel
  let mounted = await harness.mount(() => wrapProviders(ui, ui.createElement(ui.App, null)), {}, { ui });
  try {
    await flushUi(mounted, 20);
    mounted.clickElement(mounted.findAll((el) => el.tag === 'button' && el.props?.value === 'messages')[0]);
    await flushUi(mounted, 20);

    // Control channel is selected by default and is locked in non-Control window
    assert.equal(mounted.findAll((el) => el.props?.['data-slot'] === 'control-reply-readonly-alert').length, 1);

    // Switch to Worker channel -> initially unlocked
    await selectWorkerChannel(mounted);
    assert.equal(mounted.findAll((el) => el.props?.['data-slot'] === 'control-reply-readonly-alert').length, 0);

    // 1a. Link #296 (human-gate anchored Boss Todo) -> locks composer immediately
    await pickIssueInComposer(mounted, 296);
    const gateAlert = mounted.findAll((el) => el.props?.['data-slot'] === 'control-reply-readonly-alert')[0];
    assert.ok(gateAlert, 'Linking anchored human-gate Boss Todo must display read-only alert');
    assert.equal(mounted.textOf(gateAlert).trim(), '当前为只读视图，仅 antigravity 的 Control 绑定窗口可回复');
    assert.equal(Boolean(mounted.findAll((el) => el.tag === 'textarea')[0]?.props?.disabled), true);
    assert.equal(Boolean(mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '添加附件')[0]?.props?.disabled), true);
    assert.equal(Boolean(mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '关联 GitHub 任务')[0]?.props?.disabled), true);
    assert.equal(Boolean(mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '发送')[0]?.props?.disabled), true);

    // Unlink #296 -> unlocks composer
    const unlinkBtn1 = mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '取消关联任务')[0];
    assert.ok(unlinkBtn1, '取消关联任务 button must remain available when locked by linked todo');
    assert.equal(Boolean(unlinkBtn1.props?.disabled), false);
    mounted.clickElement(unlinkBtn1);
    await flushUi(mounted, 12);
    assert.equal(mounted.findAll((el) => el.props?.['data-slot'] === 'control-reply-readonly-alert').length, 0);
    assert.equal(Boolean(mounted.findAll((el) => el.tag === 'textarea')[0]?.props?.disabled), false);

    // 1b. Link #297 (stalled-only anchored Boss Todo) -> ALSO locks composer immediately
    await pickIssueInComposer(mounted, 297);
    const stalledAlert = mounted.findAll((el) => el.props?.['data-slot'] === 'control-reply-readonly-alert')[0];
    assert.ok(stalledAlert, 'Linking anchored stalled Boss Todo must display read-only alert');
    assert.equal(Boolean(mounted.findAll((el) => el.tag === 'textarea')[0]?.props?.disabled), true);
    assert.equal(Boolean(mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '发送')[0]?.props?.disabled), true);

    // Unlink #297 and send a normal Worker message -> succeeds without issueNumber or threadId
    mounted.clickElement(mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '取消关联任务')[0]);
    await flushUi(mounted, 12);
    const ta = mounted.findAll((el) => el.tag === 'textarea')[0];
    mounted.changeValue(ta, 'normal worker message after unlink');
    await flushUi(mounted, 8);
    const sendBtn = mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '发送')[0];
    assert.equal(Boolean(sendBtn?.props?.disabled), false);
    mounted.clickElement(sendBtn);
    await flushUi(mounted, 12);
    assert.equal(sendCalls.length, 1);
    assert.equal(sendCalls[0].subscriptionId, 'sub:acme__app:worker');
    assert.equal(sendCalls[0].issueNumber, undefined);
    assert.equal(sendCalls[0].threadId, undefined);
    assert.equal(sendCalls[0].text, 'normal worker message after unlink');

    // 1c. Link #100 (anchored normal work issue) & #999 (unanchored human-gate issue) -> remain UNLOCKED
    await pickIssueInComposer(mounted, 100);
    assert.equal(mounted.findAll((el) => el.props?.['data-slot'] === 'control-reply-readonly-alert').length, 0);
    mounted.clickElement(mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '取消关联任务')[0]);
    await flushUi(mounted, 10);

    await pickIssueInComposer(mounted, 999);
    assert.equal(mounted.findAll((el) => el.props?.['data-slot'] === 'control-reply-readonly-alert').length, 0);
    mounted.clickElement(mounted.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === '取消关联任务')[0]);
    await flushUi(mounted, 10);
  } finally {
    mounted.unmount();
  }

  // 2. Bound Control window in Worker channel -> linking #296 stays UNLOCKED and sends with issueNumber=296
  currentConvId = 'conv-ctrl';
  mounted = await harness.mount(() => wrapProviders(ui, ui.createElement(ui.App, null)), {}, { ui });
  try {
    await flushUi(mounted, 20);
    mounted.clickElement(mounted.findAll((el) => el.tag === 'button' && el.props?.value === 'messages')[0]);
    await flushUi(mounted, 20);
    await selectWorkerChannel(mounted);

    await pickIssueInComposer(mounted, 296);
    assert.equal(mounted.findAll((el) => el.props?.['data-slot'] === 'control-reply-readonly-alert').length, 0);
    const ta = mounted.findAll((el) => el.tag === 'textarea')[0];
    mounted.changeValue(ta, '批准继续');
    await flushUi(mounted, 8);
    mounted.clickElement(mounted.findAll((el) => el.tag === 'button' && mounted.textOf(el).trim() === '发送')[0]);
    await flushUi(mounted, 12);
    assert.equal(sendCalls.length, 2);
    assert.equal(sendCalls[1].subscriptionId, 'sub:acme__app:worker');
    assert.equal(sendCalls[1].issueNumber, 296);
    assert.equal(sendCalls[1].threadId, undefined);
  } finally {
    mounted.unmount();
  }
});

test('Local & Paired Thin Client + Center (AC-1..AC-3): issueNumber anchor resolution gates human-gate, stalled, and PR-inherited Boss Todos while preserving unanchored, non-todo, targetIssueNumber-only, and assistant paths', async (t) => {
  const prevFetch = globalThis.fetch;
  const slackPosts = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('chat.postMessage')) {
      slackPosts.push(JSON.parse(String(init?.body || '{}')));
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, ts: `1700.${slackPosts.length}`, channel: slackPosts[slackPosts.length - 1].channel }),
      };
    }
    return prevFetch.call(globalThis, url, init);
  };
  t.after(() => {
    globalThis.fetch = prevFetch;
  });

  const now = Date.now();

  // --- Part A: Local server (human-gate + stalled-only + PR-inherited + unanchored + normal + targetIssueNumber + assistant) ---
  const localEnv = makeTempEnv('gtd-issue-anchor-local-');
  t.after(() => localEnv.cleanup());

  setChannelSecret('acct-1', { botToken: 'xoxb-mock-ia-lbot', appId: 'A_IA', teamId: 'T_IA' }, localEnv.secretsPath);
  setChannelSecret(
    slackUserSecretKey('T_IA'),
    { userToken: 'xoxp-mock-ia-luser', userId: 'U_BOSS', userName: 'boss', displayName: 'Boss', teamId: 'T_IA', scopes: ['chat:write', 'files:write'] },
    localEnv.secretsPath
  );
  let localCfg = createDefaultConfig();
  localCfg.repos.push({ id: 'repo:acme/app', scopeKey: 'github.com|default|acme/app', repo: 'acme/app', enabled: true });
  localCfg = upsertChannelAccount(localCfg, {
    id: 'acct-1',
    provider: 'slack',
    label: 'CtrlSlack',
    workspaceId: 'T_IA',
    workspaceName: 'Acme',
    accountId: 'U_BOT',
    botId: 'B_BOT',
    appId: 'A_IA',
    accountName: 'CtrlBot',
    scopes: [...SLACK_BOT_SCOPES],
  }).config;
  localCfg.subscriptions.push(
    {
      id: 'sub:acme__app:control',
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      routeMode: 'per-role',
      hostId: 'antigravity',
      conversationId: 'conv-local-ctrl',
      humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-1', channelId: 'C_CTRL', channelName: 'ctrl-app', triggerMode: 'all', triggerKeywords: [], notifyOnEscalation: true, maxAutomatedHops: 8 },
    },
    {
      id: 'sub:acme__app:worker',
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      name: 'Worker',
      unit: 'Worker',
      role: 'worker',
      enabled: true,
      routeMode: 'per-role',
      hostId: 'antigravity',
      conversationId: 'conv-local-worker',
      humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-1', channelId: 'C_WORKER', channelName: 'worker-app', triggerMode: 'all', triggerKeywords: [], notifyOnEscalation: true, maxAutomatedHops: 8 },
    }
  );
  saveConfig(localCfg, localEnv.cfgPath);

  const localDb = new DispatchDb(localEnv.dbPath);
  localDb.upsertRepoItem({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 296,
    kind: 'issue',
    title: 'Human gate todo issue',
    state: 'open',
    stage: 'stage:human-gate',
    labels: ['stage:human-gate', 'P2'],
    updatedAtMs: now - 300_000,
  });
  localDb.upsertRepoItem({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 297,
    kind: 'issue',
    title: 'Stalled only todo issue',
    state: 'open',
    stage: 'stage:work',
    labels: ['stage:work', 'P2'],
    updatedAtMs: now - 300_000,
  });
  localDb.upsertRepoItem({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 300,
    kind: 'pr',
    title: 'Fix todo (#296)',
    body: 'Closes #296',
    state: 'open',
    stage: 'stage:judge',
    labels: ['stage:judge', 'P2'],
    updatedAtMs: now - 120_000,
  });
  localDb.upsertRepoItem({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 100,
    kind: 'issue',
    title: 'Normal anchored work issue',
    state: 'open',
    stage: 'stage:work',
    labels: ['stage:work', 'P2'],
    updatedAtMs: now - 60_000,
  });
  localDb.upsertRepoItem({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 999,
    kind: 'issue',
    title: 'Unanchored human gate issue',
    state: 'open',
    stage: 'stage:human-gate',
    labels: ['stage:human-gate', 'P2'],
    updatedAtMs: now - 60_000,
  });
  localDb.upsertTaskChannelThread({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 296,
    subscriptionId: 'sub:acme__app:worker',
    provider: 'slack',
    channelId: 'C_WORKER',
    threadId: '1700.296',
  });
  localDb.upsertTaskChannelThread({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 297,
    subscriptionId: 'sub:acme__app:worker',
    provider: 'slack',
    channelId: 'C_WORKER',
    threadId: '1700.297',
  });
  localDb.upsertTaskChannelThread({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 100,
    subscriptionId: 'sub:acme__app:worker',
    provider: 'slack',
    channelId: 'C_WORKER',
    threadId: '1700.100',
  });
  localDb.conn
    .prepare(
      `INSERT INTO worker_occupancy (scope_key, subscription_id, member_id, unit, repo, number, slot, conversation_id, target_node_id, target_host_id, status, acquired_at, expires_at)
       VALUES (?, ?, '', ?, ?, ?, 'default', ?, '', 'antigravity', 'busy', ?, ?)`
    )
    .run('github.com|default|acme/app', 'sub:acme__app:worker', 'Worker', 'acme/app', 297, 'conv-local-worker', now - 300_000, now + 600_000);
  localDb.setKv('lease_liveness_observations', {
    'conv-local-worker:nonce-ia-297': {
      lastBusyAt: now - 360_000,
      firstInactiveAt: now - 300_000,
      updatedAt: now - 60_000,
    },
  });

  let livenessRefreshCount = 0;
  let workerRunState = 'RUN_STATE_IDLE';
  let workerUpdateTime = new Date(now - 300_000).toISOString();
  let sessionsAvailable = true;
  const apiHostAdapter = {
    id: 'antigravity',
    capabilities: { livenessProbe: 'api', dispatchTransport: 'cli-session' },
    parseConversationId: (v) => String(v || ''),
    extractMetaConversationId: (meta) => String(meta?.conversationId || ''),
    listSessions: async () => {
      livenessRefreshCount += 1;
      if (!sessionsAvailable) return { available: false, sessions: [] };
      return {
        available: true,
        sessions: [{ id: 'conv-local-worker', runState: workerRunState, updateTime: workerUpdateTime }],
      };
    },
  };
  const localRuntime = createStateRuntime({
    hostAdapter: apiHostAdapter,
    sidecarWatch: { health: () => ({ running: true, status: 'ok', lastTickAt: now, lastError: '', updatedAt: now, stale: false }) },
    slackOAuthManager: { getStatus: () => null },
    server: null,
  });

  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = localEnv.dir;
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
  });

  const localHandlers = new Map();
  registerChannelMessageActions((name, _meta, handler) => localHandlers.set(name, handler), {
    stateRuntime: localRuntime,
    hostAdapter: apiHostAdapter,
  });
  const localSend = localHandlers.get('ui_channel_send_message');

  // A1b. Other window + explicit threadId on stalled #297 with real stateRuntime snapshot -> CONTROL_WINDOW_REQUIRED
  const explicitStalledReject = JSON.parse(
    (await localSend(
      { subscriptionId: 'sub:acme__app:worker', channelId: 'C_WORKER', threadId: '1700.297', text: 'reject explicit stalled' },
      { _gtdIdentifyNonce: 'pane-ia-rej-exp-297', _meta: { conversationId: 'conv-local-other' } }
    )).content[0].text
  );
  assert.equal(explicitStalledReject.ok, false);
  assert.equal(explicitStalledReject.code, 'CONTROL_WINDOW_REQUIRED');

  // A1. Other window + issueNumber=296 (human-gate) / 297 (stalled) / 300 (PR -> #296) -> CONTROL_WINDOW_REQUIRED, 0 Slack posts
  for (const num of [296, 297, 300]) {
    const res = JSON.parse(
      (await localSend(
        { subscriptionId: 'sub:acme__app:worker', channelId: 'C_WORKER', repo: 'acme/app', issueNumber: num, text: `reject ${num}` },
        { _gtdIdentifyNonce: `pane-ia-rej-${num}`, _meta: { conversationId: 'conv-local-other' } }
      )).content[0].text
    );
    assert.equal(res.ok, false, `Other window issueNumber=${num} must be rejected`);
    assert.equal(res.code, 'CONTROL_WINDOW_REQUIRED');
  }
  assert.equal(slackPosts.length, 0);
  assert.ok(livenessRefreshCount >= 3, 'Liveness must be refreshed even when threadId is omitted and resolved via issueNumber');

  // A2. Bound Control window + issueNumber=296 / 297 / 300 -> ok, delivers to original Worker threads (slackPosts = 3)
  for (const [idx, [num, expectedThread]] of [[296, '1700.296'], [297, '1700.297'], [300, '1700.296']].entries()) {
    const res = JSON.parse(
      (await localSend(
        { subscriptionId: 'sub:acme__app:worker', channelId: 'C_WORKER', repo: 'acme/app', issueNumber: num, text: `allow ${num}` },
        { _gtdIdentifyNonce: `pane-ia-ok-${num}`, _meta: { conversationId: 'conv-local-ctrl' } }
      )).content[0].text
    );
    assert.equal(res.ok, true, `Bound Control window issueNumber=${num} must succeed`);
    assert.equal(slackPosts.length, idx + 1);
    assert.equal(slackPosts[idx].channel, 'C_WORKER');
    assert.equal(slackPosts[idx].thread_ts, expectedThread);
  }

  // A3. Preserve unanchored (#999), anchored non-todo (#100), targetIssueNumber-only, plain Worker message, and agent_sent
  const localUnanchored = JSON.parse(
    (await localSend(
      { subscriptionId: 'sub:acme__app:worker', channelId: 'C_WORKER', repo: 'acme/app', issueNumber: 999, text: 'unanchored ok' },
      { _gtdIdentifyNonce: 'pane-ia-unanch', _meta: { conversationId: 'conv-local-other' } }
    )).content[0].text
  );
  assert.equal(localUnanchored.ok, true);
  assert.equal(slackPosts.length, 4);
  assert.equal(slackPosts[3].thread_ts, undefined);

  const localNormalAnchored = JSON.parse(
    (await localSend(
      { subscriptionId: 'sub:acme__app:worker', channelId: 'C_WORKER', repo: 'acme/app', issueNumber: 100, text: 'normal anchored ok' },
      { _gtdIdentifyNonce: 'pane-ia-norm', _meta: { conversationId: 'conv-local-other' } }
    )).content[0].text
  );
  assert.equal(localNormalAnchored.ok, true);
  assert.equal(slackPosts.length, 5);
  assert.equal(slackPosts[4].thread_ts, '1700.100');

  const localTargetTagOnly = JSON.parse(
    (await localSend(
      { subscriptionId: 'sub:acme__app:worker', channelId: 'C_WORKER', repo: 'acme/app', targetIssueNumber: 296, text: 'tag only' },
      { _gtdIdentifyNonce: 'pane-ia-tag', _meta: { conversationId: 'conv-local-other' } }
    )).content[0].text
  );
  assert.equal(localTargetTagOnly.ok, true);
  assert.equal(slackPosts.length, 6);
  assert.equal(slackPosts[5].thread_ts, undefined);
  assert.equal(slackPosts[5].text, '[#296] tag only');

  const localPlainWorker = JSON.parse(
    (await localSend(
      { subscriptionId: 'sub:acme__app:worker', channelId: 'C_WORKER', text: 'plain worker' },
      { _gtdIdentifyNonce: 'pane-ia-plain', _meta: { conversationId: 'conv-local-other' } }
    )).content[0].text
  );
  assert.equal(localPlainWorker.ok, true);
  assert.equal(slackPosts.length, 7);

  const localAssistant = JSON.parse(
    (await localSend(
      { subscriptionId: 'sub:acme__app:worker', channelId: 'C_WORKER', repo: 'acme/app', issueNumber: 297, text: 'assistant path' },
      { _meta: { conversationId: 'conv-local-other' } }
    )).content[0].text
  );
  assert.equal(localAssistant.ok, true);
  assert.equal(slackPosts.length, 8);
  assert.equal(slackPosts[7].thread_ts, '1700.297');

  const localAssistantCli = await sendControlChannelMessage(localDb, localCfg, {
    subscriptionId: 'sub:acme__app:worker',
    channelId: 'C_WORKER',
    repo: 'acme/app',
    issueNumber: 296,
    noDecision: true,
    text: 'assistant cli path',
    source: 'agent_sent',
    secretsPath: localEnv.secretsPath,
  });
  assert.equal(localAssistantCli.ok, true);
  assert.equal(slackPosts.length, 9);
  assert.equal(slackPosts[8].thread_ts, '1700.296');

  // A4. Worker resumes running -> stalled #297 unlocks for both explicit threadId and issueNumber-only, while #296 human-gate stays gated
  workerRunState = 'RUN_STATE_RUNNING';
  workerUpdateTime = new Date(Date.now()).toISOString();
  const recoveredExplicit = JSON.parse(
    (await localSend(
      { subscriptionId: 'sub:acme__app:worker', channelId: 'C_WORKER', threadId: '1700.297', text: 'recovered explicit' },
      { _gtdIdentifyNonce: 'pane-ia-rec-exp', _meta: { conversationId: 'conv-local-other' } }
    )).content[0].text
  );
  assert.equal(recoveredExplicit.ok, true);
  assert.equal(slackPosts.length, 10);
  assert.equal(slackPosts[9].thread_ts, '1700.297');

  const recoveredIssueOnly = JSON.parse(
    (await localSend(
      { subscriptionId: 'sub:acme__app:worker', channelId: 'C_WORKER', repo: 'acme/app', issueNumber: 297, text: 'recovered issueOnly' },
      { _gtdIdentifyNonce: 'pane-ia-rec-iss', _meta: { conversationId: 'conv-local-other' } }
    )).content[0].text
  );
  assert.equal(recoveredIssueOnly.ok, true);
  assert.equal(slackPosts.length, 11);
  assert.equal(slackPosts[10].thread_ts, '1700.297');

  const humanGateStillLocked = JSON.parse(
    (await localSend(
      { subscriptionId: 'sub:acme__app:worker', channelId: 'C_WORKER', repo: 'acme/app', issueNumber: 296, text: 'still gated' },
      { _gtdIdentifyNonce: 'pane-ia-rec-296', _meta: { conversationId: 'conv-local-other' } }
    )).content[0].text
  );
  assert.equal(humanGateStillLocked.ok, false);
  assert.equal(humanGateStillLocked.code, 'CONTROL_WINDOW_REQUIRED');
  assert.equal(slackPosts.length, 11);

  // A5. Unavailable liveness snapshot ({ available: false, sessions: [] }) still enforces human-gate #296 without throwing
  sessionsAvailable = false;
  const unavailHumanGate = JSON.parse(
    (await localSend(
      { subscriptionId: 'sub:acme__app:worker', channelId: 'C_WORKER', repo: 'acme/app', issueNumber: 296, text: 'still gated when unavail' },
      { _gtdIdentifyNonce: 'pane-ia-unavail-296', _meta: { conversationId: 'conv-local-other' } }
    )).content[0].text
  );
  assert.equal(unavailHumanGate.ok, false);
  assert.equal(unavailHumanGate.code, 'CONTROL_WINDOW_REQUIRED');
  assert.equal(slackPosts.length, 11);

  // --- Part B: Paired Center + Codex Thin Client + Antigravity Thin Client ---
  const centerEnv = makeTempEnv('gtd-ia-center-');
  const codexEnv = makeTempEnv('gtd-ia-codex-');
  const agyEnv = makeTempEnv('gtd-ia-agy-');
  t.after(() => {
    centerEnv.cleanup();
    codexEnv.cleanup();
    agyEnv.cleanup();
  });

  const center = loadOrCreateNodeIdentity(centerEnv.dir);
  const codexId = loadOrCreateNodeIdentity(codexEnv.dir);
  const agyId = loadOrCreateNodeIdentity(agyEnv.dir);
  const centerDb = new DispatchDb(centerEnv.dbPath);
  centerDb.initOrGetClusterState({ clusterId: 'cluster:issue-anchor-e2e', centerNodeId: center.nodeId, nowMs: now });
  pairNode(centerDb, 'cluster:issue-anchor-e2e', center, codexId, 'codex-thin');
  pairNode(centerDb, 'cluster:issue-anchor-e2e', center, agyId, 'agy-thin');

  setChannelSecret('acct-1', { botToken: 'xoxb-mock-ia-cbot', appId: 'A_IAC', teamId: 'T_IAC' }, centerEnv.secretsPath);
  setChannelSecret(
    slackUserSecretKey('T_IAC'),
    { userToken: 'xoxp-mock-ia-cuser', userId: 'U_BOSS', userName: 'boss', displayName: 'Boss', teamId: 'T_IAC', scopes: ['chat:write', 'files:write'] },
    centerEnv.secretsPath
  );

  let centerCfg = createDefaultConfig();
  centerCfg.repos.push({ id: 'repo:acme/app', scopeKey: 'github.com|default|acme/app', repo: 'acme/app', enabled: true });
  centerCfg = upsertChannelAccount(centerCfg, {
    id: 'acct-1',
    provider: 'slack',
    label: 'CtrlSlack',
    workspaceId: 'T_IAC',
    workspaceName: 'Acme',
    accountId: 'U_BOT',
    botId: 'B_BOT',
    appId: 'A_IAC',
    accountName: 'CtrlBot',
    scopes: [...SLACK_BOT_SCOPES],
  }).config;
  centerCfg.subscriptions.push(
    {
      id: 'sub:acme__app:control',
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      routeMode: 'per-role',
      nodeId: codexId.nodeId,
      hostId: 'codex',
      conversationId: 'conv-codex-ctrl',
      humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-1', channelId: 'C_CTRL', channelName: 'ctrl-app', triggerMode: 'all', triggerKeywords: [], notifyOnEscalation: true, maxAutomatedHops: 8 },
    },
    {
      id: 'sub:acme__app:worker',
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      name: 'Worker',
      unit: 'Worker',
      role: 'worker',
      enabled: true,
      routeMode: 'per-role',
      nodeId: center.nodeId,
      hostId: 'antigravity',
      conversationId: 'conv-center-worker',
      humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-1', channelId: 'C_WORKER', channelName: 'worker-app', triggerMode: 'all', triggerKeywords: [], notifyOnEscalation: true, maxAutomatedHops: 8 },
    }
  );
  saveConfig(centerCfg, centerEnv.cfgPath);

  for (const item of [
    { number: 296, kind: 'issue', title: 'Center human-gate todo', stage: 'stage:human-gate', labels: ['stage:human-gate', 'P2'] },
    { number: 297, kind: 'issue', title: 'Center stalled-only todo', stage: 'stage:work', labels: ['stage:work', 'P2'] },
    { number: 300, kind: 'pr', title: 'PR for todo (#296)', body: 'Closes #296', stage: 'stage:judge', labels: ['stage:judge', 'P2'] },
    { number: 100, kind: 'issue', title: 'Center normal anchored work', stage: 'stage:work', labels: ['stage:work', 'P2'] },
    { number: 999, kind: 'issue', title: 'Center unanchored human-gate', stage: 'stage:human-gate', labels: ['stage:human-gate', 'P2'] },
  ]) {
    centerDb.upsertRepoItem({
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      state: 'open',
      updatedAtMs: now - 300_000,
      ...item,
    });
  }
  for (const [number, threadId] of [[296, '1700.296'], [297, '1700.297'], [100, '1700.100']]) {
    centerDb.upsertTaskChannelThread({
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number,
      subscriptionId: 'sub:acme__app:worker',
      provider: 'slack',
      channelId: 'C_WORKER',
      threadId,
    });
  }
  centerDb.conn
    .prepare(
      `INSERT INTO worker_occupancy (scope_key, subscription_id, member_id, unit, repo, number, slot, conversation_id, target_node_id, target_host_id, status, acquired_at, expires_at)
       VALUES (?, ?, '', ?, ?, ?, 'default', ?, ?, 'antigravity', 'busy', ?, ?)`
    )
    .run('github.com|default|acme/app', 'sub:acme__app:worker', 'Worker', 'acme/app', 297, 'conv-center-worker', center.nodeId, now - 300_000, now + 600_000);
  centerDb.setKv('lease_liveness_observations', {
    'conv-center-worker:nonce-iac-297': {
      lastBusyAt: now - 360_000,
      firstInactiveAt: now - 300_000,
      updatedAt: now - 60_000,
    },
  });

  const srv = await createControlServer({
    db: centerDb,
    identity: center,
    clusterId: centerDb.getClusterState().clusterId,
    host: '127.0.0.1',
    port: 0,
    configPath: centerEnv.cfgPath,
    centerHostId: 'antigravity',
    sessionLiveness: {
      getSnapshot: async () => ({
        livenessProbe: 'api',
        localConversations: [
          { id: 'conv-center-worker', runState: 'RUN_STATE_IDLE', updateTime: new Date(now - 300_000).toISOString() },
        ],
      }),
    },
  });
  t.after(async () => {
    await srv.close();
    centerDb.close();
  });

  const writeThin = (cfgPath) => {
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
  writeThin(codexEnv.cfgPath);
  writeThin(agyEnv.cfgPath);

  const codexMcp = startMcpStdioClient({ dataDir: codexEnv.dir, env: { GTD_HOST_ID: 'codex' } });
  const agyMcp = startMcpStdioClient({ dataDir: agyEnv.dir, env: { GTD_HOST_ID: 'antigravity' } });
  t.after(async () => {
    await codexMcp.close().catch(() => {});
    await agyMcp.close().catch(() => {});
  });
  await codexMcp.init();
  await agyMcp.init();

  for (const [idx, client] of [codexMcp, agyMcp].entries()) {
    let st = await client.rpc(200 + idx, 'tools/call', {
      name: 'ui_get_state',
      arguments: { scopeKey: 'github.com|default|acme/app' },
    });
    if (!st.result?.structuredContent?.agentStates?.['github.com|default|acme/app']) {
      st = await client.rpc(210 + idx, 'tools/call', {
        name: 'ui_get_state',
        arguments: { scopeKey: 'github.com|default|acme/app' },
      });
    }
    assert.equal(st.result?.structuredContent?.controlOnline, true);
  }

  // B1. Bound Codex Control window + issueNumber=296 / 297 / 300 (no threadId) -> ok, delivers to original Worker thread (slackPosts 11..13)
  for (const [idx, [num, expectedThread]] of [[296, '1700.296'], [297, '1700.297'], [300, '1700.296']].entries()) {
    const res = await codexMcp.rpc(220 + idx, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_send_message',
        identifyNonce: `pane-iac-ok-${num}`,
        conversationId: 'conv-codex-ctrl',
        params: {
          subscriptionId: 'sub:acme__app:worker',
          channelId: 'C_WORKER',
          repo: 'acme/app',
          issueNumber: num,
          text: `codex allow ${num}`,
        },
      },
    });
    assert.equal(res.result?.structuredContent?.ok, true, `Bound Codex issueNumber=${num} failed: ${JSON.stringify(res.result)}`);
    assert.equal(slackPosts.length, 12 + idx);
    assert.equal(slackPosts[11 + idx].channel, 'C_WORKER');
    assert.equal(slackPosts[11 + idx].thread_ts, expectedThread);
  }

  // B2. Other Codex window & Remote Antigravity window + issueNumber=296 / 297 / 300 -> CONTROL_WINDOW_REQUIRED, 0 Slack posts
  for (const [idx, num] of [296, 297, 300].entries()) {
    const otherCodex = await codexMcp.rpc(230 + idx, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_send_message',
        identifyNonce: `pane-iac-codex-rej-${num}`,
        conversationId: 'conv-codex-other',
        params: {
          subscriptionId: 'sub:acme__app:worker',
          channelId: 'C_WORKER',
          repo: 'acme/app',
          issueNumber: num,
          text: 'should reject',
        },
      },
    });
    assert.equal(otherCodex.result?.structuredContent?.ok, false);
    assert.equal(otherCodex.result?.structuredContent?.code, 'CONTROL_WINDOW_REQUIRED');

    const remoteAgy = await agyMcp.rpc(240 + idx, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_send_message',
        identifyNonce: `pane-iac-agy-rej-${num}`,
        conversationId: 'conv-codex-ctrl',
        params: {
          subscriptionId: 'sub:acme__app:worker',
          channelId: 'C_WORKER',
          repo: 'acme/app',
          issueNumber: num,
          text: 'should reject cross-host',
        },
      },
    });
    assert.equal(remoteAgy.result?.structuredContent?.ok, false);
    assert.equal(remoteAgy.result?.structuredContent?.code, 'CONTROL_WINDOW_REQUIRED');
  }
  assert.equal(slackPosts.length, 14);

  // B3. Unanchored issueNumber=999 (even human-gate), anchored non-todo issueNumber=100, and targetIssueNumber-only MUST NOT open Thin Client write -> CONTROL_WRITE_PENDING
  for (const [idx, params] of [
    { subscriptionId: 'sub:acme__app:worker', channelId: 'C_WORKER', repo: 'acme/app', issueNumber: 999, text: 'unanchored' },
    { subscriptionId: 'sub:acme__app:worker', channelId: 'C_WORKER', repo: 'acme/app', issueNumber: 100, text: 'normal anchored' },
    { subscriptionId: 'sub:acme__app:worker', channelId: 'C_WORKER', repo: 'acme/app', targetIssueNumber: 296, text: 'tag only' },
  ].entries()) {
    const res = await codexMcp.rpc(250 + idx, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_send_message',
        identifyNonce: `pane-iac-pending-${idx}`,
        conversationId: 'conv-codex-ctrl',
        params,
      },
    });
    assert.equal(res.result?.structuredContent?.ok, false);
    assert.equal(res.result?.structuredContent?.code, 'CONTROL_WRITE_PENDING');
  }

  // B4. Mismatched repo fails closed without sending
  const repoMismatchRes = await codexMcp.rpc(260, 'tools/call', {
    name: 'ui_channel_action',
    arguments: {
      action: 'ui_channel_send_message',
      identifyNonce: 'pane-iac-mismatch',
      conversationId: 'conv-codex-ctrl',
      params: {
        subscriptionId: 'sub:acme__app:worker',
        channelId: 'C_WORKER',
        repo: 'other/evil',
        issueNumber: 296,
        text: 'repo mismatch',
      },
    },
  });
  assert.equal(repoMismatchRes.result?.structuredContent?.ok, false);
  assert.equal(slackPosts.length, 14);
});
