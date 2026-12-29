import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createControlClient } from '../src/client/control-client.mjs';
import { createControlServer } from '../src/control/server.mjs';
import { pinnedHttpsRequest, pinnedHttpsStreamRequest } from '../src/control/tls-pin.mjs';
import { buildClientUiState } from '../src/server/client-state.mjs';
import { applyControlBindingProjection } from '../src/server/control-binding-projection.mjs';
import {
  detachActiveThinClient,
  getActiveThinClient,
  hasCachedScopeSnapshot,
  resolveThinClientState,
} from '../src/server/thin-client-runtime.mjs';
import { signEnvelope } from '../src/shared/cluster/envelope.mjs';
import { loadOrCreateNodeIdentity } from '../src/shared/cluster/identity.mjs';
import { createDefaultConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { getHostAdapter } from '../src/shared/hosts/index.mjs';
import {
  bundleThinClientUiHarness,
  makeTmpDir,
  pairNode,
} from './helpers/thin-client-ui-harness.mjs';

const SCOPE_ALPHA = 'github.com|default|acme/alpha';
const SCOPE_BETA = 'github.com|default|acme/beta';
const CONV_CENTER_CTRL = 'aaaa1111-1111-4111-8111-111111111111';
const CONV_CENTER_WORKER_B = 'bbbb2222-2222-4222-8222-222222222222';
const CONV_CODEX_WORKER_A = 'cccc3333-3333-4333-8333-333333333333';
const FAKE_BOT_TOKEN = ['xoxb', '111111111', '222222222', 'secretTrapToken'].join('-');
const FAKE_PRIV_PEM = '-----BEGIN PRIVATE KEY-----\nSECRET_TRAP_KEY\n-----END PRIVATE KEY-----';

test('E2E: Antigravity Control <-> Codex Thin Client full HTTP/SSE projection, scopeKey switch, CONTROL_WRITE_PENDING, and UI rendering', async (t) => {
  const controlDir = makeTmpDir(t, 'gtd-tc-ctrl-');
  const codexDir = makeTmpDir(t, 'gtd-tc-codex-');
  const ui = await bundleThinClientUiHarness(t);

  const dbPath = path.join(controlDir, 'dispatch.db');
  const configPath = path.join(controlDir, 'config.json');
  const db = new DispatchDb(dbPath);
  t.after(() => db.close());

  const center = loadOrCreateNodeIdentity(controlDir);
  const codex = loadOrCreateNodeIdentity(codexDir);
  const clusterState = db.initOrGetClusterState({
    clusterId: 'cluster-wave1-e2e',
    centerNodeId: center.nodeId,
  });
  pairNode(db, clusterState.clusterId, center, codex, 'Codex-Thin-Client', 'local');

  const nowMs = Date.now();
  const cfg = createDefaultConfig();
  cfg.dispatchEnabled = true;
  cfg.repos = [
    {
      id: 'repo-alpha',
      scopeKey: SCOPE_ALPHA,
      gitHost: 'github.com',
      accountId: 'default',
      repo: 'acme/alpha',
      alias: 'Alpha',
      localPath: '/Users/secret/workspace/alpha',
      enabled: true,
      factoryConfigPath: '',
      allowSelfWakeMarkers: true,
    },
    {
      id: 'repo-beta',
      scopeKey: SCOPE_BETA,
      gitHost: 'github.com',
      accountId: 'default',
      repo: 'acme/beta',
      alias: 'Beta',
      localPath: '/Users/secret/workspace/beta',
      enabled: true,
      factoryConfigPath: '',
      allowSelfWakeMarkers: true,
    },
  ];
  cfg.channelAccounts = [
    {
      id: 'acc-slack-1',
      provider: 'slack',
      label: 'Ctrl Slack',
      workspaceId: 'T123',
      workspaceName: 'Acme',
      accountId: 'U_BOT',
      botId: 'B_BOT',
      accountName: 'gtd-bot',
      scopes: ['channels:history', 'chat:write'],
      tokenMask: 'xoxb-...Trap',
      botToken: FAKE_BOT_TOKEN,
      transportMode: 'polling',
      createdAt: nowMs - 10_000,
      updatedAt: nowMs - 10_000,
    },
  ];
  cfg.subscriptions = [
    {
      id: 'sub:alpha:control',
      scopeKey: SCOPE_ALPHA,
      gitHost: 'github.com',
      accountId: 'default',
      repo: 'acme/alpha',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      routeMode: 'per-role',
      conversationId: CONV_CENTER_CTRL,
      nodeId: center.nodeId,
      hostId: 'antigravity',
      maxConcurrent: 1,
      model: 'inherit',
      fallbackModels: [],
      rules: { itemKinds: ['issue'], allLabels: [], anyLabels: [], excludeLabels: [], wakeAgentIds: [], watchMentions: [], allowSelfWakeMarkers: true, respectLeases: true, bestOf2Enabled: false, bestOf2Slots: ['a', 'b'] },
      poolMembers: [],
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acc-slack-1',
        channelId: 'C_ALPHA',
        channelName: 'ctrl-alpha',
        triggerMode: 'mention',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 2,
      },
    },
    {
      id: 'sub:alpha:judge',
      scopeKey: SCOPE_ALPHA,
      gitHost: 'github.com',
      accountId: 'default',
      repo: 'acme/alpha',
      name: 'Judge',
      unit: 'Judge',
      role: 'judge',
      enabled: true,
      routeMode: 'ephemeral',
      conversationId: '',
      nodeId: center.nodeId,
      hostId: 'antigravity',
      maxConcurrent: 1,
      model: 'inherit',
      fallbackModels: [],
      rules: { itemKinds: ['pr'], allLabels: ['stage:judge'], anyLabels: [], excludeLabels: ['stage:blocked'], wakeAgentIds: [], watchMentions: [], allowSelfWakeMarkers: true, respectLeases: true, bestOf2Enabled: false, bestOf2Slots: ['a', 'b'] },
      poolMembers: [],
    },
    {
      id: 'sub:alpha:worker',
      scopeKey: SCOPE_ALPHA,
      gitHost: 'github.com',
      accountId: 'default',
      repo: 'acme/alpha',
      name: 'Worker',
      unit: 'Worker',
      role: 'worker',
      enabled: true,
      routeMode: 'pool',
      conversationId: '',
      maxConcurrent: 2,
      model: 'inherit',
      fallbackModels: [],
      rules: { itemKinds: ['issue'], allLabels: ['stage:work'], anyLabels: [], excludeLabels: ['stage:blocked'], wakeAgentIds: [], watchMentions: [], allowSelfWakeMarkers: true, respectLeases: true, bestOf2Enabled: false, bestOf2Slots: ['a', 'b'] },
      poolMembers: [
        {
          memberId: 'worker-a',
          unit: 'Worker-A',
          windowMode: 'bound',
          conversationId: CONV_CODEX_WORKER_A,
          nodeId: codex.nodeId,
          hostId: 'codex',
          model: 'inherit',
          fallbackModels: [],
          modelFamily: '',
          capabilities: [],
          maxConcurrent: 1,
          enabled: true,
        },
        {
          memberId: 'worker-b',
          unit: 'Worker-B',
          windowMode: 'bound',
          conversationId: CONV_CENTER_WORKER_B,
          nodeId: center.nodeId,
          hostId: 'antigravity',
          model: 'inherit',
          fallbackModels: [],
          modelFamily: '',
          capabilities: [],
          maxConcurrent: 1,
          enabled: true,
        },
      ],
    },
    {
      id: 'sub:beta:control',
      scopeKey: SCOPE_BETA,
      gitHost: 'github.com',
      accountId: 'default',
      repo: 'acme/beta',
      name: 'Control-Beta',
      unit: 'Control',
      role: 'control',
      enabled: true,
      routeMode: 'per-role',
      conversationId: '',
      nodeId: center.nodeId,
      hostId: 'antigravity',
      maxConcurrent: 1,
      model: 'inherit',
      fallbackModels: [],
      rules: { itemKinds: ['issue'], allLabels: [], anyLabels: [], excludeLabels: [], wakeAgentIds: [], watchMentions: [], allowSelfWakeMarkers: true, respectLeases: true, bestOf2Enabled: false, bestOf2Slots: ['a', 'b'] },
      poolMembers: [],
    },
  ];
  saveConfig(cfg, configPath);

  db.upsertRepoSyncState(SCOPE_ALPHA, {
    last_poll_at: nowMs - 45_000,
    last_error: '',
    last_auth_login: 'center-bot',
  }, nowMs);
  db.upsertRepoSyncState(SCOPE_BETA, {
    last_poll_at: nowMs - 120_000,
    last_error: '',
    last_auth_login: 'center-bot',
  }, nowMs);
  db.upsertRepoItem({
    scopeKey: SCOPE_ALPHA,
    gitHost: 'github.com',
    accountId: 'default',
    repo: 'acme/alpha',
    number: 101,
    kind: 'issue',
    title: 'Alpha human gate decision task',
    body: 'Secret check: ' + FAKE_PRIV_PEM,
    state: 'open',
    is_draft: false,
    is_merged: false,
    author_login: 'alice',
    html_url: 'https://github.com/acme/alpha/issues/101',
    labels: ['stage:human-gate', 'P1'],
    stage: 'stage:human-gate',
    priority: 'P1',
    priority_rank: 1,
    track: 'track:full',
    updated_at_iso: new Date(nowMs - 30_000).toISOString(),
    updated_at_ms: nowMs - 30_000,
    synced_at: nowMs,
  }, nowMs);
  db.upsertRepoItem({
    scopeKey: SCOPE_ALPHA,
    gitHost: 'github.com',
    accountId: 'default',
    repo: 'acme/alpha',
    number: 102,
    kind: 'issue',
    title: 'Alpha ready work item',
    body: '',
    state: 'open',
    is_draft: false,
    is_merged: false,
    author_login: 'alice',
    html_url: 'https://github.com/acme/alpha/issues/102',
    labels: ['stage:work', 'P2'],
    stage: 'stage:work',
    priority: 'P2',
    priority_rank: 2,
    track: 'track:fast',
    updated_at_iso: new Date(nowMs - 20_000).toISOString(),
    updated_at_ms: nowMs - 20_000,
    synced_at: nowMs,
  }, nowMs);
  db.upsertRepoItem({
    scopeKey: SCOPE_BETA,
    gitHost: 'github.com',
    accountId: 'default',
    repo: 'acme/beta',
    number: 901,
    kind: 'issue',
    title: 'Beta only cross-repo task',
    body: '',
    state: 'open',
    is_draft: false,
    is_merged: false,
    author_login: 'bob',
    html_url: 'https://github.com/acme/beta/issues/901',
    labels: ['stage:work', 'P0'],
    stage: 'stage:work',
    priority: 'P0',
    priority_rank: 0,
    track: 'track:fast',
    updated_at_iso: new Date(nowMs - 10_000).toISOString(),
    updated_at_ms: nowMs - 10_000,
    synced_at: nowMs,
  }, nowMs);

  db.upsertChannelCursor('sub:alpha:control', 'slack', 'C_ALPHA', {
    scopeKey: SCOPE_ALPHA,
    cursor: '1700000000.000100',
    lastPollAt: nowMs - 15_000,
    lastError: '',
    nowMs,
  });
  db.upsertChannelMessages('sub:alpha:control', 'slack', 'C_ALPHA', [
    {
      messageId: '1700000000.000100',
      threadId: '1700000000.000100',
      senderId: 'U_BOT',
      senderName: 'Control Bot',
      botId: 'B_BOT',
      isBot: true,
      direction: 'outbound',
      text: 'Alpha #101 需要确认方案，downloadUrl=https://files.slack.com/files-pri/T1/secret/file.png',
      raw: {
        source: 'dispatch',
        targetIssueNumber: 101,
        quickReplies: ['批准合入', '退回补充证据'],
        downloadUrl: 'https://files.slack.com/files-pri/T1/secret/file.png',
      },
      attachments: [{ id: 'F1', name: 'a.png', downloadUrl: 'https://files.slack.com/files-pri/T1/secret/file.png' }],
      createdAtMs: nowMs - 25_000,
    },
  ]);
  db.upsertTaskChannelThread({
    scopeKey: SCOPE_ALPHA,
    gitHost: 'github.com',
    accountId: 'default',
    repo: 'acme/alpha',
    number: 101,
    subscriptionId: 'sub:alpha:control',
    provider: 'slack',
    channelId: 'C_ALPHA',
    threadId: '1700000000.000100',
    decisionBaselineAt: nowMs - 25_000,
  }, nowMs - 25_000);
  db.setKv('sidecar_heartbeat', {
    pid: process.pid,
    status: 'ok',
    lastTickAt: nowMs - 5_000,
    lastError: '',
    updatedAt: nowMs - 5_000,
  });

  const server = await createControlServer({
    db,
    identity: center,
    dataDir: controlDir,
    configPath,
    host: '127.0.0.1',
    port: 0,
  });
  t.after(() => server.close());

  const baseCodexAdapter = getHostAdapter('codex');
  const codexAdapter = {
    ...baseCodexAdapter,
    getRuntimeStatus: () => ({
      id: 'codex',
      label: 'codex-cli',
      bin: 'codex',
      found: true,
      available: true,
    }),
  };
  const client = createControlClient({
    identity: codex,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: {
      discoveryMode: 'manual',
      manualUrl: server.url,
      expectedPubKeyFp: center.pubKeyFp,
      registryUrl: '',
    },
    hostAdapter: codexAdapter,
    scopeKey: SCOPE_ALPHA,
  });
  t.after(() => client.stop());

  const sseFrames = [];
  const sseEnv = signEnvelope({
    senderNodeId: codex.nodeId,
    targetNodeId: center.nodeId,
    centerNodeId: center.nodeId,
    controlEpoch: clusterState.controlEpoch,
    privKeyPem: codex.privKeyPem,
    method: 'GET',
    path: '/v1/events?mode=sse&sinceSeq=0',
  });
  const sseConnPromise = pinnedHttpsStreamRequest({
    url: server.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
    path: '/v1/events?mode=sse&sinceSeq=0',
    envelope: sseEnv,
    timeoutMs: 5_000,
  });

  await client.start();
  await client.fetchScopeState(SCOPE_ALPHA);
  const sseConn = await sseConnPromise;
  t.after(() => sseConn.destroy());
  sseConn.stream.on('data', (chunk) => sseFrames.push(chunk.toString('utf8')));
  await client.heartbeat();

  const sseDeadline = Date.now() + 2_000;
  while (Date.now() < sseDeadline && !sseFrames.join('').includes('event: host_runtime')) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const syncDeadline = Date.now() + 2_000;
  let alphaReady = await client.fetchScopeState(SCOPE_ALPHA);
  while (Date.now() < syncDeadline && !(alphaReady?.scope?.subscriptions?.length > 0)) {
    await new Promise((r) => setTimeout(r, 20));
    alphaReady = await client.fetchScopeState(SCOPE_ALPHA);
  }
  assert.ok(alphaReady?.scope?.subscriptions?.length > 0, 'Alpha scope subscriptions must settle after SSE host_runtime');

  const alphaPath = `/v1/state?scopeKey=${encodeURIComponent(SCOPE_ALPHA)}`;
  const stateEnv = signEnvelope({
    senderNodeId: codex.nodeId,
    targetNodeId: center.nodeId,
    centerNodeId: center.nodeId,
    controlEpoch: clusterState.controlEpoch,
    privKeyPem: codex.privKeyPem,
    method: 'GET',
    path: alphaPath,
  });
  const rawAlphaRes = await pinnedHttpsRequest({
    url: server.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
    path: alphaPath,
    envelope: stateEnv,
  });
  assert.equal(rawAlphaRes.status, 200);
  const rawAlphaText = JSON.stringify(rawAlphaRes.body);

  const sseText = sseFrames.join('');
  assert.match(sseText, /event:\s*host_runtime/, 'SSE stream must deliver real host_runtime event frame');
  for (const forbidden of [
    FAKE_BOT_TOKEN,
    'SECRET_TRAP_KEY',
    clusterState.clusterSalt,
    'files.slack.com/files-pri',
    '/Users/secret/workspace/alpha',
    CONV_CENTER_CTRL,
    CONV_CENTER_WORKER_B,
    'Beta only cross-repo task',
  ]) {
    assert.equal(rawAlphaText.includes(forbidden), false, `GET /v1/state leaked ${forbidden}`);
    assert.equal(sseText.includes(forbidden), false, `SSE payload leaked ${forbidden}`);
  }
  assert.equal(rawAlphaText.includes(CONV_CODEX_WORKER_A), true, 'Codex local Worker-A convId must be preserved');

  const thinClientCfg = {
    version: 3,
    dispatchEnabled: false,
    repos: [{ scopeKey: 'github.com|default|stale/local', repo: 'stale/local', enabled: true }],
    subscriptions: [{ id: 'sub:stale', repo: 'stale/local', unit: 'StaleCtrl', role: 'control', enabled: true, routeMode: 'per-role', conversationId: '' }],
    controlClient: {
      discoveryMode: 'manual',
      manualUrl: server.url,
      expectedPubKeyFp: center.pubKeyFp,
      registryUrl: '',
    },
    controlServer: { enabled: false, host: '127.0.0.1', port: 0, displayName: '' },
  };

  const getRealUiStateForScope = async (scopeKey, convId = CONV_CODEX_WORKER_A) => {
    const cs = scopeKey === SCOPE_ALPHA
      ? await client.fetchScopeState(SCOPE_ALPHA)
      : await client.fetchScopeState(SCOPE_BETA);
    return buildClientUiState({
      clientState: cs,
      cfg: thinClientCfg,
      hostAdapter: codexAdapter,
      currentConversationId: convId,
      workspaceContext: { scopeKey, repo: scopeKey.split('|')[2], localPath: '' },
    });
  };

  const recordedToolCalls = [];
  const toolJson = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj) }] });

  ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
    recordedToolCalls.push({ name, arguments: args });
    if (name === 'ui_get_state') {
      const reqScope = String(args?.scopeKey || SCOPE_ALPHA);
      const st = await getRealUiStateForScope(reqScope, args?.conversationId || CONV_CODEX_WORKER_A);
      return toolJson(st);
    }
    if (name === 'ui_action') {
      const action = args?.action;
      if (action === 'ui_list_github_repos') {
        return toolJson({
          ok: true,
          repos: [
            { nameWithOwner: 'acme/alpha', description: 'Alpha repo', isPrivate: false, updatedAt: '' },
            { nameWithOwner: 'acme/beta', description: 'Beta repo', isPrivate: true, updatedAt: '' },
          ],
        });
      }
      if (['ui_save_config', 'ui_bind_conversation_repo', 'ui_save_subscription', 'ui_bind_conversation'].includes(action)) {
        return toolJson({
          ok: false,
          code: 'CONTROL_WRITE_PENDING',
          errorCode: 'CONTROL_WRITE_PENDING',
          action,
          error: 'Wave 2 将支持从 Thin Client 回写 Center',
        });
      }
    }
    return toolJson({ ok: true });
  };

  const appMounted = ui.__mount(
    () =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
      ),
    {}
  );
  t.after(() => appMounted.unmount());

  const waitForAppText = async (pattern, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      appMounted.settle();
      const txt = appMounted.textOf();
      if (typeof pattern === 'string' ? txt.includes(pattern) : pattern.test(txt)) return txt;
      await new Promise((r) => setTimeout(r, 15));
    }
    appMounted.settle();
    return appMounted.textOf();
  };

  const alphaText = await waitForAppText(/acme\/alpha/);
  assert.match(alphaText, /acme\/alpha/);
  assert.equal(alphaText.includes('还差 1 步'), false, 'Control bound on Center must not trigger NextStepCard');
  assert.equal(alphaText.includes('目标离线'), false, 'Online Center must not be marked 目标离线 when hostRuntimes omits Center');
  assert.equal(alphaText.includes('GitHub 未同步'), false, 'Must show real GitHub sync time from repos_sync_state');
  assert.match(alphaText, /GitHub /);
  assert.match(alphaText, /Slack /);
  assert.match(alphaText, /待选择|批准合入|老板/);

  const assertDeskOnline = (deskEl, deskLabel) => {
    const hostBadges = appMounted.findAll(
      (el) => el.props?.['data-target-host'] !== undefined,
      deskEl
    );
    assert.ok(hostBadges.length >= 1, `${deskLabel} must render target host badge`);
    for (const badge of hostBadges) {
      assert.equal(badge.props?.['data-target-offline'], undefined, `${deskLabel} must NOT set data-target-offline`);
    }
    const offlineBadges = appMounted.findAll(
      (el) => el.props?.['data-target-offline'] !== undefined,
      deskEl
    );
    assert.equal(offlineBadges.length, 0, `${deskLabel} must have zero offline badges`);
  };

  const controlDesk = appMounted.findAll((el) => el.props?.['data-desk'] === 'sub:alpha:control')[0];
  assert.ok(controlDesk, 'Control desk must render in TeamOffice');
  assert.equal(controlDesk.props?.['data-status'], 'idle');
  assert.equal(controlDesk.props?.['data-this-window'], undefined, 'Control bound on Center must NOT show 本窗 on Codex');
  assert.equal(appMounted.textOf(controlDesk).includes('待绑定'), false);
  assertDeskOnline(controlDesk, 'Control');

  const judgeDesk = appMounted.findAll((el) => el.props?.['data-desk'] === 'sub:alpha:judge')[0];
  assert.ok(judgeDesk, 'Judge desk must render in TeamOffice');
  assert.equal(judgeDesk.props?.['data-status'], 'idle');
  assert.equal(judgeDesk.props?.['data-this-window'], undefined, 'Ephemeral Judge must NOT show 本窗');
  assertDeskOnline(judgeDesk, 'Judge');

  const workerADesk = appMounted.findAll((el) => el.props?.['data-desk'] === 'worker-a')[0];
  assert.ok(workerADesk, 'Worker-A desk must render in TeamOffice');
  assert.equal(workerADesk.props?.['data-this-window'], 'true', 'Codex local Worker-A MUST show 本窗');
  assertDeskOnline(workerADesk, 'Worker-A');

  const workerBDesk = appMounted.findAll((el) => el.props?.['data-desk'] === 'worker-b')[0];
  assert.ok(workerBDesk, 'Worker-B desk must render in TeamOffice');
  assert.equal(workerBDesk.props?.['data-this-window'], undefined, 'Center Worker-B must NOT show 本窗 on Codex');
  assertDeskOnline(workerBDesk, 'Worker-B');

  const dispatchSwitch = appMounted.findAll((el) => el.props?.id === 'header-dispatch-switch')[0];
  assert.ok(dispatchSwitch, 'Header dispatch switch must render');
  assert.equal(dispatchSwitch.props?.['aria-checked'], true);
  appMounted.clickElement(dispatchSwitch);
  const afterToggleText = await waitForAppText(/Wave 2 将支持从 Thin Client 回写 Center/);
  assert.equal(afterToggleText.includes('已暂停自动派发'), false, 'Must NOT show fake pause toast on CONTROL_WRITE_PENDING');
  assert.equal(afterToggleText.includes('已开启自动派发'), false, 'Must NOT show fake enable toast on CONTROL_WRITE_PENDING');
  assert.match(afterToggleText, /Wave 2 将支持从 Thin Client 回写 Center/);
  const dispatchSwitchAfter = appMounted.findAll((el) => el.props?.id === 'header-dispatch-switch')[0];
  assert.equal(dispatchSwitchAfter.props?.['aria-checked'], true, 'Switch must roll back to original value');

  const changeRepoBtn = appMounted.findAll(
    (el) => el.tag === 'button' && appMounted.textOf(el).includes('更换当前对话仓库')
  )[0];
  assert.ok(changeRepoBtn, 'RepoSwitcher must render 更换当前对话仓库');
  appMounted.clickElement(changeRepoBtn);
  await waitForAppText(/acme\/beta/);

  const betaItem = appMounted
    .findAll((el) => el.tag === 'div' && appMounted.textOf(el).includes('acme/beta') && appMounted.textOf(el).includes('关联本对话'))
    .at(-1);
  const betaLinkBtn = betaItem
    ? appMounted.findAll((el) => el.tag === 'button' && appMounted.textOf(el).trim() === '关联本对话', betaItem)[0]
    : null;
  assert.ok(betaLinkBtn, 'ConnectRepoView must list configured acme/beta in Thin Client mode');
  appMounted.clickElement(betaLinkBtn);
  const betaText = await waitForAppText(/Beta only cross-repo task/);
  assert.match(betaText, /acme\/beta/);
  assert.match(betaText, /Beta only cross-repo task/);
  assert.equal(betaText.includes('Alpha human gate decision task'), false, 'Alpha tasks must clear after switching to beta');
  assert.ok(
    recordedToolCalls.some((c) => c.name === 'ui_get_state' && c.arguments?.scopeKey === SCOPE_BETA),
    'Switching to beta must immediately call ui_get_state with SCOPE_BETA'
  );

  const changeRepoBtn2 = appMounted.findAll(
    (el) => el.tag === 'button' && appMounted.textOf(el).includes('更换当前对话仓库')
  )[0];
  appMounted.clickElement(changeRepoBtn2);
  await waitForAppText(/为当前对话关联 GitHub 仓库|接入当前对话仓库/);
  await waitForAppText(/acme\/alpha/);
  const alphaItem = appMounted
    .findAll((el) => el.tag === 'div' && appMounted.textOf(el).includes('acme/alpha') && appMounted.textOf(el).includes('关联本对话'))
    .at(-1);
  const alphaLinkBtn = alphaItem
    ? appMounted.findAll((el) => el.tag === 'button' && appMounted.textOf(el).trim() === '关联本对话', alphaItem)[0]
    : null;
  assert.ok(alphaLinkBtn);
  appMounted.clickElement(alphaLinkBtn);
  const alphaReturnedText = await waitForAppText(/Alpha human gate decision task/);
  assert.match(alphaReturnedText, /Alpha human gate decision task/);
  assert.equal(alphaReturnedText.includes('Beta only cross-repo task'), false);

  await server.close();
  client.stop();
  const offlineClientState = { ...client.getState(), connectionState: 'control_offline', readonlySnapshot: true, offlineReason: 'CONTROL_UNREACHABLE' };
  const offlineProjected = buildClientUiState({
    clientState: offlineClientState,
    cfg: thinClientCfg,
    hostAdapter: codexAdapter,
    currentConversationId: CONV_CODEX_WORKER_A,
  });
  assert.equal(offlineProjected.connectionState, 'control_offline');
  assert.equal(offlineProjected.controlOnline, false);
  assert.equal(
    offlineProjected.config.repos.some((r) => r.repo === 'stale/local'),
    false,
    'Offline Thin Client must never fall back to stale local config.json repos'
  );
  assert.equal(
    offlineProjected.config.subscriptions.some((s) => s.unit === 'StaleCtrl'),
    false,
    'Offline Thin Client must never fall back to stale local config.json subscriptions'
  );
});

