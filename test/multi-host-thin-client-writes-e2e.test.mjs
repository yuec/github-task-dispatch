import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createControlClient } from '../src/client/control-client.mjs';
import { createControlServer } from '../src/control/server.mjs';
import { buildClientUiState } from '../src/server/client-state.mjs';
import { applyControlBindingProjection } from '../src/server/control-binding-projection.mjs';
import {
  handleThinClientUiAction,
  handleThinClientWindowHandshake,
} from '../src/server/thin-client-writes.mjs';
import { createDefaultConfig, loadConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { getHostAdapter, listHostAdapters } from '../src/shared/hosts/index.mjs';
import {
  bundleThinClientUiHarness,
  makeTmpDir,
  pairNode,
} from './helpers/thin-client-ui-harness.mjs';

const SCOPE_ALPHA = 'github.com|default|acme/alpha';
const SCOPE_BETA = 'github.com|default|acme/beta';
const CONV_CENTER_CTRL = '1111aaaa-1111-4111-8111-111111111111';
const CONV_CENTER_WORKER_B = '2222bbbb-2222-4222-8222-222222222222';
const CONV_CODEX_WORKER_A = '3333cccc-3333-4333-8333-333333333333';
const CONV_SHARED_UUID = '4444dddd-4444-4444-8444-444444444444';
const CONV_CODEX_JUDGE_NEW = '5555eeee-5555-4555-8555-555555555555';
const CONV_BETA_HANDSHAKE = '6666ffff-6666-4666-8666-666666666666';

function parseToolBody(res) {
  if (res?.structuredContent && typeof res.structuredContent === 'object') {
    return res.structuredContent;
  }
  const txt = res?.content?.[0]?.text || '{}';
  return JSON.parse(txt);
}

function makeToolHandler({
  client,
  thinCfg,
  codexAdapter,
  getCurrentConvId,
  getCurrentScopeKey,
  recordedCalls,
  overrideOnceRef,
}) {
  return async ({ name, arguments: args }) => {
    recordedCalls.push({ name, arguments: args });
    if (overrideOnceRef?.current) {
      const overridden = await overrideOnceRef.current({ name, arguments: args });
      if (overridden) return overridden;
    }
    if (name === 'ui_get_state') {
      const sk = String(args?.scopeKey || getCurrentScopeKey() || SCOPE_ALPHA);
      const cs =
        client.getState()?.connectionState === 'online'
          ? await client.fetchScopeState(sk)
          : client.getState();
      const identifyNonce = String(args?.identifyNonce || '').trim();
      let identifiedSession = null;
      if (identifyNonce && client.getState()?.connectionState === 'online') {
        try {
          const stRes = await client.getHandshakeStatus({ action: 'identify', nonce: identifyNonce });
          identifiedSession = stRes?.identifiedSession || null;
        } catch {
          identifiedSession = null;
        }
      }
      const uiState = buildClientUiState({
        clientState: identifiedSession ? { ...cs, identifiedSession } : cs,
        cfg: thinCfg,
        hostAdapter: codexAdapter,
        currentConversationId: args?.conversationId || getCurrentConvId(),
        workspaceContext: { scopeKey: sk, repo: sk.split('|')[2] || '', localPath: '' },
      });
      return { content: [{ type: 'text', text: JSON.stringify(uiState) }] };
    }
    if (name === 'ui_action') {
      const action = String(args?.action || '').trim();
      return await handleThinClientUiAction({
        action,
        args,
        extra: { _meta: { conversationId: getCurrentConvId() } },
        cfg: thinCfg,
        hostAdapter: codexAdapter,
        getActiveThinClient: () => client,
      });
    }
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
  };
}

async function waitUntil(pred, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await pred();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 20));
  }
  return await pred();
}

async function fetchSettledScopeState(client, scopeKey, pred = (s) => (s?.scope?.subscriptions || []).length > 0) {
  return await waitUntil(async () => {
    const snap = await client.fetchScopeState(scopeKey);
    return pred(snap) ? snap : null;
  });
}

