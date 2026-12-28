import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  bindConversation,
  createDefaultConfig,
  normalizePoolMember,
  normalizeSubscriptionConfig,
  saveConfig,
} from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { executeDispatchTarget } from '../src/shared/dispatcher.mjs';
import { parseFactoryConfigToSubscriptions } from '../src/shared/factory-protocol.mjs';
import {
  HostAdapterRegistry,
  antigravityAdapter,
  codexAdapter,
  deepseekHarnessAdapter,
} from '../src/shared/hosts/index.mjs';
import { opUpsertRole } from '../src/shared/operations/factory.mjs';
import { performManualTrigger } from '../src/shared/operations/tasks.mjs';
import { selectDispatchTargets } from '../src/shared/pool-scheduler.mjs';
import { registerRoleActions } from '../src/server/actions/role.mjs';
import { createStateRuntime } from '../src/server/state.mjs';

const WORKTREE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const urlFor = (rel) => pathToFileURL(path.join(WORKTREE_ROOT, rel)).href;

const TARGET_BINDING_URL = urlFor('src/shared/cluster/target-binding.mjs');
const DISPATCH_ROUTING_URL = urlFor('src/shared/dispatch-routing.mjs');

const SCOPE_A = 'github.com|default|acme/app';
const NODE_A = 'node:0123456789abcdef';
const NODE_B = 'node:fedcba9876543210';
const CONV_SHARED = '11111111-2222-4333-8444-555555555555';
const MIDDLE_DOT = '\u00b7';

function makeTmpDir(t, prefix = 'gtd-route-231-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeTempDb(t) {
  const dir = makeTmpDir(t, 'gtd-route-db-');
  const dbPath = path.join(dir, 'dispatch.db');
  const db = new DispatchDb(dbPath);
  t.after(() => db.close());
  return { db, dir, dbPath };
}

function makeItem(number = 42, extra = {}) {
  return {
    scope_key: SCOPE_A,
    git_host: 'github.com',
    account_id: 'default',
    repo: 'acme/app',
    number,
    kind: 'issue',
    title: `Slice task #${number}`,
    body: 'Acceptance test issue',
    html_url: `https://github.com/acme/app/issues/${number}`,
    state: 'open',
    labels: ['stage:work'],
    ...extra,
  };
}

function makeSub(overrides = {}) {
  return {
    id: 'sub:acme__app:worker',
    scopeKey: SCOPE_A,
    gitHost: 'github.com',
    accountId: 'default',
    repo: 'acme/app',
    name: 'Worker',
    unit: 'Worker-A',
    role: 'worker',
    enabled: true,
    routeMode: 'per-role',
    conversationId: CONV_SHARED,
    maxConcurrent: 1,
    model: 'inherit',
    fallbackModels: [],
    cooldownSec: 0,
    rules: { itemKinds: ['issue'], allLabels: ['stage:work'], respectLeases: true },
    poolMembers: [],
    ...overrides,
  };
}

function buildTestRegistry(extraAdapters = []) {
  const registry = new HostAdapterRegistry();
  registry.register(antigravityAdapter);
  registry.register(codexAdapter);
  registry.register(deepseekHarnessAdapter);
  for (const adapter of extraAdapters) registry.register(adapter);
  return registry;
}

function lineCount(relPath) {
  const raw = fs.readFileSync(path.join(WORKTREE_ROOT, relPath), 'utf8');
  return raw ? raw.replace(/\r?\n$/, '').split(/\r?\n/).length : 0;
}

