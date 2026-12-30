import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli } from '../src/cli/run-cli.mjs';
import { drainChannelInbox, createChannelDispatchCoordinator } from '../src/shared/channels/channel-engine.mjs';
import { setChannelSecret } from '../src/shared/channels/secret-store.mjs';
import {
  createDefaultConfig,
  loadConfig,
  normalizeConfig,
  saveConfig,
  upsertChannelAccount,
  upsertSubscription,
  withConfigLock,
} from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import { executeDispatchTarget } from '../src/shared/dispatcher.mjs';
import {
  initFactoryRepository,
  syncFactoryLabels,
  syncMissingRepoLabels,
} from '../src/shared/factory-init.mjs';
import { extractItemSignals } from '../src/shared/factory-protocol.mjs';
import { buildScopeId } from '../src/shared/scope-key.mjs';
import {
  checkFactoryConfigDrift,
  getGhAuthCacheEntry,
  setGhAuthCacheEntry,
  syncItemDetails,
  syncRepo,
} from '../src/shared/github-sync.mjs';
import {
  getSidecarHealth,
  opApplyPreset,
  opImportFactory,
  opInitFactory,
  opListTasks,
  opReleaseSlot,
  opUpsertRepo,
  opUpsertRole,
} from '../src/shared/operations.mjs';
import { evaluateAndDispatchRepo, processDueRetries, runTickOnce } from '../src/shared/orchestrator.mjs';
import { selectDispatchTargets } from '../src/shared/pool-scheduler.mjs';
import {
  connectRepoSmart,
  getRememberedRepoLocalPath,
  importFactoryConfig,
} from '../src/shared/workspace.mjs';
import { acquireSidecarLock, createSidecarRunner } from '../src/sidecar/daemon.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

