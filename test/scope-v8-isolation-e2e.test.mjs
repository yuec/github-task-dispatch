import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createDefaultConfig, loadConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import { REPO_KV_KEYS, getStagedConfigPath } from '../src/shared/db/migration-v8-context.mjs';
import { LATEST_SCHEMA_VERSION } from '../src/shared/db/migrations.mjs';
import { initBaselineSchema } from '../src/shared/db/schema.mjs';
import { evaluateAndDispatchRepo } from '../src/shared/orchestrator.mjs';
import {
  detectGithubIdentityMismatchesForRepo,
  enforceGithubIdentityAudit,
} from '../src/shared/identity-audit.mjs';
import { opRemoveRepo, opImportFactory } from '../src/shared/operations/repos.mjs';
import { opApplyPreset, opInitFactory } from '../src/shared/operations/factory.mjs';
import { opReleaseSlot } from '../src/shared/operations/tasks.mjs';
import { setConversationRepoBinding } from '../src/shared/operations/session.mjs';
import { importFactoryConfig } from '../src/shared/workspace.mjs';
import { buildDefaultFactoryConfigJson } from '../src/shared/factory-init.mjs';
import { collectRepoOpenFlowImpacts } from '../src/server/actions/business-flows-view.mjs';
import { handleGetBusinessFlows } from '../src/server/actions/business-flows.mjs';
import { registerChannelAccountActions } from '../src/server/actions/channel-accounts.mjs';
import { registerGithubAccountActions } from '../src/server/actions/github-accounts.mjs';
import { registerRepoActions } from '../src/server/actions/repo.mjs';
import { registerRoleActions } from '../src/server/actions/role.mjs';
import { registerSidecarActions } from '../src/server/actions/sidecar.mjs';
import { createStateRuntime } from '../src/server/state.mjs';
import { createUiTestHarness } from './helpers/ui-harness.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

function makeTmpDir(prefix = 'gtd-scope-v8-e2e-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTestStateRuntime() {
  return createStateRuntime({
    hostAdapter: {
      id: 'antigravity',
      capabilities: { livenessProbe: 'none', dispatchTransport: 'cli-session', uiSurface: 'webview' },
      parseConversationId: (v) => String(v || ''),
    },
    sidecarWatch: {
      health: () => ({
        running: true,
        status: 'running',
        lastTickAt: Date.now() - 1_000,
        lastError: '',
        updatedAt: Date.now(),
        stale: false,
      }),
    },
    slackOAuthManager: { getStatus: () => ({ status: 'idle' }) },
    server: null,
  });
}