test('E2E: centerHostId="antigravity" unified host display across Center & Codex Thin Client with implicit Control, ephemeral roles, and mixed pool', async (t) => {
  const controlDir = makeTmpDir(t, 'gtd-tc-host-ctrl-');
  const codexDir = makeTmpDir(t, 'gtd-tc-host-codex-');
  const ui = await bundleThinClientUiHarness(t);

  const dbPath = path.join(controlDir, 'dispatch.db');
  const configPath = path.join(controlDir, 'config.json');
  const db = new DispatchDb(dbPath);
  t.after(() => db.close());

  const center = loadOrCreateNodeIdentity(controlDir);
  const codex = loadOrCreateNodeIdentity(codexDir);
  const clusterState = db.initOrGetClusterState({
    clusterId: 'cluster-host-display-e2e',
    centerNodeId: center.nodeId,
  });
  pairNode(db, clusterState.clusterId, center, codex, 'Codex-Thin-Client', 'local');

  const nowMs = Date.now();
  const baseRules = {
    itemKinds: ['issue'],
    allLabels: [],
    anyLabels: [],
    excludeLabels: [],
    wakeAgentIds: [],
    watchMentions: [],
    allowSelfWakeMarkers: true,
    respectLeases: true,
    bestOf2Enabled: false,
    bestOf2Slots: ['a', 'b'],
  };
  const cfg = createDefaultConfig();
  cfg.dispatchEnabled = true;
  cfg.repos = [
    {
      id: 'repo-alpha',
      scopeKey: SCOPE_ALPHA,
      gitHost: 'github.com',
      accountId: 'default',
      repo: 'acme/alpha',
      alias: 'Alpha',
      localPath: '/Users/secret/workspace/alpha',
      enabled: true,
      factoryConfigPath: '',
      allowSelfWakeMarkers: true,
    },
  ];
  cfg.subscriptions = [
    {
      id: 'sub:alpha:control',
      scopeKey: SCOPE_ALPHA,
      gitHost: 'github.com',
      accountId: 'default',
      repo: 'acme/alpha',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      routeMode: 'per-role',
      conversationId: CONV_CENTER_CTRL,
      nodeId: '',
      hostId: '',
      maxConcurrent: 1,
      model: 'inherit',
      fallbackModels: [],
      rules: baseRules,
      poolMembers: [],
    },
    {
      id: 'sub:alpha:planner',
      scopeKey: SCOPE_ALPHA,
      gitHost: 'github.com',
      accountId: 'default',
      repo: 'acme/alpha',
      name: 'Planner',
      unit: 'Planner',
      role: 'planner',
      enabled: true,
      routeMode: 'ephemeral',
      conversationId: '',
      nodeId: '',
      hostId: '',
      maxConcurrent: 1,
      model: 'inherit',
      fallbackModels: [],
      rules: baseRules,
      poolMembers: [],
    },
    {
      id: 'sub:alpha:sensor',
      scopeKey: SCOPE_ALPHA,
      gitHost: 'github.com',
      accountId: 'default',
      repo: 'acme/alpha',
      name: 'Sensor',
      unit: 'Sensor',
      role: 'sensor',
      enabled: true,
      routeMode: 'ephemeral',
      conversationId: '',
      nodeId: '',
      hostId: '',
      maxConcurrent: 1,
      model: 'inherit',
      fallbackModels: [],
      rules: baseRules,
      poolMembers: [],
    },
    {
      id: 'sub:alpha:worker',
      scopeKey: SCOPE_ALPHA,
      gitHost: 'github.com',
      accountId: 'default',
      repo: 'acme/alpha',
      name: 'Worker',
      unit: 'Worker',
      role: 'worker',
      enabled: true,
      routeMode: 'pool',
      conversationId: '',
      maxConcurrent: 2,
      model: 'inherit',
      fallbackModels: [],
      rules: baseRules,
      poolMembers: [
        {
          memberId: 'worker-a',
          unit: 'Worker-A',
          windowMode: 'bound',
          conversationId: CONV_CODEX_WORKER_A,
          nodeId: codex.nodeId,
          hostId: 'codex',
          model: 'inherit',
          fallbackModels: [],
          modelFamily: '',
          capabilities: [],
          maxConcurrent: 1,
          enabled: true,
        },
        {
          memberId: 'worker-b',
          unit: 'Worker-B',
          windowMode: 'ephemeral',
          conversationId: '',
          nodeId: '',
          hostId: '',
          model: 'inherit',
          fallbackModels: [],
          modelFamily: '',
          capabilities: [],
          maxConcurrent: 1,
          enabled: true,
        },
      ],
    },
    {
      id: 'sub:alpha:judge',
      scopeKey: SCOPE_ALPHA,
      gitHost: 'github.com',
      accountId: 'default',
      repo: 'acme/alpha',
      name: 'Judge',
      unit: 'Judge',
      role: 'judge',
      enabled: true,
      routeMode: 'per-role',
      conversationId: CONV_CENTER_WORKER_B,
      nodeId: codex.nodeId,
      hostId: 'codex',
      maxConcurrent: 1,
      model: 'inherit',
      fallbackModels: [],
      rules: baseRules,
      poolMembers: [],
    },
  ];
  saveConfig(cfg, configPath);
  db.upsertRepoSyncState(SCOPE_ALPHA, { last_poll_at: nowMs - 10_000, last_error: '', last_auth_login: 'center-bot' }, nowMs);
  db.setKv('sidecar_heartbeat', { pid: process.pid, status: 'ok', lastTickAt: nowMs - 2_000, lastError: '', updatedAt: nowMs - 2_000 });

  const server = await createControlServer({
    db,
    identity: center,
    dataDir: controlDir,
    configPath,
    host: '127.0.0.1',
    port: 0,
    centerHostId: 'antigravity',
  });
  t.after(() => server.close());

  const codexAdapter = {
    ...getHostAdapter('codex'),
    getRuntimeStatus: () => ({ id: 'codex', label: 'codex-cli', bin: 'codex', found: true, available: true }),
  };
  const client = createControlClient({
    identity: codex,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: server.url, expectedPubKeyFp: center.pubKeyFp, registryUrl: '' },
    hostAdapter: codexAdapter,
    scopeKey: SCOPE_ALPHA,
  });
  t.after(() => client.stop());

  await client.start();
  await client.heartbeat();
  const deadline = Date.now() + 2_000;
  let cs = await client.fetchScopeState(SCOPE_ALPHA);
  while (Date.now() < deadline && (!(cs?.scope?.subscriptions?.length > 0) || !(cs?.hostRuntimes?.length > 0))) {
    await new Promise((r) => setTimeout(r, 20));
    cs = await client.fetchScopeState(SCOPE_ALPHA);
  }
  assert.equal(cs.centerHostId, 'antigravity');

  const thinUiState = buildClientUiState({
    clientState: cs,
    cfg: {
      version: 3,
      dispatchEnabled: false,
      repos: [],
      subscriptions: [],
      controlClient: { discoveryMode: 'manual', manualUrl: server.url, expectedPubKeyFp: center.pubKeyFp, registryUrl: '' },
      controlServer: { enabled: false, host: '127.0.0.1', port: 0, displayName: '' },
    },
    hostAdapter: codexAdapter,
    currentConversationId: CONV_CODEX_WORKER_A,
    workspaceContext: { scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', localPath: '' },
  });
  assert.equal(thinUiState.centerHostId, 'antigravity');

  const centerUiState = applyControlBindingProjection(
    {
      version: '1.0.0',
      config: cfg,
      currentConversationId: CONV_CENTER_CTRL,
      workspaceContext: { scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', localPath: '' },
      sidecar: { running: true, pid: process.pid, lastTickAt: nowMs },
      auth: { ok: true, login: 'center-bot', error: '' },
      syncStates: {},
      tasks: [],
      occupancies: [],
      dispatchLogs: [],
      hostInfo: { id: 'antigravity', name: 'Antigravity', capabilities: { dispatchTransport: 'cdp-pane' } },
      localNodeId: center.nodeId,
      centerNodeId: center.nodeId,
      centerHostId: 'antigravity',
      controlOnline: true,
      hostRuntimes: cs.hostRuntimes,
      agentStates: {
        [SCOPE_ALPHA]: ui.resolveRepoAgentStates({
          repo: 'acme/alpha',
          scopeKey: SCOPE_ALPHA,
          subscriptions: cfg.subscriptions,
          tasks: [],
          occupancies: [],
          dispatchLogs: [],
        }),
      },
    },
    db,
    { centerHostId: 'antigravity' }
  );
  assert.equal(centerUiState.centerHostId, 'antigravity');

  const verifyRenderedApp = async (uiState, label, expectedThisWindowDeskId, expectedHostsByDesk) => {
    ui.__mockAppControl.toolHandler = async ({ name }) => ({
      content: [{ type: 'text', text: JSON.stringify(name === 'ui_get_state' ? uiState : { ok: true }) }],
    });
    const app = ui.__mount(
      () => ui.createElement(ui.ToastProvider, null, ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))),
      {}
    );
    try {
      const waitDeadline = Date.now() + 2_000;
      while (Date.now() < waitDeadline) {
        app.settle();
        if (app.textOf().includes('acme/alpha')) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(app.textOf().includes('目标离线'), false, `${label}: must NOT report 目标离线`);
      for (const [deskId, expectedHost] of Object.entries(expectedHostsByDesk)) {
        const desk = app.findAll((el) => el.props?.['data-desk'] === deskId)[0];
        assert.ok(desk, `${label}: missing desk ${deskId}`);
        const badge = app.findAll((el) => el.props?.['data-target-host'] !== undefined, desk)[0];
        assert.equal(badge?.props?.['data-target-host'], expectedHost, `${label}: ${deskId} host badge mismatch`);
        assert.equal(badge?.props?.['data-target-offline'], undefined, `${label}: ${deskId} must not be offline`);
        assert.equal(
          desk.props?.['data-this-window'],
          deskId === expectedThisWindowDeskId ? 'true' : undefined,
          `${label}: ${deskId} 本窗 mismatch`
        );
      }
    } finally {
      app.unmount();
    }
  };

  const expectedHosts = {
    'sub:alpha:control': 'antigravity',
    'sub:alpha:planner': 'antigravity',
    'sub:alpha:sensor': 'antigravity',
    'worker-a': 'codex',
    'worker-b': 'antigravity',
    'sub:alpha:judge': 'codex',
  };
  await verifyRenderedApp(thinUiState, 'Codex Thin Client', 'worker-a', expectedHosts);
  await verifyRenderedApp(centerUiState, 'Antigravity Center', 'sub:alpha:control', expectedHosts);

  // Also verify TeamSheet and RoleDetailSheet on Thin Client state
  const thinTeam = ui.__mount((p) => ui.createElement(ui.TeamSheet, p), {
    open: true,
    onOpenChange: () => {},
    subscriptions: thinUiState.config.subscriptions,
    bindingWait: null,
    thisWindow: { convId: CONV_CODEX_WORKER_A, source: 'host', identifiedAt: 0 },
    thisWindowHasRole: true,
    conversationTitles: {},
    hostRuntimes: thinUiState.hostRuntimes,
    centerNodeId: thinUiState.centerNodeId,
    centerHostId: thinUiState.centerHostId,
    localNodeId: thinUiState.localNodeId,
    controlOnline: true,
    isThinClient: true,
    onBindThisWindow: () => {},
    onOpenBindDialog: () => {},
    onOpenRoleDetail: () => {},
    onOpenCreateCustom: () => {},
  });
  const thinTeamBadges = thinTeam.findAll((el) => el.props?.['data-target-host'] !== undefined);
  assert.deepEqual(
    thinTeamBadges.map((b) => b.props['data-target-host']),
    ['antigravity', 'antigravity', 'antigravity', 'codex'],
    'TeamSheet must show antigravity for Control/Planner/Sensor, omit mixed Worker parent, and show codex for Judge'
  );
  thinTeam.unmount();

  const workerSub = thinUiState.config.subscriptions.find((s) => s.id === 'sub:alpha:worker');
  const thinWorkerDetail = ui.__mount((p) => ui.createElement(ui.RoleDetailSheet, p), {
    sub: workerSub,
    repos: ['acme/alpha'],
    occupancies: [],
    conversationTitles: {},
    bindingWait: null,
    centerNodeId: thinUiState.centerNodeId,
    centerHostId: thinUiState.centerHostId,
    localNodeId: thinUiState.localNodeId,
    controlOnline: true,
    isThinClient: true,
    hostRuntimes: thinUiState.hostRuntimes,
    thisWindowConvId: CONV_CODEX_WORKER_A,
    activeTab: 'overview',
    onTabChange: () => {},
    onClose: () => {},
    onOpenBindDialog: () => {},
    onUnbind: () => {},
    onOpenHumanChannel: () => {},
    onSaveSub: async () => {},
    onDeleteSub: async () => {},
  });
  assert.deepEqual(
    thinWorkerDetail.findAll((el) => el.props?.['data-target-host'] !== undefined).map((b) => b.props['data-target-host']),
    ['codex', 'antigravity'],
    'RoleDetailSheet must show codex for Worker-A and antigravity for ephemeral Worker-B'
  );
  thinWorkerDetail.unmount();
});