function makeTempEnv(prefix = 'gtd-m1-fix-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const cfgPath = path.join(dir, 'config.json');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const db = new DispatchDb(dbPath);
  const cleanup = () => {
    try {
      db.close();
    } catch {
      // ignore
    }
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { dir, dbPath, cfgPath, secretsPath, db, cleanup };
}

function makeControlSetup(env, overrides = {}) {
  const account = {
    id: overrides.accountId || 'chacct:slack:m1',
    provider: 'slack',
    label: 'Mock Team / Control',
    appId: 'A_M1_CTRL',
    workspaceId: 'T_M1',
    workspaceName: 'Mock Team',
    accountId: 'U_BOT_M1',
    botId: 'B_BOT_M1',
    accountName: 'Control',
    scopes: ['channels:read', 'chat:write', 'reactions:write'],
    tokenMask: 'xoxb-***1111',
    transportMode: 'polling',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  setChannelSecret(
    account.id,
    { botToken: 'xoxb-mock-m1-token', appId: account.appId },
    env.secretsPath
  );

  const sub = {
    id: overrides.subId || 'sub:acme__m1:control',
    repo: 'acme/m1',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    routeMode: 'per-role',
    conversationId: overrides.conversationId !== undefined ? overrides.conversationId : 'conv-m1-ctrl',
    maxConcurrent: 1,
    model: 'inherit',
    fallbackModels: [],
    playbookPath: '',
    promptTemplate: '',
    cooldownSec: 0,
    rules: {
      itemKinds: ['issue'],
      allLabels: [],
      anyLabels: [],
      excludeLabels: [],
      wakeAgentIds: [],
      watchMentions: [],
      allowSelfWakeMarkers: false,
      respectLeases: false,
      bestOf2Enabled: false,
      bestOf2Slots: [],
    },
    poolMembers: [],
    humanChannel: {
      enabled: true,
      provider: 'slack',
      accountId: account.id,
      channelId: overrides.channelId || 'C_M1_MAIN',
      channelName: 'ctrl-m1',
      triggerMode: 'mention',
      triggerKeywords: [],
      notifyOnEscalation: true,
      ackReaction: false,
      maxAutomatedHops: 4,
    },
  };

  const cfg = normalizeConfig({
    dispatchEnabled: true,
    repos: [{ repo: 'acme/m1', localPath: env.dir, enabled: true }],
    subscriptions: [sub],
    channelAccounts: [account],
  });

  return { cfg, sub, account };
}

test('P0-6: Sidecar stop() awaits in-flight dispatch within grace window, and releases both inbox + dispatch_log when past grace', async () => {
  const envGrace = makeTempEnv('gtd-p06-grace-');
  let verifyDbGrace = null;
  try {
    const { cfg, sub } = makeControlSetup(envGrace);
    saveConfig(cfg, envGrace.cfgPath);
    envGrace.db.enqueueChannelInbox(
      {
        eventKey: 'ch:slack:grace-1',
        subscriptionId: sub.id,
        provider: 'slack',
        channelId: 'C_M1_MAIN',
        threadId: 'T1',
        messageId: '1700000001.000100',
        senderId: 'U1',
        senderName: 'Alice',
        textPreview: 'finish within grace',
        prompt: 'finish within grace',
        matchedReason: 'mention',
        status: 'pending',
      },
      Date.now() - 50
    );

    const coord = createChannelDispatchCoordinator();
    let started = false;
    let dbClosed = false;
    const runner = createSidecarRunner({
      loadConfigFn: () => cfg,
      getDbFn: () => {
        if (dbClosed) throw new Error('DB closed');
        return envGrace.db;
      },
      closeDbFn: () => {
        dbClosed = true;
        envGrace.db.close();
      },
      runTickFn: async () => ({ skipped: true }),
      pollChannelsFn: async (db, loadedCfg, opts) => {
        await drainChannelInbox(db, loadedCfg, {
          subscriptionId: sub.id,
          awaitCompletion: opts.awaitInboxDrain,
          coordinator: opts.dispatchCoordinator,
          secretsPath: opts.secretsPath || envGrace.secretsPath,
          fetchFn: async () => ({ ok: true, status: 200, headers: new Map(), json: async () => ({ ok: true }) }),
          execFn: async () => {
            started = true;
            await new Promise((r) => setTimeout(r, 60));
            return { stdout: 'ok', stderr: '' };
          },
        });
        return [];
      },
      configPath: envGrace.cfgPath,
      secretsPath: envGrace.secretsPath,
      dispatchCoordinator: coord,
      stopGraceMs: 1000,
      configWatchIntervalMs: 0,
      sleepWatchIntervalMs: 0,
      socketReconcileIntervalMs: 0,
      factoryRefreshIntervalMs: 0,
      userSyncIntervalMs: 0,
      unrefTimers: true,
    });

    runner.start();
    for (let i = 0; i < 40 && !started; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(started, true);

    await runner.stop({ closeDb: true });
    assert.equal(dbClosed, true);
    assert.equal(coord.activeCount(), 0);

    verifyDbGrace = new DispatchDb(envGrace.dbPath);
    assert.equal(verifyDbGrace.getChannelInboxByEventKey('ch:slack:grace-1').status, 'sent');
    assert.equal(verifyDbGrace.getDispatchByEventKey('ch:slack:grace-1').status, 'sent');
  } finally {
    verifyDbGrace?.close();
    envGrace.cleanup();
  }

  // Case B: hanging execFn exceeds stopGraceMs -> resets BOTH channel_inbox and dispatch_log, and reopenClaimed recovers
  const envHang = makeTempEnv('gtd-p06-hang-');
  let verifyDbHang = null;
  try {
    const { cfg, sub } = makeControlSetup(envHang);
    saveConfig(cfg, envHang.cfgPath);
    envHang.db.enqueueChannelInbox(
      {
        eventKey: 'ch:slack:hang-1',
        subscriptionId: sub.id,
        provider: 'slack',
        channelId: 'C_M1_MAIN',
        threadId: 'T1',
        messageId: '1700000002.000100',
        senderId: 'U1',
        senderName: 'Alice',
        textPreview: 'hang past grace',
        prompt: 'hang past grace',
        matchedReason: 'mention',
        status: 'pending',
      },
      Date.now() - 50
    );

    const coord = createChannelDispatchCoordinator();
    let startedHang = false;
    const runner = createSidecarRunner({
      loadConfigFn: () => cfg,
      getDbFn: () => envHang.db,
      closeDbFn: () => envHang.db.close(),
      runTickFn: async () => ({ skipped: true }),
      pollChannelsFn: async (db, loadedCfg, opts) => {
        await drainChannelInbox(db, loadedCfg, {
          subscriptionId: sub.id,
          awaitCompletion: opts.awaitInboxDrain,
          coordinator: opts.dispatchCoordinator,
          secretsPath: opts.secretsPath || envHang.secretsPath,
          fetchFn: async () => ({ ok: true, status: 200, headers: new Map(), json: async () => ({ ok: true }) }),
          execFn: () => {
            startedHang = true;
            return new Promise(() => {});
          },
        });
        return [];
      },
      configPath: envHang.cfgPath,
      secretsPath: envHang.secretsPath,
      dispatchCoordinator: coord,
      stopGraceMs: 80,
      configWatchIntervalMs: 0,
      sleepWatchIntervalMs: 0,
      socketReconcileIntervalMs: 0,
      factoryRefreshIntervalMs: 0,
      userSyncIntervalMs: 0,
      unrefTimers: true,
    });

    runner.start();
    for (let i = 0; i < 40 && !startedHang; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(startedHang, true);

    await runner.stop({ closeDb: true });

    verifyDbHang = new DispatchDb(envHang.dbPath);
    assert.equal(verifyDbHang.getChannelInboxByEventKey('ch:slack:hang-1').status, 'pending');
    const logRow = verifyDbHang.getDispatchByEventKey('ch:slack:hang-1');
    assert.equal(logRow.status, 'failed');
    assert.equal(logRow.next_retry_at, 0);
    assert.equal(logRow.detail, 'released_on_shutdown');

    // Also test reopenClaimed=true in dispatcher.mjs on an orphaned 'claimed' row
    verifyDbHang.claimDispatchEvent({
      eventKey: 'ch:slack:orphan-claimed',
      subscriptionId: sub.id,
      scopeKey: `github.com|default|${sub.repo}`,
      repo: sub.repo,
      number: 0,
      unit: sub.unit,
      slot: 'channel',
    });
    const reopenRes = await executeDispatchTarget(verifyDbHang, cfg, {
      subscription: sub,
      target: { status: 'ready', slot: 'channel', routeMode: 'per-role', unit: sub.unit, conversationId: sub.conversationId },
      item: { repo: sub.repo, number: 0, title: 'Channel msg', labels: [] },
      eventKey: 'ch:slack:orphan-claimed',
      promptOverride: 'recover claimed row',
      ignoreCooldown: true,
      reopenClaimed: true,
      execFn: async () => ({ stdout: 'ok', stderr: '' }),
    });
    assert.equal(reopenRes.status, 'sent');
    assert.equal(reopenRes.dispatched, true);
  } finally {
    verifyDbHang?.close();
    envHang.cleanup();
  }
});

test('P0-7: deleteSubscriptionData and replaceExisting preset/init purge dispatch_log including same-ID replacements', async () => {
  const env = makeTempEnv('gtd-p07-');
  try {
    const repo = 'acme/p07';
    const subId = 'sub:acme__p07:coder';
    const cfg = normalizeConfig({
      dispatchEnabled: true,
      repos: [{ repo, localPath: env.dir, enabled: true }],
      subscriptions: [
        {
          id: subId,
          repo,
          unit: 'Coder',
          role: 'worker',
          routeMode: 'ephemeral',
          rules: { itemKinds: ['issue'], matchAllOpen: true },
        },
      ],
    });
    saveConfig(cfg, env.cfgPath);

    env.db.upsertRepoItem({
      scopeKey: `github.com|default|${repo}`,
      repo,
      number: 7,
      kind: 'issue',
      title: 'Re-create test',
      state: 'open',
      labels: [],
      updated_at_ms: 1000,
    });
    setGhAuthCacheEntry(env.db, '', { ok: true, login: 'alice', checkedAt: Date.now() });

    const execCalls = [];
    const execFn = async () => {
      execCalls.push(1);
      return { stdout: JSON.stringify({ conversationId: `conv-${execCalls.length}` }), stderr: '' };
    };

    const d1 = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], { nowMs: 1000, execFn });
    assert.equal(d1.dispatched[0].status, 'sent');
    assert.ok(env.db.getDispatchByEventKey(`rule:${subId}:github.com|default|${repo}#7:e1`));

    // Apply preset with replaceExisting=true (same deterministic subId!)
    const presetRes = await opApplyPreset(env.db, cfg, {
      repo,
      preset: 'simple',
      replaceExisting: true,
      configPath: env.cfgPath,
    });
    assert.equal(env.db.getDispatchByEventKey(`rule:${subId}:github.com|default|${repo}#7:e1`), null);
    assert.equal(env.db.getLabelEpoch(subId, `github.com|default|${repo}`, 7, 'stage_rule').epoch, 0);

    // Re-evaluating dispatches :e1 cleanly instead of already_processed
    const d2 = await evaluateAndDispatchRepo(env.db, presetRes.config, presetRes.config.repos[0], {
      nowMs: 2000,
      execFn,
    });
    assert.equal(d2.dispatched[0].status, 'sent');
    assert.equal(execCalls.length, 2);

    // Also test opInitFactory replaceExisting=true purges dispatch_log
    const initRes = await opInitFactory(env.db, presetRes.config, {
      repo,
      localPath: env.dir,
      syncLabels: false,
      writeScaffold: false,
      applySubscriptions: true,
      replaceExisting: true,
      configPath: env.cfgPath,
    });
    assert.equal(env.db.getDispatchByEventKey(`rule:${subId}:github.com|default|${repo}#7:e1`), null);
    assert.ok(initRes.importedSubscriptions.length === 5);
  } finally {
    env.cleanup();
  }
});

test('P0-8: ch: rows do not starve GitHub retries, scheduleRetry=false sets next_retry_at=0, and dismiss clears ch: retry', async () => {
  const env = makeTempEnv('gtd-p08-');
  try {
    const { cfg, sub } = makeControlSetup(env);
    const ghSub = {
      id: 'sub:acme__m1:worker',
      repo: 'acme/m1',
      unit: 'Worker',
      role: 'worker',
      routeMode: 'per-role',
      conversationId: 'conv-w1',
      cooldownSec: 0,
      rules: { itemKinds: ['issue'], allLabels: ['stage:work'], respectLeases: false },
    };
    cfg.subscriptions.push(ghSub);

    const t0 = 1_700_000_000_000;
    env.db.upsertRepoItem({
      scopeKey: 'github.com|default|acme/m1',
      repo: 'acme/m1',
      number: 99,
      kind: 'issue',
      title: 'Must not starve',
      state: 'open',
      labels: ['stage:work'],
      stage: 'stage:work',
      updated_at_ms: t0,
    });

    // Seed 20 failed ch: rows with due next_retry_at (simulating legacy/external rows)
    for (let i = 0; i < 20; i += 1) {
      const evKey = `ch:slack:starve-${i}`;
      env.db.claimDispatchEvent({
        eventKey: evKey,
        subscriptionId: sub.id,
        scopeKey: 'github.com|default|acme/m1',
        repo: 'acme/m1',
        number: 0,
        unit: 'Control',
        slot: 'channel',
        nowMs: t0,
      });
      env.db.updateDispatchStatus(evKey, 'failed', { nextRetryAt: t0 + 1000, retryCount: 1 }, t0);
    }

    // Seed 1 failed GitHub task with later next_retry_at
    const ghEv = `rule:${ghSub.id}:github.com|default|acme/m1#99:e1`;
    env.db.claimDispatchEvent({
      eventKey: ghEv,
      subscriptionId: ghSub.id,
      scopeKey: 'github.com|default|acme/m1',
      repo: 'acme/m1',
      number: 99,
      unit: 'Worker',
      slot: 'default',
      nowMs: t0,
    });
    env.db.updateDispatchStatus(ghEv, 'failed', { nextRetryAt: t0 + 5000, retryCount: 1 }, t0);

    const pending = env.db.listPendingRetries(t0 + 10_000, 15);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].event_key, ghEv);

    const retried = await processDueRetries(env.db, cfg, {
      nowMs: t0 + 10_000,
      execFn: async () => ({ stdout: 'ok', stderr: '' }),
    });
    assert.equal(retried.length, 1);
    assert.equal(retried[0].status, 'sent');

    // scheduleRetry: false sets next_retry_at = 0
    const noRetryRes = await executeDispatchTarget(env.db, cfg, {
      subscription: sub,
      target: { status: 'ready', slot: 'channel', routeMode: 'per-role', unit: 'Control', conversationId: 'conv-m1-ctrl' },
      item: { repo: 'acme/m1', number: 0, title: 'Chan', labels: [] },
      eventKey: 'ch:slack:no-retry',
      promptOverride: 'hi',
      scheduleRetry: false,
      nowMs: t0,
      execFn: async () => {
        throw new Error('ipc failed');
      },
    });
    assert.equal(noRetryRes.status, 'failed');
    assert.equal(noRetryRes.scheduled, false);
    assert.equal(noRetryRes.nextRetryAt, 0);
    assert.equal(env.db.getDispatchByEventKey('ch:slack:no-retry').next_retry_at, 0);

    // dismissChannelInboxItem and dismissChannelInboxForSubscription clear next_retry_at on matching ch: rows
    const { row: inboxRow1 } = env.db.enqueueChannelInbox(
      {
        eventKey: 'ch:slack:starve-0',
        subscriptionId: sub.id,
        provider: 'slack',
        channelId: 'C_M1_MAIN',
        messageId: '1700000010.000100',
        prompt: 'dismiss one',
      },
      t0
    );
    env.db.dismissChannelInboxItem(inboxRow1.id, t0 + 100);
    assert.equal(env.db.getDispatchByEventKey('ch:slack:starve-0').next_retry_at, 0);

    env.db.enqueueChannelInbox(
      {
        eventKey: 'ch:slack:starve-1',
        subscriptionId: sub.id,
        provider: 'slack',
        channelId: 'C_M1_MAIN',
        messageId: '1700000011.000100',
        prompt: 'dismiss sub',
      },
      t0
    );
    env.db.dismissChannelInboxForSubscription(sub.id, t0 + 200);
    assert.equal(env.db.getDispatchByEventKey('ch:slack:starve-1').next_retry_at, 0);
  } finally {
    env.cleanup();
  }
});