test('E2E Wave 2 (3/3): dual-host HTTPS+SSE write-after-read consistency, safe unbind, masked readonly protection, preset error passthrough, and failure boundaries', async (t) => {
  const envRestore = new Map();
  const clearEnvKeys = new Set([
    'ANTIGRAVITY_CONVERSATION_ID',
    'ANTIGRAVITY_PROJECT_ID',
    'CLAUDE_CODE_SESSION_ID',
    'GTD_CONVERSATION_ID',
    'MCP_CONVERSATION_ID',
  ]);
  for (const a of listHostAdapters()) {
    const k = getHostAdapter(a.id)?.getConversationEnvVar?.() || '';
    if (k) clearEnvKeys.add(k);
  }
  for (const k of clearEnvKeys) {
    envRestore.set(k, process.env[k]);
    delete process.env[k];
  }
  t.after(() => {
    for (const [k, v] of envRestore.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const controlDir = makeTmpDir(t, 'gtd-w2-ctrl-');
  const codexDir = makeTmpDir(t, 'gtd-w2-codex-');
  const thinCfgDir = makeTmpDir(t, 'gtd-w2-thincfg-');
  const ui = await bundleThinClientUiHarness(t);

  const dbPath = path.join(controlDir, 'dispatch.db');
  const configPath = path.join(controlDir, 'config.json');
  const db = new DispatchDb(dbPath);
  t.after(() => db.close());

  const { loadOrCreateNodeIdentity } = await import('../src/shared/cluster/identity.mjs');
  const center = loadOrCreateNodeIdentity(controlDir);
  const codex = loadOrCreateNodeIdentity(codexDir);
  const clusterState = db.initOrGetClusterState({
    clusterId: 'cluster-wave2-writes-e2e',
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
      playbookPath: 'factory/playbooks/control.md',
      promptTemplate: 'CTRL_PRIVATE_PROMPT',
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
      rules: {
        itemKinds: ['pr'],
        allLabels: ['stage:judge'],
        anyLabels: [],
        excludeLabels: ['stage:blocked'],
        wakeAgentIds: [],
        watchMentions: [],
        allowSelfWakeMarkers: true,
        respectLeases: true,
        bestOf2Enabled: false,
        bestOf2Slots: ['a', 'b'],
      },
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
      playbookPath: 'factory/playbooks/worker.md',
      promptTemplate: 'WORKER_PRIVATE_PROMPT',
      rules: {
        itemKinds: ['issue'],
        allLabels: ['stage:work'],
        anyLabels: [],
        excludeLabels: ['stage:blocked'],
        wakeAgentIds: [],
        watchMentions: [],
        allowSelfWakeMarkers: true,
        respectLeases: true,
        bestOf2Enabled: false,
        bestOf2Slots: ['a', 'b'],
      },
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
      id: 'sub:beta:judge',
      scopeKey: SCOPE_BETA,
      gitHost: 'github.com',
      accountId: 'default',
      repo: 'acme/beta',
      name: 'Judge-Beta',
      unit: 'Judge',
      role: 'judge',
      enabled: true,
      routeMode: 'per-role',
      conversationId: '',
      nodeId: center.nodeId,
      hostId: 'antigravity',
      maxConcurrent: 1,
      model: 'inherit',
      fallbackModels: [],
      rules: {
        itemKinds: ['pr'],
        allLabels: ['stage:judge'],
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

  db.upsertRepoSyncState(SCOPE_ALPHA, { last_poll_at: nowMs - 10_000, last_error: '' }, nowMs);
  db.upsertRepoSyncState(SCOPE_BETA, { last_poll_at: nowMs - 10_000, last_error: '' }, nowMs);
  db.upsertRepoItem({
    scopeKey: SCOPE_ALPHA,
    gitHost: 'github.com',
    accountId: 'default',
    repo: 'acme/alpha',
    number: 102,
    kind: 'issue',
    title: 'Alpha task 102',
    body: '',
    state: 'open',
    labels: ['stage:work', 'P1'],
    stage: 'stage:work',
    priority: 'P1',
    priority_rank: 1,
    updated_at_ms: nowMs,
    synced_at: nowMs,
  }, nowMs);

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

  const thinCfgPath = path.join(thinCfgDir, 'config.json');
  const thinCfg = {
    version: 3,
    dispatchEnabled: false,
    repos: [{ scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', enabled: true }],
    subscriptions: [],
    controlClient: {
      discoveryMode: 'manual',
      manualUrl: server.url,
      expectedPubKeyFp: center.pubKeyFp,
      registryUrl: '',
    },
    controlServer: { enabled: false, host: '127.0.0.1', port: 0, displayName: '' },
  };
  const initialThinCfgRaw = `${JSON.stringify(thinCfg, null, 2)}\n`;
  fs.writeFileSync(thinCfgPath, initialThinCfgRaw, 'utf8');

  await client.start();
  await waitUntil(async () => {
    const s = await client.fetchScopeState(SCOPE_ALPHA);
    return (s?.scope?.subscriptions || []).length > 0;
  });

  const resolveThinClientState = async () => client.getState();
  const getActiveThinClient = () => client;

  const buildControlSideUiState = (scopeKey = SCOPE_ALPHA) => {
    const liveCfg = loadConfig(configPath);
    const subs = (liveCfg.subscriptions || []).filter((s) => s.scopeKey === scopeKey);
    const repoCfg = (liveCfg.repos || []).find((r) => r.scopeKey === scopeKey) || null;
    return applyControlBindingProjection(
      {
        controlMode: 'control-server',
        controlOnline: true,
        centerNodeId: center.nodeId,
        localNodeId: center.nodeId,
        hostRuntimes: db.listHostRuntimes(),
        config: { ...liveCfg, subscriptions: subs, repos: repoCfg ? [repoCfg] : liveCfg.repos },
        occupancies: db.listActiveOccupancy({ scopeKey }),
      },
      db
    );
  };

  let currentConvId = CONV_SHARED_UUID;
  let currentScopeKey = SCOPE_ALPHA;
  const recordedCalls = [];
  const overrideOnceRef = { current: null };
  ui.__mockAppControl.toolHandler = makeToolHandler({
    client,
    thinCfg,
    codexAdapter,
    getCurrentConvId: () => currentConvId,
    getCurrentScopeKey: () => currentScopeKey,
    recordedCalls,
    overrideOnceRef,
  });

  // =========================================================================
  // 1. 正向-1: window_handshake identify/bind + ui_bind_conversation ephemeral + same UUID 本窗 isolation
  // =========================================================================
  const idRes = parseToolBody(
    await handleThinClientWindowHandshake({
      args: { action: 'identify', nonce: 'pane_w2_e2e_01', conversationId: CONV_SHARED_UUID, host: 'codex' },
      extra: {},
      cfg: thinCfg,
      hostAdapter: codexAdapter,
      resolveThinClientState,
      getActiveThinClient,
    })
  );
  assert.equal(idRes.ok, true);

  const bindHsRes = parseToolBody(
    await handleThinClientWindowHandshake({
      args: { action: 'bind', subscriptionId: 'sub:alpha:judge', nonce: 'pane_w2_e2e_01', host: 'codex' },
      extra: {},
      cfg: thinCfg,
      hostAdapter: codexAdapter,
      resolveThinClientState,
      getActiveThinClient,
    })
  );
  assert.equal(bindHsRes.ok, true);
  assert.equal(bindHsRes.identitySource, 'nonce_lookup');
  assert.equal(bindHsRes.conversationId, CONV_SHARED_UUID);

  // Read-after-write on BOTH Codex Thin Client & Antigravity Control with SAME CONV_SHARED_UUID
  const thinAfterJudgeBind = buildClientUiState({
    clientState: await fetchSettledScopeState(
      client,
      SCOPE_ALPHA,
      (s) => (s?.scope?.subscriptions || []).find((x) => x.id === 'sub:alpha:judge')?.conversationId === CONV_SHARED_UUID
    ),
    cfg: thinCfg,
    hostAdapter: codexAdapter,
    currentConversationId: CONV_SHARED_UUID,
  });
  const ctrlAfterJudgeBind = buildControlSideUiState(SCOPE_ALPHA);

  const thinAlphaAgents =
    thinAfterJudgeBind.agentStates?.[SCOPE_ALPHA] ||
    thinAfterJudgeBind.agentStates?.['acme/alpha'] ||
    ui.resolveRepoAgentStates({
      repo: 'acme/alpha',
      scopeKey: SCOPE_ALPHA,
      subscriptions: thinAfterJudgeBind.config.subscriptions,
      tasks: thinAfterJudgeBind.tasks || [],
      occupancies: thinAfterJudgeBind.occupancies || [],
      dispatchLogs: thinAfterJudgeBind.dispatchLogs || [],
    });
  const thinJudgeDeskMount = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamOffice, p)),
    {
      agents: thinAlphaAgents,
      blocked: new Set(),
      subscriptions: new Map(thinAfterJudgeBind.config.subscriptions.map((s) => [s.id, s])),
      channelAccountAvatars: {},
      hostRuntimes: thinAfterJudgeBind.hostRuntimes || [],
      centerNodeId: center.nodeId,
      localNodeId: codex.nodeId,
      controlOnline: true,
      isThinClient: true,
      thisWindow: { convId: CONV_SHARED_UUID, source: 'host', identifiedAt: 0 },
      onOpenTeam: () => {},
      onInspect: () => {},
      onQueue: () => {},
    }
  );
  t.after(() => thinJudgeDeskMount.unmount());
  const thinDesks = thinJudgeDeskMount.findAll((el) => el.props?.['data-desk'] !== undefined).map((el) => el.props['data-desk']);
  const thinJudgeDesk = thinJudgeDeskMount.findAll((el) => el.props?.['data-desk'] === 'sub:alpha:judge')[0];
  assert.ok(thinJudgeDesk, `Codex Judge desk missing; desks=${JSON.stringify(thinDesks)} agentKeys=${JSON.stringify(Object.keys(thinAfterJudgeBind.agentStates || {}))}`);
  assert.equal(thinJudgeDesk.props?.['data-this-window'], 'true', 'Codex bound Judge must show 本窗');

  const ctrlJudgeDeskMount = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamOffice, p)),
    {
      agents: ui.resolveRepoAgentStates({
        repo: 'acme/alpha',
        scopeKey: SCOPE_ALPHA,
        subscriptions: ctrlAfterJudgeBind.config.subscriptions,
        tasks: [],
        occupancies: ctrlAfterJudgeBind.occupancies,
        dispatchLogs: [],
      }),
      blocked: new Set(),
      subscriptions: new Map(ctrlAfterJudgeBind.config.subscriptions.map((s) => [s.id, s])),
      channelAccountAvatars: {},
      hostRuntimes: ctrlAfterJudgeBind.hostRuntimes || [],
      centerNodeId: center.nodeId,
      localNodeId: center.nodeId,
      controlOnline: false,
      isThinClient: false,
      thisWindow: { convId: CONV_SHARED_UUID, source: 'host', identifiedAt: 0 },
      onOpenTeam: () => {},
      onInspect: () => {},
      onQueue: () => {},
    }
  );
  t.after(() => ctrlJudgeDeskMount.unmount());
  const ctrlJudgeDesk = ctrlJudgeDeskMount.findAll((el) => el.props?.['data-desk'] === 'sub:alpha:judge')[0];
  assert.equal(
    ctrlJudgeDesk.props?.['data-this-window'],
    undefined,
    'Antigravity Control with SAME UUID must NEVER mislabel Judge as 本窗'
  );
  assert.equal(ctrlJudgeDeskMount.textOf(ctrlJudgeDesk).includes('待绑定'), false);
  thinJudgeDeskMount.unmount();
  ctrlJudgeDeskMount.unmount();

  // Also verify Control bound on Center with same CONV_CENTER_CTRL does NOT show 本窗 on Codex even if Codex opens CONV_CENTER_CTRL
  const thinSameCtrlConvState = buildClientUiState({
    clientState: await fetchSettledScopeState(client, SCOPE_ALPHA),
    cfg: thinCfg,
    hostAdapter: codexAdapter,
    currentConversationId: CONV_CENTER_CTRL,
  });
  const thinCtrlSameUuidMount = ui.__mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TeamOffice, p)),
    {
      agents:
        thinSameCtrlConvState.agentStates?.[SCOPE_ALPHA] ||
        ui.resolveRepoAgentStates({
          repo: 'acme/alpha',
          scopeKey: SCOPE_ALPHA,
          subscriptions: thinSameCtrlConvState.config.subscriptions,
          tasks: [],
          occupancies: [],
          dispatchLogs: [],
        }),
      blocked: new Set(),
      subscriptions: new Map(thinSameCtrlConvState.config.subscriptions.map((s) => [s.id, s])),
      channelAccountAvatars: {},
      hostRuntimes: thinSameCtrlConvState.hostRuntimes || [],
      centerNodeId: center.nodeId,
      localNodeId: codex.nodeId,
      controlOnline: true,
      isThinClient: true,
      thisWindow: { convId: CONV_CENTER_CTRL, source: 'host', identifiedAt: 0 },
      onOpenTeam: () => {},
      onInspect: () => {},
      onQueue: () => {},
    }
  );
  const thinCtrlDesk = thinCtrlSameUuidMount.findAll((el) => el.props?.['data-desk'] === 'sub:alpha:control')[0];
  assert.equal(
    thinCtrlDesk?.props?.['data-this-window'],
    undefined,
    'Codex with Center Control UUID must NEVER mislabel Control as 本窗'
  );
  thinCtrlSameUuidMount.unmount();

  // Unbind Judge first, then switch Judge to ephemeral via ui_bind_conversation and verify both sides reflect ephemeral
  const unbindJudgeRes = parseToolBody(
    await handleThinClientUiAction({
      action: 'ui_bind_conversation',
      args: { action: 'ui_bind_conversation', params: { subscriptionId: 'sub:alpha:judge', windowMode: 'unbind' } },
      extra: {},
      cfg: thinCfg,
      hostAdapter: codexAdapter,
      getActiveThinClient,
    })
  );
  assert.equal(unbindJudgeRes.ok, true);
  const ephemRes = parseToolBody(
    await handleThinClientUiAction({
      action: 'ui_bind_conversation',
      args: { action: 'ui_bind_conversation', params: { subscriptionId: 'sub:alpha:judge', windowMode: 'ephemeral' } },
      extra: {},
      cfg: thinCfg,
      hostAdapter: codexAdapter,
      getActiveThinClient,
    })
  );
  assert.equal(ephemRes.ok, true);
  assert.equal(ephemRes.state.config.subscriptions.find((s) => s.id === 'sub:alpha:judge')?.routeMode, 'ephemeral');
  assert.equal(
    loadConfig(configPath).subscriptions.find((s) => s.id === 'sub:alpha:judge')?.routeMode,
    'ephemeral'
  );
  const ctrlJudgeEphemeral = buildControlSideUiState(SCOPE_ALPHA).config.subscriptions.find((s) => s.id === 'sub:alpha:judge');
  assert.equal(ctrlJudgeEphemeral?.routeMode, 'ephemeral', 'Antigravity Control must read back Judge ephemeral mode');

  // Re-bind Judge to CONV_CODEX_JUDGE_NEW for later cross-repo displacement test
  const rebindJudgeRes = parseToolBody(
    await handleThinClientUiAction({
      action: 'ui_bind_conversation',
      args: {
        action: 'ui_bind_conversation',
        params: { subscriptionId: 'sub:alpha:judge', windowMode: 'bound', conversationId: CONV_CODEX_JUDGE_NEW },
      },
      extra: {},
      cfg: thinCfg,
      hostAdapter: codexAdapter,
      getActiveThinClient,
    })
  );
  assert.equal(rebindJudgeRes.ok, true);
  assert.equal(rebindJudgeRes.boundConversationId, CONV_CODEX_JUDGE_NEW);

  // =========================================================================
  // 2. 正向-2: RoleSettingsForm remote masked readonly + safe unbind + non-destructive save
  // =========================================================================
  const alphaThinState = buildClientUiState({
    clientState: await fetchSettledScopeState(
      client,
      SCOPE_ALPHA,
      (s) => (s?.scope?.subscriptions || []).find((x) => x.id === 'sub:alpha:judge')?.conversationId === CONV_CODEX_JUDGE_NEW
    ),
    cfg: thinCfg,
    hostAdapter: codexAdapter,
    currentConversationId: CONV_CODEX_WORKER_A,
  });
  const thinControlSub = alphaThinState.config.subscriptions.find((s) => s.id === 'sub:alpha:control');
  const thinWorkerSub = alphaThinState.config.subscriptions.find((s) => s.id === 'sub:alpha:worker');
  assert.equal(thinControlSub.windowBound, true);
  assert.equal(thinControlSub.conversationId, '');

  // 2a. Role-level per-role masked Control in RoleSettingsForm -> readOnly input + preserves windowBound on save
  let savedControlPayload = null;
  const ctrlFormMount = ui.__mount((p) => ui.createElement(ui.RoleSettingsForm, p), {
    sub: thinControlSub,
    repos: ['acme/alpha'],
    controlNodeId: center.nodeId,
    onSave: async (payload) => { savedControlPayload = payload; },
    onDelete: async () => {},
  });
  t.after(() => ctrlFormMount.unmount());
  const ctrlConvInput = ctrlFormMount.findAll(
    (el) => el.tag === 'input' && String(el.props?.id || '').endsWith('-conversation-id')
  )[0];
  assert.ok(ctrlConvInput, 'per-role RoleSettingsForm must render conversation-id input');
  assert.equal(ctrlConvInput.props?.readOnly, true, 'Remote masked per-role conversationId must be readOnly');
  assert.match(String(ctrlConvInput.props?.placeholder || ''), /远端节点已绑定/);
  const ctrlRouteSelect = ctrlFormMount.findAll(
    (el) => el.tag === 'button' && el.props?.['aria-label'] === '路由模式'
  )[0];
  assert.ok(ctrlRouteSelect, 'per-role RoleSettingsForm must render routeMode SelectTrigger');
  assert.equal(ctrlRouteSelect.props?.disabled, true, 'Remote masked per-role routeMode Select must be disabled');
  const ctrlEphemeralItem = ctrlFormMount.findAll(
    (el) => el.tag === 'button' && el.props?.['data-value'] === 'ephemeral'
  )[0];
  if (ctrlEphemeralItem) ctrlFormMount.clickElement(ctrlEphemeralItem);
  ctrlFormMount.changeInput(ctrlConvInput, 'tampered-conv-id');
  assert.equal(
    ctrlFormMount.findAll((el) => el.tag === 'input' && String(el.props?.id || '').endsWith('-conversation-id'))[0].props?.value,
    '',
    'readOnly guard must reject manual input on remote masked conversationId'
  );
  const ctrlFormEl = ctrlFormMount.findAll((el) => el.tag === 'form')[0];
  await ctrlFormEl.props.onSubmit({ preventDefault() {} });
  assert.equal(savedControlPayload?.routeMode, 'per-role', 'Remote masked per-role routeMode must stay per-role');
  assert.equal(savedControlPayload?.windowBound, true, 'Untouched submit must keep windowBound: true');
  // Also save Control non-protected model via real Thin Client -> Center and verify humanChannel & convId preserved
  const ctrlSaveRes = parseToolBody(
    await handleThinClientUiAction({
      action: 'ui_save_subscription',
      args: { action: 'ui_save_subscription', params: { subscription: { ...savedControlPayload, model: 'pro' } } },
      extra: {},
      cfg: thinCfg,
      hostAdapter: codexAdapter,
      getActiveThinClient,
    })
  );
  assert.equal(ctrlSaveRes.ok, true);
  const ctrlDiskAfterSave = loadConfig(configPath).subscriptions.find((s) => s.id === 'sub:alpha:control');
  assert.equal(ctrlDiskAfterSave.model, 'pro');
  assert.equal(ctrlDiskAfterSave.conversationId, CONV_CENTER_CTRL);
  assert.equal(ctrlDiskAfterSave.humanChannel?.channelId, 'C_ALPHA');
  assert.equal(ctrlDiskAfterSave.playbookPath, 'factory/playbooks/control.md');
  assert.equal(ctrlDiskAfterSave.promptTemplate, 'CTRL_PRIVATE_PROMPT');
  ctrlFormMount.unmount();

  // 2a-bis. Non-Control per-role masked Judge in RoleSettingsForm -> routeMode Select must also be disabled (prevents switching to ephemeral)
  let savedJudgeMaskedPayload = null;
  const judgeMaskedSub = {
    ...structuredClone(thinControlSub),
    id: 'sub:alpha:judge-masked-test',
    unit: 'Judge',
    role: 'judge',
    routeMode: 'per-role',
    conversationId: '',
    windowBound: true,
  };
  const judgeMaskedMount = ui.__mount((p) => ui.createElement(ui.RoleSettingsForm, p), {
    sub: judgeMaskedSub,
    repos: ['acme/alpha'],
    controlNodeId: center.nodeId,
    onSave: async (payload) => { savedJudgeMaskedPayload = payload; },
    onDelete: async () => {},
  });
  t.after(() => judgeMaskedMount.unmount());
  const judgeRouteSelect = judgeMaskedMount.findAll(
    (el) => el.tag === 'button' && el.props?.['aria-label'] === '路由模式'
  )[0];
  assert.equal(judgeRouteSelect?.props?.disabled, true, 'Non-Control remote masked per-role routeMode Select must be disabled');
  const judgeEphemeralItem = judgeMaskedMount.findAll(
    (el) => el.tag === 'button' && el.props?.['data-value'] === 'ephemeral'
  )[0];
  if (judgeEphemeralItem) judgeMaskedMount.clickElement(judgeEphemeralItem);
  assert.match(judgeMaskedMount.textOf(), /请先前往「概览」通过「更换 \/ 解除」解除绑定后再切换路由模式/);
  await judgeMaskedMount.findAll((el) => el.tag === 'form')[0].props.onSubmit({ preventDefault() {} });
  assert.equal(savedJudgeMaskedPayload?.routeMode, 'per-role', 'Non-Control remote masked per-role must not switch to ephemeral');
  judgeMaskedMount.unmount();

  // 2b. Pool member masked Worker-B in RoleSettingsForm + non-destructive save
  let workerSavePayload = null;
  let workerSaveResponse = null;
  const workerFormMount = ui.__mount((p) => ui.createElement(ui.RoleSettingsForm, p), {
    sub: thinWorkerSub,
    repos: ['acme/alpha'],
    controlNodeId: center.nodeId,
    onSave: async (payload) => {
      workerSavePayload = payload;
      const res = parseToolBody(
        await handleThinClientUiAction({
          action: 'ui_save_subscription',
          args: { action: 'ui_save_subscription', params: { subscription: payload } },
          extra: {},
          cfg: thinCfg,
          hostAdapter: codexAdapter,
          getActiveThinClient,
        })
      );
      workerSaveResponse = res;
      if (res.ok === false) throw new Error(res.error);
    },
    onDelete: async () => {},
  });
  t.after(() => workerFormMount.unmount());
  const wbConvInput = workerFormMount.findAll(
    (el) => el.tag === 'input' && el.props?.['aria-label'] === 'Worker-B Conversation ID'
  )[0];
  const waConvInput = workerFormMount.findAll(
    (el) => el.tag === 'input' && el.props?.['aria-label'] === 'Worker-A Conversation ID'
  )[0];
  assert.equal(wbConvInput.props?.readOnly, true, 'Remote masked Worker-B Conversation ID must be readOnly');
  assert.match(String(wbConvInput.props?.placeholder || ''), /远端已绑定/);
  assert.equal(Boolean(waConvInput.props?.readOnly), false, 'Local Codex Worker-A Conversation ID stays editable');
  const wbModeSelect = workerFormMount.findAll(
    (el) => el.tag === 'button' && el.props?.['aria-label'] === 'Worker-B 窗口模式'
  )[0];
  assert.ok(wbModeSelect, 'Worker-B windowMode SelectTrigger must render');
  assert.equal(wbModeSelect.props?.disabled, true, 'Remote masked Worker-B windowMode Select must be disabled');

  // Edit model and save -> must preserve Worker-B remote binding and server private fields
  const modelInput = workerFormMount.findAll((el) => el.tag === 'input' && el.props?.placeholder === 'inherit / pro / flash')[0];
  workerFormMount.changeInput(modelInput, 'pro');
  await workerFormMount.findAll((el) => el.tag === 'form')[0].props.onSubmit({ preventDefault() {} });
  assert.equal(workerSavePayload.poolMembers.find((m) => m.memberId === 'worker-b')?.windowBound, true);
  assert.equal(workerSaveResponse.ok, true);
  const diskAfterWorkerSave = loadConfig(configPath);
  const savedWorkerOnDisk = diskAfterWorkerSave.subscriptions.find((s) => s.id === 'sub:alpha:worker');
  assert.equal(savedWorkerOnDisk.model, 'pro');
  assert.equal(savedWorkerOnDisk.playbookPath, 'factory/playbooks/worker.md');
  assert.equal(savedWorkerOnDisk.promptTemplate, 'WORKER_PRIVATE_PROMPT');
  assert.equal(savedWorkerOnDisk.poolMembers.find((m) => m.memberId === 'worker-b')?.conversationId, CONV_CENTER_WORKER_B);
  assert.equal(savedWorkerOnDisk.poolMembers.find((m) => m.memberId === 'worker-a')?.conversationId, CONV_CODEX_WORKER_A);
  workerFormMount.unmount();

  // 2c. Safe unbind via RoleDetailSheet -> 解除 -> 确认解除 -> useWindowHandshake.handleUnbind -> ui_bind_conversation(unbind)
  recordedCalls.length = 0;
  let unbindHook = null;
  const unbindToasts = [];
  let latestClientAppliedState = alphaThinState;
  const hsBaseProps = {
    state: alphaThinState,
    activeScopeKey: SCOPE_ALPHA,
    activeRepo: 'acme/alpha',
    thisWindow: { convId: CONV_CODEX_WORKER_A, source: 'host', identifiedAt: 0 },
    appRef: { current: { sendMessage: async () => ({ isError: false }) } },
    paneNonceRef: { current: 'nonce-unbind-e2e' },
    paneIdentifiedConvRef: { current: null },
    verifiedConvIdRef: { current: '' },
    setPaneIdentifiedConv: () => {},
    setErrorMsg: () => {},
    setChangingRepo: () => {},
    onOpenRoleDetailById: () => {},
    onCloseActivitySheet: () => {},
    beginBusy: () => 1,
    endBusy: () => {},
    callUiTool: async (action, params) => {
      const raw = await ui.__mockAppControl.toolHandler({
        name: action === 'ui_get_state' ? 'ui_get_state' : 'ui_action',
        arguments: action === 'ui_get_state' ? params : { action, params },
      });
      return parseToolBody(raw);
    },
    applyNextState: (next) => { latestClientAppliedState = next; },
    toast: (msg) => unbindToasts.push(msg),
  };
  const hsUnbindMount = ui.__mount(
    (p) => {
      unbindHook = ui.useWindowHandshake(p);
      return null;
    },
    hsBaseProps
  );
  t.after(() => hsUnbindMount.unmount());
  const detailUnbindMount = ui.__mount((p) => ui.createElement(ui.RoleDetailSheet, p), {
    sub: thinWorkerSub,
    repos: ['acme/alpha'],
    occupancies: [],
    conversationTitles: {},
    bindingWait: null,
    centerNodeId: center.nodeId,
    localNodeId: codex.nodeId,
    controlOnline: true,
    isThinClient: true,
    hostRuntimes: [],
    thisWindowConvId: CONV_CODEX_WORKER_A,
    activeTab: 'overview',
    onTabChange: () => {},
    onClose: () => {},
    onOpenBindDialog: () => {},
    onUnbind: unbindHook.handleUnbind,
    onOpenHumanChannel: () => {},
    onSaveSub: async () => {},
    onDeleteSub: async () => {},
  });
  t.after(() => detailUnbindMount.unmount());
  const unbindTrigger = detailUnbindMount.findAll((el) => el.tag === 'button' && detailUnbindMount.textOf(el).trim() === '解除')[0];
  assert.ok(unbindTrigger, 'RoleDetailSheet must render 解除 button for Worker-A');
  detailUnbindMount.clickElement(unbindTrigger);
  const confirmUnbindBtn = detailUnbindMount.findAll((el) => el.tag === 'button' && detailUnbindMount.textOf(el).trim() === '确认解除')[0];
  assert.ok(confirmUnbindBtn, 'RoleDetailSheet AlertDialog must render 确认解除 button');
  confirmUnbindBtn.props.onClick();
  await waitUntil(() =>
    unbindToasts.length > 0 &&
    latestClientAppliedState !== alphaThinState &&
    recordedCalls.some((c) => c.name === 'ui_action' && c.arguments?.action === 'ui_bind_conversation')
  );
  detailUnbindMount.unmount();
  assert.ok(
    recordedCalls.some((c) => c.name === 'ui_action' && c.arguments?.action === 'ui_bind_conversation' && c.arguments?.params?.windowMode === 'unbind'),
    'handleUnbind must call ui_bind_conversation with windowMode: unbind'
  );
  assert.equal(
    recordedCalls.some((c) => c.name === 'ui_action' && c.arguments?.action === 'ui_save_subscription'),
    false,
    'handleUnbind must NOT call ui_save_subscription'
  );
  const diskAfterUnbind = loadConfig(configPath);
  const workerAfterUnbind = diskAfterUnbind.subscriptions.find((s) => s.id === 'sub:alpha:worker');
  assert.equal(workerAfterUnbind.poolMembers.find((m) => m.memberId === 'worker-a')?.conversationId, '');
  assert.equal(workerAfterUnbind.poolMembers.find((m) => m.memberId === 'worker-b')?.conversationId, CONV_CENTER_WORKER_B);
  assert.equal(workerAfterUnbind.playbookPath, 'factory/playbooks/worker.md');
  assert.equal(workerAfterUnbind.promptTemplate, 'WORKER_PRIVATE_PROMPT');
  assert.equal(
    latestClientAppliedState.config.subscriptions.find((s) => s.id === 'sub:alpha:worker')?.poolMembers.find((m) => m.memberId === 'worker-b')?.windowBound,
    true
  );

  // Verify useWindowHandshake passes scopeKey on ui_wait_handshake (bind + identify)
  currentScopeKey = SCOPE_BETA;
  hsUnbindMount.update({ ...hsBaseProps, activeScopeKey: SCOPE_BETA, activeRepo: 'acme/beta', thisWindow: { convId: '', source: '', identifiedAt: 0 } });
  hsUnbindMount.settle();
  recordedCalls.length = 0;
  overrideOnceRef.current = async ({ name, arguments: args }) => {
    if (name === 'ui_action' && args?.action === 'ui_wait_handshake') {
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, matched: false, cancelled: true, reason: 'superseded', state: null }) }] };
    }
    return null;
  };
  await unbindHook.startIdentifyWindow();
  hsUnbindMount.settle();
  await waitUntil(() => recordedCalls.some((c) => c.arguments?.action === 'ui_wait_handshake'), 1000);
  const idWaitCall = recordedCalls.find((c) => c.arguments?.action === 'ui_wait_handshake');
  assert.equal(idWaitCall?.arguments?.params?.scopeKey, SCOPE_BETA, 'ui_wait_handshake(identify) must pass scopeKey');

  recordedCalls.length = 0;
  await unbindHook.startBindCurrentHandshake({
    subscriptionId: 'sub:beta:judge',
    memberId: '',
    label: 'Judge',
    currentMode: 'bound',
    currentConvId: '',
  });
  hsUnbindMount.settle();
  await waitUntil(() => recordedCalls.some((c) => c.arguments?.action === 'ui_wait_handshake'), 1000);
  const bindWaitCall = recordedCalls.find((c) => c.arguments?.action === 'ui_wait_handshake');
  assert.equal(bindWaitCall?.arguments?.params?.scopeKey, SCOPE_BETA, 'ui_wait_handshake(bind) must pass scopeKey');
  overrideOnceRef.current = null;
  hsUnbindMount.unmount();

  // =========================================================================
  // 3. 边界-1: ui_release_slot, ui_wait_handshake(scopeKey), cross-repo displacement, ui_delete_subscription, ui_apply_preset, 413 PAYLOAD_TOO_LARGE
  // =========================================================================
  db.acquireOccupancy({
    scopeKey: SCOPE_ALPHA,
    repo: 'acme/alpha',
    number: 102,
    subscriptionId: 'sub:alpha:worker',
    memberId: 'worker-a',
    slot: 'default',
    unit: 'Worker-A',
    eventKey: 'evt-occ-102',
    nowMs: Date.now(),
  });
  const relRes = parseToolBody(
    await handleThinClientUiAction({
      action: 'ui_release_slot',
      args: { action: 'ui_release_slot', params: { scopeKey: SCOPE_ALPHA, number: 102, memberId: 'worker-a' } },
      extra: {},
      cfg: thinCfg,
      hostAdapter: codexAdapter,
      getActiveThinClient,
    })
  );
  assert.equal(relRes.ok, true);
  assert.equal(db.listActiveOccupancy({ scopeKey: SCOPE_ALPHA }).length, 0);

  // Real ui_wait_handshake(bind) with scopeKey: SCOPE_BETA wakes up on window_handshake bind
  const waitBetaPromise = handleThinClientUiAction({
    action: 'ui_wait_handshake',
    args: {
      action: 'ui_wait_handshake',
      params: { action: 'bind', subscriptionId: 'sub:beta:judge', scopeKey: SCOPE_BETA, waitTimeoutMs: 4000 },
    },
    extra: {},
    cfg: thinCfg,
    hostAdapter: codexAdapter,
    getActiveThinClient,
  });
  await new Promise((r) => setTimeout(r, 40));
  const betaBindRes = parseToolBody(
    await handleThinClientWindowHandshake({
      args: { action: 'bind', subscriptionId: 'sub:beta:judge', conversationId: CONV_BETA_HANDSHAKE, host: 'codex' },
      extra: {},
      cfg: thinCfg,
      hostAdapter: codexAdapter,
      resolveThinClientState,
      getActiveThinClient,
    })
  );
  assert.equal(betaBindRes.ok, true);
  const waitBetaResult = parseToolBody(await waitBetaPromise);
  assert.equal(waitBetaResult.matched, true, 'ui_wait_handshake(bind, scopeKey) must wake up on remote bind');
  assert.equal(waitBetaResult.conversationId, CONV_BETA_HANDSHAKE);
  assert.equal(waitBetaResult.state?.activeScopeKey, SCOPE_BETA);
  assert.ok(
    (waitBetaResult.state?.config?.subscriptions || []).some(
      (s) => s.id === 'sub:beta:judge' && s.windowBound === true
    ),
    'ui_wait_handshake(bind) state must reflect bound sub:beta:judge in SCOPE_BETA'
  );

  // Unbind sub:beta:judge first, then verify cross-repo per-role displacement protection: sub:beta:judge cannot steal CONV_CODEX_JUDGE_NEW while sub:alpha:judge holds it
  const unbindBetaJudgeRes = parseToolBody(
    await handleThinClientUiAction({
      action: 'ui_bind_conversation',
      args: {
        action: 'ui_bind_conversation',
        params: { subscriptionId: 'sub:beta:judge', windowMode: 'unbind' },
      },
      extra: {},
      cfg: thinCfg,
      hostAdapter: codexAdapter,
      getActiveThinClient,
    })
  );
  assert.equal(unbindBetaJudgeRes.ok, true);
  const blockedCrossBindRes = parseToolBody(
    await handleThinClientUiAction({
      action: 'ui_bind_conversation',
      args: {
        action: 'ui_bind_conversation',
        params: { subscriptionId: 'sub:beta:judge', windowMode: 'bound', conversationId: CONV_CODEX_JUDGE_NEW },
      },
      extra: {},
      cfg: thinCfg,
      hostAdapter: codexAdapter,
      getActiveThinClient,
    })
  );
  assert.equal(blockedCrossBindRes.ok, false);
  assert.equal(blockedCrossBindRes.code, 'ROLE_ALREADY_BOUND');
  assert.equal(blockedCrossBindRes.subscriptionId, 'sub:alpha:judge');
  assert.equal(loadConfig(configPath).subscriptions.find((s) => s.id === 'sub:alpha:judge')?.conversationId, CONV_CODEX_JUDGE_NEW);

  // Explicit unbind of sub:alpha:judge clears it on Thin Client & Control and lets sub:beta:judge bind CONV_CODEX_JUDGE_NEW
  const unbindAlphaJudgeRes = parseToolBody(
    await handleThinClientUiAction({
      action: 'ui_bind_conversation',
      args: {
        action: 'ui_bind_conversation',
        params: { subscriptionId: 'sub:alpha:judge', windowMode: 'unbind' },
      },
      extra: {},
      cfg: thinCfg,
      hostAdapter: codexAdapter,
      getActiveThinClient,
    })
  );
  assert.equal(unbindAlphaJudgeRes.ok, true);
  await waitUntil(async () => {
    const aSnap = await client.fetchScopeState(SCOPE_ALPHA);
    const j = (aSnap?.scope?.subscriptions || []).find((s) => s.id === 'sub:alpha:judge');
    return j && j.windowBound === false;
  });
  assert.equal(loadConfig(configPath).subscriptions.find((s) => s.id === 'sub:alpha:judge')?.conversationId, '');

  const crossBindRes = parseToolBody(
    await handleThinClientUiAction({
      action: 'ui_bind_conversation',
      args: {
        action: 'ui_bind_conversation',
        params: { subscriptionId: 'sub:beta:judge', windowMode: 'bound', conversationId: CONV_CODEX_JUDGE_NEW },
      },
      extra: {},
      cfg: thinCfg,
      hostAdapter: codexAdapter,
      getActiveThinClient,
    })
  );
  assert.equal(crossBindRes.ok, true);
  assert.equal(loadConfig(configPath).subscriptions.find((s) => s.id === 'sub:beta:judge')?.conversationId, CONV_CODEX_JUDGE_NEW);

  // ui_save_subscription create + ui_delete_subscription delete in SCOPE_BETA
  const createCustomRes = parseToolBody(
    await handleThinClientUiAction({
      action: 'ui_save_subscription',
      args: {
        action: 'ui_save_subscription',
        params: { subscription: { scopeKey: SCOPE_BETA, repo: 'acme/beta', unit: 'Worker-Temp', role: 'worker' } },
      },
      extra: {},
      cfg: thinCfg,
      hostAdapter: codexAdapter,
      getActiveThinClient,
    })
  );
  assert.equal(createCustomRes.ok, true);
  const tempSubId = createCustomRes.subscription.id;
  const delRes = parseToolBody(
    await handleThinClientUiAction({
      action: 'ui_delete_subscription',
      args: { action: 'ui_delete_subscription', params: { subscriptionId: tempSubId } },
      extra: {},
      cfg: thinCfg,
      hostAdapter: codexAdapter,
      getActiveThinClient,
    })
  );
  assert.equal(delRes.ok, true);
  assert.equal(delRes.deleted, true);
  assert.equal(loadConfig(configPath).subscriptions.some((s) => s.id === tempSubId), false);

  // 413 PAYLOAD_TOO_LARGE via real ControlServer
  const hugeRes = parseToolBody(
    await handleThinClientUiAction({
      action: 'ui_save_subscription',
      args: {
        action: 'ui_save_subscription',
        params: {
          subscription: {
            scopeKey: SCOPE_BETA,
            repo: 'acme/beta',
            unit: 'Worker-Huge',
            role: 'worker',
            description: 'x'.repeat(70 * 1024),
          },
        },
      },
      extra: {},
      cfg: thinCfg,
      hostAdapter: codexAdapter,
      getActiveThinClient,
    })
  );
  assert.equal(hugeRes.ok, false);
  assert.equal(hugeRes.code, 'PAYLOAD_TOO_LARGE');

  // =========================================================================
  // 4. 反向-1: RepoGeneralTab preset error passthrough + CONTROL_ROLE_PROTECTED / NODE_ID_MISMATCH / STALE_CONTROL_EPOCH / CONTROL_OFFLINE
  // =========================================================================
  const runRepoGeneralSwitchSimple = async ({ repoConfig, subs, callUiToolFn }) => {
    let stateUpdatedCount = 0;
    const m = ui.__mount(
      (p) => ui.createElement(ui.ToastProvider, null, ui.createElement(ui.RepoGeneralTab, p)),
      {
        open: true,
        repoConfig,
        subscriptions: subs,
        callUiTool: callUiToolFn,
        onStateUpdated: () => { stateUpdatedCount += 1; },
        onClose: () => {},
        onOpenFactoryInit: () => {},
        onDeleteRepo: async () => {},
      }
    );
    const triggerBtn = m.findAll((el) => el.tag === 'button' && m.textOf(el).includes('切回极简模式'))[0];
    assert.ok(triggerBtn, 'RepoGeneralTab must render 切回极简模式 button');
    m.clickElement(triggerBtn);
    const confirmBtn = m.findAll((el) => el.tag === 'button' && m.textOf(el).includes('确认切换'))[0];
    assert.ok(confirmBtn, 'AlertDialog must render 确认切换 button');
    confirmBtn.props.onClick();
    await waitUntil(() => {
      m.settle();
      return !m.textOf().includes('切换中...');
    }, 3000);
    m.settle();
    const txt = m.textOf();
    m.unmount();
    return { txt, stateUpdatedCount };
  };

  // 4a. CONTROL_WRITE_PENDING in RepoGeneralTab
  const pendingPresetOut = await runRepoGeneralSwitchSimple({
    repoConfig: { scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', alias: 'Alpha', enabled: true, localPath: '' },
    subs: alphaThinState.config.subscriptions,
    callUiToolFn: async () => ({
      ok: false,
      code: 'CONTROL_WRITE_PENDING',
      errorCode: 'CONTROL_WRITE_PENDING',
      error: 'Wave 2 将支持从 Thin Client 回写 Center',
    }),
  });
  assert.equal(pendingPresetOut.txt.includes('已切换为极简模式'), false, 'Must NEVER show fake simple mode toast on CONTROL_WRITE_PENDING');
  assert.match(pendingPresetOut.txt, /当前为只读投影/);
  assert.equal(pendingPresetOut.stateUpdatedCount, 0);

  // 4b. Real CONTROL_ROLE_PROTECTED when Codex attempts ui_apply_preset(replaceExisting: true) on SCOPE_ALPHA (Control bound on Center)
  const protectedPresetOut = await runRepoGeneralSwitchSimple({
    repoConfig: { scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', alias: 'Alpha', enabled: true, localPath: '' },
    subs: alphaThinState.config.subscriptions,
    callUiToolFn: async (action, params) =>
      parseToolBody(
        await handleThinClientUiAction({
          action,
          args: { action, params },
          extra: {},
          cfg: thinCfg,
          hostAdapter: codexAdapter,
          getActiveThinClient,
        })
      ),
  });
  assert.equal(protectedPresetOut.txt.includes('已切换为极简模式'), false, 'Must NEVER show fake simple mode toast on CONTROL_ROLE_PROTECTED');
  assert.match(protectedPresetOut.txt, /Control role is bound to another node/);
  assert.equal(protectedPresetOut.stateUpdatedCount, 0);
  assert.equal(loadConfig(configPath).subscriptions.some((s) => s.id === 'sub:alpha:control'), true);

  // 4c. Real ui_apply_preset success on SCOPE_BETA (no Center-bound Control)
  const betaState = buildClientUiState({
    clientState: await fetchSettledScopeState(client, SCOPE_BETA),
    cfg: thinCfg,
    hostAdapter: codexAdapter,
    currentConversationId: '',
  });
  const okPresetOut = await runRepoGeneralSwitchSimple({
    repoConfig: { scopeKey: SCOPE_BETA, repo: 'acme/beta', alias: 'Beta', enabled: true, localPath: '' },
    subs: betaState.config.subscriptions,
    callUiToolFn: async (action, params) =>
      parseToolBody(
        await handleThinClientUiAction({
          action,
          args: { action, params },
          extra: {},
          cfg: thinCfg,
          hostAdapter: codexAdapter,
          getActiveThinClient,
        })
      ),
  });
  assert.match(okPresetOut.txt, /已切换为极简模式/);
  assert.equal(okPresetOut.stateUpdatedCount, 1);
  assert.equal(
    loadConfig(configPath).subscriptions.filter((s) => s.scopeKey === SCOPE_BETA).length,
    2,
    'SCOPE_BETA must now have simple Coder + Reviewer'
  );

  // 4d. NODE_ID_MISMATCH
  const nodeMismatchRes = parseToolBody(
    await handleThinClientUiAction({
      action: 'ui_bind_conversation',
      args: {
        action: 'ui_bind_conversation',
        params: {
          subscriptionId: 'sub:alpha:judge',
          windowMode: 'bound',
          conversationId: CONV_CODEX_JUDGE_NEW,
          nodeId: center.nodeId,
        },
      },
      extra: {},
      cfg: thinCfg,
      hostAdapter: codexAdapter,
      getActiveThinClient,
    })
  );
  assert.equal(nodeMismatchRes.ok, false);
  assert.equal(nodeMismatchRes.code, 'NODE_ID_MISMATCH');

  // 4e. STALE_CONTROL_EPOCH (bump Center epoch beyond client's probe window and assert zero-retry fail-closed + UI error display)
  db.conn.prepare('UPDATE cluster_state SET control_epoch = ? WHERE id = 1').run(clusterState.controlEpoch + 10);
  const stalePresetOut = await runRepoGeneralSwitchSimple({
    repoConfig: { scopeKey: SCOPE_BETA, repo: 'acme/beta', alias: 'Beta', enabled: true, localPath: '' },
    subs: betaState.config.subscriptions,
    callUiToolFn: async (action, params) =>
      parseToolBody(
        await handleThinClientUiAction({
          action,
          args: { action, params },
          extra: {},
          cfg: thinCfg,
          hostAdapter: codexAdapter,
          getActiveThinClient,
        })
      ),
  });
  assert.equal(stalePresetOut.txt.includes('已切换为极简模式'), false);
  assert.match(stalePresetOut.txt, /STALE_CONTROL_EPOCH|epoch/i);

  // 4f. CONTROL_OFFLINE -> RepoGeneralTab surfaces explicit error & zero local config/DB writes
  await server.close();
  client.stop();
  const offlinePresetOut = await runRepoGeneralSwitchSimple({
    repoConfig: { scopeKey: SCOPE_BETA, repo: 'acme/beta', alias: 'Beta', enabled: true, localPath: '' },
    subs: betaState.config.subscriptions,
    callUiToolFn: async (action, params) =>
      parseToolBody(
        await handleThinClientUiAction({
          action,
          args: { action, params },
          extra: {},
          cfg: thinCfg,
          hostAdapter: codexAdapter,
          getActiveThinClient,
        })
      ),
  });
  assert.equal(offlinePresetOut.txt.includes('已切换为极简模式'), false);
  assert.match(offlinePresetOut.txt, /offline/i);

  // Verify zero local dispatch.db and untouched Thin Client config.json
  assert.equal(fs.existsSync(path.join(thinCfgDir, 'dispatch.db')), false, 'Thin Client must never create dispatch.db');
  assert.equal(fs.readFileSync(thinCfgPath, 'utf8'), initialThinCfgRaw, 'Thin Client config.json must stay untouched');
});