test('E2E: Center (livenessProbe=api) agent_liveness SSE -> dual-mode Thin Client (scopeKey & thin-client-runtime) busy->idle projection and UI', async (t) => {
  const controlDir = makeTmpDir(t, 'gtd-tc-live-ctrl-');
  const codexDir = makeTmpDir(t, 'gtd-tc-live-codex-');
  const ui = await bundleThinClientUiHarness(t);

  const dbPath = path.join(controlDir, 'dispatch.db');
  const configPath = path.join(controlDir, 'config.json');
  const db = new DispatchDb(dbPath);
  t.after(() => db.close());

  const center = loadOrCreateNodeIdentity(controlDir);
  const codex = loadOrCreateNodeIdentity(codexDir);
  const idDir = path.join(codexDir, 'identity');
  fs.mkdirSync(idDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(idDir, 'node.key'), codex.privKeyPem, { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(path.join(idDir, 'node.pub'), codex.pubKeyPem, { encoding: 'utf8', mode: 0o644 });

  const clusterState = db.initOrGetClusterState({
    clusterId: 'cluster-liveness-e2e',
    centerNodeId: center.nodeId,
  });
  pairNode(db, clusterState.clusterId, center, codex, 'Codex-Thin-Client', 'local');

  const nowMs = Date.now();
  const cfg = createDefaultConfig();
  cfg.dispatchEnabled = true;
  cfg.repos = [
    {
      id: 'repo-alpha',
      scopeKey: SCOPE_ALPHA,
      gitHost: 'github.com',
      accountId: 'default',
      repo: 'acme/alpha',
      alias: 'Alpha',
      localPath: '/Users/secret/workspace/alpha',
      enabled: true,
      factoryConfigPath: '',
      allowSelfWakeMarkers: true,
    },
  ];
  cfg.subscriptions = [
    {
      id: 'sub:alpha:control',
      scopeKey: SCOPE_ALPHA,
      gitHost: 'github.com',
      accountId: 'default',
      repo: 'acme/alpha',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      routeMode: 'per-role',
      conversationId: CONV_CENTER_CTRL,
      nodeId: center.nodeId,
      hostId: 'antigravity',
      maxConcurrent: 1,
      model: 'inherit',
      fallbackModels: [],
      rules: {
        itemKinds: ['issue'],
        allLabels: [],
        anyLabels: [],
        excludeLabels: [],
        wakeAgentIds: [],
        watchMentions: [],
        allowSelfWakeMarkers: true,
        respectLeases: true,
        bestOf2Enabled: false,
        bestOf2Slots: ['a', 'b'],
      },
      poolMembers: [],
    },
  ];
  saveConfig(cfg, configPath);
  db.upsertRepoSyncState(SCOPE_ALPHA, { last_poll_at: nowMs - 5_000, last_error: '', last_auth_login: 'center-bot' }, nowMs);
  db.setKv('sidecar_heartbeat', { pid: process.pid, status: 'ok', lastTickAt: nowMs - 2_000, lastError: '', updatedAt: nowMs - 2_000 });

  let currentRunState = 'RUN_STATE_RUNNING';
  const baseAntigravity = getHostAdapter('antigravity');
  const antigravityAdapter = {
    ...baseAntigravity,
    capabilities: { ...baseAntigravity.capabilities, livenessProbe: 'api' },
    listSessions: async () => ({
      available: true,
      sessions: [
        {
          id: CONV_CENTER_CTRL,
          title: 'SECRET_CONV_TITLE_288',
          projectId: 'secret-project-288',
          runState: currentRunState,
          updateTime: Date.now(),
        },
      ],
    }),
  };

  const server = await createControlServer({
    db,
    identity: center,
    dataDir: controlDir,
    configPath,
    host: '127.0.0.1',
    port: 0,
    centerHostId: 'antigravity',
    hostAdapter: antigravityAdapter,
    livenessPollIntervalMs: 40,
  });
  t.after(() => server.close());

  // Spy SSE stream to verify raw agent_liveness frame payload sanitization
  const rawSseFrames = [];
  const sseConn = await pinnedHttpsStreamRequest({
    url: server.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
    path: '/v1/events?mode=sse&sinceSeq=0',
    envelope: signEnvelope({
      senderNodeId: codex.nodeId,
      targetNodeId: center.nodeId,
      centerNodeId: center.nodeId,
      controlEpoch: clusterState.controlEpoch,
      privKeyPem: codex.privKeyPem,
      method: 'GET',
      path: '/v1/events?mode=sse&sinceSeq=0',
    }),
    timeoutMs: 5_000,
  });
  t.after(() => sseConn.destroy());
  sseConn.stream.on('data', (chunk) => rawSseFrames.push(chunk.toString('utf8')));

  const codexAdapter = {
    ...getHostAdapter('codex'),
    getRuntimeStatus: () => ({ id: 'codex', label: 'codex-cli', bin: 'codex', found: true, available: true }),
  };

  // Mode 1: Direct createControlClient({ scopeKey: SCOPE_ALPHA })
  const directInvalidations = [];
  const directEvents = [];
  const directClient = createControlClient({
    identity: codex,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: server.url, expectedPubKeyFp: center.pubKeyFp, registryUrl: '' },
    hostAdapter: codexAdapter,
    scopeKey: SCOPE_ALPHA,
    eventMode: 'sse',
    heartbeatIntervalMs: 60_000,
    onStateInvalidated: (info) => directInvalidations.push(info),
  });
  t.after(() => directClient.stop());
  const unsubDirect = directClient.subscribeEvents((evt) => directEvents.push(evt));
  t.after(unsubDirect);

  // Mode 2: Production thin-client-runtime (activeScopeKey === '')
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = codexDir;
  t.after(async () => {
    await detachActiveThinClient();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
  });

  const thinClientCfg = {
    version: 3,
    dispatchEnabled: false,
    repos: [],
    subscriptions: [],
    controlClient: { discoveryMode: 'manual', manualUrl: server.url, expectedPubKeyFp: center.pubKeyFp, registryUrl: '' },
    controlServer: { enabled: false, host: '127.0.0.1', port: 0, displayName: '' },
  };

  await directClient.start();
  let rtBusySnap = await resolveThinClientState(thinClientCfg, { scopeKey: SCOPE_ALPHA, hostAdapter: codexAdapter });
  const initDeadline = Date.now() + 2_000;
  while (Date.now() < initDeadline && !rtBusySnap?.scope) {
    await new Promise((r) => setTimeout(r, 20));
    rtBusySnap = await resolveThinClientState(thinClientCfg, { scopeKey: SCOPE_ALPHA, hostAdapter: codexAdapter });
  }

  const findCtrlAgent = (agentStatesObj) => {
    const list = agentStatesObj?.[SCOPE_ALPHA];
    return Array.isArray(list) ? list.find((a) => a.subscriptionId === 'sub:alpha:control') : null;
  };

  const assertBusyProjection = (agentStatesObj, label, extra = null) => {
    const ctrl = findCtrlAgent(agentStatesObj);
    assert.ok(ctrl, `${label}: Control agent state must exist (${JSON.stringify(extra || agentStatesObj)})`);
    assert.equal(ctrl.status, 'busy', `${label}: Control must project status=busy`);
    assert.equal(ctrl.isConversationActive, true, `${label}: Control must project isConversationActive=true`);
    assert.equal(ctrl.conversationRunState, 'RUN_STATE_RUNNING', `${label}: Control must project RUN_STATE_RUNNING`);
    assert.equal(ctrl.conversationId, '', `${label}: remote Control conversationId must stay redacted`);
  };

  assertBusyProjection(directClient.getState().agentStates, 'directClient(busy)');
  assertBusyProjection(rtBusySnap.agentStates, 'thinClientRuntime(busy)', {
    connectionState: rtBusySnap?.connectionState,
    offlineReason: rtBusySnap?.offlineReason,
    activeScopeKey: rtBusySnap?.activeScopeKey,
    scope: Boolean(rtBusySnap?.scope),
  });

  const busyUiState = buildClientUiState({
    clientState: rtBusySnap,
    cfg: thinClientCfg,
    hostAdapter: codexAdapter,
    currentConversationId: CONV_CODEX_WORKER_A,
    workspaceContext: { scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', localPath: '' },
  });
  assert.deepEqual(busyUiState.localConversations, [], 'Thin Client top-level localConversations must remain []');
  assertBusyProjection(busyUiState.agentStates, 'buildClientUiState(busy)');

  // Mount real bundled UI and verify TeamOffice renders 对话中 / busy, then refreshes to idle after agent_liveness
  let latestClientState = rtBusySnap;
  ui.__mockAppControl.toolHandler = async ({ name }) => {
    if (name === 'ui_get_state') {
      const uiState = buildClientUiState({
        clientState: latestClientState,
        cfg: thinClientCfg,
        hostAdapter: codexAdapter,
        currentConversationId: CONV_CODEX_WORKER_A,
        workspaceContext: { scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', localPath: '' },
      });
      return { content: [{ type: 'text', text: JSON.stringify(uiState) }] };
    }
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
  };

  const appMounted = ui.__mount(
    () =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
      ),
    {}
  );
  t.after(() => appMounted.unmount());

  const waitForUi = async (pred, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      appMounted.settle();
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    appMounted.settle();
    assert.ok(pred(), `Timed out waiting for UI condition; current text: ${appMounted.textOf()}`);
  };

  await waitForUi(() => {
    const desk = appMounted.findAll((el) => el.props?.['data-desk'] === 'sub:alpha:control')[0];
    return desk?.props?.['data-status'] === 'busy' && appMounted.textOf(desk).includes('对话中');
  });

  // Switch Center Antigravity session to RUN_STATE_IDLE and wait for real throttled agent_liveness SSE
  const parseLivenessFrames = () =>
    rawSseFrames
      .join('')
      .split(/\r?\n\r?\n/)
      .filter((b) => b.includes('event: agent_liveness'))
      .map((block) => {
        const dataLine = block.split(/\r?\n/).find((line) => line.startsWith('data: ')) || '';
        return {
          block,
          dataLine,
          payload: dataLine ? JSON.parse(dataLine.slice('data: '.length)) : null,
        };
      });

  const rtClient = getActiveThinClient();
  const rtIdleEvents = [];
  const unsubRt = rtClient.subscribeEvents((evt) => {
    if (evt?.type === 'agent_liveness') rtIdleEvents.push(evt);
  });
  t.after(unsubRt);
  assert.equal(hasCachedScopeSnapshot(SCOPE_ALPHA), true, 'thin-client-runtime snapshot cache must be warm before idle transition');
  assert.ok(rtClient.getScopeSnapshot(SCOPE_ALPHA).scope, 'thin-client-runtime control-client scopeCache must be warm before idle transition');

  const livenessFramesBeforeIdle = parseLivenessFrames().length;
  const directEventsBeforeIdle = directEvents.length;
  const directInvalidationsBeforeIdle = directInvalidations.length;
  const rtGenBeforeIdle = rtClient.getCacheGeneration();
  const rtIdleEventsBeforeIdle = rtIdleEvents.length;

  currentRunState = 'RUN_STATE_IDLE';

  const findMatchedIdleDelivery = () => {
    const newFrames = parseLivenessFrames().slice(livenessFramesBeforeIdle);
    const matchingFrames = newFrames.filter(
      (f) => Array.isArray(f.payload?.scopeKeys) && f.payload.scopeKeys.includes(SCOPE_ALPHA)
    );
    const newDirectEvents = directEvents
      .slice(directEventsBeforeIdle)
      .filter((e) => e.type === 'agent_liveness');
    const newRtEvents = rtIdleEvents.slice(rtIdleEventsBeforeIdle);
    const matchedFrame = matchingFrames.find((f) => {
      const seq = f.payload?.seq;
      return (
        Number.isInteger(seq) &&
        seq > 0 &&
        newDirectEvents.some((e) => e.seq === seq) &&
        newRtEvents.some((e) => e.seq === seq)
      );
    });
    return { newFrames, matchingFrames, matchedFrame, newDirectEvents, newRtEvents };
  };

  const deadline = Date.now() + 6_000;
  while (
    Date.now() < deadline &&
    (!findMatchedIdleDelivery().matchedFrame ||
      findCtrlAgent(directClient.getState().agentStates)?.status !== 'idle' ||
      rtClient.getCacheGeneration() <= rtGenBeforeIdle ||
      rtClient.getScopeSnapshot(SCOPE_ALPHA).scope !== null ||
      hasCachedScopeSnapshot(SCOPE_ALPHA))
  ) {
    await new Promise((r) => setTimeout(r, 25));
  }

  // Assert BEFORE any subsequent active resolveThinClientState() pull so missed SSE / cache invalidation cannot be masked!
  const delivery = findMatchedIdleDelivery();
  assert.ok(
    delivery.matchingFrames.length >= 1,
    `SSE stream must emit a new target-scope agent_liveness frame after switching to RUN_STATE_IDLE (newFrames=${delivery.newFrames.length})`
  );
  assert.ok(
    delivery.matchedFrame,
    `Both directClient and thin-client-runtime must receive the new agent_liveness seq before timeout (direct=${JSON.stringify(delivery.newDirectEvents)}, rt=${JSON.stringify(delivery.newRtEvents)})`
  );
  const { dataLine: lastLivenessDataLine, payload: parsedLivenessPayload } = delivery.matchedFrame;
  const idleSeq = parsedLivenessPayload.seq;
  assert.deepEqual(
    Object.keys(parsedLivenessPayload).sort(),
    ['scopeKeys', 'seq', 'tsMs', 'type'],
    'agent_liveness SSE payload must contain strictly { scopeKeys, seq, type, tsMs }'
  );
  assert.deepEqual(parsedLivenessPayload.scopeKeys, [SCOPE_ALPHA]);
  for (const forbidden of ['title', 'projectId', 'conversationId', 'localConversations', 'SECRET_CONV_TITLE_288', 'secret-project-288', CONV_CENTER_CTRL]) {
    assert.equal(lastLivenessDataLine.includes(forbidden), false, `agent_liveness SSE leaked ${forbidden}`);
  }

  assert.ok(
    rtClient.getCacheGeneration() > rtGenBeforeIdle,
    `thin-client-runtime cacheGeneration must advance on idle SSE (before=${rtGenBeforeIdle}, after=${rtClient.getCacheGeneration()})`
  );
  assert.equal(
    rtClient.getScopeSnapshot(SCOPE_ALPHA).scope,
    null,
    'thin-client-runtime control-client scopeCache for SCOPE_ALPHA must be evicted before next active read'
  );
  assert.equal(
    hasCachedScopeSnapshot(SCOPE_ALPHA),
    false,
    'thin-client-runtime snapshot cache for SCOPE_ALPHA must be evicted before next active read'
  );

  // Verify direct client refreshed to idle
  const directCtrlIdle = findCtrlAgent(directClient.getState().agentStates);
  assert.equal(directCtrlIdle?.status, 'idle');
  assert.equal(directCtrlIdle?.isConversationActive, false);
  assert.equal(directCtrlIdle?.conversationRunState, 'RUN_STATE_IDLE');
  assert.ok(
    directInvalidations
      .slice(directInvalidationsBeforeIdle)
      .some((inv) => inv.type === 'agent_liveness' && inv.scopeKey === SCOPE_ALPHA),
    'directClient must emit targeted onStateInvalidated for agent_liveness after idle switch'
  );
  assert.ok(
    delivery.newDirectEvents.some((e) => e.seq === idleSeq),
    `directClient subscribeEvents must receive agent_liveness seq=${idleSeq}`
  );
  assert.ok(
    delivery.newRtEvents.some((e) => e.seq === idleSeq),
    `thin-client-runtime subscribeEvents must receive agent_liveness seq=${idleSeq}`
  );

  // Verify thin-client-runtime refreshed to idle & UI reflects idle
  let rtIdleSnap = await resolveThinClientState(thinClientCfg, { scopeKey: SCOPE_ALPHA, hostAdapter: codexAdapter });
  const rtIdleDeadline = Date.now() + 2_000;
  while (Date.now() < rtIdleDeadline && !rtIdleSnap?.scope) {
    await new Promise((r) => setTimeout(r, 20));
    rtIdleSnap = await resolveThinClientState(thinClientCfg, { scopeKey: SCOPE_ALPHA, hostAdapter: codexAdapter });
  }
  assert.equal(findCtrlAgent(rtIdleSnap.agentStates)?.status, 'idle');
  assert.equal(findCtrlAgent(rtIdleSnap.agentStates)?.isConversationActive, false);
  latestClientState = rtIdleSnap;
  const idleUiState = buildClientUiState({
    clientState: latestClientState,
    cfg: thinClientCfg,
    hostAdapter: codexAdapter,
    currentConversationId: CONV_CODEX_WORKER_A,
    workspaceContext: { scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', localPath: '' },
  });
  assert.deepEqual(idleUiState.localConversations, []);
  assert.equal(findCtrlAgent(idleUiState.agentStates)?.status, 'idle');
  await waitForUi(() => {
    const desk = appMounted.findAll((el) => el.props?.['data-desk'] === 'sub:alpha:control')[0];
    return desk?.props?.['data-status'] === 'idle' && !appMounted.textOf(desk).includes('对话中');
  }, 5500);
});