test('P1-3 & P1-22: clearChannelCursorError and upsertChannelMessages source preservation', () => {
  const env = makeTempEnv('gtd-p13-p122-');
  try {
    env.db.upsertChannelCursor('sub:1', 'slack', 'C1', { cursor: '100.1', lastError: 'bad_auth' });
    env.db.upsertChannelCursor('sub:1', 'slack', 'C2', { cursor: '100.2', lastError: 'not_in_channel' });
    assert.equal(env.db.clearChannelCursorError('sub:1', 'slack', 'C1'), 1);
    assert.equal(env.db.getChannelCursor('sub:1', 'slack', 'C1').last_error, '');
    assert.equal(env.db.getChannelCursor('sub:1', 'slack', 'C2').last_error, 'not_in_channel');
    assert.equal(env.db.clearChannelCursorError('sub:1'), 2);
    assert.equal(env.db.getChannelCursor('sub:1', 'slack', 'C2').last_error, '');

    // P1-22: preserve raw.source = 'ui_sent' when incoming refresh lacks source
    env.db.upsertChannelMessages('sub:1', 'slack', 'C1', [
      {
        messageId: '1700000100.000100',
        senderId: 'U_BOT',
        senderName: 'Control',
        isBot: true,
        direction: 'outbound',
        text: 'Human via UI',
        raw: { source: 'ui_sent', ts: '1700000100.000100' },
        createdAtMs: 1000,
      },
    ]);
    env.db.upsertChannelMessages('sub:1', 'slack', 'C1', [
      {
        messageId: '1700000100.000100',
        senderId: 'U_BOT',
        senderName: 'Control Bot',
        isBot: true,
        direction: 'inbound',
        text: 'Human via UI',
        raw: { ts: '1700000100.000100', bot_id: 'B1' },
        createdAtMs: 1000,
      },
    ]);
    const msgs = env.db.listChannelMessages({ subscriptionId: 'sub:1', provider: 'slack', channelId: 'C1' });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].raw.source, 'ui_sent');
    assert.equal(msgs[0].raw.bot_id, 'B1');
  } finally {
    env.cleanup();
  }
});

test('P1-13: upsertSubscription with ensureUniqueId allocates unique IDs for new roles without id', () => {
  const cfg = createDefaultConfig();
  const expectedBase = `sub:${buildScopeId('github.com|default|acme/app')}:reviewer`;
  const first = upsertSubscription(
    cfg,
    { repo: 'acme/app', unit: 'Reviewer', role: 'custom' },
    { ensureUniqueId: true }
  );
  assert.equal(first.subscription.id, expectedBase);

  const second = upsertSubscription(
    first.config,
    { repo: 'acme/app', unit: 'Reviewer', role: 'custom' },
    { ensureUniqueId: true }
  );
  assert.notEqual(second.subscription.id, first.subscription.id);
  assert.ok(second.subscription.id.startsWith(`${expectedBase}-`));
  assert.equal(second.config.subscriptions.length, 2);
});

test('P1-19: importFactoryConfig preserves localPath/alias, connectRepoSmart downgrades non-404, opImportFactory resolves & remembers localPath', async () => {
  const env = makeTempEnv('gtd-p119-');
  try {
    const repoDir = path.join(env.dir, 'my-repo');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'factory'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, '.git', 'config'),
      '[remote "origin"]\n\turl = git@github.com:acme/keep-props.git\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, 'factory', 'config.json'),
      JSON.stringify({
        version: '3.0.0',
        repo: 'acme/keep-props',
        units: { control: { id: 'Control', github: 'alice' } },
      }),
      'utf8'
    );

    const existingCfg = normalizeConfig({
      repos: [
        {
          repo: 'acme/keep-props',
          alias: 'My Custom Alias',
          localPath: '/existing/checkout/path',
          enabled: true,
        },
      ],
    });

    // Remote import (no localPath) must preserve existingRepo.localPath and custom alias
    const remoteImport = await importFactoryConfig(existingCfg, {
      repo: 'acme/keep-props',
      configPath: env.cfgPath,
      execFn: async () => ({
        stdout: JSON.stringify({
          version: '3.0.0',
          repo: 'acme/keep-props',
          units: { control: { id: 'Control', github: 'alice' } },
        }),
        stderr: '',
      }),
    });
    assert.equal(remoteImport.repo.localPath, '/existing/checkout/path');
    assert.equal(remoteImport.repo.alias, 'My Custom Alias');

    // connectRepoSmart downgrades non-404 error (e.g. 500) to plain repo with factoryProbeError/syncError
    const smartRes = await connectRepoSmart(env.db, createDefaultConfig(), {
      repo: 'acme/probe-err',
      configPath: env.cfgPath,
      sync: false,
      execFn: async () => {
        const err = new Error('HTTP 500 Internal Server Error');
        err.stderr = 'HTTP 500 Internal Server Error';
        throw err;
      },
    });
    assert.equal(smartRes.mode, 'plain');
    assert.equal(smartRes.repo.repo, 'acme/probe-err');
    assert.match(smartRes.factoryProbeError, /500/);
    assert.match(smartRes.syncError, /500/);

    // opImportFactory with --repo (no --localPath) resolves localPath via hostPaths and remembers it
    const opRes = await opImportFactory(env.db, createDefaultConfig(), {
      repo: 'acme/keep-props',
      hostPaths: [repoDir],
      configPath: env.cfgPath,
    });
    assert.equal(opRes.applied, true);
    assert.equal(opRes.repo.localPath, repoDir);
    assert.equal(getRememberedRepoLocalPath(env.db, 'acme/keep-props'), repoDir);
  } finally {
    env.cleanup();
  }
});

