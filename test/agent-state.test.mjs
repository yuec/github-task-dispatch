import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildAgentStatesForRepo,
  computeTaskPipelineProgress,
  parseLivenessTimestampMs,
} from '../src/shared/agent-state.mjs';
import { buildSanitizedScopeProjection } from '../src/control/state-projection.mjs';
import {
  resolveReplyAuthTargetFromDb,
  resolveReplyAuthTargetFromScope,
} from '../src/shared/channels/control-reply-gate.mjs';
import { normalizeConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { buildPresetSubscriptions } from '../src/shared/factory-init.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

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

function startMcpStdioClient({ dataDir, extraEnv = {} }) {
  const serverPath = path.join(PROJECT_ROOT, 'src', 'server', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
      GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN: '1',
      GITHUB_TASK_DISPATCH_DISABLE_OSASCRIPT: '1',
      ANTIGRAVITY_CONVERSATION_ID: 'conv-host-agent-state',
      ...extraEnv,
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

  const scopeKey = `github.com|default|${repo}`;
  const db = new DispatchDb(env.dbPath);
  db.upsertRepoSyncState(scopeKey, { last_poll_at: nowMs - 5_000 }, nowMs);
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
    scopeKey,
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
    scopeKey,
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
    scopeKey,
    repo,
    number: 12,
    slot: 'default',
    unit: 'Worker-A',
    nowMs,
  });
  db.claimDispatchEvent({
    eventKey: `rule:${workerSub.id}:${scopeKey}#14:e1`,
    subscriptionId: workerSub.id,
    scopeKey,
    repo,
    number: 14,
    unit: 'Worker',
    slot: 'default',
    routeMode: 'pool',
    ruleReason: 'stage_enter',
    nowMs,
  });
  db.updateDispatchStatus(
    `rule:${workerSub.id}:${scopeKey}#14:e1`,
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
    assert.ok(Array.isArray(state.configuredScopeKeys) && state.configuredScopeKeys.includes(scopeKey));
    assert.ok(state.syncStates[scopeKey]);
    assert.equal(state.syncStates[repo], undefined);
    assert.ok(state.sidecar);

    // New agentStates and syncSummary fields (keyed by scopeKey)
    assert.ok(Array.isArray(state.agentStates?.[scopeKey]));
    assert.equal(state.agentStates[repo], undefined);
    assert.equal(state.agentStates[scopeKey].length, 5);

    const worker = state.agentStates[scopeKey].find((a) => a.role === 'worker');
    assert.equal(worker.status, 'busy');
    assert.equal(worker.busyCount, 1);
    assert.equal(worker.memberStates.find((m) => m.unit === 'Worker-A').status, 'busy');
    assert.equal(worker.memberStates.find((m) => m.unit === 'Worker-B').status, 'idle');
    assert.deepEqual(
      worker.pendingTasks.map((t) => [t.number, t.queuedBusy]),
      [[14, true]]
    );

    const ctrl = state.agentStates[scopeKey].find((a) => a.role === 'control');
    assert.equal(ctrl.pendingInboxCount, 1);
    assert.equal(ctrl.pendingCount, 1);

    const summary = state.syncSummary?.[scopeKey];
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

test('buildAgentStatesForRepo distinguishes RUNNING vs IDLE within/beyond grace for livenessProbe=api and keeps livenessProbe=none unchanged', () => {
  const repo = 'acme/liveness-repo';
  const nowMs = 1_700_000_500_000;
  const subs = buildPresetSubscriptions(repo, 'factory-v3');
  const workerSub = subs.find((s) => s.role === 'worker');
  const sensorSub = subs.find((s) => s.role === 'sensor');

  const tasks = [
    {
      repo,
      number: 52,
      kind: 'issue',
      title: 'Fix race condition',
      html_url: 'https://github.com/acme/liveness-repo/issues/52',
      state: 'open',
      labels: ['stage:work', 'P1', 'track:fast'],
      stage: 'stage:work',
      priority: 'P1',
      priority_rank: 1,
      track: 'track:fast',
      updated_at_ms: nowMs - 300_000,
    },
    {
      repo,
      number: 53,
      kind: 'issue',
      title: 'Second worker task',
      html_url: 'https://github.com/acme/liveness-repo/issues/53',
      state: 'open',
      labels: ['stage:work', 'P2', 'track:fast'],
      stage: 'stage:work',
      priority: 'P2',
      priority_rank: 2,
      track: 'track:fast',
      updated_at_ms: nowMs - 200_000,
    },
    {
      repo,
      number: 54,
      kind: 'issue',
      title: 'Sensor acceptance test',
      html_url: 'https://github.com/acme/liveness-repo/issues/54',
      state: 'open',
      labels: ['stage:sensor', 'P1', 'track:full'],
      stage: 'stage:sensor',
      priority: 'P1',
      priority_rank: 1,
      track: 'track:full',
      updated_at_ms: nowMs - 250_000,
    },
  ];

  const baseOccA = {
    member_id: 'worker-a',
    subscription_id: workerSub.id,
    repo,
    number: 52,
    slot: 'default',
    conversation_id: 'conv-wa-52',
    unit: 'Worker-A',
    acquired_at: nowMs - 300_000,
    expires_at: nowMs + 2_400_000,
    status: 'busy',
  };

  // 1) livenessProbe: 'api' + RUN_STATE_RUNNING -> busy, not stalled
  const runningRes = buildAgentStatesForRepo({
    repo,
    subscriptions: subs,
    tasks,
    occupancies: [baseOccA],
    livenessProbe: 'api',
    localConversations: [
      {
        id: 'conv-wa-52',
        runState: 'RUN_STATE_RUNNING',
        updateTime: new Date(nowMs - 5_000).toISOString(),
      },
    ],
    nowMs,
  });
  const runWorker = runningRes.agents.find((a) => a.role === 'worker');
  const runWorkerA = runWorker.memberStates.find((m) => m.unit === 'Worker-A');
  assert.equal(runWorker.status, 'busy');
  assert.equal(runWorkerA.status, 'busy');
  assert.equal(runWorkerA.isStalled, false);
  assert.equal(runWorkerA.activeTasks[0].liveness, 'running');
  assert.equal(runWorkerA.activeTasks[0].isStalled, false);
  assert.equal(runningRes.syncSummary.activeAgentCount, 1);

  // 2) livenessProbe: 'api' + RUN_STATE_IDLE WITHIN default 120s grace -> still busy (idle_grace)
  const graceRes = buildAgentStatesForRepo({
    repo,
    subscriptions: subs,
    tasks,
    occupancies: [baseOccA],
    livenessProbe: 'api',
    localConversations: [
      {
        id: 'conv-wa-52',
        runState: 'RUN_STATE_IDLE',
        updateTime: new Date(nowMs - 30_000).toISOString(),
      },
    ],
    nowMs,
  });
  const graceWorker = graceRes.agents.find((a) => a.role === 'worker');
  const graceWorkerA = graceWorker.memberStates.find((m) => m.unit === 'Worker-A');
  assert.equal(graceWorker.status, 'busy');
  assert.equal(graceWorkerA.status, 'busy');
  assert.equal(graceWorkerA.activeTasks[0].liveness, 'idle_grace');
  assert.equal(graceWorkerA.activeTasks[0].isStalled, false);
  assert.equal(graceRes.syncSummary.activeAgentCount, 1);

  // 3) livenessProbe: 'api' + RUN_STATE_IDLE BEYOND 120s grace -> stalled, activeAgentCount=0
  const idleUpdateAt = nowMs - 150_000;
  const stalledRes = buildAgentStatesForRepo({
    repo,
    subscriptions: subs,
    tasks,
    occupancies: [baseOccA],
    livenessProbe: 'api',
    localConversations: [
      {
        id: 'conv-wa-52',
        runState: 'RUN_STATE_IDLE',
        updateTime: new Date(idleUpdateAt).toISOString(),
      },
    ],
    nowMs,
  });
  const stalledWorker = stalledRes.agents.find((a) => a.role === 'worker');
  const stalledWorkerA = stalledWorker.memberStates.find((m) => m.unit === 'Worker-A');
  assert.equal(stalledWorker.status, 'stalled');
  assert.equal(stalledWorker.isStalled, true);
  assert.equal(stalledWorker.busyCount, 0);
  assert.equal(stalledWorker.stalledCount, 1);
  assert.equal(stalledWorkerA.status, 'stalled');
  assert.equal(stalledWorkerA.isStalled, true);
  assert.equal(stalledWorkerA.lastActiveAt, idleUpdateAt);
  assert.equal(stalledWorkerA.activeTasks[0].liveness, 'stalled');
  assert.equal(stalledWorkerA.activeTasks[0].isStalled, true);
  assert.equal(stalledWorkerA.activeTasks[0].lastActiveAt, idleUpdateAt);
  assert.equal(stalledRes.syncSummary.activeAgentCount, 0);

  // 4) Custom cfg.leaseLivenessGraceSec=30: 20s idle -> busy; 45s idle -> stalled
  const customGraceInside = buildAgentStatesForRepo({
    cfg: { leaseLivenessGraceSec: 30 },
    repo,
    subscriptions: subs,
    tasks,
    occupancies: [{ ...baseOccA, acquired_at: nowMs - 60_000 }],
    livenessProbe: 'api',
    localConversations: [
      {
        id: 'conv-wa-52',
        runState: 'RUN_STATE_IDLE',
        updateTime: new Date(nowMs - 20_000).toISOString(),
      },
    ],
    nowMs,
  });
  assert.equal(customGraceInside.agents.find((a) => a.role === 'worker').status, 'busy');

  const customGraceOutside = buildAgentStatesForRepo({
    cfg: { leaseLivenessGraceSec: 30 },
    repo,
    subscriptions: subs,
    tasks,
    occupancies: [{ ...baseOccA, acquired_at: nowMs - 60_000 }],
    livenessProbe: 'api',
    localConversations: [
      {
        id: 'conv-wa-52',
        runState: 'RUN_STATE_IDLE',
        updateTime: new Date(nowMs - 45_000).toISOString(),
      },
    ],
    nowMs,
  });
  assert.equal(customGraceOutside.agents.find((a) => a.role === 'worker').status, 'stalled');

  // 5) Mixed pool (Worker-A stalled, Worker-B running) + non-pool ephemeral Sensor stalled
  const mixedRes = buildAgentStatesForRepo({
    repo,
    subscriptions: subs,
    tasks,
    occupancies: [
      baseOccA,
      {
        member_id: 'worker-b',
        subscription_id: workerSub.id,
        repo,
        number: 53,
        slot: 'default',
        conversation_id: 'conv-wb-53',
        unit: 'Worker-B',
        acquired_at: nowMs - 60_000,
        expires_at: nowMs + 2_400_000,
        status: 'busy',
      },
      {
        member_id: `ephemeral:${sensorSub.id}`,
        subscription_id: sensorSub.id,
        repo,
        number: 54,
        slot: 'default',
        conversation_id: 'conv-sensor-54',
        unit: 'Sensor',
        acquired_at: nowMs - 250_000,
        expires_at: nowMs + 2_400_000,
        status: 'busy',
      },
    ],
    livenessProbe: 'api',
    localConversations: [
      { id: 'conv-wa-52', runState: 'RUN_STATE_IDLE', updateTime: new Date(idleUpdateAt).toISOString() },
      { id: 'conv-wb-53', runState: 'RUN_STATE_RUNNING', updateTime: new Date(nowMs - 2_000).toISOString() },
      { id: 'conv-sensor-54', runState: 'RUN_STATE_IDLE', updateTime: new Date(nowMs - 200_000).toISOString() },
    ],
    nowMs,
  });
  const mixedWorker = mixedRes.agents.find((a) => a.role === 'worker');
  const mixedSensor = mixedRes.agents.find((a) => a.role === 'sensor');
  assert.equal(mixedWorker.status, 'busy');
  assert.equal(mixedWorker.busyCount, 1);
  assert.equal(mixedWorker.stalledCount, 1);
  assert.equal(mixedWorker.memberStates.find((m) => m.unit === 'Worker-A').status, 'stalled');
  assert.equal(mixedWorker.memberStates.find((m) => m.unit === 'Worker-B').status, 'busy');
  assert.equal(mixedSensor.status, 'stalled');
  assert.equal(mixedSensor.activeTasks[0].isStalled, true);
  assert.equal(mixedRes.syncSummary.activeAgentCount, 1);

  // 6) livenessProbe: 'api' with empty/missing localConversations -> stays busy (no false positives)
  const missingConvRes = buildAgentStatesForRepo({
    repo,
    subscriptions: subs,
    tasks,
    occupancies: [baseOccA],
    livenessProbe: 'api',
    localConversations: [],
    nowMs,
  });
  assert.equal(missingConvRes.agents.find((a) => a.role === 'worker').status, 'busy');
  assert.equal(
    missingConvRes.agents
      .find((a) => a.role === 'worker')
      .memberStates.find((m) => m.unit === 'Worker-A').activeTasks[0].isStalled,
    false
  );

  // 7) livenessProbe: 'none' -> NEVER marks stalled even if localConversations is passed
  const noneProbeRes = buildAgentStatesForRepo({
    repo,
    subscriptions: subs,
    tasks,
    occupancies: [baseOccA],
    livenessProbe: 'none',
    localConversations: [
      {
        id: 'conv-wa-52',
        runState: 'RUN_STATE_IDLE',
        updateTime: new Date(idleUpdateAt).toISOString(),
      },
    ],
    nowMs,
  });
  const noneWorker = noneProbeRes.agents.find((a) => a.role === 'worker');
  const noneWorkerA = noneWorker.memberStates.find((m) => m.unit === 'Worker-A');
  assert.equal(noneWorker.status, 'busy');
  assert.equal(noneWorkerA.status, 'busy');
  assert.equal(noneWorkerA.isStalled, false);
  assert.equal(noneWorkerA.activeTasks[0].liveness, 'unknown');
  assert.equal(noneWorkerA.activeTasks[0].isStalled, false);
  assert.equal(noneProbeRes.syncSummary.activeAgentCount, 1);
});

test('MCP ui_get_state reflects stalled worker when Antigravity ListConversations reports RUN_STATE_IDLE past grace and clears on ui_release_slot', async () => {
  const env = makeTempDir('gtd-agent-liveness-mcp-');
  const repo = 'acme/live-probe-repo';
  const nowMs = Date.now();
  const subs = buildPresetSubscriptions(repo, 'factory-v3');
  const workerSub = subs.find((s) => s.role === 'worker');

  const cfg = normalizeConfig({
    repos: [{ repo, alias: 'live-probe-repo', enabled: true }],
    subscriptions: subs,
  });
  saveConfig(cfg, env.cfgPath);

  const scopeKey = `github.com|default|${repo}`;
  const db = new DispatchDb(env.dbPath);
  db.upsertRepoItem({
    scopeKey,
    repo,
    number: 57,
    kind: 'issue',
    title: 'Stalled session detection',
    state: 'open',
    html_url: 'https://github.com/acme/live-probe-repo/issues/57',
    labels: ['stage:work', 'P2', 'track:fast'],
    stage: 'stage:work',
    priority: 'P2',
    priority_rank: 2,
    track: 'track:fast',
    updated_at_ms: nowMs - 300_000,
  });
  db.acquireOccupancy({
    memberId: 'worker-a',
    subscriptionId: workerSub.id,
    scopeKey,
    repo,
    number: 57,
    slot: 'default',
    conversationId: 'conv-stalled-57',
    unit: 'Worker-A',
    nowMs: nowMs - 300_000,
    ttlMs: 45 * 60_000,
  });
  db.close();

  const mockLs = http.createServer((req, res) => {
    if (req.url === '/product.v1.ConversationService/ListConversations') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          conversations: [
            {
              id: 'conv-stalled-57',
              annotations: { title: '[Worker-A] acme/live-probe-repo#57' },
              state: {
                runState: 'RUN_STATE_IDLE',
                updateTime: new Date(nowMs - 240_000).toISOString(),
              },
            },
          ],
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockLs.listen(0, '127.0.0.1', resolve));
  const addr = mockLs.address();
  const lsAddress = `127.0.0.1:${addr.port}`;

  const client = startMcpStdioClient({
    dataDir: env.dir,
    extraEnv: {
      ANTIGRAVITY_LS_ADDRESS: lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-token',
    },
  });

  try {
    await client.init();
    const res = await client.rpc(2, 'tools/call', {
      name: 'ui_get_state',
      arguments: {},
    });
    assert.equal(res.result?.isError, undefined);
    const scopeKey = 'github.com|default|acme/live-probe-repo';
    const state = res.result?.structuredContent;
    const worker = state.agentStates[scopeKey].find((a) => a.role === 'worker');
    const workerA = worker.memberStates.find((m) => m.unit === 'Worker-A');
    assert.equal(worker.status, 'stalled');
    assert.equal(workerA.status, 'stalled');
    assert.equal(workerA.activeTasks[0].isStalled, true);
    assert.equal(workerA.activeTasks[0].conversationRunState, 'RUN_STATE_IDLE');
    assert.equal(state.syncSummary[scopeKey].activeAgentCount, 0);

    // Quick release via ui_release_slot returns state with Worker-A idle
    const releaseRes = await client.rpc(3, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_release_slot',
        params: { repo, scopeKey, number: 57, memberId: 'worker-a', slot: 'default' },
      },
    });
    assert.equal(releaseRes.result?.isError, undefined);
    assert.equal(releaseRes.result?.structuredContent?.released, 1);
    const afterState = releaseRes.result?.structuredContent?.state;
    const afterWorker = afterState.agentStates[scopeKey].find((a) => a.role === 'worker');
    assert.equal(afterWorker.status, 'idle');
    assert.equal(afterWorker.memberStates.find((m) => m.unit === 'Worker-A').status, 'idle');
  } finally {
    await client.close();
    await new Promise((resolve) => mockLs.close(resolve));
    env.cleanup();
  }
});

test('agent-state.mjs re-exports parseLivenessTimestampMs for orchestrator compatibility', () => {
  assert.equal(typeof parseLivenessTimestampMs, 'function');
  assert.equal(parseLivenessTimestampMs('1800000000'), 1_800_000_000_000);
  assert.equal(parseLivenessTimestampMs('invalid'), 0);
});

test('buildAgentStatesForRepo projects active github_lease (cross-stage, best-of-2, dedup, disabled veto, cross-repo, closed)', () => {
  const repo = 'acme/lease-proj-repo';
  const scopeKey = `github.com|default|${repo}`;
  const otherScopeKey = 'github.com|default|acme/other-lease-repo';
  const nowMs = Date.parse('2026-12-30T12:00:00.000Z');
  const expiresIso = new Date(nowMs + 30 * 60_000).toISOString();
  const acquiredIso = new Date(nowMs - 90_000).toISOString();
  const createdIso = new Date(nowMs - 60_000).toISOString();
  const subs = buildPresetSubscriptions(repo, 'factory-v3');
  const workerSub = subs.find((s) => s.role === 'worker');
  const judgeSub = subs.find((s) => s.role === 'judge');
  const sensorSub = subs.find((s) => s.role === 'sensor');
  const disabledLegacySub = {
    id: 'sub:acme__lease-proj-repo:legacy',
    scopeKey,
    repo,
    name: 'LegacyRole',
    unit: 'LegacyRole',
    role: 'custom',
    enabled: false,
    routeMode: 'per-role',
    conversationId: '',
    rules: { itemKinds: ['issue'], allLabels: ['legacy'] },
    poolMembers: [],
  };

  const makeLease = (overrides = {}) => ({
    issue: 380,
    slot: 'default',
    unit: 'Worker-A',
    machine: 'secret-host.local',
    model: 'pro',
    nonce: 'secret-nonce',
    acquiredAt: acquiredIso,
    expiresAt: expiresIso,
    status: 'active',
    commentId: 'comment:1001',
    createdAt: createdIso,
    githubUser: 'octocat',
    ...overrides,
  });

  const tasks = [
    // #380: stage:work, held only by Worker-A GitHub lease
    {
      scope_key: scopeKey,
      repo,
      number: 380,
      kind: 'issue',
      title: 'Manual lease claim in work stage',
      state: 'open',
      labels: ['stage:work', 'P1', 'track:full'],
      stage: 'stage:work',
      priority: 'P1',
      priority_rank: 1,
      active_leases: {
        default: makeLease({ issue: 380, unit: '  wOrKeR-a  ' }),
      },
    },
    // #377: stage:judge, still holding Worker-B GitHub lease (cross-stage leftover lease)
    {
      scope_key: scopeKey,
      repo,
      number: 377,
      kind: 'issue',
      title: 'Judge task retaining Worker-B lease',
      state: 'open',
      labels: ['stage:judge', 'P1', 'track:full'],
      stage: 'stage:judge',
      priority: 'P1',
      priority_rank: 1,
      active_leases: {
        default: makeLease({ issue: 377, unit: 'Worker-B', acquiredAt: '', createdAt: createdIso }),
      },
    },
    // #390: mode:best-of-2 split (candidate-a occupancy, candidate-b GitHub lease with empty slot)
    {
      scope_key: scopeKey,
      repo,
      number: 390,
      kind: 'issue',
      title: 'Best-of-2 split lease',
      state: 'open',
      labels: ['stage:work', 'mode:best-of-2', 'P1'],
      stage: 'stage:work',
      priority: 'P1',
      priority_rank: 1,
      active_leases: {
        'candidate-b': makeLease({ issue: 390, slot: '', unit: 'Worker-B' }),
      },
    },
    // #391: CAS race dedup - occupancy owns (workerSub, 391, 'default') on Worker-A; lease says Worker-B
    {
      scope_key: scopeKey,
      repo,
      number: 391,
      kind: 'issue',
      title: 'CAS race dedup task',
      state: 'open',
      labels: ['stage:work', 'P1'],
      stage: 'stage:work',
      priority: 'P1',
      priority_rank: 1,
      active_leases: {
        default: makeLease({ issue: 391, slot: 'default', unit: 'Worker-B' }),
      },
    },
    // #392: same (workerSub, 'worker-a', 392) with different slot -> occupancy wins
    {
      scope_key: scopeKey,
      repo,
      number: 392,
      kind: 'issue',
      title: 'Same unit different slot dedup',
      state: 'open',
      labels: ['stage:work', 'P1'],
      stage: 'stage:work',
      priority: 'P1',
      priority_rank: 1,
      active_leases: {
        'candidate-b': makeLease({ issue: 392, slot: 'candidate-b', unit: 'Worker-A' }),
      },
    },
    // #393: reverse cases (numeric / === nowMs / non-active status / pool container / unknown / empty / null / [])
    {
      scope_key: scopeKey,
      repo,
      number: 393,
      kind: 'issue',
      title: 'Invalid leases must stay pending',
      state: 'open',
      labels: ['stage:work', 'P2'],
      stage: 'stage:work',
      priority: 'P2',
      priority_rank: 2,
      active_leases: {
        numStr: makeLease({ issue: 393, unit: 'Worker-A', expiresAt: '1800000000' }),
        numVal: makeLease({ issue: 393, unit: 'Worker-A', expiresAt: 1_800_000_000_000 }),
        exactNow: makeLease({ issue: 393, unit: 'Worker-A', expiresAt: new Date(nowMs).toISOString() }),
        badDate: makeLease({ issue: 393, unit: 'Worker-A', expiresAt: 'invalid' }),
        released: makeLease({ issue: 393, unit: 'Worker-A', status: 'released' }),
        expired: makeLease({ issue: 393, unit: 'Worker-A', status: 'expired' }),
        upper: makeLease({ issue: 393, unit: 'Worker-A', status: 'ACTIVE' }),
        noStatus: makeLease({ issue: 393, unit: 'Worker-A', status: undefined }),
        container: makeLease({ issue: 393, unit: workerSub.unit }),
        blank: makeLease({ issue: 393, unit: '   ' }),
        unknown: makeLease({ issue: 393, unit: 'NoSuchRole' }),
        legacy: makeLease({ issue: 393, unit: 'LegacyRole' }),
      },
    },
    // #394: closed task with leftover lease must not project
    {
      scope_key: scopeKey,
      repo,
      number: 394,
      kind: 'issue',
      title: 'Closed task lease',
      state: 'closed',
      labels: ['stage:work'],
      stage: 'stage:work',
      active_leases: {
        default: makeLease({ issue: 394, unit: 'Sensor' }),
      },
    },
    // #395: cross-repo task with same Worker-A unit
    {
      scope_key: otherScopeKey,
      repo: 'acme/other-lease-repo',
      number: 395,
      kind: 'issue',
      title: 'Other repo task',
      state: 'open',
      labels: ['stage:work'],
      stage: 'stage:work',
      active_leases: {
        default: makeLease({ issue: 395, unit: 'Worker-A' }),
      },
    },
    // #396: malformed null and array active_leases
    {
      scope_key: scopeKey,
      repo,
      number: 396,
      kind: 'issue',
      title: 'Null leases',
      state: 'open',
      labels: ['stage:work'],
      stage: 'stage:work',
      active_leases: null,
    },
    {
      scope_key: scopeKey,
      repo,
      number: 397,
      kind: 'issue',
      title: 'Array leases',
      state: 'open',
      labels: ['stage:work'],
      stage: 'stage:work',
      active_leases: [makeLease({ issue: 397, unit: 'Sensor' })],
    },
    // #398: pending task for disabled sub when includeDisabled: true
    {
      scope_key: scopeKey,
      repo,
      number: 398,
      kind: 'issue',
      title: 'Legacy pending item',
      state: 'open',
      labels: ['legacy'],
      active_leases: {
        default: makeLease({ issue: 398, unit: 'LegacyRole' }),
      },
    },
  ];

  const occupancies = [
    {
      scope_key: scopeKey,
      member_id: 'worker-a',
      subscription_id: workerSub.id,
      repo,
      number: 390,
      slot: 'candidate-a',
      conversation_id: 'conv-wa-390',
      unit: 'Worker-A',
      acquired_at: nowMs - 20_000,
      expires_at: nowMs + 600_000,
      status: 'busy',
    },
    {
      scope_key: scopeKey,
      member_id: 'worker-a',
      subscription_id: workerSub.id,
      repo,
      number: 391,
      slot: 'default',
      conversation_id: 'conv-wa-391',
      unit: 'Worker-A',
      acquired_at: nowMs - 15_000,
      expires_at: nowMs + 600_000,
      status: 'busy',
    },
    {
      scope_key: scopeKey,
      member_id: 'worker-a',
      subscription_id: workerSub.id,
      repo,
      number: 392,
      slot: 'default',
      conversation_id: 'conv-wa-392',
      unit: 'Worker-A',
      acquired_at: nowMs - 10_000,
      expires_at: nowMs + 600_000,
      status: 'busy',
    },
  ];

  // Unbound Worker-A hitting active github_lease becomes busy and counts in readyCount
  const adjustedWorkerSub = {
    ...workerSub,
    poolMembers: workerSub.poolMembers.map((m) =>
      m.unit === 'Worker-A' ? { ...m, windowMode: 'bound', conversationId: '', windowBound: false } : m
    ),
  };

  const resDefault = buildAgentStatesForRepo({
    scopeKey,
    repo,
    subscriptions: [...subs.filter((s) => s.id !== workerSub.id), adjustedWorkerSub, disabledLegacySub],
    tasks,
    occupancies,
    nowMs,
  });

  const workerState = resDefault.agents.find((a) => a.role === 'worker');
  const judgeState = resDefault.agents.find((a) => a.role === 'judge');
  const sensorState = resDefault.agents.find((a) => a.role === 'sensor');
  assert.equal(workerState.status, 'busy');
  assert.equal(workerState.busyCount, 2);
  assert.equal(workerState.readyCount, 2);
  assert.equal(sensorState.status, 'idle');
  assert.deepEqual(sensorState.activeTasks, []);

  const workerA = workerState.memberStates.find((m) => m.unit === 'Worker-A');
  const workerB = workerState.memberStates.find((m) => m.unit === 'Worker-B');
  const lease380 = workerA.activeTasks.find((t) => t.number === 380);
  assert.ok(lease380, 'expected #380 projected onto Worker-A');
  assert.equal(lease380.source, 'github_lease');
  assert.equal(lease380.memberId, 'worker-a');
  assert.equal(lease380.unit, 'Worker-A');
  assert.equal(lease380.slot, 'default');
  assert.equal(lease380.conversationId, '');
  assert.equal(lease380.acquiredAt, Date.parse(acquiredIso));
  assert.equal(lease380.expiresAt, Date.parse(expiresIso));
  for (const secretKey of ['machine', 'nonce', 'commentId', 'githubUser']) {
    assert.equal(Object.prototype.hasOwnProperty.call(lease380, secretKey), false);
  }
  assert.equal(workerA.activeTasks.find((t) => t.number === 390).source, 'occupancy');
  assert.equal(workerA.activeTasks.find((t) => t.number === 391).source, 'occupancy');
  assert.equal(workerA.activeTasks.find((t) => t.number === 392).source, 'occupancy');
  assert.equal(workerA.activeTasks.filter((t) => t.number === 392).length, 1);

  assert.equal(workerB.activeTasks.some((t) => t.number === 391), false, 'CAS race #391 must keep Worker-A occupancy');
  const lease377 = workerB.activeTasks.find((t) => t.number === 377);
  assert.ok(lease377, 'cross-stage #377 must project onto Worker-B');
  assert.equal(lease377.source, 'github_lease');
  assert.equal(lease377.acquiredAt, Date.parse(createdIso));
  const lease390b = workerB.activeTasks.find((t) => t.number === 390);
  assert.ok(lease390b);
  assert.equal(lease390b.slot, 'candidate-b');

  // Pending exclusions
  const workerPending = workerState.pendingTasks.map((t) => t.number);
  assert.equal(workerPending.includes(380), false);
  assert.equal(workerPending.includes(390), false);
  assert.equal(workerPending.includes(393), true);
  assert.equal(judgeState.pendingTasks.some((t) => t.number === 377), true);

  // Disabled-only match does not fall back to other roles; includeDisabled keeps disabled empty
  const resWithDisabled = buildAgentStatesForRepo({
    scopeKey,
    repo,
    subscriptions: [...subs.filter((s) => s.id !== workerSub.id), adjustedWorkerSub, disabledLegacySub],
    tasks,
    occupancies,
    includeDisabled: true,
    nowMs,
  });
  const legacyAgent = resWithDisabled.agents.find((a) => a.subscriptionId === disabledLegacySub.id);
  assert.equal(legacyAgent.status, 'disabled');
  assert.deepEqual(legacyAgent.activeTasks, []);
  assert.deepEqual(legacyAgent.pendingTasks, []);

  // Pool enabled with disabled member matching lease.unit keeps that member empty
  const disabledMemberWorkerSub = {
    ...workerSub,
    poolMembers: workerSub.poolMembers.map((m) =>
      m.unit === 'Worker-A' ? { ...m, enabled: false } : m
    ),
  };
  const resDisabledMember = buildAgentStatesForRepo({
    scopeKey,
    repo,
    subscriptions: [disabledMemberWorkerSub, sensorSub, judgeSub],
    tasks: [tasks[0]],
    occupancies: [],
    nowMs,
  });
  const dmWorkerA = resDisabledMember.agents
    .find((a) => a.role === 'worker')
    .memberStates.find((m) => m.unit === 'Worker-A');
  assert.equal(dmWorkerA.status, 'disabled');
  assert.deepEqual(dmWorkerA.activeTasks, []);
  assert.equal(resDisabledMember.agents.find((a) => a.role === 'worker').status, 'idle');
});

test('stalled occupancy + active github_lease keeps stalled status and control-reply-gate ignores github_lease', () => {
  const repo = 'acme/stalled-lease-repo';
  const scopeKey = `github.com|default|${repo}`;
  const nowMs = Date.parse('2026-12-30T12:00:00.000Z');
  const subs = buildPresetSubscriptions(repo, 'factory-v3');
  const workerSub = subs.find((s) => s.role === 'worker');
  const sensorSub = subs.find((s) => s.role === 'sensor');
  workerSub.humanChannel = {
    enabled: true,
    provider: 'slack',
    accountId: 'acct-1',
    channelId: 'C_WORK',
  };

  const tasks = [
    {
      scope_key: scopeKey,
      repo,
      number: 52,
      kind: 'issue',
      title: 'Stalled occupancy task',
      state: 'open',
      labels: ['stage:work', 'P1'],
      stage: 'stage:work',
      active_leases: {},
    },
    {
      scope_key: scopeKey,
      repo,
      number: 53,
      kind: 'issue',
      title: 'Healthy github_lease task on same stalled worker',
      state: 'open',
      labels: ['stage:work', 'P1'],
      stage: 'stage:work',
      active_leases: {
        default: {
          issue: 53,
          slot: 'default',
          unit: 'Worker-A',
          expiresAt: new Date(nowMs + 30 * 60_000).toISOString(),
          status: 'active',
        },
      },
    },
    {
      scope_key: scopeKey,
      repo,
      number: 54,
      kind: 'issue',
      title: 'Stalled sensor occupancy',
      state: 'open',
      labels: ['stage:sensor', 'P1'],
      stage: 'stage:sensor',
      active_leases: {},
    },
    {
      scope_key: scopeKey,
      repo,
      number: 55,
      kind: 'issue',
      title: 'Healthy sensor github_lease',
      state: 'open',
      labels: ['stage:sensor', 'P1'],
      stage: 'stage:sensor',
      active_leases: {
        default: {
          issue: 55,
          slot: 'default',
          unit: 'Sensor',
          expiresAt: new Date(nowMs + 30 * 60_000).toISOString(),
          status: 'active',
        },
      },
    },
  ];

  const occupancies = [
    {
      scope_key: scopeKey,
      member_id: 'worker-a',
      subscription_id: workerSub.id,
      repo,
      number: 52,
      slot: 'default',
      conversation_id: 'conv-stalled-52',
      unit: 'Worker-A',
      acquired_at: nowMs - 300_000,
      expires_at: nowMs + 1_200_000,
      status: 'busy',
    },
    {
      scope_key: scopeKey,
      member_id: `ephemeral:${sensorSub.id}`,
      subscription_id: sensorSub.id,
      repo,
      number: 54,
      slot: 'default',
      conversation_id: 'conv-stalled-54',
      unit: 'Sensor',
      acquired_at: nowMs - 300_000,
      expires_at: nowMs + 1_200_000,
      status: 'busy',
    },
  ];

  const localConversations = [
    {
      id: 'conv-stalled-52',
      runState: 'RUN_STATE_IDLE',
      updateTime: new Date(nowMs - 240_000).toISOString(),
    },
    {
      id: 'conv-stalled-54',
      runState: 'RUN_STATE_IDLE',
      updateTime: new Date(nowMs - 240_000).toISOString(),
    },
  ];

  const res = buildAgentStatesForRepo({
    scopeKey,
    repo,
    subscriptions: subs,
    tasks,
    occupancies,
    livenessProbe: 'api',
    localConversations,
    nowMs,
  });

  const workerState = res.agents.find((a) => a.role === 'worker');
  // Also explicitly assert github_lease #53 and #55 are projected alongside stalled occupancies #52 and #54
  const workerA = workerState.memberStates.find((m) => m.unit === 'Worker-A');
  const sensorState = res.agents.find((a) => a.role === 'sensor');
  assert.equal(workerA.status, 'stalled');
  assert.equal(workerA.isStalled, true);
  assert.equal(workerState.status, 'stalled');
  assert.equal(workerState.isStalled, true);
  assert.equal(sensorState.status, 'stalled');
  assert.equal(sensorState.isStalled, true);
  assert.equal(res.syncSummary.activeAgentCount, 0);
  assert.equal(workerA.activeTasks.some((t) => t.number === 53 && t.source === 'github_lease'), true);
  assert.equal(sensorState.activeTasks.some((t) => t.number === 55 && t.source === 'github_lease'), true);

  // control-reply-gate (scope path) must NOT mark github_lease #53 as stalled even though parent worker is stalled
  const clientState = {
    scope: {
      scopeKey,
      subscriptions: subs,
      tasks,
      agentStates: { [scopeKey]: res.agents },
      taskChannelThreads: [
        { scope_key: scopeKey, repo, number: 52, subscription_id: workerSub.id, provider: 'slack', channel_id: 'C_WORK', thread_id: 't-52', created_at: nowMs, updated_at: nowMs },
        { scope_key: scopeKey, repo, number: 53, subscription_id: workerSub.id, provider: 'slack', channel_id: 'C_WORK', thread_id: 't-53', created_at: nowMs, updated_at: nowMs },
      ],
      pendingQuickReplyThreads: [],
      channelInboxItems: [],
    },
  };
  const gate52 = resolveReplyAuthTargetFromScope({
    clientState,
    sub: workerSub,
    channelId: 'C_WORK',
    threadId: 't-52',
    repo,
  });
  const gate53 = resolveReplyAuthTargetFromScope({
    clientState,
    sub: workerSub,
    channelId: 'C_WORK',
    threadId: 't-53',
    repo,
  });
  assert.equal(gate52.isBossTodoReply, true);
  assert.equal(gate52.requiresControlGate, true);
  assert.equal(gate53.isBossTodoReply, false);
  assert.equal(gate53.requiresControlGate, false);

  // control-reply-gate (DB path) matches scope path
  const threadRows = [
    { scope_key: scopeKey, repo, number: 52, subscription_id: workerSub.id, provider: 'slack', channel_id: 'C_WORK', thread_id: 't-52' },
    { scope_key: scopeKey, repo, number: 53, subscription_id: workerSub.id, provider: 'slack', channel_id: 'C_WORK', thread_id: 't-53' },
  ];
  const dbFacade = {
    listRepoItems: () => tasks,
    getRepoItem: (_sk, num) => tasks.find((t) => t.number === num) || null,
    listActiveOccupancy: () => occupancies,
    listChannelInboxItems: () => [],
    getKv: () => ({}),
    listTaskChannelThreads: () => threadRows,
  };
  const dbGate52 = resolveReplyAuthTargetFromDb({
    db: dbFacade,
    cfg: { subscriptions: subs },
    sub: workerSub,
    channelId: 'C_WORK',
    threadId: 't-52',
    repo,
    localConversations,
    livenessProbe: 'api',
    nowMs,
  });
  const dbGate53 = resolveReplyAuthTargetFromDb({
    db: dbFacade,
    cfg: { subscriptions: subs },
    sub: workerSub,
    channelId: 'C_WORK',
    threadId: 't-53',
    repo,
    localConversations,
    livenessProbe: 'api',
    nowMs,
  });
  assert.equal(dbGate52.isBossTodoReply, true);
  assert.equal(dbGate53.isBossTodoReply, false);
});

test('resolveReplyAuthTargetFromScope ignores github_lease tasks when parent worker is stalled', () => {
  const repo = 'acme/gate-stalled-repo';
  const scopeKey = `github.com|default|${repo}`;
  const nowMs = Date.parse('2026-12-30T12:00:00.000Z');
  const subs = buildPresetSubscriptions(repo, 'factory-v3');
  const workerSub = subs.find((s) => s.role === 'worker');
  workerSub.humanChannel = {
    enabled: true,
    provider: 'slack',
    accountId: 'acct-1',
    channelId: 'C_WORK',
  };
  const tasks = [
    { scope_key: scopeKey, repo, number: 52, kind: 'issue', title: 'Stalled occ', state: 'open', labels: ['stage:work'], stage: 'stage:work' },
    { scope_key: scopeKey, repo, number: 53, kind: 'issue', title: 'Healthy lease', state: 'open', labels: ['stage:work'], stage: 'stage:work' },
  ];
  const syntheticAgents = [
    {
      subscriptionId: workerSub.id,
      repo,
      unit: workerSub.unit,
      role: 'worker',
      status: 'stalled',
      isStalled: true,
      activeTasks: [
        { number: 52, source: 'occupancy', isStalled: true, liveness: 'stalled' },
        { number: 53, source: 'github_lease', isStalled: false, liveness: 'unknown' },
      ],
      memberStates: [
        {
          memberId: 'worker-a',
          unit: 'Worker-A',
          status: 'stalled',
          isStalled: true,
          activeTasks: [
            { number: 52, source: 'occupancy', isStalled: true, liveness: 'stalled' },
            { number: 53, source: 'github_lease', isStalled: false, liveness: 'unknown' },
          ],
        },
      ],
    },
  ];
  const clientState = {
    scope: {
      scopeKey,
      subscriptions: subs,
      tasks,
      agentStates: { [scopeKey]: syntheticAgents },
      taskChannelThreads: [
        { scope_key: scopeKey, repo, number: 52, subscription_id: workerSub.id, provider: 'slack', channel_id: 'C_WORK', thread_id: 't-52', created_at: nowMs, updated_at: nowMs },
        { scope_key: scopeKey, repo, number: 53, subscription_id: workerSub.id, provider: 'slack', channel_id: 'C_WORK', thread_id: 't-53', created_at: nowMs, updated_at: nowMs },
      ],
      pendingQuickReplyThreads: [],
      channelInboxItems: [],
    },
  };

  const gate52 = resolveReplyAuthTargetFromScope({ clientState, sub: workerSub, channelId: 'C_WORK', threadId: 't-52', repo });
  const gate53 = resolveReplyAuthTargetFromScope({ clientState, sub: workerSub, channelId: 'C_WORK', threadId: 't-53', repo });
  assert.equal(gate52.isBossTodoReply, true);
  assert.equal(gate52.requiresControlGate, true);
  assert.equal(gate53.isBossTodoReply, false);
  assert.equal(gate53.requiresControlGate, false);
});

test('buildSanitizedScopeProjection emits sanitized github_lease entries without secret lease metadata', () => {
  const env = makeTempDir('gtd-proj-lease-');
  const repo = 'acme/proj-sanitized';
  const scopeKey = `github.com|default|${repo}`;
  const nowMs = Date.parse('2026-12-30T12:00:00.000Z');
  const subs = buildPresetSubscriptions(repo, 'factory-v3');
  const cfg = normalizeConfig({
    repos: [{ repo, alias: 'proj-sanitized', enabled: true }],
    subscriptions: subs,
  });
  saveConfig(cfg, env.cfgPath);

  const db = new DispatchDb(env.dbPath);
  try {
    db.upsertRepoItem({
      scopeKey,
      repo,
      number: 380,
      kind: 'issue',
      title: 'Sanitized lease projection',
      state: 'open',
      html_url: `https://github.com/${repo}/issues/380`,
      labels: ['stage:work', 'P1'],
      stage: 'stage:work',
      priority: 'P1',
      priority_rank: 1,
      active_leases: {
        default: {
          issue: 380,
          slot: 'default',
          unit: 'Worker-A',
          machine: 'private-host.local',
          model: 'pro',
          nonce: 'secret-nonce-abc',
          acquiredAt: new Date(nowMs - 30_000).toISOString(),
          expiresAt: new Date(nowMs + 30 * 60_000).toISOString(),
          status: 'active',
          commentId: 'comment:424242',
          githubUser: 'octocat',
        },
      },
      updated_at_ms: nowMs - 10_000,
    });

    const proj = buildSanitizedScopeProjection(db, env.cfgPath, scopeKey, nowMs, {
      centerNodeId: 'node-center',
      senderNodeId: 'node-center',
      livenessProbe: 'none',
    });
    const worker = proj.agentStates[scopeKey].find((a) => a.role === 'worker');
    assert.equal(worker.status, 'busy');
    const projectedTask = worker.activeTasks.find((t) => t.number === 380);
    assert.ok(projectedTask, 'expected #380 projected in buildSanitizedScopeProjection');
    assert.equal(projectedTask.source, 'github_lease');
    assert.equal(projectedTask.conversationId, '');
    for (const forbidden of ['machine', 'nonce', 'commentId', 'githubUser']) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(projectedTask, forbidden),
        false,
        `projection must not expose ${forbidden}`
      );
    }
  } finally {
    db.close();
    env.cleanup();
  }
});