async function withIsolatedPluginData(t, fn) {
  const dataDir = makeTmpDir(t, 'gtd-route-data-');
  const prevData = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  const prevCfg = process.env.GITHUB_TASK_DISPATCH_CONFIG;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dataDir;
  process.env.GITHUB_TASK_DISPATCH_CONFIG = path.join(dataDir, 'config.json');
  t.after(() => {
    if (prevData === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevData;
    if (prevCfg === undefined) delete process.env.GITHUB_TASK_DISPATCH_CONFIG;
    else process.env.GITHUB_TASK_DISPATCH_CONFIG = prevCfg;
  });
  return fn(dataDir, process.env.GITHUB_TASK_DISPATCH_CONFIG);
}

test('target-binding.mjs validates dynamic hostId/nodeId with HOST_ID_RE and rejects malformed values', async () => {
  const mod = await import(TARGET_BINDING_URL);
  assert.equal(typeof mod.normalizeTargetBinding, 'function');

  assert.deepEqual(mod.normalizeTargetBinding({}), { nodeId: '', hostId: '' });
  assert.deepEqual(
    mod.normalizeTargetBinding({ nodeId: NODE_A, hostId: 'future-ide-99' }),
    { nodeId: NODE_A, hostId: 'future-ide-99' }
  );
  assert.deepEqual(
    mod.normalizeTargetBinding({ nodeId: '', hostId: 'acme.runner_v2' }),
    { nodeId: '', hostId: 'acme.runner_v2' }
  );

  for (const badHostId of ['../evil', 'Bad Host!', '-leading', 'a'.repeat(33), 'host/sub']) {
    assert.throws(
      () => mod.normalizeTargetBinding({ nodeId: NODE_A, hostId: badHostId }),
      /hostId|HOST_ID/i,
      `Expected invalid hostId "${badHostId}" to be rejected`
    );
  }
  for (const badNodeId of ['not-a-node', 'node:1234', 'node:zzzzzzzzzzzzzzzz', 'node:0123456789abcdef00']) {
    assert.throws(
      () => mod.normalizeTargetBinding({ nodeId: badNodeId, hostId: 'codex' }),
      /nodeId/i,
      `Expected invalid nodeId "${badNodeId}" to be rejected`
    );
  }
});

test('config.mjs preserves dynamic nodeId/hostId and bindConversation isolates displacement by target scope', () => {
  const memDefault = normalizePoolMember({ unit: 'Worker-1' }, 0);
  assert.equal(memDefault.nodeId, '');
  assert.equal(memDefault.hostId, '');

  const memCustom = normalizePoolMember({
    unit: 'Worker-2',
    nodeId: NODE_A,
    hostId: 'future-ide-99',
  }, 1);
  assert.equal(memCustom.nodeId, NODE_A);
  assert.equal(memCustom.hostId, 'future-ide-99');

  const subDefault = normalizeSubscriptionConfig(makeSub());
  assert.equal(subDefault.nodeId, '');
  assert.equal(subDefault.hostId, '');

  const subCustom = normalizeSubscriptionConfig(makeSub({
    nodeId: NODE_B,
    hostId: 'codex',
  }));
  assert.equal(subCustom.nodeId, NODE_B);
  assert.equal(subCustom.hostId, 'codex');

  assert.throws(
    () => normalizeSubscriptionConfig(makeSub({ hostId: '../invalid!' })),
    /hostId|HOST_ID/i
  );
  assert.throws(
    () => normalizePoolMember({ unit: 'Worker-X', nodeId: 'node:bad' }, 0),
    /nodeId/i
  );

  // Same conversationId across different (nodeId, hostId) must NOT displace each other,
  // and binding onto an active per-role (sub:b) in the same scope rejects with ROLE_ALREADY_BOUND while pool->pool displaces.
  const cfg = createDefaultConfig();
  cfg.repos = [{ scopeKey: SCOPE_A, repo: 'acme/app' }];
  cfg.subscriptions = [
    makeSub({
      id: 'sub:pool-a',
      unit: 'PoolA',
      routeMode: 'pool',
      nodeId: NODE_A,
      hostId: 'antigravity',
      conversationId: '',
      poolMembers: [
        { memberId: 'a1', unit: 'Worker-A', windowMode: 'bound', nodeId: NODE_A, hostId: 'antigravity', conversationId: CONV_SHARED },
      ],
    }),
    makeSub({ id: 'sub:b', unit: 'Worker-B', nodeId: NODE_B, hostId: 'codex', conversationId: CONV_SHARED }),
    makeSub({
      id: 'sub:pool',
      unit: 'WorkerPool',
      routeMode: 'pool',
      nodeId: NODE_A,
      hostId: 'codex',
      conversationId: '',
      poolMembers: [
        { memberId: 'm1', unit: 'Coder-1', windowMode: 'bound', nodeId: NODE_A, hostId: 'antigravity', conversationId: '' },
        { memberId: 'm2', unit: 'Coder-2', windowMode: 'bound', nodeId: NODE_A, hostId: 'deepseek-harness', conversationId: CONV_SHARED },
      ],
    }),
  ];

  // Re-binding m1 on (NODE_B, codex) refuses to displace per-role sub:b with 409 ROLE_ALREADY_BOUND.
  assert.throws(
    () =>
      bindConversation(cfg, {
        subscriptionId: 'sub:pool',
        memberId: 'm1',
        conversationId: CONV_SHARED,
        nodeId: NODE_B,
        hostId: 'codex',
      }),
    (err) => err?.code === 'ROLE_ALREADY_BOUND' && err?.subscriptionId === 'sub:b'
  );

  // Binding m1 on (NODE_A, antigravity) displaces ONLY pool member a1 on the same (NODE_A, antigravity) scope.
  const sameScopeRes = bindConversation(cfg, {
    subscriptionId: 'sub:pool',
    memberId: 'm1',
    conversationId: CONV_SHARED,
    nodeId: NODE_A,
    hostId: 'antigravity',
  });
  assert.equal(sameScopeRes.displaced.length, 1);
  assert.equal(sameScopeRes.displaced[0].subscriptionId, 'sub:pool-a');
  assert.equal(sameScopeRes.displaced[0].memberId, 'a1');
  assert.equal(
    sameScopeRes.config.subscriptions.find((s) => s.id === 'sub:pool-a').poolMembers.find((m) => m.memberId === 'a1').conversationId,
    ''
  );
  assert.equal(sameScopeRes.config.subscriptions.find((s) => s.id === 'sub:b').conversationId, CONV_SHARED);
  assert.equal(
    sameScopeRes.config.subscriptions.find((s) => s.id === 'sub:pool').poolMembers.find((m) => m.memberId === 'm2').conversationId,
    CONV_SHARED
  );

  // Pool member inheriting parent (NODE_A, 'codex') with explicit nodeId: '' must displace peer on (NODE_A, 'codex').
  const inheritCfg = createDefaultConfig();
  inheritCfg.repos = [{ scopeKey: SCOPE_A, repo: 'acme/app' }];
  inheritCfg.subscriptions = [
    makeSub({
      id: 'sub:p',
      unit: 'Pool',
      routeMode: 'pool',
      nodeId: NODE_A,
      hostId: 'codex',
      conversationId: '',
      poolMembers: [
        { memberId: 'm1', unit: 'Coder-1', windowMode: 'bound', nodeId: '', hostId: '', conversationId: '' },
        { memberId: 'm2', unit: 'Coder-2', windowMode: 'bound', nodeId: NODE_A, hostId: 'codex', conversationId: CONV_SHARED },
      ],
    }),
  ];
  const inheritRes = bindConversation(inheritCfg, {
    subscriptionId: 'sub:p',
    memberId: 'm1',
    conversationId: CONV_SHARED,
    nodeId: '',
  });
  assert.equal(inheritRes.displaced.length, 1);
  assert.equal(inheritRes.displaced[0].memberId, 'm2');
  assert.equal(inheritRes.config.subscriptions[0].poolMembers.find((m) => m.memberId === 'm2').conversationId, '');
});

test('factory-protocol and opUpsertRole preserve configured nodeId/hostId without wiping', (t) => {
  const existing = [
    makeSub({ id: 'sub:acme__app:control', role: 'control', unit: 'Control', nodeId: NODE_A, hostId: 'antigravity' }),
    makeSub({ id: 'sub:acme__app:planner', role: 'planner', unit: 'Planner', routeMode: 'ephemeral', nodeId: NODE_A, hostId: 'codex' }),
    makeSub({ id: 'sub:acme__app:sensor', role: 'sensor', unit: 'Sensor', routeMode: 'ephemeral', nodeId: NODE_B, hostId: 'future-ide-99' }),
    makeSub({
      id: 'sub:acme__app:worker-pool',
      role: 'worker',
      unit: 'Worker',
      routeMode: 'pool',
      nodeId: NODE_A,
      hostId: 'codex',
      poolMembers: [
        { memberId: 'worker-a', unit: 'Worker-A', windowMode: 'bound', conversationId: CONV_SHARED, nodeId: NODE_B, hostId: 'deepseek-harness' },
      ],
    }),
    makeSub({ id: 'sub:acme__app:judge', role: 'judge', unit: 'Judge', routeMode: 'ephemeral', nodeId: NODE_B, hostId: 'codex' }),
    makeSub({
      id: 'sub:acme__app:custom-docs',
      role: 'custom',
      unit: 'DocsBot',
      routeMode: 'pool',
      nodeId: NODE_A,
      hostId: 'future-ide-99',
      poolMembers: [
        { memberId: 'docs-1', unit: 'Docs-1', windowMode: 'bound', conversationId: '', nodeId: NODE_B, hostId: 'codex' },
      ],
    }),
  ];

  const synced = parseFactoryConfigToSubscriptions(
    {
      repo: 'acme/app',
      units: {
        control: { id: 'Control' },
        planner: { id: 'Planner' },
        sensor: { id: 'Sensor' },
        workers: [{ id: 'Worker-A', modelFamily: 'gemini', capabilities: ['fullstack'] }],
        judges: [{ id: 'Judge', modelFamily: 'codex' }],
        customRoles: [
          {
            id: 'docs',
            unit: 'DocsBot',
            poolMembers: [{ memberId: 'docs-1', unit: 'Docs-1' }],
          },
        ],
      },
    },
    { repo: 'acme/app', scopeKey: SCOPE_A, existingSubscriptions: existing }
  );

  const byId = new Map(synced.subscriptions.map((s) => [s.id, s]));
  assert.equal(byId.get('sub:acme__app:control').nodeId, NODE_A);
  assert.equal(byId.get('sub:acme__app:control').hostId, 'antigravity');
  assert.equal(byId.get('sub:acme__app:planner').hostId, 'codex');
  assert.equal(byId.get('sub:acme__app:sensor').nodeId, NODE_B);
  assert.equal(byId.get('sub:acme__app:sensor').hostId, 'future-ide-99');
  assert.equal(byId.get('sub:acme__app:worker-pool').hostId, 'codex');
  assert.equal(byId.get('sub:acme__app:worker-pool').poolMembers[0].nodeId, NODE_B);
  assert.equal(byId.get('sub:acme__app:worker-pool').poolMembers[0].hostId, 'deepseek-harness');
  assert.equal(byId.get('sub:acme__app:judge').nodeId, NODE_B);
  assert.equal(byId.get('sub:acme__app:custom-docs').hostId, 'future-ide-99');
  assert.equal(byId.get('sub:acme__app:custom-docs').poolMembers[0].nodeId, NODE_B);

  const cfgDir = makeTmpDir(t, 'gtd-upsert-role-');
  const cfgPath = path.join(cfgDir, 'config.json');
  const initialCfg = saveConfig(createDefaultConfig(), cfgPath);
  const res = opUpsertRole(
    initialCfg,
    {
      id: 'sub:acme__app:worker-pool',
      repo: 'acme/app',
      unit: 'Worker',
      role: 'worker',
      routeMode: 'pool',
      nodeId: NODE_A,
      hostId: 'codex',
      poolMembers: [
        { memberId: 'worker-a', unit: 'Worker-A', windowMode: 'ephemeral', nodeId: NODE_B, hostId: 'future-ide-99' },
      ],
    },
    { configPath: cfgPath }
  );
  assert.equal(res.subscription.nodeId, NODE_A);
  assert.equal(res.subscription.hostId, 'codex');
  assert.equal(res.subscription.poolMembers[0].nodeId, NODE_B);
  assert.equal(res.subscription.poolMembers[0].hostId, 'future-ide-99');
});

test('pool-scheduler.mjs passes through nodeId/hostId across all 5 route branches with member precedence', (t) => {
  const { db } = makeTempDb(t);
  const item = makeItem(10);

  for (const routeMode of ['notify-only', 'active-pane', 'ephemeral', 'per-role']) {
    const sub = makeSub({
      id: `sub:${routeMode}`,
      routeMode,
      nodeId: NODE_A,
      hostId: 'future-ide-99',
      conversationId: routeMode === 'per-role' ? CONV_SHARED : '',
    });
    const { targets } = selectDispatchTargets(db, sub, item, {}, { nowMs: 1000 });
    assert.equal(targets.length, 1);
    assert.equal(targets[0].status, 'ready');
    assert.equal(targets[0].nodeId, NODE_A, `${routeMode} must preserve nodeId`);
    assert.equal(targets[0].hostId, 'future-ide-99', `${routeMode} must preserve hostId`);
  }

  // Pool member overrides subscription target; empty member target falls back to subscription target.
  const poolSub = makeSub({
    id: 'sub:pool-override',
    routeMode: 'pool',
    nodeId: NODE_A,
    hostId: 'codex',
    poolMembers: [
      {
        memberId: 'm-override',
        unit: 'Worker-Override',
        windowMode: 'bound',
        conversationId: CONV_SHARED,
        nodeId: NODE_B,
        hostId: 'future-ide-99',
        maxConcurrent: 1,
      },
    ],
  });
  const overrideRes = selectDispatchTargets(db, poolSub, item, {}, { nowMs: 1000 });
  assert.equal(overrideRes.targets[0].nodeId, NODE_B);
  assert.equal(overrideRes.targets[0].hostId, 'future-ide-99');

  const poolFallbackSub = makeSub({
    id: 'sub:pool-fallback',
    routeMode: 'pool',
    nodeId: NODE_A,
    hostId: 'codex',
    poolMembers: [
      {
        memberId: 'm-fallback',
        unit: 'Worker-Fallback',
        windowMode: 'ephemeral',
        conversationId: '',
        nodeId: '',
        hostId: '',
        maxConcurrent: 1,
      },
    ],
  });
  const fallbackRes = selectDispatchTargets(db, poolFallbackSub, item, {}, { nowMs: 1000 });
  assert.equal(fallbackRes.targets[0].routeMode, 'ephemeral');
  assert.equal(fallbackRes.targets[0].nodeId, NODE_A);
  assert.equal(fallbackRes.targets[0].hostId, 'codex');
});

test('dispatch-routing.mjs enforces Option A direct-local rules and blocks cross-host env smuggling', async () => {
  const { resolveDispatchRouteTarget } = await import(DISPATCH_ROUTING_URL);
  const hostRegistry = buildTestRegistry();
  const baseSub = makeSub({ routeMode: 'per-role', nodeId: '', hostId: '' });
  const baseTarget = { status: 'ready', routeMode: 'per-role', slot: 'default', unit: 'Worker-A', nodeId: '', hostId: '' };

  // 1. Legacy single-machine mode (no controlNodeId, no explicit target) keeps direct local.
  const legacy = resolveDispatchRouteTarget({
    cfg: createDefaultConfig(),
    subscription: baseSub,
    target: baseTarget,
    controlNodeId: '',
    env: { GTD_HOST_ID: 'antigravity' },
    hostRegistry,
  });
  assert.equal(legacy.effectiveRouteMode !== 'pending_pane', true);
  assert.equal(legacy.directLocal ?? legacy.mode === 'direct', true);

  // 2. Multi-host mode allows direct local ONLY when same node, cli-session, local adapter matches, and env active.
  const agyActiveEnv = {
    GTD_HOST_ID: 'antigravity',
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:43210',
    ANTIGRAVITY_CSRF_TOKEN: 'local-csrf-placeholder',
  };
  const sameNodeDirect = resolveDispatchRouteTarget({
    cfg: createDefaultConfig(),
    subscription: baseSub,
    target: { ...baseTarget, nodeId: NODE_A, hostId: 'antigravity' },
    controlNodeId: NODE_A,
    env: agyActiveEnv,
    hostRegistry,
  });
  assert.equal(sameNodeDirect.directLocal ?? sameNodeDirect.mode === 'direct', true);
  assert.equal(sameNodeDirect.targetNodeId, NODE_A);
  assert.equal(sameNodeDirect.targetHostId, 'antigravity');

  // 3. Anti-smuggling: Antigravity process env MUST NOT direct-dispatch to Codex target.
  const agyToCodex = resolveDispatchRouteTarget({
    cfg: createDefaultConfig(),
    subscription: baseSub,
    target: { ...baseTarget, nodeId: NODE_A, hostId: 'codex' },
    controlNodeId: NODE_A,
    env: agyActiveEnv,
    hostRegistry,
  });
  assert.equal(agyToCodex.effectiveRouteMode, 'pending_pane');
  assert.equal(agyToCodex.targetNodeId, NODE_A);
  assert.equal(agyToCodex.targetHostId, 'codex');

  // 4. Codex without CODEX_THREAD_ID in multi-host mode MUST sink to pending_pane (guard codex-adapter:90-97).
  const codexNoThread = resolveDispatchRouteTarget({
    cfg: createDefaultConfig(),
    subscription: baseSub,
    target: { ...baseTarget, nodeId: NODE_A, hostId: 'codex' },
    controlNodeId: NODE_A,
    env: { GTD_HOST_ID: 'codex' },
    hostRegistry,
  });
  assert.equal(codexNoThread.effectiveRouteMode, 'pending_pane');

  // 5. Antigravity without LS/CSRF session secrets in multi-host mode MUST sink to pending_pane.
  const agyNoSecrets = resolveDispatchRouteTarget({
    cfg: createDefaultConfig(),
    subscription: baseSub,
    target: { ...baseTarget, nodeId: NODE_A, hostId: 'antigravity' },
    controlNodeId: NODE_A,
    env: { GTD_HOST_ID: 'antigravity' },
    hostRegistry,
  });
  assert.equal(agyNoSecrets.effectiveRouteMode, 'pending_pane');

  // 6. Same-machine pull-only, remote node, and unknown dynamic hostId all sink to pending_pane.
  for (const target of [
    { ...baseTarget, nodeId: NODE_A, hostId: 'deepseek-harness' },
    { ...baseTarget, nodeId: NODE_B, hostId: 'antigravity' },
    { ...baseTarget, nodeId: NODE_A, hostId: 'future-ide-99' },
  ]) {
    const res = resolveDispatchRouteTarget({
      cfg: createDefaultConfig(),
      subscription: baseSub,
      target,
      controlNodeId: NODE_A,
      env: agyActiveEnv,
      hostRegistry,
    });
    assert.equal(res.effectiveRouteMode, 'pending_pane');
    assert.equal(res.targetNodeId, target.nodeId);
    assert.equal(res.targetHostId, target.hostId);
  }
});

test('dispatcher.mjs handles dryRun echo, remote pending_pane pre-occupancy, active-pane scoping, and reopen clearing', async (t) => {
  const { db } = makeTempDb(t);
  const cfg = createDefaultConfig();
  cfg.dispatchEnabled = true;
  cfg.notifyDesktop = true;
  cfg.repos = [{ scopeKey: SCOPE_A, repo: 'acme/app' }];

  const remoteSub = makeSub({
    id: 'sub:remote-codex',
    routeMode: 'per-role',
    nodeId: NODE_B,
    hostId: 'codex',
    conversationId: CONV_SHARED,
    maxConcurrent: 1,
  });
  const remoteTarget = {
    status: 'ready',
    slot: 'default',
    routeMode: 'per-role',
    unit: 'Worker-A',
    memberId: remoteSub.id,
    conversationId: CONV_SHARED,
    nodeId: NODE_B,
    hostId: 'codex',
    model: 'inherit',
    fallbackModels: [],
    isEphemeral: false,
  };
  const item1 = makeItem(101);
  const item2 = makeItem(102);

  // 1. dryRun echoes targetNodeId, targetHostId, effectiveRouteMode, degradedReason.
  const dryRes = await executeDispatchTarget(db, cfg, {
    subscription: remoteSub,
    target: remoteTarget,
    item: item1,
    eventKey: 'rule:remote:101:dry',
    dryRun: true,
    nowMs: 10_000,
  });
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.targetNodeId, NODE_B);
  assert.equal(dryRes.targetHostId, 'codex');
  assert.equal(dryRes.effectiveRouteMode, 'pending_pane');
  assert.ok(dryRes.degradedReason);

  // 2. Remote non-direct cli-session pending_pane pre-occupies worker_occupancy to block maxConcurrent=1 double dispatch.
  let execCalls = 0;
  const execFn = async () => { execCalls += 1; return { stdout: '{}', stderr: '' }; };
  const sent1 = await executeDispatchTarget(db, cfg, {
    subscription: remoteSub,
    target: remoteTarget,
    item: item1,
    eventKey: 'rule:remote:101:e1',
    execFn,
    notifyFn: async () => true,
    nowMs: 10_000,
  });
  assert.equal(execCalls, 0);
  assert.equal(sent1.status, 'pending_pane');
  assert.equal(sent1.targetNodeId, NODE_B);
  assert.equal(sent1.targetHostId, 'codex');

  const log1 = db.getDispatchByEventKey('rule:remote:101:e1');
  assert.equal(log1.target_node_id, NODE_B);
  assert.equal(log1.target_host_id, 'codex');

  const occs = db.listActiveOccupancy({ subscriptionId: remoteSub.id, scopeKey: SCOPE_A, nowMs: 10_000 });
  assert.equal(occs.length, 1);
  assert.equal(occs[0].target_node_id, NODE_B);
  assert.equal(occs[0].target_host_id, 'codex');

  const secondTargets = selectDispatchTargets(db, remoteSub, item2, {}, { nowMs: 10_500 });
  assert.equal(secondTargets.targets[0].status, 'queued_busy');

  // Reclaim after maxRetries=3 releases pre-occupied slot.
  for (let i = 0; i < 3; i += 1) {
    const claimed = db.claimPendingPaneDispatch({
      scopeKey: SCOPE_A,
      conversationId: CONV_SHARED,
      targetNodeId: NODE_B,
      targetHostId: 'codex',
      nowMs: 20_000 + i * 70_000,
    });
    assert.ok(claimed, `Expected claim attempt ${i + 1} to succeed`);
    db.reclaimStalePaneDispatchClaims(20_000 + i * 70_000 + 61_000, { scopeKey: SCOPE_A, maxRetries: 3 });
  }
  assert.equal(db.getDispatchByEventKey('rule:remote:101:e1').status, 'failed');
  assert.equal(db.listActiveOccupancy({ subscriptionId: remoteSub.id, scopeKey: SCOPE_A, nowMs: 300_000 }).length, 0);

  // 3. Reopen path after failed dispatch overwrites target_node_id/target_host_id and clears delivery_id/claimed_*.
  db.updateDispatchStatus('rule:remote:101:e1', 'failed', {
    deliveryId: 'stale-delivery-99',
    claimedNodeId: NODE_B,
    claimedHostId: 'codex',
    targetNodeId: NODE_B,
    targetHostId: 'codex',
  }, 300_001);
  const newTarget = { ...remoteTarget, nodeId: NODE_A, hostId: 'future-ide-99' };
  const reopened = await executeDispatchTarget(db, cfg, {
    subscription: { ...remoteSub, nodeId: NODE_A, hostId: 'future-ide-99' },
    target: newTarget,
    item: item1,
    eventKey: 'rule:remote:101:e1',
    force: true,
    execFn,
    notifyFn: async () => true,
    nowMs: 300_002,
  });
  assert.equal(reopened.status, 'pending_pane');
  const logReopened = db.getDispatchByEventKey('rule:remote:101:e1');
  assert.equal(logReopened.target_node_id, NODE_A);
  assert.equal(logReopened.target_host_id, 'future-ide-99');
  assert.equal(logReopened.delivery_id, '');
  assert.equal(logReopened.claimed_node_id, '');
  assert.equal(logReopened.claimed_host_id, '');

  // 4. active-pane checks hasLiveActivePaneOwner scoped to (nodeId, hostId): another host online must NOT suppress notify.
  db.registerActivePaneOwner(SCOPE_A, 'conversation:other-pane', {
    nodeId: NODE_A,
    hostId: 'antigravity',
    conversationId: 'other-pane',
    nowMs: 400_000,
  });
  let notified = 0;
  await executeDispatchTarget(db, cfg, {
    subscription: makeSub({ id: 'sub:ap', routeMode: 'active-pane', nodeId: NODE_B, hostId: 'codex' }),
    target: { status: 'ready', slot: 'default', routeMode: 'active-pane', unit: 'Worker-A', nodeId: NODE_B, hostId: 'codex' },
    item: makeItem(103),
    eventKey: 'rule:ap:103:e1',
    notifyFn: async () => { notified += 1; return true; },
    nowMs: 400_500,
  });
  assert.equal(notified, 1);

  // 5. performManualTrigger dryRun echoes target fields through operations/tasks.mjs.
  db.upsertRepoItem(makeItem(104), 400_500);
  cfg.subscriptions = [remoteSub];
  const trig = await performManualTrigger(db, cfg, {
    scopeKey: SCOPE_A,
    repo: 'acme/app',
    number: 104,
    subscriptionId: remoteSub.id,
    dryRun: true,
    force: true,
  });
  assert.equal(trig.targetNodeId, NODE_B);
  assert.equal(trig.targetHostId, 'codex');
  assert.equal(trig.effectiveRouteMode, 'pending_pane');
});