test('P1-20a: deferred label_epochs commit retries unconfigured/skipped_leased/cooldown cleanly on next tick', async () => {
  const env = makeTempEnv('gtd-p120a-');
  try {
    const repo = 'acme/p120a';
    const subId = 'sub:acme__p120a:judge';
    const sub = {
      id: subId,
      repo,
      name: 'Judge',
      unit: 'Judge',
      role: 'judge',
      enabled: true,
      routeMode: 'per-role',
      conversationId: '', // initially unconfigured!
      cooldownSec: 30,
      rules: { itemKinds: ['issue'], allLabels: ['stage:judge'], respectLeases: true },
    };
    let cfg = normalizeConfig({
      dispatchEnabled: true,
      repos: [{ repo, enabled: true }],
      subscriptions: [sub],
    });
    const t0 = 1_700_000_000_000;
    env.db.upsertRepoItem(
      {
        scopeKey: `github.com|default|${repo}`,
        repo,
        number: 11,
        kind: 'issue',
        title: 'Deferred epoch item',
        state: 'open',
        labels: ['stage:judge'],
        stage: 'stage:judge',
        updated_at_ms: t0,
      },
      t0
    );

    // Tick 1: unconfigured -> label_epochs must stay is_active=0
    const tick1 = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], { nowMs: t0 });
    assert.equal(tick1.dispatched[0].status, 'unconfigured');
    assert.equal(env.db.getLabelEpoch(subId, `github.com|default|${repo}`, 11, 'stage_rule').is_active, 0);

    // Bind window, but add active lease -> skipped_leased, still is_active=0
    cfg.subscriptions[0].conversationId = 'conv-judge-1';
    const leasePayload = {
      issue: 11,
      slot: 'default',
      unit: 'Judge',
      nonce: 'n-p120a',
      status: 'active',
      acquiredAt: new Date(t0).toISOString(),
      expiresAt: new Date(t0 + 60_000).toISOString(),
    };
    env.db.upsertRepoEvents(`github.com|default|${repo}`, 11, [
      {
        event_uid: 'c1',
        author_login: 'alice',
        body: `<!-- factory:lease ${JSON.stringify(leasePayload)} -->`,
        created_at_ms: t0,
      },
    ]);
    const tick2 = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], { nowMs: t0 + 10_000 });
    assert.equal(tick2.dispatched[0].status, 'skipped_leased');
    assert.equal(env.db.getLabelEpoch(subId, `github.com|default|${repo}`, 11, 'stage_rule').is_active, 0);

    // After lease expires -> :e1 reopens prevLog('unconfigured') and dispatches!
    const sent = [];
    const tick3 = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: t0 + 120_000,
      execFn: async (_b, args) => {
        sent.push(args);
        return { stdout: 'ok', stderr: '' };
      },
    });
    assert.equal(tick3.dispatched[0].status, 'sent');
    assert.equal(sent.length, 1);
    assert.equal(env.db.getLabelEpoch(subId, `github.com|default|${repo}`, 11, 'stage_rule').is_active, 1);
    assert.equal(env.db.getLabelEpoch(subId, `github.com|default|${repo}`, 11, 'stage_rule').epoch, 1);

    // Also test cooldown deferral on stage re-entry
    env.db.upsertRepoItem(
      { scopeKey: `github.com|default|${repo}`, repo, number: 11, kind: 'issue', title: 'Exit stage', state: 'open', labels: ['stage:work'], updated_at_ms: t0 + 125_000 },
      t0 + 125_000
    );
    await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], { nowMs: t0 + 125_000 });
    assert.equal(env.db.getLabelEpoch(subId, `github.com|default|${repo}`, 11, 'stage_rule').is_active, 0);

    // Rapid re-entry within 30s cooldown -> status 'cooldown', is_active remains 0
    env.db.upsertRepoItem(
      { scopeKey: `github.com|default|${repo}`, repo, number: 11, kind: 'issue', title: 'Re-enter in cooldown', state: 'open', labels: ['stage:judge'], updated_at_ms: t0 + 130_000 },
      t0 + 130_000
    );
    const tickCooldown = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], { nowMs: t0 + 130_000 });
    assert.equal(tickCooldown.dispatched[0].status, 'cooldown');
    assert.equal(env.db.getLabelEpoch(subId, `github.com|default|${repo}`, 11, 'stage_rule').is_active, 0);

    // Once cooldown elapses -> :e2 dispatches automatically on next tick!
    const tickAfterCooldown = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: t0 + 160_000,
      execFn: async (_b, args) => {
        sent.push(args);
        return { stdout: 'ok', stderr: '' };
      },
    });
    assert.equal(tickAfterCooldown.dispatched[0].status, 'sent');
    assert.equal(sent.length, 2);
    assert.equal(env.db.getLabelEpoch(subId, `github.com|default|${repo}`, 11, 'stage_rule').epoch, 2);
  } finally {
    env.cleanup();
  }
});

test('P1-20b: partial role upsert preserves humanChannel, description, conversationId, and sibling rules', () => {
  const env = makeTempEnv('gtd-p120b-');
  try {
    const subId = 'sub:acme__p120b:control';
    const initial = opUpsertRole(
      createDefaultConfig(),
      {
        id: subId,
        repo: 'acme/p120b',
        unit: 'Control',
        role: 'control',
        description: 'Keep description',
        conversationId: 'conv-keep',
        rules: {
          itemKinds: ['issue'],
          allLabels: ['stage:spec'],
          anyLabels: ['P0', 'P1'],
          wakeAgentIds: ['control'],
        },
        humanChannel: {
          enabled: true,
          provider: 'slack',
          accountId: 'chacct:slack:1',
          channelId: 'C_KEEP',
          channelName: 'ctrl-room',
          triggerMode: 'keyword',
          triggerKeywords: ['deploy'],
        },
      },
      { configPath: env.cfgPath }
    );
    assert.equal(initial.subscription.humanChannel.channelId, 'C_KEEP');
    assert.equal(initial.subscription.description, 'Keep description');

    // Partial update: omit repo, unit, humanChannel, description, and only patch model + rules.allLabels
    const updated = opUpsertRole(
      initial.config,
      {
        id: subId,
        model: 'pro',
        rules: { allLabels: ['stage:human-gate'] },
      },
      { configPath: env.cfgPath }
    );
    assert.equal(updated.subscription.repo, 'acme/p120b');
    assert.equal(updated.subscription.unit, 'Control');
    assert.equal(updated.subscription.model, 'pro');
    assert.equal(updated.subscription.description, 'Keep description');
    assert.equal(updated.subscription.conversationId, 'conv-keep');
    assert.equal(updated.subscription.humanChannel.enabled, true);
    assert.equal(updated.subscription.humanChannel.channelId, 'C_KEEP');
    assert.deepEqual(updated.subscription.humanChannel.triggerKeywords, ['deploy']);
    assert.deepEqual(updated.subscription.rules.allLabels, ['stage:human-gate']);
    assert.deepEqual(updated.subscription.rules.anyLabels, ['P0', 'P1']);
    assert.deepEqual(updated.subscription.rules.wakeAgentIds, ['control']);
  } finally {
    env.cleanup();
  }
});