test('pool stalled occupancy is not swallowed by another member github_lease, expires cleanly, and respects running occupancy, active conv, and claimed inbox', () => {
  const repo = 'acme/pool-stall-matrix';
  const scopeKey = `github.com|default|${repo}`;
  const nowMs = Date.parse('2026-12-30T12:00:00.000Z');
  const subs = buildPresetSubscriptions(repo, 'factory-v3', { scopeKey });
  const workerSub = subs.find((s) => s.role === 'worker');

  const occ52 = {
    scope_key: scopeKey,
    member_id: 'worker-a',
    subscription_id: workerSub.id,
    repo,
    number: 52,
    slot: 'default',
    conversation_id: 'conv-wa-52',
    unit: 'Worker-A',
    acquired_at: nowMs - 300_000,
    expires_at: nowMs + 1_200_000,
    status: 'busy',
  };
  const idleConvA = {
    id: 'conv-wa-52',
    runState: 'RUN_STATE_IDLE',
    updateTime: new Date(nowMs - 240_000).toISOString(),
  };

  const makeMatrixTasks = (lease53 = {}) => [
    {
      scope_key: scopeKey,
      repo,
      number: 52,
      kind: 'issue',
      title: 'Stalled on A',
      state: 'open',
      labels: ['stage:work', 'P1'],
      stage: 'stage:work',
      active_leases: {},
    },
    {
      scope_key: scopeKey,
      repo,
      number: 53,
      kind: 'issue',
      title: 'Candidate task 53',
      state: 'open',
      labels: ['stage:work', 'P1'],
      stage: 'stage:work',
      active_leases: lease53,
    },
  ];

  // 1. No lease & lease on A -> stalled
  for (const lease53 of [
    {},
    {
      default: {
        issue: 53,
        slot: 'default',
        unit: 'Worker-A',
        status: 'active',
        expiresAt: new Date(nowMs + 30 * 60_000).toISOString(),
      },
    },
  ]) {
    const res = buildAgentStatesForRepo({
      scopeKey,
      repo,
      subscriptions: subs,
      tasks: makeMatrixTasks(lease53),
      occupancies: [occ52],
      livenessProbe: 'api',
      localConversations: [idleConvA],
      nowMs,
    });
    const w = res.agents.find((a) => a.role === 'worker');
    assert.equal(w.status, 'stalled');
    assert.equal(w.isStalled, true);
    assert.equal(res.syncSummary.activeAgentCount, 0);
  }

  // 2. Lease on B only -> pool stays stalled, Worker-B stays busy with #53 github_lease
  const resLeaseOnB = buildAgentStatesForRepo({
    scopeKey,
    repo,
    subscriptions: subs,
    tasks: makeMatrixTasks({
      default: {
        issue: 53,
        slot: 'default',
        unit: 'Worker-B',
        status: 'active',
        expiresAt: new Date(nowMs + 30 * 60_000).toISOString(),
      },
    }),
    occupancies: [occ52],
    livenessProbe: 'api',
    localConversations: [idleConvA],
    nowMs,
  });
  const wLeaseB = resLeaseOnB.agents.find((a) => a.role === 'worker');
  const mA = wLeaseB.memberStates.find((m) => m.unit === 'Worker-A');
  const mB = wLeaseB.memberStates.find((m) => m.unit === 'Worker-B');
  assert.equal(wLeaseB.status, 'stalled');
  assert.equal(wLeaseB.isStalled, true);
  assert.equal(wLeaseB.busyCount, 1);
  assert.equal(wLeaseB.stalledCount, 1);
  assert.equal(resLeaseOnB.syncSummary.activeAgentCount, 0);
  assert.equal(mA.status, 'stalled');
  assert.equal(mB.status, 'busy');
  assert.equal(mB.activeTasks.some((t) => t.number === 53 && t.source === 'github_lease'), true);

  // 3. Lease on B exactly expired (=== nowMs) -> pool stalled, Worker-B idle, #53 back to pending
  const resExpiredB = buildAgentStatesForRepo({
    scopeKey,
    repo,
    subscriptions: subs,
    tasks: makeMatrixTasks({
      default: {
        issue: 53,
        slot: 'default',
        unit: 'Worker-B',
        status: 'active',
        expiresAt: new Date(nowMs).toISOString(),
      },
    }),
    occupancies: [occ52],
    livenessProbe: 'api',
    localConversations: [idleConvA],
    nowMs,
  });
  const wExpiredB = resExpiredB.agents.find((a) => a.role === 'worker');
  assert.equal(wExpiredB.status, 'stalled');
  assert.equal(wExpiredB.busyCount, 0);
  assert.equal(wExpiredB.memberStates.find((m) => m.unit === 'Worker-B').status, 'idle');
  assert.equal(wExpiredB.pendingTasks.some((t) => t.number === 53), true);

  // 4a. B has real running occupancy -> pool busy
  const resRunningOccB = buildAgentStatesForRepo({
    scopeKey,
    repo,
    subscriptions: subs,
    tasks: makeMatrixTasks(),
    occupancies: [
      occ52,
      {
        scope_key: scopeKey,
        member_id: 'worker-b',
        subscription_id: workerSub.id,
        repo,
        number: 53,
        slot: 'default',
        conversation_id: 'conv-wb-53',
        unit: 'Worker-B',
        acquired_at: nowMs - 30_000,
        expires_at: nowMs + 1_200_000,
        status: 'busy',
      },
    ],
    livenessProbe: 'api',
    localConversations: [
      idleConvA,
      { id: 'conv-wb-53', runState: 'RUN_STATE_RUNNING', updateTime: new Date(nowMs - 2_000).toISOString() },
    ],
    nowMs,
  });
  const wRunningOccB = resRunningOccB.agents.find((a) => a.role === 'worker');
  assert.equal(wRunningOccB.status, 'busy');
  assert.equal(wRunningOccB.isStalled, false);
  assert.equal(resRunningOccB.syncSummary.activeAgentCount, 1);

  // 4b. B has active conversation without occupancy -> pool busy
  const boundWorkerSub = {
    ...workerSub,
    poolMembers: workerSub.poolMembers.map((m) =>
      m.unit === 'Worker-B' ? { ...m, windowMode: 'bound', conversationId: 'conv-wb-bound', windowBound: true } : m
    ),
  };
  const resActiveConvB = buildAgentStatesForRepo({
    scopeKey,
    repo,
    subscriptions: [boundWorkerSub],
    tasks: makeMatrixTasks(),
    occupancies: [occ52],
    livenessProbe: 'api',
    localConversations: [
      idleConvA,
      { id: 'conv-wb-bound', runState: 'RUN_STATE_RUNNING', updateTime: new Date(nowMs - 1_000).toISOString() },
    ],
    nowMs,
  });
  assert.equal(resActiveConvB.agents[0].status, 'busy');
  assert.equal(resActiveConvB.syncSummary.activeAgentCount, 1);

  // 4c. Disabled member B active conversation must NOT override stalled A
  const disabledBSub = {
    ...workerSub,
    poolMembers: workerSub.poolMembers.map((m) =>
      m.unit === 'Worker-B'
        ? { ...m, enabled: false, windowMode: 'bound', conversationId: 'conv-wb-bound', windowBound: true }
        : m
    ),
  };
  const resDisabledBConv = buildAgentStatesForRepo({
    scopeKey,
    repo,
    subscriptions: [disabledBSub],
    tasks: makeMatrixTasks(),
    occupancies: [occ52],
    livenessProbe: 'api',
    localConversations: [
      idleConvA,
      { id: 'conv-wb-bound', runState: 'RUN_STATE_RUNNING', updateTime: new Date(nowMs - 1_000).toISOString() },
    ],
    nowMs,
  });
  assert.equal(resDisabledBConv.agents[0].status, 'stalled');

  // 5. Pool has claimed inbox item while A is stalled and B has no lease -> pool busy
  const resClaimedInbox = buildAgentStatesForRepo({
    scopeKey,
    repo,
    subscriptions: subs,
    tasks: makeMatrixTasks(),
    occupancies: [occ52],
    channelInboxItems: [
      {
        id: 1,
        subscription_id: workerSub.id,
        status: 'claimed',
      },
    ],
    livenessProbe: 'api',
    localConversations: [idleConvA],
    nowMs,
  });
  const wClaimed = resClaimedInbox.agents.find((a) => a.role === 'worker');
  assert.equal(wClaimed.status, 'busy');
  assert.equal(wClaimed.claimedInboxCount, 1);
  assert.equal(wClaimed.isStalled, false);
  assert.equal(resClaimedInbox.syncSummary.activeAgentCount, 1);
});