function buildV7Database(dbPath) {
  const conn = new DatabaseSync(dbPath);
  initBaselineSchema(conn);
  conn.exec('PRAGMA user_version = 7');
  return conn;
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

test('AC-1 E2E: state.mjs, collectRepoOpenFlowImpacts, and App UI isolate dual-account + multi-host scopes without SCOPE_KEY_UI_UPGRADE_REQUIRED', async (t) => {
  const dir = makeTmpDir('gtd-ac1-e2e-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;

  const wsA = path.join(dir, 'ws-a');
  const wsB = path.join(dir, 'ws-b');
  const wsGhe = path.join(dir, 'ws-ghe');
  fs.mkdirSync(path.join(wsA, 'docs', 'flows'), { recursive: true });
  fs.mkdirSync(path.join(wsB, 'docs', 'flows'), { recursive: true });
  fs.mkdirSync(path.join(wsGhe, 'docs', 'flows'), { recursive: true });

  const flowDoc = {
    version: 1,
    id: 'core-flow',
    title: 'Core Checkout Flow',
    goal: 'Handle checkout cleanly',
    status: 'confirmed',
    nodes: [
      { id: 'n1', label: 'Start', type: 'step' },
      { id: 'n2', label: 'Pay', type: 'step' },
    ],
    edges: [{ id: 'e1', from: 'n1', to: 'n2', label: 'next' }],
  };
  fs.writeFileSync(path.join(wsA, 'docs', 'flows', 'core-flow.json'), JSON.stringify(flowDoc, null, 2));
  fs.writeFileSync(path.join(wsB, 'docs', 'flows', 'core-flow.json'), JSON.stringify(flowDoc, null, 2));

  const scopeA = 'github.com|acct_a|acme/app';
  const scopeB = 'github.com|acct_b|acme/app';
  const scopeGhe = 'ghe.example.com|acct_a|acme/app';

  const cfgPath = path.join(dir, 'config.json');
  const dbPath = path.join(dir, 'dispatch.db');
  const cfg = createDefaultConfig();
  cfg.dispatchEnabled = true;
  cfg.githubAccounts = [
    { id: 'acct_a', label: 'Work A', source: 'gh-cli', host: 'github.com', login: 'alice-work' },
    { id: 'acct_b', label: 'Personal B', source: 'gh-cli', host: 'github.com', login: 'alice-pers' },
  ];
  cfg.repos = [
    {
      id: `repo:${scopeA}`,
      scopeKey: scopeA,
      gitHost: 'github.com',
      accountId: 'acct_a',
      githubAccountId: 'acct_a',
      repo: 'acme/app',
      alias: 'app-a',
      localPath: wsA,
      enabled: true,
    },
    {
      id: `repo:${scopeB}`,
      scopeKey: scopeB,
      gitHost: 'github.com',
      accountId: 'acct_b',
      githubAccountId: 'acct_b',
      repo: 'acme/app',
      alias: 'app-b',
      localPath: wsB,
      enabled: true,
    },
    {
      id: `repo:${scopeGhe}`,
      scopeKey: scopeGhe,
      gitHost: 'ghe.example.com',
      accountId: 'acct_a',
      githubAccountId: 'acct_a',
      repo: 'acme/app',
      alias: 'app-ghe',
      localPath: wsGhe,
      enabled: true,
    },
  ];
  cfg.subscriptions = [
    {
      id: 'sub:a:worker',
      scopeKey: scopeA,
      gitHost: 'github.com',
      accountId: 'acct_a',
      githubAccountId: 'acct_a',
      repo: 'acme/app',
      name: 'Worker A',
      unit: 'Worker-A',
      role: 'worker',
      routeMode: 'per-role',
      conversationId: 'conv-scope-a',
      enabled: true,
      rules: { itemKinds: ['issue'], allLabels: ['stage:work'], anyLabels: [], excludeLabels: [] },
    },
    {
      id: 'sub:b:worker',
      scopeKey: scopeB,
      gitHost: 'github.com',
      accountId: 'acct_b',
      githubAccountId: 'acct_b',
      repo: 'acme/app',
      name: 'Worker B',
      unit: 'Worker-B',
      role: 'worker',
      routeMode: 'per-role',
      conversationId: 'conv-scope-b',
      enabled: true,
      rules: { itemKinds: ['issue'], allLabels: ['stage:work'], anyLabels: [], excludeLabels: [] },
    },
    {
      id: 'sub:ghe:control',
      scopeKey: scopeGhe,
      gitHost: 'ghe.example.com',
      accountId: 'acct_a',
      githubAccountId: 'acct_a',
      repo: 'acme/app',
      name: 'Control GHE',
      unit: 'Control',
      role: 'control',
      routeMode: 'per-role',
      conversationId: 'conv-scope-ghe',
      enabled: true,
    },
  ];
  saveConfig(cfg, cfgPath);

  const db = new DispatchDb(dbPath, { configPath: cfgPath });
  try {
    const now = Date.now();
    db.upsertRepoSyncState(
      { scopeKey: scopeA, gitHost: 'github.com', accountId: 'acct_a', repo: 'acme/app' },
      { etag: '"etag-a"', last_poll_at: now - 5_000, last_error: '' },
      now
    );
    db.upsertRepoSyncState(
      { scopeKey: scopeB, gitHost: 'github.com', accountId: 'acct_b', repo: 'acme/app' },
      { etag: '"etag-b"', last_poll_at: now - 95_000, last_error: 'rate-limit-b' },
      now
    );
    db.upsertRepoSyncState(
      { scopeKey: scopeGhe, gitHost: 'ghe.example.com', accountId: 'acct_a', repo: 'acme/app' },
      { etag: '"etag-ghe"', last_poll_at: now - 15_000, last_error: '' },
      now
    );

    // Seed scopeA with Flow-Impact conflict (#10 & #11 both modify n2) and scopeB with clean impact (#20 modifies n1)
    db.upsertRepoItem(
      {
        scopeKey: scopeA,
        repo: 'acme/app',
        number: 10,
        kind: 'issue',
        title: 'ScopeA Task Ten',
        state: 'open',
        stage: 'stage:work',
        labels: ['stage:work'],
        body: 'Flow-Impact: flow=core-flow node=n2 change=modify note="A1 change"',
      },
      now
    );
    db.upsertRepoItem(
      {
        scopeKey: scopeA,
        repo: 'acme/app',
        number: 11,
        kind: 'issue',
        title: 'ScopeA Task Eleven',
        state: 'open',
        stage: 'stage:work',
        labels: ['stage:work'],
        body: 'Flow-Impact: flow=core-flow node=n2 change=modify note="A2 conflict"',
      },
      now
    );
    db.upsertRepoItem(
      {
        scopeKey: scopeB,
        repo: 'acme/app',
        number: 20,
        kind: 'issue',
        title: 'ScopeB Task Twenty',
        state: 'open',
        stage: 'stage:work',
        labels: ['stage:work'],
        body: 'Flow-Impact: flow=core-flow node=n1 change=modify note="B clean"',
      },
      now
    );
    db.upsertRepoItem(
      {
        scopeKey: scopeGhe,
        repo: 'acme/app',
        number: 30,
        kind: 'issue',
        title: 'GHE Task Thirty',
        state: 'open',
        stage: 'stage:spec',
        labels: ['stage:spec'],
      },
      now
    );

    // Occupancy & dispatch_log only in scopeA (Worker-A busy on #10)
    db.acquireOccupancy({
      memberId: 'worker-a',
      subscriptionId: 'sub:a:worker',
      scopeKey: scopeA,
      repo: 'acme/app',
      number: 10,
      slot: 'default',
      unit: 'Worker-A',
      nowMs: now,
      ttlMs: 120_000,
    });

    // Distinct identityMismatches and factoryConfigDrift per scopeKey
    db.setKv(
      'github_identity_mismatches',
      {
        [scopeA]: {
          '10:factory_lease:l1:alice-work:wrong-a': {
            scopeKey: scopeA,
            repo: 'acme/app',
            number: 10,
            kind: 'issue',
            actionType: 'factory_lease',
            entityUid: 'l1',
            unit: 'Worker-A',
            role: 'worker',
            subscriptionId: 'sub:a:worker',
            accountId: 'acct_a',
            expectedLogin: 'alice-work',
            actualLogin: 'wrong-a',
            dedupKey: '10:factory_lease:l1:alice-work:wrong-a',
            blocked: true,
          },
        },
        [scopeB]: {
          '20:factory_lease:l2:alice-pers:wrong-b': {
            scopeKey: scopeB,
            repo: 'acme/app',
            number: 20,
            kind: 'issue',
            actionType: 'factory_lease',
            entityUid: 'l2',
            unit: 'Worker-B',
            role: 'worker',
            subscriptionId: 'sub:b:worker',
            accountId: 'acct_b',
            expectedLogin: 'alice-pers',
            actualLogin: 'wrong-b',
            dedupKey: '20:factory_lease:l2:alice-pers:wrong-b',
            blocked: true,
          },
        },
      },
      now
    );

    db.setKv(
      'factory_config_sync',
      {
        [scopeA]: {
          scopeKey: scopeA,
          repo: 'acme/app',
          lastImportedHash: 'old-a',
          latestHash: 'new-a',
          hasUpdate: true,
        },
        [scopeB]: {
          scopeKey: scopeB,
          repo: 'acme/app',
          lastImportedHash: 'cur-b',
          latestHash: 'cur-b',
          hasUpdate: false,
        },
      },
      now
    );

    const runtime = makeTestStateRuntime();
    const stateA = runtime.buildUiState(db, cfg, {
      currentConversationId: 'conv-scope-a',
      sessionScopeKey: scopeA,
    });

    // 1. State projection checks: zero SCOPE_KEY_UI_UPGRADE_REQUIRED, all 6 maps strictly keyed by scopeKey
    assert.deepEqual(stateA.configuredScopeKeys, [scopeA, scopeB, scopeGhe]);
    assert.equal(stateA.sessionScopeKey, scopeA);
    assert.equal(stateA.syncStates[scopeA].etag, '"etag-a"');
    assert.equal(stateA.syncStates[scopeB].etag, '"etag-b"');
    assert.equal(stateA.syncStates[scopeGhe].etag, '"etag-ghe"');
    assert.equal(stateA.syncStates['acme/app'], undefined);

    assert.equal(stateA.agentStates[scopeA][0].status, 'busy');
    assert.equal(stateA.agentStates[scopeB][0].status, 'idle');
    assert.equal(stateA.agentStates[scopeB][0].pendingTasks[0].number, 20);
    assert.equal(stateA.agentStates['acme/app'], undefined);

    assert.equal(stateA.syncSummary[scopeA].githubLastPollAt, now - 5_000);
    assert.equal(stateA.syncSummary[scopeB].githubLastPollAt, now - 95_000);
    assert.equal(stateA.syncSummary[scopeA].activeAgentCount, 1);
    assert.equal(stateA.syncSummary[scopeB].activeAgentCount, 0);
    assert.equal(stateA.syncSummary['acme/app'], undefined);

    assert.ok(stateA.identityMismatches[scopeA]['10:factory_lease:l1:alice-work:wrong-a']);
    assert.equal(stateA.identityMismatches[scopeB]['10:factory_lease:l1:alice-work:wrong-a'], undefined);
    assert.ok(stateA.identityMismatches[scopeB]['20:factory_lease:l2:alice-pers:wrong-b']);
    assert.equal(stateA.identityMismatches['acme/app'], undefined);

    assert.equal(stateA.factoryConfigDrift[scopeA].hasUpdate, true);
    assert.equal(stateA.factoryConfigDrift[scopeB].hasUpdate, false);
    assert.equal(stateA.factoryConfigDrift['acme/app'], undefined);

    // 2. collectRepoOpenFlowImpacts & handleGetBusinessFlows strictly isolate scopes
    const impactA = collectRepoOpenFlowImpacts(db, scopeA);
    const impactB = collectRepoOpenFlowImpacts(db, scopeB);
    assert.equal(impactA.report.hasConflicts, true);
    assert.equal(impactA.itemMetaByKey.has('issue#10'), true);
    assert.equal(impactA.itemMetaByKey.has('issue#20'), false);
    assert.equal(impactB.report.hasConflicts, false);
    assert.equal(impactB.itemMetaByKey.has('issue#20'), true);
    assert.equal(impactB.itemMetaByKey.has('issue#10'), false);

    const flowsA = await handleGetBusinessFlows({
      db,
      cfg,
      args: { repo: 'acme/app', scopeKey: scopeA },
      extra: {},
      stateRuntime: runtime,
    });
    const flowsB = await handleGetBusinessFlows({
      db,
      cfg,
      args: { repo: 'acme/app', scopeKey: scopeB },
      extra: {},
      stateRuntime: runtime,
    });
    assert.equal(flowsA.scopeKey, scopeA);
    assert.equal(flowsA.hasConflicts, true);
    assert.equal(flowsB.scopeKey, scopeB);
    assert.equal(flowsB.hasConflicts, false);
    await assert.rejects(
      () =>
        handleGetBusinessFlows({
          db,
          cfg,
          args: { repo: 'acme/app' },
          extra: {},
          stateRuntime: runtime,
        }),
      /Ambiguous repository/i
    );

    // 3. UI App mount: switching activeScopeKey in-place between scopeA and scopeB isolates every widget cleanly
    const stateB = runtime.buildUiState(db, cfg, {
      currentConversationId: 'conv-scope-b',
      sessionScopeKey: scopeB,
    });
    let currentMockState = stateA;
    let syncResState = null;
    const harness = createUiTestHarness(t);
    const ui = await harness.loadBundle({
      exports: [
        "export { App } from '@/App';",
        "export { BusinessFlowSheet } from '@/components/BusinessFlowSheet';",
        "export { parseScopeKeyUi, extractScopedMapValue, matchesRepoScope, resolveActiveScopeKey } from '@/lib/scope';",
        "export { buildBossTodos } from '@/lib/boss-todos';",
        "export { resolveRepoSyncSummary } from '@/lib/status';",
        "export { ToastProvider } from '@/components/ui/toaster';",
        "export { TooltipProvider } from '@/components/ui/tooltip';",
      ],
    });
    ui.__mockAppControl.toolHandler = async ({ name, arguments: toolArgs }) => {
      if (name === 'ui_get_state') {
        return { content: [{ type: 'text', text: JSON.stringify(currentMockState) }] };
      }
      if (name === 'ui_action' && toolArgs?.action === 'ui_sync_now' && syncResState) {
        return { content: [{ type: 'text', text: JSON.stringify({ state: syncResState }) }] };
      }
      return { content: [{ type: 'text', text: '{}' }] };
    };

    const mounted = await harness.mount(() =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
      )
    );
    try {
      await flushMicrotasks(12);
      mounted.settle();

      const textA = mounted.textOf();
      assert.ok(textA.includes('检测到仓库 factory/config.json 已更新'), 'scopeA drift banner must render');
      assert.ok(textA.includes('#10'), 'scopeA active task #10 must render');
      assert.ok(textA.includes('Worker A'), 'scopeA Worker A must render');
      assert.ok(textA.includes('@wrong-a'), 'scopeA identityMismatch must render');
      assert.equal(textA.includes('@wrong-b'), false, 'scopeB identityMismatch must NOT leak into scopeA UI');
      assert.equal(textA.includes('Worker B'), false, 'scopeB Worker B must NOT leak into scopeA UI');
      assert.equal(textA.includes('#20'), false, 'scopeB task #20 must NOT leak into scopeA UI');
      assert.equal(textA.includes('ScopeB Task Twenty'), false, 'scopeB task must NOT leak into scopeA UI');
      assert.ok(textA.includes('GitHub 刚刚'), 'scopeA syncSummary poll time must render');

      // In-place switch inside the SAME mounted App instance from scopeA to scopeB via ui_sync_now state projection
      syncResState = {
        ...stateB,
        initialFocus: { scopeKey: scopeB, repo: 'acme/app' },
      };
      const syncBtn = mounted
        .findAll((n) => n.tag === 'button' && mounted.textOf(n).includes('立即同步当前仓库'))[0];
      assert.ok(syncBtn, '立即同步当前仓库 button must be present for in-place switch test');
      mounted.clickElement(syncBtn);
      await new Promise((r) => setTimeout(r, 10));
      await flushMicrotasks(16);
      mounted.settle();

      const textB = mounted.textOf();
      assert.equal(
        textB.includes('检测到仓库 factory/config.json 已更新'),
        false,
        'scopeB hasUpdate=false must NOT show scopeA drift banner after in-place switch'
      );
      assert.ok(textB.includes('Worker B'), 'scopeB Worker B must render after in-place switch');
      assert.ok(textB.includes('#20') || textB.includes('ScopeB Task Twenty'), 'scopeB task #20 must render');
      assert.ok(textB.includes('@wrong-b'), 'scopeB identityMismatch must render after in-place switch');
      assert.equal(textB.includes('@wrong-a'), false, 'scopeA identityMismatch must NOT leak into scopeB UI');
      assert.equal(textB.includes('Worker A'), false, 'scopeA Worker A must NOT leak into scopeB UI');
      assert.equal(textB.includes('#10'), false, 'scopeA task #10 must NOT leak into scopeB UI');
      assert.equal(textB.includes('ScopeA Task Ten'), false, 'scopeA task must NOT leak into scopeB UI');
      assert.ok(textB.includes('GitHub 1m'), 'scopeB independent syncSummary poll time must render');
      assert.equal(textB.includes('GitHub 刚刚'), false, 'scopeB must not show scopeA poll time');
    } finally {
      mounted.unmount();
    }
  } finally {
    db.close();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-2 E2E: deleteRepoData & opDeleteRepo isolate 18 tables, 10 KV entries, conversation_repo_bindings, _ prefix exactness, and UI projection', () => {
  const dir = makeTmpDir('gtd-ac2-delete-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
  const cfgPath = path.join(dir, 'config.json');
  const dbPath = path.join(dir, 'dispatch.db');

  // Deliberately choose accountIds sharing an underscore prefix: acct_a vs acct_a_2
  const scopeA = 'github.com|acct_a|acme/app';
  const scopeA2 = 'github.com|acct_a_2|acme/app';

  const cfg = createDefaultConfig();
  cfg.githubAccounts = [
    { id: 'acct_a', label: 'A', source: 'gh-cli', host: 'github.com', login: 'alice-a' },
    { id: 'acct_a_2', label: 'A2', source: 'gh-cli', host: 'github.com', login: 'alice-a2' },
  ];
  cfg.repos = [
    {
      id: `repo:${scopeA}`,
      scopeKey: scopeA,
      gitHost: 'github.com',
      accountId: 'acct_a',
      githubAccountId: 'acct_a',
      repo: 'acme/app',
      localPath: '/tmp/ws-a',
      enabled: true,
    },
    {
      id: `repo:${scopeA2}`,
      scopeKey: scopeA2,
      gitHost: 'github.com',
      accountId: 'acct_a_2',
      githubAccountId: 'acct_a_2',
      repo: 'acme/app',
      localPath: '/tmp/ws-a2',
      enabled: true,
    },
  ];
  cfg.subscriptions = [
    {
      id: 'sub:acct_a:worker',
      scopeKey: scopeA,
      gitHost: 'github.com',
      accountId: 'acct_a',
      githubAccountId: 'acct_a',
      repo: 'acme/app',
      unit: 'Worker-A',
      role: 'worker',
      enabled: true,
    },
    {
      id: 'sub:acct_a_2:worker',
      scopeKey: scopeA2,
      gitHost: 'github.com',
      accountId: 'acct_a_2',
      githubAccountId: 'acct_a_2',
      repo: 'acme/app',
      unit: 'Worker-A2',
      role: 'worker',
      enabled: true,
    },
  ];
  saveConfig(cfg, cfgPath);

  const db = new DispatchDb(dbPath, { configPath: cfgPath });
  try {
    const now = Date.now();
    for (const [sk, subId, num] of [
      [scopeA, 'sub:acct_a:worker', 101],
      [scopeA2, 'sub:acct_a_2:worker', 202],
    ]) {
      db.upsertRepoSyncState({ scopeKey: sk, repo: 'acme/app' }, { etag: `"e-${num}"`, last_poll_at: now }, now);
      db.upsertRepoItem({ scopeKey: sk, repo: 'acme/app', number: num, kind: 'issue', title: `Item ${num}`, state: 'open' }, now);
      db.upsertRepoEvents(sk, num, [{ event_uid: `ev-${num}`, event_type: 'comment', body: 'hi', created_at_ms: now }]);
      db.conn
        .prepare('INSERT INTO subscription_items (subscription_id, scope_key, repo, number, unread_count, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(subId, sk, 'acme/app', num, 1, now);
      db.conn
        .prepare('INSERT INTO label_epochs (subscription_id, scope_key, repo, number, rule_key, is_active, epoch, last_transition_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(subId, sk, 'acme/app', num, 'stage_rule', 1, 1, now);
      db.acquireOccupancy({ memberId: `m-${num}`, subscriptionId: subId, scopeKey: sk, repo: 'acme/app', number: num, slot: 'default', nowMs: now, ttlMs: 60_000 });
      db.claimDispatchEvent({ eventKey: `rule:${subId}:${sk}#${num}:e1`, subscriptionId: subId, scopeKey: sk, repo: 'acme/app', number: num, nowMs: now });
      db.upsertChannelCursor(subId, 'slack', `C-${num}`, { scopeKey: sk, cursor: '1', lastPollAt: now, nowMs: now });
      db.upsertChannelMessages(subId, 'slack', `C-${num}`, [{ message_id: `m-${num}`, text: 'msg', created_at_ms: now }]);
      db.enqueueChannelInbox({ eventKey: `ch:${subId}:slack:C-${num}:1`, subscriptionId: subId, scopeKey: sk, provider: 'slack', channelId: `C-${num}`, messageId: `m-${num}`, textPreview: 'hi', prompt: 'hi', nowMs: now });
      db.upsertTaskChannelThread({ scopeKey: sk, repo: 'acme/app', number: num, subscriptionId: subId, provider: 'slack', channelId: `C-${num}`, threadId: `ts-${num}` }, now);
      db.conn
        .prepare('INSERT INTO channel_escalation_log (dedup_key, subscription_id, scope_key, repo, number, stage, thread_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(`esc:${sk}:${num}`, subId, sk, 'acme/app', num, 'stage:blocked', `ts-${num}`, 'sent', now, now);
      db.conn
        .prepare('INSERT INTO lease_watchdog_log (dedup_key, scope_key, repo, number, subscription_id, unit, slot, nonce, reason, action, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(`wd:${sk}:${num}`, sk, 'acme/app', num, subId, 'Worker', 'default', `n-${num}`, 'timeout', 'handoff', now, now);
      db.conn
        .prepare('INSERT INTO github_project_mirrors (scope_key, repo, number, project_id, project_item_id, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(sk, 'acme/app', num, 'proj-1', `pitem-${num}`, now);
      db.conn
        .prepare('INSERT INTO issue_dependencies (scope_key, repo, issue_number, blocked_by_scope_key, blocked_by_repo, blocked_by_number, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(sk, 'acme/app', num, sk, 'acme/app', num + 1000, now);
    }

    // Channel users & distributed locks
    db.conn
      .prepare('INSERT INTO channel_users (account_id, user_id, display_name, updated_at) VALUES (?, ?, ?, ?)')
      .run('slack-acct-b', 'U2', 'User B', now);
    db.conn
      .prepare('INSERT INTO distributed_locks (lock_key, owner_id, expires_at, updated_at) VALUES (?, ?, ?, ?)')
      .run(`sync:${scopeA2}`, 'sidecar', now + 60_000, now);

    // Seed all 10 REPO_KV_KEYS
    assert.equal(REPO_KV_KEYS.length, 10);
    db.setKv('repo_local_paths', { [scopeA]: '/tmp/ws-a', [scopeA2]: '/tmp/ws-a2' }, now);
    db.registerActivePaneOwner(scopeA, 'p1', { conversationId: 'conv-p1', nowMs: now });
    db.registerActivePaneOwner(scopeA2, 'p2', { conversationId: 'conv-p2', nowMs: now });
    db.setKv('repo_dependency_warnings', { [scopeA]: { count: 1 }, [scopeA2]: { count: 2 } }, now);
    db.setKv('factory_config_sync', { [scopeA]: { scopeKey: scopeA, hasUpdate: true }, [scopeA2]: { scopeKey: scopeA2, hasUpdate: false } }, now);
    db.setKv('github_identity_mismatches', { [scopeA]: { m1: { scopeKey: scopeA } }, [scopeA2]: { m2: { scopeKey: scopeA2 } } }, now);
    db.setKv('github_project_sync_state', { [scopeA]: { lastAt: now }, [scopeA2]: { lastAt: now } }, now);
    setConversationRepoBinding(db, 'conv-a', cfg.repos[0], { nowMs: now });
    setConversationRepoBinding(db, 'conv-a2', cfg.repos[1], { nowMs: now });
    db.setKv('pending_thread_anchors', [
      { scopeKey: scopeA, subscriptionId: 'sub:acct_a:worker', number: 101 },
      { scopeKey: scopeA2, subscriptionId: 'sub:acct_a_2:worker', number: 202 },
    ], now);
    db.setKv('dag_alert_dedup', { [`cycle:${scopeA}:1`]: 1, [`cycle:${scopeA2}:2`]: 1 }, now);
    db.setKv('pr_misplaced_work_alert_dedup', { [`pr_misplaced_work:${scopeA}#101`]: 1, [`pr_misplaced_work:${scopeA2}#202`]: 1 }, now);

    // Negative: bare ambiguous repo must fail closed
    assert.throws(() => opRemoveRepo(db, cfg, { repo: 'acme/app', configPath: cfgPath }), /Ambiguous repository/i);

    // Delete scopeA cleanly
    const delRes = opRemoveRepo(db, cfg, { repo: scopeA, configPath: cfgPath });
    assert.equal(delRes.removed, true);
    assert.equal(delRes.scopeKey, scopeA);

    // Verify scopeA purged & scopeA2 100% preserved across all 18 tables
    const countScope = (table, col = 'scope_key', val = scopeA) =>
      db.conn.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${col} = ?`).get(val).c;
    for (const tbl of [
      'repos_sync_state',
      'repo_items',
      'repo_events',
      'subscription_items',
      'label_epochs',
      'worker_occupancy',
      'dispatch_log',
      'task_channel_threads',
      'channel_escalation_log',
      'lease_watchdog_log',
      'github_project_mirrors',
      'issue_dependencies',
      'channel_cursors',
      'channel_inbox',
    ]) {
      assert.equal(countScope(tbl, 'scope_key', scopeA), 0, `${tbl} must purge ${scopeA}`);
      assert.equal(countScope(tbl, 'scope_key', scopeA2), 1, `${tbl} must preserve ${scopeA2}`);
    }
    assert.equal(countScope('channel_messages', 'subscription_id', 'sub:acct_a:worker'), 0);
    assert.equal(countScope('channel_messages', 'subscription_id', 'sub:acct_a_2:worker'), 1);
    assert.equal(countScope('channel_users', 'account_id', 'slack-acct-b'), 1);
    assert.equal(countScope('distributed_locks', 'lock_key', `sync:${scopeA2}`), 1);
    assert.equal(db.hasProcessedDispatchForPrefix(`rule:sub:acct_a:worker:${scopeA}#101`), false);
    assert.equal(db.hasProcessedDispatchForPrefix(`rule:sub:acct_a_2:worker:${scopeA2}#202`), true);

    // Verify all 10 KV keys preserved scopeA2 and purged scopeA
    assert.deepEqual(db.getKv('repo_local_paths'), { [scopeA2]: '/tmp/ws-a2' });
    assert.equal(db.hasLiveActivePaneOwner(scopeA, now), false);
    assert.equal(db.hasLiveActivePaneOwner(scopeA2, now), true);
    assert.deepEqual(Object.keys(db.getKv('repo_dependency_warnings')), [scopeA2]);
    assert.deepEqual(Object.keys(db.getKv('factory_config_sync')), [scopeA2]);
    assert.deepEqual(Object.keys(db.getKv('github_identity_mismatches')), [scopeA2]);
    assert.deepEqual(Object.keys(db.getKv('github_project_sync_state')), [scopeA2]);
    assert.deepEqual(Object.keys(db.getKv('conversation_repo_bindings')), ['conv-a2']);
    assert.equal(db.getKv('conversation_repo_bindings')['conv-a2'].scopeKey, scopeA2);
    assert.deepEqual(db.getKv('pending_thread_anchors').map((x) => x.scopeKey), [scopeA2]);
    assert.deepEqual(Object.keys(db.getKv('dag_alert_dedup')), [`cycle:${scopeA2}:2`]);
    assert.deepEqual(Object.keys(db.getKv('pr_misplaced_work_alert_dedup')), [`pr_misplaced_work:${scopeA2}#202`]);

    // Verify UI state projection still works cleanly for scopeA2
    const runtime = makeTestStateRuntime();
    const afterCfg = loadConfig(cfgPath);
    const uiState = runtime.buildUiState(db, afterCfg, { sessionScopeKey: scopeA2 });
    assert.deepEqual(uiState.configuredScopeKeys, [scopeA2]);
    assert.equal(uiState.syncStates[scopeA2].etag, '"e-202"');
    assert.equal(uiState.tasks.map((t) => t.number).join(','), '202');
  } finally {
    db.close();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-2 E2E: v7->v8 rollback matrix (wal_checkpoint busy, crash guards, orphans, case collision, reserved default, sub mismatch, 0o600 backups, concurrent opens)', async () => {
  const baseCfg = {
    version: 3,
    dispatchEnabled: true,
    githubAccounts: [
      { id: 'acct_work', label: 'Work', source: 'gh-cli', host: 'github.com', login: 'alice' },
    ],
    repos: [
      { id: 'repo:acme/alpha', repo: 'acme/alpha', githubAccountId: 'acct_work', enabled: true },
    ],
    subscriptions: [
      { id: 'sub:alpha:worker', repo: 'acme/alpha', unit: 'Worker', role: 'worker', enabled: true },
    ],
  };

  // 1. Negative rollback matrix
  const negCases = [
    {
      name: 'orphan channel_cursors rollback',
      seed: (conn, cfgPath) => {
        conn.prepare('INSERT INTO channel_cursors (subscription_id, provider, channel_id) VALUES (?, ?, ?)').run('sub:ghost-cursor', 'slack', 'C1');
        fs.writeFileSync(cfgPath, JSON.stringify(baseCfg, null, 2));
      },
      errRe: /orphan.*channel_cursors/i,
    },
    {
      name: 'orphan channel_inbox rollback',
      seed: (conn, cfgPath) => {
        const ts = Date.now();
        conn
          .prepare('INSERT INTO channel_inbox (event_key, subscription_id, provider, channel_id, message_id, prompt, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run('k1', 'sub:ghost-inbox', 'slack', 'C1', 'm1', 'p1', 'pending', ts, ts);
        fs.writeFileSync(cfgPath, JSON.stringify(baseCfg, null, 2));
      },
      errRe: /orphan.*channel_inbox/i,
    },
    {
      name: 'case-colliding scopeKey rollback',
      seed: (conn, cfgPath) => {
        conn.prepare('INSERT INTO repos_sync_state (repo) VALUES (?)').run('acme/alpha');
        fs.writeFileSync(cfgPath, JSON.stringify({
          ...baseCfg,
          repos: [
            { id: 'r1', repo: 'Acme/Alpha', gitHost: 'GitHub.com', githubAccountId: 'acct_work', enabled: true },
            { id: 'r2', repo: 'acme/alpha', gitHost: 'github.com', githubAccountId: 'acct_work', enabled: true },
          ],
        }, null, 2));
      },
      errRe: /duplicate|case-colliding/i,
    },
    {
      name: 'reserved default githubAccountId rollback',
      seed: (conn, cfgPath) => {
        conn.prepare('INSERT INTO repos_sync_state (repo) VALUES (?)').run('acme/alpha');
        fs.writeFileSync(cfgPath, JSON.stringify({
          ...baseCfg,
          repos: [{ id: 'r1', repo: 'acme/alpha', githubAccountId: 'DEFAULT', enabled: true }],
          subscriptions: [],
        }, null, 2));
      },
      errRe: /reserved/i,
    },
    {
      name: 'sub.githubAccountId mismatch rollback',
      seed: (conn, cfgPath) => {
        conn.prepare('INSERT INTO repos_sync_state (repo) VALUES (?)').run('acme/alpha');
        fs.writeFileSync(cfgPath, JSON.stringify({
          ...baseCfg,
          subscriptions: [
            { id: 'sub:alpha:worker', repo: 'acme/alpha', unit: 'Worker', role: 'worker', githubAccountId: 'acct_other', enabled: true },
          ],
        }, null, 2));
      },
      errRe: /conflicts with parent repo githubAccountId/i,
    },
  ];

  for (const tc of negCases) {
    const dir = makeTmpDir('gtd-neg-v8-');
    try {
      const dbPath = path.join(dir, 'dispatch.db');
      const cfgPath = path.join(dir, 'config.json');
      const conn = buildV7Database(dbPath);
      tc.seed(conn, cfgPath);
      conn.close();

      const beforeCfg = fs.readFileSync(cfgPath, 'utf8');
      assert.throws(() => new DispatchDb(dbPath, { configPath: cfgPath }), tc.errRe, tc.name);
      assert.equal(fs.existsSync(getStagedConfigPath(cfgPath)), false);
      assert.equal(fs.readFileSync(cfgPath, 'utf8'), beforeCfg);
      const verify = new DatabaseSync(dbPath);
      assert.equal(verify.prepare('PRAGMA user_version').get().user_version, 7);
      verify.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // 2. wal_checkpoint busy > 0 abort & crash recovery guards
  const guardDir = makeTmpDir('gtd-guard-v8-');
  try {
    const busyDbPath = path.join(guardDir, 'busy.db');
    const busyCfgPath = path.join(guardDir, 'busy.json');
    fs.writeFileSync(busyCfgPath, JSON.stringify(baseCfg, null, 2));
    const conn = buildV7Database(busyDbPath);
    conn.exec('PRAGMA journal_mode = WAL');
    conn.prepare('INSERT INTO repos_sync_state (repo) VALUES (?)').run('acme/alpha');
    conn.close();

    const locker = new DatabaseSync(busyDbPath);
    locker.exec('BEGIN IMMEDIATE');
    locker.prepare('UPDATE repos_sync_state SET etag = ? WHERE repo = ?').run('locked', 'acme/alpha');
    try {
      assert.throws(() => new DispatchDb(busyDbPath, { configPath: busyCfgPath }), /WAL checkpoint|busy|locked/i);
    } finally {
      locker.exec('ROLLBACK');
      locker.close();
    }

    // Crash window: DB committed at v8 before config.json rename (.v8.staged leftover AND unupgraded config)
    const crashDbPath = path.join(guardDir, 'crash.db');
    const crashCfgPath = path.join(guardDir, 'crash.json');
    fs.writeFileSync(crashCfgPath, JSON.stringify(baseCfg, null, 2));
    const v7Conn = buildV7Database(crashDbPath);
    v7Conn.prepare('INSERT INTO repos_sync_state (repo) VALUES (?)').run('acme/alpha');
    v7Conn.close();

    const okDb = new DispatchDb(crashDbPath, { configPath: crashCfgPath });
    okDb.close();

    // Check 0o600 backups created during v7->v8 migration
    const dbBaks = fs.readdirSync(guardDir).filter((f) => f.startsWith('crash.db.v7.bak.'));
    const cfgBaks = fs.readdirSync(guardDir).filter((f) => f.startsWith('crash.json.v7.bak.'));
    assert.ok(dbBaks.length >= 1, 'Expected v7 DB backup');
    assert.ok(cfgBaks.length >= 1, 'Expected v7 config backup');
    assert.equal(fs.statSync(path.join(guardDir, dbBaks[0])).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(guardDir, cfgBaks[0])).mode & 0o777, 0o600);

    // Simulate crash between DB COMMIT and config.json rename
    fs.writeFileSync(getStagedConfigPath(crashCfgPath), fs.readFileSync(crashCfgPath, 'utf8'));
    assert.throws(() => new DispatchDb(crashDbPath, { configPath: crashCfgPath }), /leftover staged config/i);
    fs.rmSync(getStagedConfigPath(crashCfgPath), { force: true });
    fs.writeFileSync(crashCfgPath, JSON.stringify(baseCfg, null, 2));
    assert.throws(() => new DispatchDb(crashDbPath, { configPath: crashCfgPath }), /lacks scopeKey/i);
  } finally {
    fs.rmSync(guardDir, { recursive: true, force: true });
  }

  // 3. Concurrent multi-process DispatchDb opens serialize cleanly
  const concDir = makeTmpDir('gtd-conc-v8-');
  try {
    const dbPath = path.join(concDir, 'dispatch.db');
    const cfgPath = path.join(concDir, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify(baseCfg, null, 2));
    const conn = buildV7Database(dbPath);
    conn.prepare('INSERT INTO repo_items (repo, number, kind, title, state, updated_at_ms, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run('acme/alpha', 1, 'issue', 'Concurrent 1', 'open', 1000, 1000);
    conn.close();

    const dbModuleUrl = pathToFileURL(path.resolve('src/shared/db.mjs')).href;
    const childCode = `
      import { DispatchDb } from ${JSON.stringify(dbModuleUrl)};
      const db = new DispatchDb(process.argv[1], { configPath: process.argv[2] });
      console.log(JSON.stringify({ uv: db.getSchemaVersion(), items: db.listRepoItems({ scopeKey: 'github.com|acct_work|acme/alpha' }).length }));
      db.close();
    `;
    const runChild = () =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', childCode, dbPath, cfgPath], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => { stdout += d.toString(); });
        child.stderr.on('data', (d) => { stderr += d.toString(); });
        child.on('error', reject);
        child.on('exit', (code) => resolve({ code, stdout, stderr }));
      });

    const [c1, c2] = await Promise.all([runChild(), runChild()]);
    assert.equal(c1.code, 0, c1.stderr);
    assert.equal(c2.code, 0, c2.stderr);
    assert.equal(JSON.parse(c1.stdout.trim()).uv, LATEST_SCHEMA_VERSION);
    assert.equal(JSON.parse(c2.stdout.trim()).uv, LATEST_SCHEMA_VERSION);
    assert.equal(JSON.parse(c1.stdout.trim()).items, 1);
    assert.equal(JSON.parse(c2.stdout.trim()).items, 1);
  } finally {
    fs.rmSync(concDir, { recursive: true, force: true });
  }
});

test('AC-2 E2E: post-upgrade first-round dedup continuity and identity-audit legacy plain-text fallback behavior', async () => {
  const dir = makeTmpDir('gtd-dedup-audit-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
  try {
    const dbPath = path.join(dir, 'dispatch.db');
    const cfgPath = path.join(dir, 'config.json');
    const scopeKey = 'github.com|acct_work|acme/app';
    const subId = 'sub:acme__app:worker';
    const now = Date.now();

    fs.writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          version: 3,
          dispatchEnabled: true,
          githubAccounts: [
            { id: 'acct_work', label: 'Work', source: 'gh-cli', host: 'github.com', login: 'alice-work' },
          ],
          repos: [
            { id: 'repo:acme/app', repo: 'acme/app', githubAccountId: 'acct_work', enabled: true },
          ],
          subscriptions: [
            {
              id: subId,
              repo: 'acme/app',
              unit: 'Worker',
              role: 'worker',
              routeMode: 'ephemeral',
              enabled: true,
              rules: { itemKinds: ['issue'], allLabels: ['stage:work'], anyLabels: [], excludeLabels: [] },
            },
            {
              id: 'sub:acme__app:judge',
              repo: 'acme/app',
              unit: 'Judge',
              role: 'judge',
              routeMode: 'ephemeral',
              enabled: true,
              rules: { itemKinds: ['pr'], allLabels: ['stage:judge'], anyLabels: [], excludeLabels: [] },
            },
          ],
        },
        null,
        2
      )
    );

    const conn = buildV7Database(dbPath);
    conn
      .prepare('INSERT INTO repo_items (repo, number, kind, title, state, stage, labels_json, updated_at_ms, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('acme/app', 42, 'issue', 'Already Dispatched #42', 'open', 'stage:work', '["stage:work"]', now, now);
    conn
      .prepare('INSERT INTO repo_items (repo, number, kind, title, state, stage, labels_json, updated_at_ms, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('acme/app', 43, 'issue', 'Fresh Issue #43', 'open', 'stage:work', '["stage:work"]', now, now);
    conn
      .prepare('INSERT INTO label_epochs (subscription_id, repo, number, rule_key, epoch, is_active, last_transition_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(subId, 'acme/app', 42, 'stage_rule', 1, 1, now);
    conn
      .prepare('INSERT INTO dispatch_log (event_key, subscription_id, repo, number, unit, slot, route_mode, rule_reason, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(`rule:${subId}:acme/app#42:e1`, subId, 'acme/app', 42, 'Worker', 'default', 'ephemeral', 'stage_enter', 'sent', now, now);
    conn.close();

    const db = new DispatchDb(dbPath, { configPath: cfgPath });
    try {
      const upgradedCfg = loadConfig(cfgPath);
      db.setKv(
        'gh_auth_cache_by_account',
        {
          acct_work: { ok: true, login: 'alice-work', accountId: 'acct_work', checkedAt: now + 4_000 },
        },
        now + 4_000
      );
      const dispatchedNumbers = [];
      const res = await evaluateAndDispatchRepo(db, upgradedCfg, upgradedCfg.repos[0], {
        nowMs: now + 5_000,
        execFn: async (bin, args) => {
          const joined = Array.isArray(args) ? args.join(' ') : '';
          if (joined.includes('api') && joined.includes('user')) {
            return { stdout: JSON.stringify({ login: 'alice-work', name: 'Alice' }), stderr: '' };
          }
          const m = joined.match(/#(\d+)/);
          if (m) dispatchedNumbers.push(Number(m[1]));
          return { stdout: JSON.stringify({ conversationId: `conv-${dispatchedNumbers.length}` }), stderr: '' };
        },
      });
      // #42 must NOT re-dispatch on first round after v7->v8 upgrade; only #43 dispatches
      assert.equal(dispatchedNumbers.includes(42), false, '#42 must remain deduplicated across v7->v8 upgrade');
      assert.equal(res.dispatched.some((d) => d.number === 43 && d.status === 'sent'), true, '#43 must dispatch cleanly');
      assert.ok(db.getDispatchByEventKey(`rule:${subId}:${scopeKey}#43:e1`), '#43 dispatch_log must use v8 scopeKey event_key');

      // identity-audit legacy plain-text fallback behavior:
      // 1) Plain-text comment on stage:judge item without 【Judge】/verdict/wake/dispatchLog signature must NOT trigger false-positive mismatch
      // 2) Legacy 【Judge】 prefix comment with wrong login MUST trigger mismatch and store under scopeKey
      const judgeItem = {
        scope_key: scopeKey,
        repo: 'acme/app',
        number: 55,
        kind: 'pr',
        title: 'PR #55',
        state: 'open',
        stage: 'stage:judge',
        labels: ['stage:judge'],
      };
      const plainEvents = [
        { event_uid: 'c-plain', event_type: 'comment', author_login: 'random-human', body: 'Looks good to me, thanks!', created_at_ms: now },
      ];
      const noFalsePositive = detectGithubIdentityMismatchesForRepo(db, upgradedCfg, upgradedCfg.repos[0], {
        allRepoItems: [judgeItem],
        eventsByNumber: new Map([[55, plainEvents]]),
      });
      assert.equal(noFalsePositive.length, 0, 'Plain-text comment without unit/verdict/dispatch signature must not false-positive');

      const legacyPrefixedEvents = [
        { event_uid: 'c-legacy', event_type: 'comment', author_login: 'wrong-user', body: '【Judge】驳回：需要补充边界单测', created_at_ms: now },
      ];
      const auditRes = await enforceGithubIdentityAudit(db, upgradedCfg, upgradedCfg.repos[0], {
        allRepoItems: [judgeItem],
        eventsByNumber: new Map([[55, legacyPrefixedEvents]]),
        subs: upgradedCfg.subscriptions,
        nowMs: now + 10_000,
        execFn: async () => ({ stdout: '', stderr: '' }),
      });
      assert.equal(auditRes.mismatches.length, 1);
      assert.equal(auditRes.mismatches[0].scopeKey, scopeKey);
      const kv = db.getKv('github_identity_mismatches', {});
      assert.ok(kv[scopeKey]);
      assert.equal(kv['acme/app'], undefined);
    } finally {
      db.close();
    }
  } finally {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-3 E2E: ui_save_repo re-scoping, ui_delete_repo with scopeKey, and single-account zero regression', async () => {
  const dir = makeTmpDir('gtd-ac3-e2e-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
  try {
    const cfg = createDefaultConfig();
    cfg.githubAccounts = [
      { id: 'acct_a', label: 'A', source: 'gh-cli', host: 'github.com', login: 'alice-a' },
      { id: 'acct_b', label: 'B', source: 'gh-cli', host: 'github.com', login: 'alice-b' },
    ];
    cfg.repos = [
      { id: 'repo:github.com|default|acme/solo', repo: 'acme/solo', enabled: true },
      { id: 'repo:github.com|acct_a|acme/dual', scopeKey: 'github.com|acct_a|acme/dual', gitHost: 'github.com', accountId: 'acct_a', githubAccountId: 'acct_a', repo: 'acme/dual', enabled: true },
      { id: 'repo:github.com|acct_b|acme/dual', scopeKey: 'github.com|acct_b|acme/dual', gitHost: 'github.com', accountId: 'acct_b', githubAccountId: 'acct_b', repo: 'acme/dual', enabled: true },
    ];
    const cfgPath = path.join(dir, 'config.json');
    saveConfig(cfg, cfgPath);

    const db = new DispatchDb(path.join(dir, 'dispatch.db'), { configPath: cfgPath });
    db.close();

    const handlers = new Map();
    const runtime = makeTestStateRuntime();
    registerRepoActions(
      (name, _def, fn) => handlers.set(name, fn),
      { hostAdapter: { id: 'antigravity', capabilities: { livenessProbe: 'none', dispatchTransport: 'cli-session' }, parseConversationId: (v) => String(v || '') }, stateRuntime: runtime }
    );

    // 1. Re-scope single-account solo repo from default to acct_a via ui_save_repo passing old scopeKey + new githubAccountId
    const saveRes = await handlers.get('ui_save_repo')(
      {
        repo: 'acme/solo',
        scopeKey: 'github.com|default|acme/solo',
        githubAccountId: 'acct_a',
      },
      {}
    );
    const savedState = JSON.parse(saveRes.content[0].text).state;
    const soloRepo = savedState.config.repos.find((r) => r.repo === 'acme/solo');
    assert.equal(soloRepo.scopeKey, 'github.com|acct_a|acme/solo');
    assert.equal(soloRepo.githubAccountId, 'acct_a');

    // 2. Delete acct_a of acme/dual via ui_delete_repo with scopeKey leaves acct_b intact
    const delRes = await handlers.get('ui_delete_repo')(
      { repo: 'acme/dual', scopeKey: 'github.com|acct_a|acme/dual' },
      {}
    );
    const delState = JSON.parse(delRes.content[0].text).state;
    assert.equal(delState.config.repos.some((r) => r.scopeKey === 'github.com|acct_a|acme/dual'), false);
    assert.equal(delState.config.repos.some((r) => r.scopeKey === 'github.com|acct_b|acme/dual'), true);

    // 3. PR #203 Round 3 follow-ups: conflicting repo/scopeKey in importFactoryConfig, opImportFactory scopeKey,
    //    ui_get_label_workflow_template scopeKey, and opReleaseSlot label_epochs dual-scope ambiguity
    const wsDual = path.join(dir, 'ws-dual');
    fs.mkdirSync(path.join(wsDual, 'factory'), { recursive: true });
    fs.writeFileSync(
      path.join(wsDual, 'factory', 'config.json'),
      JSON.stringify({ version: 1, roles: [] }, null, 2)
    );
    const dualCfg = loadConfig(cfgPath);
    dualCfg.repos.push({
      id: 'repo:github.com|acct_a|acme/dual',
      scopeKey: 'github.com|acct_a|acme/dual',
      gitHost: 'github.com',
      accountId: 'acct_a',
      githubAccountId: 'acct_a',
      repo: 'acme/dual',
      localPath: wsDual,
      factoryConfigPath: 'factory/dual-a.json',
      enabled: true,
    });
    saveConfig(dualCfg, cfgPath);

    await assert.rejects(
      () =>
        importFactoryConfig(dualCfg, {
          localPath: wsDual,
          repo: 'github.com|acct_a|acme/dual',
          scopeKey: 'github.com|acct_b|acme/dual',
          dryRun: true,
        }),
      /conflicts with scopeKey/i
    );

    const dbDual = new DispatchDb(path.join(dir, 'dispatch.db'), { configPath: cfgPath });
    try {
      const impDry = await opImportFactory(dbDual, dualCfg, {
        localPath: wsDual,
        repo: 'acme/dual',
        scopeKey: 'github.com|acct_b|acme/dual',
        dryRun: true,
        configPath: cfgPath,
      });
      assert.equal(impDry.applied, false);

      const roleHandlers = new Map();
      registerRoleActions(
        (name, _def, fn) => roleHandlers.set(name, fn),
        { hostAdapter: { id: 'antigravity', capabilities: { livenessProbe: 'none', dispatchTransport: 'cli-session' }, parseConversationId: (v) => String(v || '') }, stateRuntime: runtime }
      );
      const tplA = await roleHandlers.get('ui_get_label_workflow_template')(
        { repo: 'acme/dual', scopeKey: 'github.com|acct_a|acme/dual' },
        {}
      );
      assert.ok(JSON.parse(tplA.content[0].text).yaml.includes('factory/dual-a.json'));
      const tplB = await roleHandlers.get('ui_get_label_workflow_template')(
        { repo: 'acme/dual', scopeKey: 'github.com|acct_b|acme/dual' },
        {}
      );
      assert.ok(JSON.parse(tplB.content[0].text).yaml.includes('factory/config.json'));

      const nowMs = Date.now();
      dbDual.conn
        .prepare('INSERT INTO label_epochs (subscription_id, scope_key, repo, number, rule_key, is_active, epoch, last_transition_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run('sub:a', 'github.com|acct_a|acme/dual', 'acme/dual', 77, 'stage_rule', 1, 2, nowMs);
      dbDual.conn
        .prepare('INSERT INTO label_epochs (subscription_id, scope_key, repo, number, rule_key, is_active, epoch, last_transition_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run('sub:b', 'github.com|acct_b|acme/dual', 'acme/dual', 77, 'stage_rule', 1, 2, nowMs);
      assert.throws(
        () => opReleaseSlot(dbDual, { repo: 'acme/dual', number: 77, resetRework: true, cfg: createDefaultConfig() }),
        /Ambiguous repository.*label_epochs/i
      );

      // 4. Invalid scopeKey in ui_delete_repo must fail-closed rather than silently returning empty success
      await assert.rejects(
        () => handlers.get('ui_delete_repo')({ repo: 'acme/dual', scopeKey: 'not-a-valid-scope' }, {}),
        /Invalid scopeKey/i
      );
    } finally {
      closeSharedDb();
      dbDual.close();
    }
  } finally {
    closeSharedDb();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-1/AC-2 regression: ui_save_repo atomic re-scoping migrates subscriptions + DB + KV and fails closed on target conflict', async () => {
  closeSharedDb();
  const dir = makeTmpDir('gtd-rescope-e2e-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
  try {
    const oldScope = 'github.com|default|acme/solo';
    const newScope = 'github.com|acct_a|acme/solo';
    const cfgPath = path.join(dir, 'config.json');
    const cfg = createDefaultConfig();
    cfg.githubAccounts = [
      { id: 'acct_a', label: 'A', source: 'gh-cli', host: 'github.com', login: 'alice-a' },
      { id: 'acct_b', label: 'B', source: 'gh-cli', host: 'github.com', login: 'alice-b' },
    ];
    cfg.repos = [{ id: `repo:${oldScope}`, repo: 'acme/solo', enabled: true }];
    cfg.subscriptions = [
      {
        id: 'sub:solo:w',
        repo: 'acme/solo',
        scopeKey: oldScope,
        name: 'Worker',
        unit: 'Worker',
        role: 'worker',
        enabled: true,
        rules: { itemKinds: ['issue'], allLabels: ['stage:work'] },
      },
    ];
    saveConfig(cfg, cfgPath);

    const db = new DispatchDb(path.join(dir, 'dispatch.db'), { configPath: cfgPath });
    try {
      const now = Date.now();
      db.upsertRepoSyncState(oldScope, { last_poll_at: now }, now);
      db.upsertRepoItem({ scopeKey: oldScope, repo: 'acme/solo', number: 11, kind: 'issue', title: 'Solo #11', state: 'open' }, now);
      db.setLabelEpoch('sub:solo:w', oldScope, 11, 'stage_rule', { isActive: true, epoch: 2 }, now);
      db.claimDispatchEvent({
        eventKey: `rule:sub:solo:w:${oldScope}#11:e2`,
        subscriptionId: 'sub:solo:w',
        scopeKey: oldScope,
        repo: 'acme/solo',
        number: 11,
        unit: 'Worker',
        status: 'sent',
      }, now);
      db.setKv('github_identity_mismatches', { [oldScope]: { 11: { number: 11, scopeKey: oldScope, repo: 'acme/solo' } } }, now);
      db.setKv('conversation_repo_bindings', { 'conv-1': { repo: 'acme/solo', scopeKey: oldScope, updatedAt: now } }, now);

      const handlers = new Map();
      const runtime = makeTestStateRuntime();
      registerRepoActions(
        (name, _def, fn) => handlers.set(name, fn),
        { hostAdapter: { id: 'antigravity', capabilities: { livenessProbe: 'none', dispatchTransport: 'cli-session' }, parseConversationId: (v) => String(v || '') }, stateRuntime: runtime }
      );
      registerGithubAccountActions(
        (name, _def, fn) => handlers.set(name, fn),
        { stateRuntime: runtime }
      );

      // Conflict guard on ui_add_github_account bindRepo + bindScopeKey mismatch
      await assert.rejects(
        () => handlers.get('ui_add_github_account')({
          source: 'gh-cli',
          login: 'alice-a',
          bindRepo: 'acme/other',
          bindScopeKey: oldScope,
        }, {}),
        /conflicts with bindScopeKey/i
      );

      const res = await handlers.get('ui_save_repo')({
        repo: 'acme/solo',
        scopeKey: oldScope,
        githubAccountId: 'acct_a',
      }, {});
      const state = JSON.parse(res.content[0].text).state;
      assert.equal(state.config.repos.find((r) => r.repo === 'acme/solo').scopeKey, newScope);
      assert.equal(state.config.subscriptions.find((s) => s.id === 'sub:solo:w').scopeKey, newScope);
      assert.equal(db.listRepoItems({ scopeKey: oldScope }).length, 0);
      assert.equal(db.listRepoItems({ scopeKey: newScope }).length, 1);
      assert.equal(db.getLabelEpoch('sub:solo:w', newScope, 11, 'stage_rule').epoch, 2);
      assert.equal(db.hasProcessedDispatchForPrefix(`rule:sub:solo:w:${newScope}#11`), true);
      assert.equal(db.getKv('github_identity_mismatches', {})[newScope]?.['11']?.scopeKey, newScope);
      assert.equal(db.getKv('conversation_repo_bindings', {})['conv-1']?.scopeKey, newScope);

      // Fail-closed if target scope already has DB records
      const conflictScope = 'github.com|acct_b|acme/solo';
      db.upsertRepoItem({ scopeKey: conflictScope, repo: 'acme/solo', number: 99, kind: 'issue', title: 'Conflict', state: 'open' }, now);
      await assert.rejects(
        () => handlers.get('ui_save_repo')({
          repo: 'acme/solo',
          scopeKey: newScope,
          githubAccountId: 'acct_b',
        }, {}),
        /target scope already has database records/i
      );
      assert.equal(loadConfig(cfgPath).repos.find((r) => r.repo === 'acme/solo').scopeKey, newScope);

      // Fail-closed when repo conflicts with scopeKey on isRescoping path or scopeKey is malformed
      await assert.rejects(
        () => handlers.get('ui_save_repo')({
          repo: 'acme/other',
          scopeKey: newScope,
          githubAccountId: 'acct_b',
        }, {}),
        /conflicts with scopeKey/i
      );
      await assert.rejects(
        () => handlers.get('ui_save_repo')({
          repo: 'acme/solo',
          scopeKey: 'bad-scope',
          githubAccountId: 'acct_b',
        }, {}),
        /Invalid scopeKey/i
      );
      assert.equal(loadConfig(cfgPath).repos.find((r) => r.repo === 'acme/solo').scopeKey, newScope);
      assert.equal(Object.prototype.hasOwnProperty.call(buildDefaultFactoryConfigJson('acme/solo'), 'rules'), false);
    } finally {
      closeSharedDb();
      db.close();
    }
  } finally {
    closeSharedDb();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-1/AC-2 regression: ui_channel_retry_inbox, ui_cleanup_ephemeral_sessions, opApplyPreset, and opInitFactory isolate dual accounts', async () => {
  closeSharedDb();
  const dir = makeTmpDir('gtd-actions-factory-e2e-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
  try {
    const scopeA = 'github.com|acct_a|acme/app';
    const scopeB = 'github.com|acct_b|acme/app';
    const wsA = path.join(dir, 'ws-a');
    const wsB = path.join(dir, 'ws-b');
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });

    const cfgPath = path.join(dir, 'config.json');
    const cfg = createDefaultConfig();
    cfg.dispatchEnabled = false;
    cfg.githubAccounts = [
      { id: 'acct_a', label: 'A', source: 'gh-cli', host: 'github.com', login: 'alice-a' },
      { id: 'acct_b', label: 'B', source: 'gh-cli', host: 'github.com', login: 'alice-b' },
    ];
    cfg.repos = [
      { id: `repo:${scopeA}`, scopeKey: scopeA, gitHost: 'github.com', accountId: 'acct_a', githubAccountId: 'acct_a', repo: 'acme/app', localPath: wsA, enabled: true },
      { id: `repo:${scopeB}`, scopeKey: scopeB, gitHost: 'github.com', accountId: 'acct_b', githubAccountId: 'acct_b', repo: 'acme/app', localPath: wsB, enabled: true },
    ];
    saveConfig(cfg, cfgPath);

    const db = new DispatchDb(path.join(dir, 'dispatch.db'), { configPath: cfgPath });
    try {
      // 1. opApplyPreset (simple + replaceExisting) & opInitFactory dual-account isolation
      const presetA = await opApplyPreset(db, loadConfig(cfgPath), {
        repo: 'acme/app',
        scopeKey: scopeA,
        preset: 'simple',
        replaceExisting: true,
        configPath: cfgPath,
      });
      const presetB = await opApplyPreset(db, loadConfig(cfgPath), {
        repo: 'acme/app',
        scopeKey: scopeB,
        preset: 'simple',
        replaceExisting: true,
        configPath: cfgPath,
      });
      assert.equal(presetA.repo.scopeKey, scopeA);
      assert.equal(presetB.repo.scopeKey, scopeB);
      const afterSimpleCfg = loadConfig(cfgPath);
      assert.equal(afterSimpleCfg.subscriptions.filter((s) => s.scopeKey === scopeA).length, 2);
      assert.equal(afterSimpleCfg.subscriptions.filter((s) => s.scopeKey === scopeB).length, 2);

      const initA = await opInitFactory(db, afterSimpleCfg, {
        repo: 'acme/app',
        scopeKey: scopeA,
        localPath: wsA,
        syncLabels: false,
        writeScaffold: true,
        applySubscriptions: true,
        replaceExisting: true,
        configPath: cfgPath,
      });
      assert.equal(initA.applied, true);
      assert.equal(initA.scopeKey, scopeA);
      const afterInitACfg = loadConfig(cfgPath);
      // acct_b simple subscriptions MUST remain untouched when acct_a runs replaceExisting
      assert.equal(afterInitACfg.subscriptions.filter((s) => s.scopeKey === scopeB).length, 2);
      assert.equal(afterInitACfg.subscriptions.filter((s) => s.scopeKey === scopeA).length, 5);

      // 2. ui_channel_retry_inbox only resets target scopeKey subscriptions
      const subA = afterInitACfg.subscriptions.find((s) => s.scopeKey === scopeA && s.role === 'control');
      const subB = afterInitACfg.subscriptions.find((s) => s.scopeKey === scopeB);
      const now = Date.now();
      db.enqueueChannelInbox({
        eventKey: 'ch:slack:a:1',
        subscriptionId: subA.id,
        scopeKey: scopeA,
        provider: 'slack',
        channelId: 'C_A',
        messageId: '100.1',
        prompt: 'hello A',
        status: 'failed',
      }, now);
      db.enqueueChannelInbox({
        eventKey: 'ch:slack:b:1',
        subscriptionId: subB.id,
        scopeKey: scopeB,
        provider: 'slack',
        channelId: 'C_B',
        messageId: '200.1',
        prompt: 'hello B',
        status: 'failed',
      }, now);

      const handlers = new Map();
      const runtime = makeTestStateRuntime();
      const hostAdapter = {
        id: 'antigravity',
        capabilities: { livenessProbe: 'none', dispatchTransport: 'cli-session', sessionCleanup: 'archive-and-delete' },
        parseConversationId: (v) => String(v || ''),
        archiveSession: async () => ({ ok: true }),
        deleteSession: async () => ({ ok: true }),
      };
      registerChannelAccountActions(
        (name, _def, fn) => handlers.set(name, fn),
        { stateRuntime: runtime }
      );
      registerSidecarActions(
        (name, _def, fn) => handlers.set(name, fn),
        { hostAdapter, sidecarWatch: { check: async () => {} }, startManagedSidecar: async () => {}, stateRuntime: runtime }
      );

      const retryRes = await handlers.get('ui_channel_retry_inbox')({ repo: 'acme/app', scopeKey: scopeA }, {});
      assert.equal(JSON.parse(retryRes.content[0].text).resetCount, 1);
      const inboxA = db.listChannelInboxItems({ subscriptionId: subA.id });
      const inboxB = db.listChannelInboxItems({ subscriptionId: subB.id });
      assert.notEqual(inboxA[0].status, 'failed', 'scopeA inbox item must be reset and drained');
      assert.equal(inboxB[0].status, 'failed', 'scopeB failed inbox item must not be reset by scopeA retry');

      // 3. ui_cleanup_ephemeral_sessions dryRun preview with scopeKey only lists target scope sessions
      db.upsertRepoItem({ scopeKey: scopeA, repo: 'acme/app', number: 301, kind: 'issue', title: 'Done A', state: 'closed' }, now);
      db.upsertRepoItem({ scopeKey: scopeB, repo: 'acme/app', number: 302, kind: 'issue', title: 'Done B', state: 'closed' }, now);
      db.claimDispatchEvent({
        eventKey: `rule:${subA.id}:${scopeA}#301:e1`,
        subscriptionId: subA.id,
        scopeKey: scopeA,
        repo: 'acme/app',
        number: 301,
        unit: 'Worker',
        routeMode: 'ephemeral',
        status: 'sent',
      }, now);
      db.updateDispatchStatus(`rule:${subA.id}:${scopeA}#301:e1`, 'sent', { targetConversationId: 'conv-eph-a' }, now);
      db.claimDispatchEvent({
        eventKey: `rule:${subB.id}:${scopeB}#302:e1`,
        subscriptionId: subB.id,
        scopeKey: scopeB,
        repo: 'acme/app',
        number: 302,
        unit: 'Coder',
        routeMode: 'ephemeral',
        status: 'sent',
      }, now);
      db.updateDispatchStatus(`rule:${subB.id}:${scopeB}#302:e1`, 'sent', { targetConversationId: 'conv-eph-b' }, now);

      const cleanupRes = JSON.parse(
        (await handlers.get('ui_cleanup_ephemeral_sessions')({ repo: 'acme/app', scopeKey: scopeA, mode: 'archive', dryRun: true }, {})).content[0].text
      );
      assert.equal(cleanupRes.candidateCount, 1);
      assert.equal(cleanupRes.candidates[0].conversationId, 'conv-eph-a');
    } finally {
      closeSharedDb();
      db.close();
    }
  } finally {
    closeSharedDb();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-1/AC-2/AC-3 regression: UI scope helpers and BusinessFlowSheet dual-account response handling', async (t) => {
  const scopeA = 'github.com|acct_a|acme/app';
  const scopeB = 'github.com|acct_b|acme/app';
  const harness = createUiTestHarness(t);
  const ui = await harness.loadBundle({
    exports: [
      "export { BusinessFlowSheet } from '@/components/BusinessFlowSheet';",
      "export { parseScopeKeyUi, extractScopedMapValue, matchesRepoScope, resolveActiveScopeKey } from '@/lib/scope';",
      "export { buildBossTodos } from '@/lib/boss-todos';",
      "export { resolveRepoSyncSummary } from '@/lib/status';",
      "export { ToastProvider } from '@/components/ui/toaster';",
      "export { TooltipProvider } from '@/components/ui/tooltip';",
    ],
  });

  // 1. parseScopeKeyUi normalizes mixed-case repo slug and extractScopedMapValue hits
  const parsed = ui.parseScopeKeyUi('github.com|acct_a|Acme/App');
  assert.equal(parsed?.scopeKey, scopeA);
  assert.equal(parsed?.repo, 'acme/app');
  const mapVal = ui.extractScopedMapValue({ [scopeA]: { count: 7 } }, 'github.com|acct_a|Acme/App');
  assert.deepEqual(mapVal, { count: 7 });

  // 2. resolveActiveScopeKey must NOT fall back to bare repo when explicit scopeKey was deleted
  const resolvedDeletedSub = ui.resolveActiveScopeKey({
    config: {
      repos: [{ scopeKey: scopeB, repo: 'acme/app', gitHost: 'github.com', accountId: 'acct_b' }],
      subscriptions: [{ id: 'sub:deleted', scopeKey: 'github.com|acct_deleted|acme/app', repo: 'acme/app', conversationId: 'conv-1' }],
    },
    currentConversationId: 'conv-1',
    sessionScopeKey: 'github.com|acct_deleted|acme/app',
    sessionRepo: 'acme/app',
    initialFocus: null,
    workspaceContext: null,
  });
  assert.equal(resolvedDeletedSub, '');

  // 3. matchesRepoScope & buildBossTodos with scopeKey must reject unscoped #99 without requiring isAmbiguous
  const todos = ui.buildBossTodos({
    repo: 'acme/app',
    scopeKey: scopeA,
    tasks: [
      { repo: 'acme/app', number: 99, kind: 'issue', title: 'Unscoped', state: 'open', labels: ['stage:blocked'], stage: 'stage:blocked', updated_at_ms: 1000 },
      { repo: 'acme/app', scope_key: scopeA, number: 100, kind: 'issue', title: 'Scoped A', state: 'open', labels: ['stage:blocked'], stage: 'stage:blocked', updated_at_ms: 1000 },
    ],
    subscriptions: [],
  });
  assert.deepEqual(todos.map((x) => x.number), [100]);

  // 4. resolveRepoSyncSummary without scopeKey reads unambiguous scoped syncStates and stays 0 when ambiguous
  const singleSummary = ui.resolveRepoSyncSummary({
    repo: 'acme/app',
    agentStates: [],
    subscriptions: [],
    syncStates: { [scopeA]: { last_poll_at: 12345 } },
    sidecar: { running: true, lastTickAt: 555 },
  });
  assert.equal(singleSummary.githubLastPollAt, 12345);
  const ambigSummary = ui.resolveRepoSyncSummary({
    repo: 'acme/app',
    agentStates: [],
    subscriptions: [],
    syncStates: { [scopeA]: { last_poll_at: 12345 }, [scopeB]: { last_poll_at: 67890 } },
    sidecar: { running: true, lastTickAt: 555 },
  });
  assert.equal(ambigSummary.githubLastPollAt, 0);

  // 5. BusinessFlowSheet mounted with scopeKey=scopeA: handleCreateSuccess & handleConfirmBaseline must accept res.repo='acme/app', res.scopeKey=scopeA
  const flowDraft = {
    flow: { id: 'checkout', title: 'Checkout Flow', goal: 'Complete checkout', status: 'draft', nodes: [], edges: [] },
    receiptPath: '',
    receiptError: '',
    receiptEvaluation: {
      flowId: 'checkout',
      status: 'unverified',
      isStale: false,
      hasFailed: false,
      currentCommitSha: null,
      receiptCommitSha: null,
      counts: { verified: 0, failed: 0, stale: 0, unverified: 0, totalNodes: 0 },
      nodes: {},
      nodeList: [],
    },
    inFlight: {
      hasConflicts: false,
      overlaps: [],
      itemCount: 0,
      nodes: {},
      edges: {},
      virtualAddedNodes: [],
      virtualRemovedNodes: [],
      virtualAddedEdges: [],
    },
    workingDiff: null,
  };
  const flowConfirmed = {
    ...flowDraft,
    flow: { ...flowDraft.flow, status: 'confirmed' },
  };
  const toolCalls = [];
  const callUiTool = async (name, args) => {
    toolCalls.push({ name, args });
    if (name === 'ui_get_business_flows') {
      return { ok: true, repo: 'acme/app', scopeKey: scopeA, localPath: '/tmp/ws-a', localPathMissing: false, flowsDirExists: true, flows: [], invalidFlows: [], impactParseErrors: [], hasConflicts: false };
    }
    if (name === 'ui_init_business_flow') {
      return { ok: true, repo: 'acme/app', scopeKey: scopeA, flowId: 'checkout', createdFlowId: 'checkout', flows: [flowDraft] };
    }
    if (name === 'ui_confirm_business_flow') {
      return { ok: true, repo: 'acme/app', scopeKey: scopeA, flowId: 'checkout', flows: [flowConfirmed] };
    }
    return { ok: true };
  };

  const mounted = await harness.mount(() =>
    ui.createElement(
      ui.ToastProvider,
      null,
      ui.createElement(
        ui.TooltipProvider,
        null,
        ui.createElement(ui.BusinessFlowSheet, {
          open: true,
          onOpenChange: () => {},
          repo: 'acme/app',
          scopeKey: scopeA,
          callUiTool,
        })
      )
    )
  );
  try {
    await new Promise((r) => setTimeout(r, 10));
    await flushMicrotasks(10);
    mounted.settle();

    // Empty state renders inline BusinessFlowCreateForm; submit blank draft (ui_init_business_flow)
    const idInput = mounted
      .findAll((n) => n.tag === 'input')
      .find((inp) => String(inp.props?.id || '').includes('-id'));
    assert.ok(idInput, 'flow-id input must render');
    mounted.changeValue(idInput, 'checkout');
    const submitInitBtn = mounted
      .findAll((n) => n.tag === 'button')
      .find((b) => /创建空白草案/.test(mounted.textOf(b)));
    assert.ok(submitInitBtn, '仅创建空白草案 button must render');
    mounted.clickElement(submitInitBtn);
    await new Promise((r) => setTimeout(r, 10));
    await flushMicrotasks(10);
    mounted.settle();

    const afterCreateText = mounted.textOf();
    assert.ok(afterCreateText.includes('已创建空白业务线草案 checkout'), 'handleCreateSuccess must update UI banner when scopeKey is set');
    assert.ok(afterCreateText.includes('Checkout Flow'), 'created flow must appear in BusinessFlowSheet');

    const confirmBtn = mounted
      .findAll((n) => n.tag === 'button')
      .find((b) => /确认基线/.test(mounted.textOf(b)));
    assert.ok(confirmBtn, '确认基线 button must render for draft flow');
    mounted.clickElement(confirmBtn);
    await new Promise((r) => setTimeout(r, 10));
    await flushMicrotasks(10);
    mounted.settle();

    assert.ok(mounted.textOf().includes('已确认业务线 checkout 基线'), 'handleConfirmBaseline must update UI banner when scopeKey is set');
    assert.ok(toolCalls.every((c) => c.args?.scopeKey === scopeA), 'All BusinessFlowSheet tool calls must pass scopeA');
  } finally {
    mounted.unmount();
  }
});