test('P1-20c: loadConfig throws on corrupt file, withConfigLock serializes concurrent updates, daemon reloads after await', async () => {
  const env = makeTempEnv('gtd-p120c-');
  try {
    fs.writeFileSync(env.cfgPath, '{not-valid-json', 'utf8');
    assert.throws(() => loadConfig(env.cfgPath));

    saveConfig(createDefaultConfig(), env.cfgPath);
    await Promise.all([
      withConfigLock(
        async () => {
          const c = loadConfig(env.cfgPath);
          await new Promise((r) => setTimeout(r, 25));
          saveConfig({ ...c, defaultModel: 'pro' }, env.cfgPath);
        },
        { configPath: env.cfgPath }
      ),
      withConfigLock(
        async () => {
          const c = loadConfig(env.cfgPath);
          saveConfig({ ...c, dispatchEnabled: true }, env.cfgPath);
        },
        { configPath: env.cfgPath }
      ),
    ]);
    const merged = loadConfig(env.cfgPath);
    assert.equal(merged.defaultModel, 'pro');
    assert.equal(merged.dispatchEnabled, true);

    // Daemon avatar sync must reload config under lock after network await
    const { cfg, account } = makeControlSetup(env);
    saveConfig(cfg, env.cfgPath);
    let concurrentEditDone = false;
    const runner = createSidecarRunner({
      loadConfigFn: () => loadConfig(env.cfgPath),
      getDbFn: () => env.db,
      closeDbFn: () => {},
      runTickFn: async () => ({ skipped: true }),
      pollChannelsFn: async () => [],
      configPath: env.cfgPath,
      secretsPath: env.secretsPath,
      configWatchIntervalMs: 0,
      sleepWatchIntervalMs: 0,
      socketReconcileIntervalMs: 0,
      factoryRefreshIntervalMs: 0,
      userSyncIntervalMs: 60_000,
      unrefTimers: true,
      syncWorkspaceUsersFn: async () => {
        // Simulate an external concurrent config edit while network await is in flight
        if (!concurrentEditDone) {
          concurrentEditDone = true;
          await withConfigLock(
            () => {
              const latest = loadConfig(env.cfgPath);
              saveConfig({ ...latest, defaultModel: 'flash_lite' }, env.cfgPath);
            },
            { configPath: env.cfgPath }
          );
        }
        return [
          {
            id: account.accountId,
            name: 'control',
            display_name: 'Control',
            avatar_url: 'https://avatars.slack-edge.com/2026/new_avatar_72.png',
          },
        ];
      },
      fetchFn: async () => ({
        ok: true,
        status: 200,
        headers: { get: () => 'image/png' },
        arrayBuffer: async () => Buffer.from([137, 80, 78, 71]),
      }),
    });
    runner.start();
    await new Promise((r) => setTimeout(r, 80));
    await runner.stop({ closeDb: false });

    const finalCfg = loadConfig(env.cfgPath);
    assert.equal(finalCfg.defaultModel, 'flash_lite');
    assert.equal(
      finalCfg.channelAccounts[0].avatarUrl,
      'https://avatars.slack-edge.com/2026/new_avatar_72.png'
    );
  } finally {
    env.cleanup();
  }
});

test('P1-20d: ephemeral selectDispatchTargets respects active GitHub leases and local occupancy', () => {
  const env = makeTempEnv('gtd-p120d-');
  try {
    const sub = {
      id: 'sub:acme__ephem:planner',
      repo: 'acme/ephem',
      unit: 'Planner',
      role: 'planner',
      routeMode: 'ephemeral',
      maxConcurrent: 3,
      rules: { respectLeases: true },
    };
    const item = { scope_key: 'github.com|default|acme/ephem', repo: 'acme/ephem', number: 12, kind: 'issue', state: 'open', labels: ['stage:plan'] };
    const t0 = Date.parse('2026-12-17T08:00:00Z');
    const sigLeased = extractItemSignals(
      item,
      [
        {
          body: `<!-- factory:lease ${JSON.stringify({
            issue: 12,
            slot: 'default',
            unit: 'Planner',
            nonce: 'n-p120d',
            status: 'active',
            acquiredAt: '2026-12-17T08:00:00Z',
            expiresAt: '2026-12-17T08:45:00Z',
          })} -->`,
        },
      ],
      t0 + 60_000
    );
    const rLeased = selectDispatchTargets(env.db, sub, item, sigLeased, { nowMs: t0 + 60_000 });
    assert.equal(rLeased.targets[0].status, 'skipped_leased');

    env.db.acquireOccupancy({
      memberId: `ephemeral:${sub.id}`,
      subscriptionId: sub.id,
      scopeKey: item.scope_key,
      repo: item.repo,
      number: item.number,
      slot: 'default',
      unit: 'Planner',
      nowMs: t0,
    });
    const rOccupied = selectDispatchTargets(env.db, sub, item, {}, { nowMs: t0 + 1000 });
    assert.equal(rOccupied.targets[0].status, 'skipped_occupied');
  } finally {
    env.cleanup();
  }
});

test('P1-20e: getSidecarHealth scales TTL with pollIntervalSec, checks PID liveness, and daemon refreshes heartbeat', async () => {
  const env = makeTempEnv('gtd-p120e-');
  try {
    const now = Date.now();
    env.db.setKv(
      'sidecar_heartbeat',
      { pid: process.pid, running: true, status: 'ok', updatedAt: now - 150_000 },
      now - 150_000
    );
    // With pollIntervalSec=300 (TTL=600s) and alive PID -> healthy!
    const healthy = getSidecarHealth(env.db, { cfg: { pollIntervalSec: 300 } });
    assert.equal(healthy.stale, false);
    assert.equal(healthy.running, true);

    // Dead PID -> stale regardless of recent updatedAt
    env.db.setKv(
      'sidecar_heartbeat',
      { pid: 99999999, running: true, status: 'ok', updatedAt: now },
      now
    );
    const dead = getSidecarHealth(env.db, { cfg: { pollIntervalSec: 300 } });
    assert.equal(dead.stale, true);
    assert.equal(dead.running, false);

    // Daemon sleepWatch check refreshes heartbeat updatedAt
    env.db.setKv(
      'sidecar_heartbeat',
      { pid: process.pid, running: true, status: 'ok', updatedAt: 1000 },
      1000
    );
    const runner = createSidecarRunner({
      loadConfigFn: () => createDefaultConfig(),
      getDbFn: () => env.db,
      closeDbFn: () => {},
      runTickFn: async () => ({ skipped: true }),
      pollChannelsFn: async () => [],
      configPath: env.cfgPath,
      configWatchIntervalMs: 0,
      sleepWatchIntervalMs: 0,
      socketReconcileIntervalMs: 0,
      factoryRefreshIntervalMs: 0,
      userSyncIntervalMs: 0,
      unrefTimers: true,
    });
    runner.start();
    runner.checkSleepDriftNow();
    await runner.stop({ closeDb: false });
    const refreshed = env.db.getKv('sidecar_heartbeat', null);
    assert.ok(refreshed.updatedAt > 1000);
  } finally {
    env.cleanup();
  }
});

