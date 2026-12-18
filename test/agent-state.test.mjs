import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildAgentStatesForRepo,
  computeTaskPipelineProgress,
} from '../src/shared/agent-state.mjs';
import { normalizeConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { buildPresetSubscriptions } from '../src/shared/factory-init.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'gtd-agent-state-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    dbPath: path.join(dir, 'dispatch.db'),
    cfgPath: path.join(dir, 'config.json'),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function startMcpStdioClient({ dataDir }) {
  const serverPath = path.join(PROJECT_ROOT, 'src', 'server', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
      GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN: '1',
      GITHUB_TASK_DISPATCH_DISABLE_OSASCRIPT: '1',
      ANTIGRAVITY_CONVERSATION_ID: 'conv-host-agent-state',
    },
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
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`RPC timeout for ${method}`)), 8000);
      pending.set(id, (msg) => {
        clearTimeout(t);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  return {
    rpc,
    async init() {
      const res = await rpc(1, 'initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'agent-state-test', version: '1.0.0' },
      });
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`
      );
      return res;
    },
    async close() {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        child.once('exit', resolve);
        setTimeout(resolve, 1000);
      });
    },
  };
}

test('computeTaskPipelineProgress handles track:fast, track:full, human-gate, blocked, pause, and empty inputs', () => {
  // 1. track:fast standard flow
  const fastWork = computeTaskPipelineProgress({
    stage: 'stage:work',
    track: 'track:fast',
    labels: ['stage:work', 'track:fast', 'P1'],
  });
  assert.equal(fastWork.stepIndex, 1);
  assert.equal(fastWork.totalSteps, 4);
  assert.equal(fastWork.currentStage, 'stage:work');
  assert.equal(fastWork.stageLabel, '实施');
  assert.equal(fastWork.isBlocked, false);
  assert.equal(Object.prototype.hasOwnProperty.call(fastWork, 'percent'), false);
  assert.deepEqual(
    fastWork.steps.map((s) => [s.key, s.state]),
    [
      ['stage:work', 'active'],
      ['stage:judge', 'pending'],
      ['stage:merge-queue', 'pending'],
      ['stage:done', 'pending'],
    ]
  );

  // 2. track:fast with stage:spec & stage:human-gate
  const fastSpec = computeTaskPipelineProgress({
    stage: 'stage:spec',
    track: 'track:fast',
    labels: ['stage:spec', 'track:fast'],
  });
  assert.equal(fastSpec.stepIndex, 1);
  assert.equal(fastSpec.totalSteps, 5);
  assert.equal(fastSpec.steps[0].key, 'stage:spec');
  assert.equal(fastSpec.steps[0].state, 'active');

  const fastHumanGate = computeTaskPipelineProgress({
    stage: 'stage:human-gate',
    track: 'track:fast',
    labels: ['stage:human-gate', 'track:fast'],
  });
  assert.equal(fastHumanGate.stepIndex, 3);
  assert.equal(fastHumanGate.totalSteps, 5);
  assert.deepEqual(
    fastHumanGate.steps.map((s) => [s.key, s.state]),
    [
      ['stage:work', 'done'],
      ['stage:judge', 'done'],
      ['stage:human-gate', 'active'],
      ['stage:merge-queue', 'pending'],
      ['stage:done', 'pending'],
    ]
  );

  // 3. track:fast done
  const fastDone = computeTaskPipelineProgress({
    stage: 'stage:done',
    track: 'track:fast',
    labels: ['stage:done', 'track:fast'],
  });
  assert.equal(fastDone.stepIndex, 4);
  assert.equal(fastDone.totalSteps, 4);
  assert.ok(fastDone.steps.every((s) => s.state === 'done'));

  // 4. Default / track:full
  const fullJudge = computeTaskPipelineProgress({
    stage: 'stage:judge',
    track: 'track:full',
    labels: ['stage:judge', 'track:full'],
  });
  assert.equal(fullJudge.stepIndex, 5);
  assert.equal(fullJudge.totalSteps, 6);
  assert.deepEqual(
    fullJudge.steps.map((s) => [s.key, s.state]),
    [
      ['stage:spec', 'done'],
      ['stage:plan', 'done'],
      ['stage:sensor', 'done'],
      ['stage:work', 'done'],
      ['stage:judge', 'active'],
      ['stage:merge-queue', 'pending'],
    ]
  );

  // 5. Blocked & pause labels
  const blockedOnly = computeTaskPipelineProgress({
    stage: 'stage:blocked',
    track: 'track:fast',
    labels: ['stage:blocked', 'track:fast'],
  });
  assert.equal(blockedOnly.isBlocked, true);
  assert.equal(blockedOnly.currentStage, 'stage:blocked');
  assert.equal(blockedOnly.stageLabel, '阻塞');
  assert.ok(blockedOnly.steps.some((s) => s.key === 'stage:blocked' && s.state === 'blocked'));

  const pausedOnWork = computeTaskPipelineProgress({
    stage: 'stage:work',
    track: 'track:fast',
    labels: ['stage:work', 'track:fast', '叫停'],
  });
  assert.equal(pausedOnWork.isBlocked, true);
  assert.equal(pausedOnWork.stepIndex, 1);
  assert.equal(pausedOnWork.steps[0].state, 'blocked');

  // 6. Null/empty input safety
  const emptyProg = computeTaskPipelineProgress(null);
  assert.equal(emptyProg.stepIndex, 0);
  assert.equal(emptyProg.totalSteps, 6);
  assert.equal(emptyProg.currentStage, '');
  assert.equal(emptyProg.isBlocked, false);
});

test('buildAgentStatesForRepo aggregates Factory v3 5 roles, Worker-Pool occupancy, queued_busy sorting, blocked exclusions, and syncSummary', () => {
  const repo = 'acme/factory-app';
  const nowMs = 1_700_000_100_000;
  const subs = buildPresetSubscriptions(repo, 'factory-v3');
  // Bind Control to a conversation and give it a Slack channel account
  const controlSub = subs.find((s) => s.role === 'control');
  controlSub.conversationId = 'conv-control-1';
  controlSub.humanChannel = {
    enabled: true,
    provider: 'slack',
    accountId: 'acct-slack-1',
    channelId: 'C_CTRL_1',
  };

  const tasks = [
    {
      repo,
      number: 12,
      kind: 'issue',
      title: 'Occupied work item',
      html_url: 'https://github.com/acme/factory-app/issues/12',
      state: 'open',
      labels: ['stage:work', 'P1', 'track:fast'],
      stage: 'stage:work',
      priority: 'P1',
      priority_rank: 1,
      track: 'track:fast',
      updated_at_ms: nowMs - 50_000,
    },
    {
      repo,
      number: 14,
      kind: 'issue',
      title: 'Queued busy P1 item',
      html_url: 'https://github.com/acme/factory-app/issues/14',
      state: 'open',
      labels: ['stage:work', 'P1', 'track:fast'],
      stage: 'stage:work',
      priority: 'P1',
      priority_rank: 1,
      track: 'track:fast',
      updated_at_ms: nowMs - 40_000,
    },
    {
      repo,
      number: 15,
      kind: 'issue',
      title: 'Urgent P0 work item',
      html_url: 'https://github.com/acme/factory-app/issues/15',
      state: 'open',
      labels: ['stage:work', 'P0', 'track:full'],
      stage: 'stage:work',
      priority: 'P0',
      priority_rank: 0,
      track: 'track:full',
      updated_at_ms: nowMs - 10_000,
    },
    {
      repo,
      number: 16,
      kind: 'issue',
      title: 'Blocked work item must stay out of Worker/Planner/Sensor/Judge',
      html_url: 'https://github.com/acme/factory-app/issues/16',
      state: 'open',
      labels: ['stage:work', 'stage:blocked', 'P0'],
      stage: 'stage:blocked',
      priority: 'P0',
      priority_rank: 0,
      updated_at_ms: nowMs - 60_000,
    },
    {
      repo,
      number: 17,
      kind: 'issue',
      title: 'Paused issue must stay out of all roles',
      html_url: 'https://github.com/acme/factory-app/issues/17',
      state: 'open',
      labels: ['stage:plan', '叫停', 'P0'],
      stage: 'stage:plan',
      priority: 'P0',
      priority_rank: 0,
      updated_at_ms: nowMs - 70_000,
    },
    {
      repo,
      number: 18,
      kind: 'pr',
      title: 'PR ready for Judge',
      html_url: 'https://github.com/acme/factory-app/pull/18',
      state: 'open',
      labels: ['stage:judge', 'P2', 'track:fast'],
      stage: 'stage:judge',
      priority: 'P2',
      priority_rank: 2,
      track: 'track:fast',
      updated_at_ms: nowMs - 20_000,
    },
  ];

  const workerSub = subs.find((s) => s.role === 'worker');
  const occupancies = [
    {
      member_id: 'worker-a',
      subscription_id: workerSub.id,
      repo,
      number: 12,
      slot: 'default',
      conversation_id: 'conv-wa',
      unit: 'Worker-A',
      acquired_at: nowMs - 30_000,
      expires_at: nowMs + 1_200_000,
      status: 'busy',
    },
  ];

  const dispatchLogs = [
    {
      id: 101,
      subscription_id: workerSub.id,
      repo,
      number: 14,
      status: 'queued_busy',
      updated_at: nowMs - 5_000,
    },
  ];

  const channelInboxItems = [
    {
      id: 1,
      subscription_id: controlSub.id,
      status: 'pending',
    },
    {
      id: 2,
      subscription_id: controlSub.id,
      status: 'waiting_target',
    },
    {
      id: 3,
      subscription_id: controlSub.id,
      status: 'sent',
    },
  ];

  const result = buildAgentStatesForRepo({
    repo,
    subscriptions: subs,
    tasks,
    occupancies,
    dispatchLogs,
    channelInboxItems,
    channelCursors: [
      { subscription_id: controlSub.id, last_poll_at: nowMs - 3_000 },
    ],
    channelRuntimeStatus: {
      'acct-slack-1': { lastPollAt: nowMs - 2_000, lastEventAt: nowMs - 1_500 },
    },
    syncState: { repo, last_poll_at: nowMs - 10_000 },
    sidecar: { running: true, lastTickAt: nowMs - 4_000 },
    nowMs,
  });

  assert.equal(result.agents.length, 5);

  const workerState = result.agents.find((a) => a.role === 'worker');
  assert.equal(workerState.status, 'busy');
  assert.equal(workerState.busyCount, 1);
  assert.equal(workerState.readyCount, 2);
  assert.equal(workerState.memberStates.length, 2);

  const workerA = workerState.memberStates.find((m) => m.unit === 'Worker-A');
  const workerB = workerState.memberStates.find((m) => m.unit === 'Worker-B');
  assert.equal(workerA.status, 'busy');
  assert.equal(workerA.activeTasks.length, 1);
  assert.equal(workerA.activeTasks[0].number, 12);
  assert.equal(workerA.activeTasks[0].slot, 'default');
  assert.equal(workerA.activeTasks[0].acquiredAt, nowMs - 30_000);
  assert.equal(workerA.activeTasks[0].expiresAt, nowMs + 1_200_000);
  assert.equal(workerA.activeTasks[0].progress.currentStage, 'stage:work');
  assert.equal(workerA.activeTasks[0].progress.stepIndex, 1);
  assert.equal(workerA.activeTasks[0].progress.totalSteps, 4);

  assert.equal(workerB.status, 'idle');
  assert.deepEqual(workerB.activeTasks, []);

  // Worker pendingTasks: #12 deduplicated (occupied), #16/#17 excluded (blocked/叫停), #15 (P0) before #14 (P1, queuedBusy=true)
  assert.deepEqual(
    workerState.pendingTasks.map((t) => t.number),
    [15, 14]
  );
  assert.equal(workerState.pendingTasks[0].queuedBusy, false);
  assert.equal(workerState.pendingTasks[1].queuedBusy, true);
  assert.equal(workerState.pendingCount, 2);

  // Planner / Sensor / Judge must not include #16 (stage:blocked) or #17 (叫停)
  const plannerState = result.agents.find((a) => a.role === 'planner');
  const sensorState = result.agents.find((a) => a.role === 'sensor');
  const judgeState = result.agents.find((a) => a.role === 'judge');
  assert.equal(plannerState.pendingTasks.length, 0);
  assert.equal(sensorState.pendingTasks.length, 0);
  assert.deepEqual(
    judgeState.pendingTasks.map((t) => t.number),
    [18]
  );

  // Control sees #16 (stage:blocked), excludes #17 (叫停), and includes 2 unfinished channel_inbox items
  const controlAgent = result.agents.find((a) => a.role === 'control');
  assert.equal(controlAgent.status, 'idle');
  assert.deepEqual(
    controlAgent.pendingTasks.map((t) => t.number),
    [16]
  );
  assert.equal(controlAgent.pendingInboxCount, 2);
  assert.equal(controlAgent.pendingCount, 3);

  // syncSummary
  assert.deepEqual(result.syncSummary, {
    githubLastPollAt: nowMs - 10_000,
    sidecarLastTickAt: nowMs - 4_000,
    sidecarRunning: true,
    channelLastPollAt: nowMs - 1_500,
    activeAgentCount: 1,
    totalAgentCount: 5,
  });
});

test('buildAgentStatesForRepo handles minimal 2-role mode, custom roles, localConversations runState, claimed inbox, and empty/boundary cases', () => {
  const repo = 'acme/simple-repo';
  const nowMs = 1_700_000_200_000;

  // Empty repo & empty tasks/occupancies safety
  const emptyRepo = buildAgentStatesForRepo({ repo: '' });
  assert.deepEqual(emptyRepo.agents, []);
  assert.equal(emptyRepo.syncSummary.totalAgentCount, 0);
  assert.equal(emptyRepo.syncSummary.activeAgentCount, 0);

  const simpleSubs = buildPresetSubscriptions(repo, 'simple');
  const customSub = {
    id: 'sub:acme__simple-repo:custom-security',
    repo,
    name: 'Security',
    unit: 'Security',
    role: 'custom',
    enabled: true,
    routeMode: 'per-role',
    conversationId: 'conv-sec-1',
    maxConcurrent: 1,
    model: 'pro',
    rules: {
      itemKinds: ['issue', 'pr'],
      allLabels: [],
      anyLabels: ['risk:high'],
      excludeLabels: ['叫停'],
    },
    poolMembers: [],
  };
  const paneSub = {
    id: 'sub:acme__simple-repo:custom-observer',
    repo,
    name: 'Observer',
    unit: 'Observer',
    role: 'custom',
    enabled: true,
    routeMode: 'active-pane',
    conversationId: '',
    rules: {
      itemKinds: ['issue'],
      matchAllOpen: false,
      allLabels: [],
      anyLabels: [],
      excludeLabels: [],
    },
    poolMembers: [],
  };
  const unboundSub = {
    id: 'sub:acme__simple-repo:custom-unbound',
    repo,
    name: 'ManualRole',
    unit: 'ManualRole',
    role: 'custom',
    enabled: true,
    routeMode: 'per-role',
    conversationId: '',
    rules: { itemKinds: ['issue'], allLabels: ['sec'] },
    poolMembers: [],
  };

  const subs = [...simpleSubs, customSub, paneSub, unboundSub];

  // With empty tasks/occupancies
  const idleRes = buildAgentStatesForRepo({
    repo,
    subscriptions: subs,
    tasks: [],
    occupancies: [],
    nowMs,
  });
  assert.equal(idleRes.agents.length, 5);
  assert.equal(idleRes.agents.find((a) => a.unit === 'Coder').status, 'idle');
  assert.equal(idleRes.agents.find((a) => a.unit === 'Reviewer').status, 'idle');
  assert.equal(idleRes.agents.find((a) => a.unit === 'ManualRole').status, 'unbound');
  assert.equal(idleRes.syncSummary.totalAgentCount, 5);
  assert.equal(idleRes.syncSummary.activeAgentCount, 0);

  // With open issue/PR, expired occupancy, and localConversations RUNNING
  const tasks = [
    {
      repo,
      number: 5,
      kind: 'issue',
      title: 'Minimal issue',
      state: 'open',
      labels: ['P2', 'risk:high'],
      priority: 'P2',
      priority_rank: 2,
      updated_at_ms: nowMs - 1000,
    },
    {
      repo,
      number: 6,
      kind: 'issue',
      title: 'Blocked in simple mode',
      state: 'open',
      labels: ['stage:blocked', 'P0'],
      stage: 'stage:blocked',
      priority: 'P0',
      priority_rank: 0,
      updated_at_ms: nowMs - 2000,
    },
    {
      repo,
      number: 7,
      kind: 'pr',
      title: 'Minimal PR',
      state: 'open',
      labels: ['P1'],
      priority: 'P1',
      priority_rank: 1,
      updated_at_ms: nowMs - 500,
    },
  ];

  const activeRes = buildAgentStatesForRepo({
    repo,
    subscriptions: subs,
    tasks,
    occupancies: [
      {
        member_id: 'ephemeral:sub:acme__simple-repo:coder',
        subscription_id: 'sub:acme__simple-repo:coder',
        repo,
        number: 5,
        slot: 'default',
        acquired_at: nowMs - 100_000,
        expires_at: nowMs - 1_000, // expired!
        status: 'busy',
      },
    ],
    localConversations: [{ id: 'conv-sec-1', runState: 'RUN_STATE_RUNNING' }],
    nowMs,
  });

  const coder = activeRes.agents.find((a) => a.unit === 'Coder');
  const reviewer = activeRes.agents.find((a) => a.unit === 'Reviewer');
  const security = activeRes.agents.find((a) => a.unit === 'Security');
  assert.equal(coder.status, 'idle');
  assert.deepEqual(
    coder.pendingTasks.map((t) => t.number),
    [5]
  );
  assert.deepEqual(
    reviewer.pendingTasks.map((t) => t.number),
    [7]
  );
  assert.equal(security.status, 'busy');
  assert.equal(security.isConversationActive, true);
  assert.deepEqual(
    security.pendingTasks.map((t) => t.number),
    [5]
  );

  // Downstream subscription omitting excludeLabels must still exclude stage:blocked and 叫停
  const bareWorkerSub = {
    id: 'sub:acme__simple-repo:bare-worker',
    repo,
    name: 'BareWorker',
    unit: 'BareWorker',
    role: 'worker',
    enabled: true,
    routeMode: 'ephemeral',
    rules: {
      itemKinds: ['issue'],
      allLabels: ['stage:work'],
      excludeLabels: [],
    },
    poolMembers: [],
  };
  const guardRes = buildAgentStatesForRepo({
    repo,
    subscriptions: [bareWorkerSub],
    tasks: [
      { repo, number: 21, kind: 'issue', title: 'Ok', state: 'open', labels: ['stage:work'] },
      {
        repo,
        number: 22,
        kind: 'issue',
        title: 'Blocked',
        state: 'open',
        labels: ['stage:work', 'stage:blocked'],
      },
      {
        repo,
        number: 23,
        kind: 'issue',
        title: 'Paused',
        state: 'open',
        labels: ['stage:work', '叫停'],
      },
    ],
    nowMs,
  });
  assert.deepEqual(
    guardRes.agents[0].pendingTasks.map((t) => t.number),
    [21]
  );

  // Control claimed channel_inbox marks Control busy without occupancy
  const ctrlRes = buildAgentStatesForRepo({
    repo,
    subscriptions: [
      {
        id: 'sub:acme__simple-repo:control',
        repo,
        name: 'Control',
        unit: 'Control',
        role: 'control',
        enabled: true,
        routeMode: 'per-role',
        conversationId: 'conv-ctrl',
        rules: { itemKinds: ['issue'], anyLabels: ['stage:spec'] },
        poolMembers: [],
      },
    ],
    channelInboxItems: [
      { id: 10, subscription_id: 'sub:acme__simple-repo:control', status: 'claimed' },
    ],
    nowMs,
  });
  assert.equal(ctrlRes.agents[0].status, 'busy');
  assert.equal(ctrlRes.agents[0].claimedInboxCount, 1);
});

test('MCP ui_get_state includes agentStates and syncSummary while preserving existing AppState fields', async () => {
  const env = makeTempDir('gtd-agent-state-mcp-');
  const repo = 'acme/ui-state-repo';
  const nowMs = Date.now();
  const subs = buildPresetSubscriptions(repo, 'factory-v3');
  const controlSub = subs.find((s) => s.role === 'control');
  const workerSub = subs.find((s) => s.role === 'worker');

  const cfg = normalizeConfig({
    repos: [{ repo, alias: 'ui-state-repo', enabled: true }],
    subscriptions: subs,
  });
  saveConfig(cfg, env.cfgPath);

  const db = new DispatchDb(env.dbPath);
  db.upsertRepoSyncState(repo, { last_poll_at: nowMs - 5_000 }, nowMs);
  db.setKv(
    'sidecar_heartbeat',
    { pid: process.pid, running: true, status: 'ok', lastTickAt: nowMs - 2_000, updatedAt: nowMs },
    nowMs
  );
  db.upsertChannelCursor(controlSub.id, 'slack', 'C_TEST', { lastPollAt: nowMs - 1_000, nowMs });
  db.enqueueChannelInbox(
    {
      eventKey: 'ch:slack:C_TEST:100.1',
      subscriptionId: controlSub.id,
      provider: 'slack',
      channelId: 'C_TEST',
      messageId: '100.1',
      prompt: 'hi',
      status: 'pending',
    },
    nowMs
  );
  db.upsertRepoItem({
    repo,
    number: 12,
    kind: 'issue',
    title: 'Active worker task',
    state: 'open',
    html_url: 'https://github.com/acme/ui-state-repo/issues/12',
    labels: ['stage:work', 'P1', 'track:fast'],
    stage: 'stage:work',
    priority: 'P1',
    priority_rank: 1,
    track: 'track:fast',
    updated_at_ms: nowMs - 20_000,
  });
  db.upsertRepoItem({
    repo,
    number: 14,
    kind: 'issue',
    title: 'Queued worker task',
    state: 'open',
    html_url: 'https://github.com/acme/ui-state-repo/issues/14',
    labels: ['stage:work', 'P1', 'track:fast'],
    stage: 'stage:work',
    priority: 'P1',
    priority_rank: 1,
    track: 'track:fast',
    updated_at_ms: nowMs - 10_000,
  });
  db.acquireOccupancy({
    memberId: 'worker-a',
    subscriptionId: workerSub.id,
    repo,
    number: 12,
    slot: 'default',
    unit: 'Worker-A',
    nowMs,
  });
  db.claimDispatchEvent({
    eventKey: `rule:${workerSub.id}:${repo}#14:e1`,
    subscriptionId: workerSub.id,
    repo,
    number: 14,
    unit: 'Worker',
    slot: 'default',
    routeMode: 'pool',
    ruleReason: 'stage_enter',
    nowMs,
  });
  db.updateDispatchStatus(
    `rule:${workerSub.id}:${repo}#14:e1`,
    'queued_busy',
    { detail: 'all_eligible_workers_busy' },
    nowMs
  );
  db.close();

  const client = startMcpStdioClient({ dataDir: env.dir });
  try {
    await client.init();
    const res = await client.rpc(2, 'tools/call', {
      name: 'ui_get_state',
      arguments: {},
    });
    assert.equal(res.result?.isError, undefined);
    const state = res.result?.structuredContent;

    // Backward-compatible core fields remain intact
    assert.ok(state.version);
    assert.ok(state.config);
    assert.ok(Array.isArray(state.tasks));
    assert.ok(Array.isArray(state.occupancies));
    assert.ok(Array.isArray(state.dispatchLogs));
    assert.ok(state.syncStates[repo]);
    assert.ok(state.sidecar);

    // New agentStates and syncSummary fields
    assert.ok(Array.isArray(state.agentStates?.[repo]));
    assert.equal(state.agentStates[repo].length, 5);

    const worker = state.agentStates[repo].find((a) => a.role === 'worker');
    assert.equal(worker.status, 'busy');
    assert.equal(worker.busyCount, 1);
    assert.equal(worker.memberStates.find((m) => m.unit === 'Worker-A').status, 'busy');
    assert.equal(worker.memberStates.find((m) => m.unit === 'Worker-B').status, 'idle');
    assert.deepEqual(
      worker.pendingTasks.map((t) => [t.number, t.queuedBusy]),
      [[14, true]]
    );

    const ctrl = state.agentStates[repo].find((a) => a.role === 'control');
    assert.equal(ctrl.pendingInboxCount, 1);
    assert.equal(ctrl.pendingCount, 1);

    const summary = state.syncSummary?.[repo];
    assert.ok(summary);
    assert.equal(summary.githubLastPollAt, nowMs - 5_000);
    assert.equal(summary.sidecarLastTickAt, nowMs - 2_000);
    assert.equal(summary.sidecarRunning, true);
    assert.equal(summary.channelLastPollAt, nowMs - 1_000);
    assert.equal(summary.activeAgentCount, 1);
    assert.equal(summary.totalAgentCount, 5);
  } finally {
    await client.close();
    env.cleanup();
  }
});