test('buildAgentStatesForRepo safely ignores malformed JSON object lease fields in DispatchDb without breaking valid tasks', () => {
  const repo = 'acme/malformed-lease-db';
  const scopeKey = `github.com|default|${repo}`;
  const nowMs = Date.parse('2026-12-30T12:00:00.000Z');
  const futureIso = new Date(nowMs + 30 * 60_000).toISOString();
  const subs = buildPresetSubscriptions(repo, 'factory-v3', { scopeKey });
  const db = new DispatchDb(':memory:');

  try {
    // Valid lease on #100 must continue projecting despite malformed sibling records
    db.upsertRepoItem(
      {
        scopeKey,
        repo,
        number: 100,
        kind: 'issue',
        title: 'Valid lease task',
        state: 'open',
        labels: ['stage:work', 'P1'],
        stage: 'stage:work',
        active_leases: {
          default: {
            issue: 100,
            slot: 'default',
            unit: 'Worker-B',
            status: 'active',
            acquiredAt: new Date(nowMs - 10_000).toISOString(),
            expiresAt: futureIso,
          },
        },
        updated_at_ms: nowMs - 10_000,
      },
      nowMs
    );

    const cases = [
      {
        number: 101,
        lease: { issue: 101, slot: 'default', unit: { toString: 'test' }, status: 'active', expiresAt: futureIso },
        expectUnitSkipped: true,
      },
      {
        number: 102,
        lease: { issue: 102, slot: { toString: 'test' }, unit: 'Worker-A', status: 'active', expiresAt: futureIso },
        expectedSlot: 'candidate-b',
        slotKey: 'candidate-b',
      },
      {
        number: 103,
        lease: {
          issue: 103,
          slot: 'default',
          unit: 'Worker-A',
          status: 'active',
          acquiredAt: { toString: 'test' },
          expiresAt: futureIso,
        },
        expectedAcquiredAt: 0,
      },
    ];

    for (const c of cases) {
      db.upsertRepoItem(
        {
          scopeKey,
          repo,
          number: c.number,
          kind: 'issue',
          title: `Malformed #${c.number}`,
          state: 'open',
          labels: ['stage:work', 'P1'],
          stage: 'stage:work',
          active_leases: {
            [c.slotKey || 'default']: c.lease,
          },
          updated_at_ms: nowMs - 5_000,
        },
        nowMs
      );

      const res = buildAgentStatesForRepo({ db, scopeKey, repo, subscriptions: subs, nowMs });
      const worker = res.agents.find((a) => a.role === 'worker');
      assert.equal(worker.status, 'busy');
      assert.equal(worker.activeTasks.some((t) => t.number === 100 && t.source === 'github_lease'), true);

      const found = worker.activeTasks.find((t) => t.number === c.number);
      if (c.expectUnitSkipped) {
        assert.equal(found, undefined);
      } else {
        assert.ok(found, `expected #${c.number} to project safely`);
        if (c.expectedSlot) assert.equal(found.slot, c.expectedSlot);
        if (c.expectedAcquiredAt !== undefined) assert.equal(found.acquiredAt, c.expectedAcquiredAt);
      }
    }

    assert.equal(db.conn.prepare('SELECT COUNT(*) AS n FROM worker_occupancy').get().n, 0);
  } finally {
    db.close();
  }
});