test('P1-20f: syncItemDetails paginates issue comments past 100', async () => {
  const env = makeTempEnv('gtd-p120f-');
  try {
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      user: { login: 'alice', type: 'User' },
      body: `comment ${i + 1}`,
      created_at: '2026-12-17T01:00:00Z',
    }));
    const page2 = [
      {
        id: 101,
        user: { login: 'bob', type: 'User' },
        body: '<!-- wake:worker:page2 -->\nLate comment on page 2',
        created_at: '2026-12-17T02:00:00Z',
      },
    ];
    const requestedUrls = [];
    const res = await syncItemDetails(
      env.db,
      'acme/big-comments',
      {
        number: 55,
        title: 'Many comments',
        state: 'open',
        user: { login: 'alice' },
        labels: ['stage:work'],
        updated_at: '2026-12-17T02:00:00Z',
      },
      {
        execFn: async (_bin, args) => {
          const url = String(args.find((a) => String(a).includes('/comments')) || '');
          requestedUrls.push(url);
          if (url.includes('page=2')) {
            return { stdout: `HTTP/2 200 OK\r\n\r\n${JSON.stringify(page2)}`, stderr: '' };
          }
          return { stdout: `HTTP/2 200 OK\r\nETag: "c1"\r\n\r\n${JSON.stringify(page1)}`, stderr: '' };
        },
      }
    );
    assert.equal(requestedUrls.length, 2);
    assert.equal(res.events.length, 101);
    assert.ok(res.events.some((e) => e.body.includes('wake:worker:page2')));
  } finally {
    env.cleanup();
  }
});

test('P1-20g & P2-9 & P2-10: CLI validation, repo localPath memory, gh auth fallback, and boolean/conversation parsing', async () => {
  closeSharedDb();
  const env = makeTempEnv('gtd-p120g-p29-p210-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dir;
  try {
    // P1-20g: invalid localPath rejected; valid localPath remembered via CLI repo upsert
    assert.throws(
      () => opUpsertRepo(createDefaultConfig(), { repo: 'acme/r1', localPath: '/nonexistent/dir/xyz' }, { db: env.db, configPath: env.cfgPath }),
      /不存在/
    );
    const validRepoDir = path.join(env.dir, 'valid-repo');
    fs.mkdirSync(validRepoDir, { recursive: true });
    await runCli(['repo', 'upsert', '--repo', 'acme/r1', '--local-path', validRepoDir]);
    assert.equal(getRememberedRepoLocalPath(env.db, 'acme/r1'), validRepoDir);

    // P1-20g: opApplyPreset falls back to checkGhAuth when gh_auth_cache_by_account is empty
    const presetRes = await opApplyPreset(env.db, loadConfig(env.cfgPath), {
      repo: 'acme/r1',
      preset: 'factory-v3',
      configPath: env.cfgPath,
      execFn: async () => ({ stdout: JSON.stringify({ login: 'octocat', name: 'Octo' }), stderr: '' }),
    });
    assert.equal(presetRes.subscriptions.length, 5);
    assert.equal(getGhAuthCacheEntry(env.db)?.login, 'octocat');

    // P2-9: invalid --repo slug rejected in opListTasks and opReleaseSlot; empty filter rejected in opReleaseSlot
    assert.throws(() => opListTasks(env.db, { repo: 'not-a-slug' }), /Invalid repository slug/);
    assert.throws(() => opReleaseSlot(env.db, { repo: 'not-a-slug' }), /Invalid repository slug/);
    assert.throws(() => opReleaseSlot(env.db, {}), /At least one filter/);

    // P2-10: boolean literals 0/NO/FALSE and 1/YES/TRUE in CLI parseArgs
    for (const falsy of ['0', 'no', 'NO', 'FALSE']) {
      await runCli(['config', 'update', '--dispatch-enabled', falsy]);
      assert.equal(loadConfig(env.cfgPath).dispatchEnabled, false);
    }
    for (const truthy of ['1', 'yes', 'YES', 'TRUE']) {
      await runCli(['config', 'update', '--dispatch-enabled', truthy]);
      assert.equal(loadConfig(env.cfgPath).dispatchEnabled, true);
    }

    // P2-10: invalid explicit --conversation must reject instead of falling back to env var
    await assert.rejects(
      () =>
        runCli(['window', 'identify', '--conversation', 'bad conv id'], {
          env: { ANTIGRAVITY_CONVERSATION_ID: 'env-valid-conv' },
        }),
      /Invalid conversationId/
    );
    await assert.rejects(
      () =>
        runCli(
          ['window', 'bind', '--sub', 'sub:acme__r1:control', '--conversation', 'bad conv id'],
          { env: { ANTIGRAVITY_CONVERSATION_ID: 'env-valid-conv' } }
        ),
      /Invalid conversationId/
    );
  } finally {
    closeSharedDb();
    if (prevDataDir === undefined) {
      delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    } else {
      process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    }
    env.cleanup();
  }
});

test('P1-20h: initFactoryRepository fails fast on total label failure before writing scaffold or config, and surfaces warnings on partial failure', async () => {
  const env = makeTempEnv('gtd-p120h-');
  try {
    const repoDir = path.join(env.dir, 'target');
    fs.mkdirSync(repoDir, { recursive: true });

    await assert.rejects(
      () =>
        initFactoryRepository(createDefaultConfig(), {
          repo: 'acme/fail-labels',
          localPath: repoDir,
          configPath: env.cfgPath,
          execFn: async () => {
            const err = new Error('HTTP 403 Forbidden');
            err.stderr = 'HTTP 403 Forbidden';
            throw err;
          },
        }),
      /同步 GitHub 标签失败.*403/
    );
    assert.equal(fs.existsSync(path.join(repoDir, 'factory', 'config.json')), false);
    assert.equal(fs.existsSync(env.cfgPath), false);

    // Partial failure (e.g. 1 failed, 22 ok) succeeds with warnings
    let count = 0;
    const partial = await initFactoryRepository(createDefaultConfig(), {
      repo: 'acme/partial-labels',
      localPath: repoDir,
      configPath: env.cfgPath,
      execFn: async () => {
        count += 1;
        if (count === 1) throw new Error('rate limit on first label');
        return { stdout: '', stderr: '' };
      },
    });
    assert.equal(partial.applied, true);
    assert.equal(partial.warnings.length, 1);
    assert.match(partial.warnings[0], /部分 GitHub 标签同步失败/);
  } finally {
    env.cleanup();
  }
});

test('P2-11: daemon runChannelTick records outer errors to DB and acquireSidecarLock verifies inode on stale reclaim', async () => {
  const env = makeTempEnv('gtd-p211-');
  try {
    const lockPath = path.join(env.dir, 'sidecar.lock');
    const l1 = acquireSidecarLock(lockPath, { pid: 1001, isPidAlive: () => false });
    assert.equal(l1.acquired, true);
    const l2 = acquireSidecarLock(lockPath, { pid: 1002, isPidAlive: () => false });
    assert.equal(l2.acquired, true);
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, 1002);

    const { cfg, account } = makeControlSetup(env);
    saveConfig(cfg, env.cfgPath);
    env.db.setKv(
      'channel_runtime_status',
      {
        [account.id]: {
          accountId: account.id,
          provider: 'slack',
          transportMode: 'polling',
          status: 'polling',
          lastError: '',
        },
      },
      Date.now()
    );

    const runner = createSidecarRunner({
      loadConfigFn: () => loadConfig(env.cfgPath),
      getDbFn: () => env.db,
      closeDbFn: () => {},
      runTickFn: async () => ({ skipped: true }),
      pollChannelsFn: async () => {
        throw new Error('SQLITE_IOERR simulated channel tick failure');
      },
      configPath: env.cfgPath,
      secretsPath: env.secretsPath,
      configWatchIntervalMs: 0,
      sleepWatchIntervalMs: 0,
      socketReconcileIntervalMs: 0,
      factoryRefreshIntervalMs: 0,
      userSyncIntervalMs: 0,
      unrefTimers: true,
    });

    runner.start();
    await new Promise((r) => setTimeout(r, 60));
    await runner.stop({ closeDb: false });

    const hb = env.db.getKv('sidecar_heartbeat', null);
    assert.equal(hb.status, 'degraded');
    assert.match(hb.lastChannelError, /SQLITE_IOERR/);
    const runtime = env.db.getKv('channel_runtime_status', {});
    assert.equal(runtime[account.id].status, 'error');
    assert.match(runtime[account.id].lastError, /SQLITE_IOERR/);
  } finally {
    env.cleanup();
  }
});