test('role.mjs returns warnings for unknown/offline hostId and state.mjs scopes pendingPaneCount and projects runtime metadata', async (t) => {
  await withIsolatedPluginData(t, async (_dataDir, cfgPath) => {
    const { db } = makeTempDb(t);
    const cfg = createDefaultConfig();
    cfg.repos = [{ scopeKey: SCOPE_A, repo: 'acme/app' }];
    cfg.subscriptions = [
      makeSub({ id: 'sub:agy', unit: 'Worker-A', nodeId: NODE_A, hostId: 'antigravity', conversationId: CONV_SHARED }),
      makeSub({ id: 'sub:cdx', unit: 'Worker-B', nodeId: NODE_B, hostId: 'codex', conversationId: CONV_SHARED }),
    ];
    saveConfig(cfg, cfgPath);

    const stateRuntime = createStateRuntime({
      hostAdapter: antigravityAdapter,
      sidecarWatch: { health: () => ({ running: false }) },
      slackOAuthManager: { getStatus: () => ({ active: false }) },
      server: null,
    });

    // cli-session host pane owner registration must no longer be hard-blocked on pull-only.
    const registeredRepo = stateRuntime.registerPullOnlyPaneOwner(db, cfg, {
      conversationId: CONV_SHARED,
      sessionScopeKey: SCOPE_A,
      sessionRepo: 'acme/app',
    });
    assert.equal(registeredRepo, 'acme/app');
    assert.ok(db.listLiveActivePanes({ scopeKey: SCOPE_A }).length >= 1);

    // Seed pending_pane rows for two different targets; pendingPaneCount must scope accurately.
    db.claimDispatchEvent({
      eventKey: 'evt:local-agy',
      subscriptionId: 'sub:agy',
      scopeKey: SCOPE_A,
      gitHost: 'github.com',
      accountId: 'default',
      repo: 'acme/app',
      number: 1,
      unit: 'Worker-A',
      routeMode: 'active-pane',
      targetNodeId: '',
      targetHostId: 'antigravity',
    });
    db.updateDispatchStatus('evt:local-agy', 'pending_pane', { detail: 'waiting' });

    db.claimDispatchEvent({
      eventKey: 'evt:remote-cdx',
      subscriptionId: 'sub:cdx',
      scopeKey: SCOPE_A,
      gitHost: 'github.com',
      accountId: 'default',
      repo: 'acme/app',
      number: 2,
      unit: 'Worker-B',
      routeMode: 'per-role',
      targetNodeId: NODE_B,
      targetHostId: 'codex',
    });
    db.updateDispatchStatus('evt:remote-cdx', 'pending_pane', { detail: 'waiting' });

    const uiState = stateRuntime.buildUiState(db, cfg, {
      currentConversationId: CONV_SHARED,
      sessionScopeKey: SCOPE_A,
      sessionRepo: 'acme/app',
    });
    assert.equal(uiState.pendingPaneCount, 1);
    assert.ok(Array.isArray(uiState.hostRuntimes));
    assert.ok(Array.isArray(uiState.availableHostAdapters));
    assert.equal(typeof uiState.controlNodeId, 'string');
    assert.ok(Array.isArray(uiState.discoveryDiagnostics));

    // role.mjs ui_save_subscription returns warnings for unknown/offline syntactically valid hostId.
    const roleHandlers = new Map();
    registerRoleActions((name, _def, fn) => roleHandlers.set(name, fn), {
      hostAdapter: antigravityAdapter,
      stateRuntime,
    });
    const saveRes = await roleHandlers.get('ui_save_subscription')(
      {
        subscription: makeSub({
          id: 'sub:future',
          unit: 'Future',
          routeMode: 'ephemeral',
          nodeId: NODE_B,
          hostId: 'future-offline-host',
        }),
        syncMissingLabels: false,
      },
      {}
    );
    const saveBody = JSON.parse(saveRes.content[0].text);
    assert.equal(saveBody.subscription.hostId, 'future-offline-host');
    assert.ok(Array.isArray(saveBody.warnings) && saveBody.warnings.length > 0);

    // role.mjs ui_bind_conversation forwards nodeId/hostId so cross-host same conversationId is not displaced.
    const bindRes = await roleHandlers.get('ui_bind_conversation')(
      {
        subscriptionId: 'sub:cdx',
        conversationId: CONV_SHARED,
        nodeId: NODE_B,
        hostId: 'codex',
      },
      {}
    );
    const bindBody = JSON.parse(bindRes.content[0].text);
    assert.equal(bindBody.displaced.length, 0);
    assert.equal(
      bindBody.state.config.subscriptions.find((s) => s.id === 'sub:agy').conversationId,
      CONV_SHARED
    );
  });
});

test('Phase 1C-2 line budgets, dependency count, and zero U+00B7 hygiene hold', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(WORKTREE_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(
    Object.keys(pkg.dependencies || {}).sort(),
    ['@modelcontextprotocol/ext-apps', '@modelcontextprotocol/sdk', 'zod']
  );
  assert.ok(lineCount('src/shared/config.mjs') <= 1435);
  assert.ok(lineCount('src/shared/dispatcher.mjs') <= 800);
  assert.ok(lineCount('src/server/state.mjs') <= 800);
  assert.ok(lineCount('test/dispatch-target-routing.test.mjs') <= 800);
  const selfText = fs.readFileSync(new URL(import.meta.url), 'utf8');
  assert.equal(selfText.includes(MIDDLE_DOT), false);
});