test('role-settings-bindings syncs windowBound across structureChangedExternally and clears sticky true -> false/undefined', async (t) => {
  const ui = await bundleThinClientUiHarness(t);

  const makeMember = (memberId, unit, overrides = {}) => ({
    memberId,
    unit,
    windowMode: 'ephemeral',
    conversationId: '',
    model: 'inherit',
    fallbackModels: ['flash'],
    modelFamily: '',
    capabilities: [],
    maxConcurrent: 1,
    enabled: true,
    ...overrides,
  });

  const baseSub = {
    id: 'sub:alpha:worker-pool',
    scopeKey: SCOPE_ALPHA,
    repo: 'acme/alpha',
    unit: 'Worker Pool',
    role: 'worker',
    enabled: true,
    routeMode: 'pool',
    nodeId: '',
    hostId: '',
    conversationId: '',
    model: 'inherit',
    fallbackModels: ['flash'],
    playbookPath: '',
    promptTemplate: '',
    rules: {
      itemKinds: ['issue'],
      allLabels: ['stage:work'],
      anyLabels: [],
      excludeLabels: [],
      wakeAgentIds: [],
      assignees: [],
      unassignedOnly: false,
      matchAllOpen: false,
      allowSelfWakeMarkers: false,
      respectLeases: true,
      bestOf2Enabled: false,
    },
    poolMembers: [
      makeMember('worker-a', 'Worker-A', { windowMode: 'ephemeral', conversationId: '', windowBound: false }),
      makeMember('worker-b', 'Worker-B', { windowMode: 'ephemeral', conversationId: '', windowBound: false }),
    ],
  };

  // 1. structureChangedExternally (sibling worker-c added) + worker-b flipped to remote masked bound (windowBound: true)
  const subAddedAndBound = structuredClone(baseSub);
  subAddedAndBound.poolMembers[1].windowMode = 'bound';
  subAddedAndBound.poolMembers[1].conversationId = '';
  subAddedAndBound.poolMembers[1].windowBound = true;
  subAddedAndBound.poolMembers.push(makeMember('worker-c', 'Worker-C'));

  const dirty = ui.createDirtyBindings();
  const afterStructBind = ui.applyExternalSubscriptionSync({
    prevForm: structuredClone(baseSub),
    sub: subAddedAndBound,
    prevSynced: structuredClone(baseSub),
    dirty,
  });
  assert.ok(afterStructBind, 'structureChangedExternally + windowBound flip must produce update');
  assert.equal(afterStructBind.poolMembers.length, 3);
  assert.equal(afterStructBind.poolMembers.find((m) => m.memberId === 'worker-b')?.windowBound, true);
  assert.equal(afterStructBind.poolMembers.find((m) => m.memberId === 'worker-b')?.windowMode, 'bound');

  // 2. structureChangedExternally (worker-c removed) + worker-b remote unbound with windowBound: undefined (must clear sticky true -> false)
  const subRemovedAndUnboundUndef = structuredClone(baseSub);
  subRemovedAndUnboundUndef.poolMembers[1].windowMode = 'ephemeral';
  subRemovedAndUnboundUndef.poolMembers[1].conversationId = '';
  delete subRemovedAndUnboundUndef.poolMembers[1].windowBound;

  const afterStructUnbindUndef = ui.applyExternalSubscriptionSync({
    prevForm: structuredClone(afterStructBind),
    sub: subRemovedAndUnboundUndef,
    prevSynced: structuredClone(subAddedAndBound),
    dirty,
  });
  assert.ok(afterStructUnbindUndef, 'structureChangedExternally + windowBound true -> undefined must produce update');
  assert.equal(afterStructUnbindUndef.poolMembers.length, 2);
  assert.equal(
    afterStructUnbindUndef.poolMembers.find((m) => m.memberId === 'worker-b')?.windowBound,
    false,
    'windowBound must clear sticky true -> false when new value is undefined during structure change'
  );

  // 3. changedMemberBindings (without structure change): windowBound true -> undefined clears sticky true -> false
  const prevWithBoundB = structuredClone(baseSub);
  prevWithBoundB.poolMembers[1].windowMode = 'bound';
  prevWithBoundB.poolMembers[1].windowBound = true;
  const nextUndefB = structuredClone(baseSub);
  nextUndefB.poolMembers[1].windowMode = 'ephemeral';
  delete nextUndefB.poolMembers[1].windowBound;
  const afterMemberUndef = ui.applyExternalSubscriptionSync({
    prevForm: structuredClone(prevWithBoundB),
    sub: nextUndefB,
    prevSynced: structuredClone(prevWithBoundB),
    dirty,
  });
  assert.equal(afterMemberUndef?.poolMembers.find((m) => m.memberId === 'worker-b')?.windowBound, false);

  // 4. Top-level per-role windowBound true -> false/undefined clears sticky true -> false in both sync & buildRoleSubmitPayload
  const perRoleBound = { ...structuredClone(baseSub), routeMode: 'per-role', poolMembers: [], windowBound: true };
  const perRoleUnboundUndef = { ...structuredClone(baseSub), routeMode: 'per-role', poolMembers: [] };
  delete perRoleUnboundUndef.windowBound;
  const syncedPerRole = ui.applyExternalSubscriptionSync({
    prevForm: structuredClone(perRoleBound),
    sub: perRoleUnboundUndef,
    prevSynced: structuredClone(perRoleBound),
    dirty,
  });
  assert.equal(syncedPerRole?.windowBound, false, 'Top-level windowBound true -> undefined must sync to false');

  const payloadPerRole = ui.buildRoleSubmitPayload({
    form: structuredClone(perRoleBound),
    sub: perRoleUnboundUndef,
    lastSyncedSub: structuredClone(perRoleBound),
    dirty,
    fallbackModelsDraft: 'flash',
    allLabelsDraft: 'stage:work',
    anyLabelsDraft: '',
    excludeLabelsDraft: '',
    wakeAgentIdsDraft: '',
    assigneesDraft: '',
    memberCapsDrafts: {},
  });
  assert.equal(payloadPerRole.windowBound, false, 'buildRoleSubmitPayload must clear top-level sticky true -> false');

  const payloadPoolMember = ui.buildRoleSubmitPayload({
    form: structuredClone(prevWithBoundB),
    sub: nextUndefB,
    lastSyncedSub: structuredClone(prevWithBoundB),
    dirty,
    fallbackModelsDraft: 'flash',
    allLabelsDraft: 'stage:work',
    anyLabelsDraft: '',
    excludeLabelsDraft: '',
    wakeAgentIdsDraft: '',
    assigneesDraft: '',
    memberCapsDrafts: {},
  });
  assert.equal(
    payloadPoolMember.poolMembers.find((m) => m.memberId === 'worker-b')?.windowBound,
    false,
    'buildRoleSubmitPayload must clear pool member sticky true -> false'
  );

  // 5. RoleSettingsForm UI integration: external sibling addition + remote windowBound flip locks Worker-B and then unlocks on remote unbind
  const formMount = ui.__mount((p) => ui.createElement(ui.RoleSettingsForm, p), {
    sub: structuredClone(baseSub),
    repos: ['acme/alpha'],
    onSave: async () => {},
    onDelete: async () => {},
  });
  t.after(() => formMount.unmount());
  assert.equal(
    formMount.findAll((el) => el.tag === 'input' && el.props?.['aria-label'] === 'Worker-B Conversation ID')[0]?.props?.readOnly,
    false
  );
  formMount.update({
    sub: subAddedAndBound,
    repos: ['acme/alpha'],
    onSave: async () => {},
    onDelete: async () => {},
  });
  assert.equal(
    formMount.findAll((el) => el.tag === 'input' && el.props?.['aria-label'] === 'Worker-B Conversation ID')[0]?.props?.readOnly,
    true,
    'RoleSettingsForm must lock Worker-B input when sibling structure changed + windowBound flipped true'
  );
  assert.equal(
    formMount.findAll((el) => el.tag === 'button' && el.props?.['aria-label'] === 'Worker-B 窗口模式')[0]?.props?.disabled,
    true,
    'RoleSettingsForm must disable Worker-B windowMode Select when sibling structure changed + windowBound flipped true'
  );
  formMount.update({
    sub: subRemovedAndUnboundUndef,
    repos: ['acme/alpha'],
    onSave: async () => {},
    onDelete: async () => {},
  });
  assert.equal(
    formMount.findAll((el) => el.tag === 'input' && el.props?.['aria-label'] === 'Worker-B Conversation ID')[0]?.props?.readOnly,
    false,
    'RoleSettingsForm must unlock Worker-B input when windowBound flips true -> undefined'
  );
  formMount.unmount();
});