test('P2-12: createSidecarRunner wires onBusyReleased to immediately re-drain deferred groups without waiting for channelPollIntervalSec', async () => {
  const env = makeTempEnv('gtd-p212-redrain-');
  try {
    const { cfg, sub } = makeControlSetup(env, { conversationId: 'conv-busy-1' });
    cfg.channelPollIntervalSec = 300;
    saveConfig(cfg, env.cfgPath);

    const t0 = Date.now() - 200;
    env.db.enqueueChannelInbox(
      {
        eventKey: 'ch:slack:busy-1',
        subscriptionId: sub.id,
        provider: 'slack',
        channelId: 'C_M1_MAIN',
        threadId: 'T1',
        messageId: '1700001001.000100',
        senderId: 'U1',
        senderName: 'Alice',
        textPreview: 'first msg',
        prompt: 'first msg',
        matchedReason: 'mention',
        status: 'pending',
      },
      t0
    );
    env.db.enqueueChannelInbox(
      {
        eventKey: 'ch:slack:busy-2',
        subscriptionId: sub.id,
        provider: 'slack',
        channelId: 'C_M1_MAIN',
        threadId: 'T2',
        messageId: '1700001002.000100',
        senderId: 'U1',
        senderName: 'Alice',
        textPreview: 'deferred msg',
        prompt: 'deferred msg',
        matchedReason: 'mention',
        status: 'pending',
      },
      t0 + 10
    );

    const delivered = [];
    let pollCalls = 0;
    const execFn = async (_bin, args) => {
      const prompt = String(args[args.length - 1] || '');
      if (prompt.includes('first msg')) {
        await new Promise((r) => setTimeout(r, 50));
      } else {
        await new Promise((r) => setTimeout(r, 15));
      }
      delivered.push(prompt);
      return { stdout: 'ok', stderr: '' };
    };

    const runner = createSidecarRunner({
      loadConfigFn: () => loadConfig(env.cfgPath),
      getDbFn: () => env.db,
      closeDbFn: () => {},
      runTickFn: async () => ({ skipped: true }),
      pollChannelsFn: async (db, loadedCfg, opts) => {
        pollCalls += 1;
        await drainChannelInbox(db, loadedCfg, {
          subscriptionId: sub.id,
          awaitCompletion: opts.awaitInboxDrain,
          coordinator: opts.dispatchCoordinator,
          secretsPath: opts.secretsPath || env.secretsPath,
          fetchFn: async () => ({ ok: true, status: 200, headers: new Map(), json: async () => ({ ok: true }) }),
          execFn,
        });
        return [];
      },
      execFn,
      configPath: env.cfgPath,
      secretsPath: env.secretsPath,
      configWatchIntervalMs: 0,
      sleepWatchIntervalMs: 0,
      socketReconcileIntervalMs: 0,
      factoryRefreshIntervalMs: 0,
      userSyncIntervalMs: 0,
      unrefTimers: true,
    });

    runner.start();
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      const second = env.db.getChannelInboxByEventKey('ch:slack:busy-2');
      if (second?.status === 'sent') break;
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.equal(pollCalls, 1, 'should re-drain via onBusyReleased without a second poll tick');
    assert.equal(env.db.getChannelInboxByEventKey('ch:slack:busy-1').status, 'sent');
    assert.equal(env.db.getChannelInboxByEventKey('ch:slack:busy-2').status, 'sent');
    assert.equal(delivered.length, 2);

    // After stop(), onBusyReleased must not trigger further drains
    await runner.stop({ closeDb: false });
    env.db.enqueueChannelInbox(
      {
        eventKey: 'ch:slack:after-stop',
        subscriptionId: sub.id,
        provider: 'slack',
        channelId: 'C_M1_MAIN',
        threadId: 'T3',
        messageId: '1700001003.000100',
        senderId: 'U1',
        senderName: 'Alice',
        textPreview: 'after stop',
        prompt: 'after stop',
        matchedReason: 'mention',
        status: 'pending',
      },
      Date.now()
    );
    const coord = runner.getDispatchCoordinator();
    const fakeEntry = coord.begin({ ids: [], busyKey: 'conv-busy-1', db: env.db });
    coord.end(fakeEntry);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(env.db.getChannelInboxByEventKey('ch:slack:after-stop').status, 'pending');
  } finally {
    env.cleanup();
  }
});

test('P0-6: stop() graceTimer keeps event loop alive to release claims and close DB when execFn returns a non-handle pending Promise', () => {
  const env = makeTempEnv('gtd-p06-nohandle-');
  let verifyDb = null;
  try {
    const { cfg, sub } = makeControlSetup(env);
    saveConfig(cfg, env.cfgPath);
    env.db.enqueueChannelInbox(
      {
        eventKey: 'ch:slack:nohandle-1',
        subscriptionId: sub.id,
        provider: 'slack',
        channelId: 'C_M1_MAIN',
        threadId: 'T1',
        messageId: '1700002001.000100',
        senderId: 'U1',
        senderName: 'Alice',
        textPreview: 'non-handle hanging promise',
        prompt: 'non-handle hanging promise',
        matchedReason: 'mention',
        status: 'pending',
      },
      Date.now() - 50
    );
    env.db.close();

    const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const script = `
      import { pathToFileURL } from 'node:url';
      import path from 'node:path';
      const root = ${JSON.stringify(projectRoot)};
      const { DispatchDb } = await import(pathToFileURL(path.join(root, 'src/shared/db.mjs')).href);
      const { loadConfig } = await import(pathToFileURL(path.join(root, 'src/shared/config.mjs')).href);
      const { drainChannelInbox } = await import(pathToFileURL(path.join(root, 'src/shared/channels/channel-engine.mjs')).href);
      const { createSidecarRunner } = await import(pathToFileURL(path.join(root, 'src/sidecar/daemon.mjs')).href);

      const db = new DispatchDb(${JSON.stringify(env.dbPath)});
      const cfg = loadConfig(${JSON.stringify(env.cfgPath)});
      let started = false;
      let dbClosed = false;
      const runner = createSidecarRunner({
        loadConfigFn: () => cfg,
        getDbFn: () => db,
        closeDbFn: () => { dbClosed = true; db.close(); },
        runTickFn: async () => ({ skipped: true }),
        pollChannelsFn: async (d, c, opts) => {
          await drainChannelInbox(d, c, {
            subscriptionId: ${JSON.stringify(sub.id)},
            awaitCompletion: opts.awaitInboxDrain,
            coordinator: opts.dispatchCoordinator,
            secretsPath: opts.secretsPath,
            fetchFn: async () => ({ ok: true, status: 200, headers: new Map(), json: async () => ({ ok: true }) }),
            execFn: () => {
              started = true;
              return new Promise(() => {}); // zero active handles
            },
          });
          return [];
        },
        configPath: ${JSON.stringify(env.cfgPath)},
        secretsPath: ${JSON.stringify(env.secretsPath)},
        configWatchIntervalMs: 0,
        sleepWatchIntervalMs: 0,
        socketReconcileIntervalMs: 0,
        factoryRefreshIntervalMs: 0,
        userSyncIntervalMs: 0,
        unrefTimers: true,
        stopGraceMs: 120,
      });

      runner.start();
      while (!started) {
        await new Promise((r) => setTimeout(r, 10));
      }
      await runner.stop({ closeDb: true, writeStoppedHeartbeat: true, stoppedReason: 'SIGTERM' });
      console.log(JSON.stringify({ done: true, dbClosed }));
    `;

    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: projectRoot,
      encoding: 'utf8',
    });
    const parsed = JSON.parse(stdout.trim().split('\n').pop());
    assert.equal(parsed.done, true);
    assert.equal(parsed.dbClosed, true);

    verifyDb = new DispatchDb(env.dbPath);
    assert.equal(verifyDb.getChannelInboxByEventKey('ch:slack:nohandle-1').status, 'pending');
    const logRow = verifyDb.getDispatchByEventKey('ch:slack:nohandle-1');
    assert.equal(logRow.status, 'failed');
    assert.equal(logRow.detail, 'released_on_shutdown');
    assert.equal(verifyDb.getKv('sidecar_heartbeat', null)?.status, 'stopped');
  } finally {
    verifyDb?.close();
    env.cleanup();
  }
});

test('Sidecar execFn null fallback: runTickOnce, syncRepo, checkFactoryConfigDrift, and label sync fall back to execFileAsync', async () => {
  const env = makeTempEnv('gtd-execfn-null-');
  const prevGhBin = process.env.GITHUB_TASK_DISPATCH_GH_BIN;
  try {
    const mockGhPath = path.join(env.dir, 'mock-gh.mjs');
    fs.writeFileSync(
      mockGhPath,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
const joined = args.join(' ');
if (joined.includes('api user')) {
  console.log(JSON.stringify({ login: 'mock-octo', name: 'Mock Octo' }));
  process.exit(0);
}
if (joined.includes('/labels?')) {
  console.log(JSON.stringify([{ name: 'bug', color: 'D73A4A', description: 'Bug' }]));
  process.exit(0);
}
if (joined.includes('label create')) {
  process.exit(0);
}
if (joined.includes('/contents/factory/config.json')) {
  console.log(JSON.stringify({ sha: 'sha-123', path: 'factory/config.json', content: Buffer.from('{"version":"3.0.0"}').toString('base64') }));
  process.exit(0);
}
if (joined.includes('/issues?') || joined.includes('/events?') || joined.includes('/pulls?')) {
  console.log('HTTP/2 200\\netag: "w/1"\\n\\n[]');
  process.exit(0);
}
console.log('[]');
`,
      { mode: 0o755 }
    );
    process.env.GITHUB_TASK_DISPATCH_GH_BIN = mockGhPath;

    const repoCfg = { repo: 'acme/null-exec', enabled: true };
    const cfg = createDefaultConfig();
    cfg.dispatchEnabled = false;
    cfg.repos.push(repoCfg);
    saveConfig(cfg, env.cfgPath);

    env.db.setKv(
      'factory_config_sync',
      {
        'github.com|default|acme/null-exec': {
          lastImportedHash: 'hash-old',
          lastCheckedAt: 0,
        },
      },
      Date.now()
    );

    const tickRes = await runTickOnce(env.db, cfg, { execFn: null, includeChannels: false });
    assert.equal(tickRes.auth.ok, true);
    assert.equal(tickRes.lastError, '');

    const syncRes = await syncRepo(env.db, repoCfg, { execFn: null });
    assert.equal(syncRes.error, undefined);

    const driftRes = await checkFactoryConfigDrift(env.db, repoCfg, {
      execFn: null,
      remoteCheckIntervalMs: 0,
    });
    assert.equal(driftRes.checked, true);

    const stdRes = await syncFactoryLabels('acme/null-exec', {
      labels: [{ name: 'stage:work', color: '000000', description: 'Work' }],
      execFn: null,
    });
    assert.equal(stdRes.failedCount, 0);

    const addRes = await syncMissingRepoLabels('acme/null-exec', {
      labels: [{ name: 'custom:role', color: '112233', description: 'Custom' }],
      dryRun: true,
      execFn: null,
    });
    assert.equal(addRes.existingCount, 1);
    assert.equal(addRes.failedCount, 0);
  } finally {
    if (prevGhBin === undefined) {
      delete process.env.GITHUB_TASK_DISPATCH_GH_BIN;
    } else {
      process.env.GITHUB_TASK_DISPATCH_GH_BIN = prevGhBin;
    }
    env.cleanup();
  }
});

test('syncRepo reconciliation preserves local open state and skips etag advance when syncSingleTask fails', async () => {
  const env = makeTempEnv('gtd-sync-reconcile-err-');
  try {
    const repo = 'acme/reconcile-err';
    const scopeKey = `github.com|default|${repo}`;
    env.db.upsertRepoItem({
      scopeKey,
      repo,
      number: 77,
      kind: 'issue',
      title: 'Locally open task during transient detail outage',
      state: 'open',
      stage: 'stage:work',
      labels: ['stage:work'],
      html_url: `https://github.com/${repo}/issues/77`,
      updated_at_iso: '2026-12-21T01:00:00Z',
      updated_at_ms: 1000,
      events_synced_at: 1000,
    });

    let failDetails = true;
    const execFn = async (_bin, args) => {
      const endpoint = args.find((a) => String(a).startsWith('/repos/')) || '';
      if (endpoint.includes('/issues?state=open')) {
        return { stdout: 'HTTP/1.1 200 OK\nETag: "e-reconcile"\n\n[]', stderr: '' };
      }
      if (endpoint === `/repos/${repo}/issues/77`) {
        if (failDetails) {
          throw new Error('gh: HTTP 502 Bad Gateway');
        }
        return {
          stdout: JSON.stringify({
            number: 77,
            title: 'Locally open task during transient detail outage',
            state: 'closed',
            labels: [{ name: 'stage:done' }],
            html_url: `https://github.com/${repo}/issues/77`,
            updated_at: '2026-12-21T02:00:00Z',
          }),
          stderr: '',
        };
      }
      if (endpoint.includes('/comments') || endpoint.includes('/dependencies/blocked_by')) {
        return { stdout: 'HTTP/1.1 200 OK\n\n[]', stderr: '' };
      }
      throw new Error(`Unexpected gh call: ${args.join(' ')}`);
    };

    const failRes = await syncRepo(env.db, { repo, enabled: true }, { nowMs: 10_000, execFn });
    assert.match(failRes.reconcileWarning || '', /502 Bad Gateway/);
    assert.equal(env.db.getRepoItem(scopeKey, 77)?.state, 'open', 'Must NOT mark local open task closed on detail fetch error');
    assert.equal(env.db.getRepoSyncState(scopeKey)?.etag, '', 'Must keep etag empty so next full sync retries reconciliation');

    failDetails = false;
    const recoverRes = await syncRepo(env.db, { repo, enabled: true }, { nowMs: 20_000, execFn });
    assert.equal(recoverRes.reconcileWarning, undefined);
    assert.equal(recoverRes.detailFetched, 1);
    assert.equal(env.db.getRepoItem(scopeKey, 77)?.state, 'closed');
    assert.equal(env.db.getRepoItem(scopeKey, 77)?.stage, 'stage:done');
    assert.equal(env.db.getRepoSyncState(scopeKey)?.etag, '"e-reconcile"');
  } finally {
    env.cleanup();
  }
});
