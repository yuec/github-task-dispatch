import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import '../src/shared/channels/index.mjs';
import {
  isChannelScopedSlackError,
  isRateLimitSlackError,
  pollControlChannels,
  pushControlEscalationsForRepo,
  slackApiCall,
} from '../src/shared/channels/index.mjs';
import { setChannelSecret } from '../src/shared/channels/secret-store.mjs';
import {
  collectAccountBoundRepos,
  createDefaultConfig,
  loadConfig,
  saveConfig,
  selectActiveControlChannelSubs,
  upsertChannelAccount,
  upsertSubscription,
} from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { parseFactoryConfigToSubscriptions } from '../src/shared/factory-protocol.mjs';
import { createSidecarRunner } from '../src/sidecar/daemon.mjs';

function makeTempEnv(prefix = 'gtd-shared-bot-') {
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

test('Shared bot & single-channel-per-repo invariants: upsertSubscription, factory import, and selectActiveControlChannelSubs', () => {
  let cfg = createDefaultConfig();
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-shared',
    provider: 'slack',
    workspaceId: 'T1',
    accountId: 'U_BOT',
    botId: 'B_BOT',
    accountName: 'Control',
    transportMode: 'polling',
  }).config;

  // Bind Repo A Control -> C_A
  cfg = upsertSubscription(cfg, {
    id: 'sub:acme__a:control',
    repo: 'acme/a',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    humanChannel: {
      enabled: true,
      provider: 'slack',
      accountId: 'acct-shared',
      channelId: 'C_A',
      channelName: 'ctrl-a',
    },
  }).config;

  // Multi-repo sharing the same bot across distinct channels succeeds
  cfg = upsertSubscription(cfg, {
    id: 'sub:acme__b:control',
    repo: 'acme/b',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    humanChannel: {
      enabled: true,
      provider: 'slack',
      accountId: 'acct-shared',
      channelId: 'C_B',
      channelName: 'ctrl-b',
    },
  }).config;

  assert.equal(collectAccountBoundRepos(cfg, 'acct-shared').length, 2);

  // 1. Duplicate Control in same repo (case-insensitive) is rejected
  assert.throws(
    () =>
      upsertSubscription(
        cfg,
        {
          repo: 'Acme/A',
          name: 'Second Control',
          unit: 'Control2',
          role: 'control',
        },
        { ensureUniqueId: true }
      ),
    /同一仓库仅支持一个 Control 角色/
  );

  // 2. Enabling humanChannel on non-control role is rejected
  assert.throws(
    () =>
      upsertSubscription(cfg, {
        id: 'sub:acme__a:worker',
        repo: 'acme/a',
        name: 'Worker',
        unit: 'Worker',
        role: 'worker',
        humanChannel: {
          enabled: true,
          provider: 'slack',
          accountId: 'acct-shared',
          channelId: 'C_OTHER',
        },
      }),
    /仅 Control 角色支持绑定外部需求群/
  );

  // 3. Binding same channel C_A to another repo raises CHANNEL_CONFLICT
  assert.throws(
    () =>
      upsertSubscription(cfg, {
        id: 'sub:acme__c:control',
        repo: 'acme/c',
        name: 'Control',
        unit: 'Control',
        role: 'control',
        humanChannel: {
          enabled: true,
          provider: 'slack',
          accountId: 'acct-shared',
          channelId: 'C_A',
          channelName: 'ctrl-a',
        },
      }),
    (err) => err?.code === 'CHANNEL_CONFLICT' && err?.channelConflict?.repo === 'acme/a'
  );

  // 4. Factory import preserves custom Control ID, coerces customRoles role=control -> custom, and drops humanChannel on non-control
  const existingCustomCtrl = {
    id: 'sub:custom-ctrl-id',
    repo: 'acme/imported',
    name: 'Lead',
    unit: 'Control',
    role: 'control',
    humanChannel: {
      enabled: true,
      provider: 'slack',
      accountId: 'acct-shared',
      channelId: 'C_IMP',
    },
  };
  const parsed = parseFactoryConfigToSubscriptions(
    {
      version: '3.0.0',
      repo: 'acme/imported',
      units: { control: { id: 'Control' }, sensor: { id: 'Sensor' } },
      customRoles: [{ id: 'fake-ctrl', unit: 'FakeCtrl', role: 'control' }],
    },
    {
      repo: 'acme/imported',
      existingSubscriptions: [
        existingCustomCtrl,
        {
          id: 'sub:acme__imported:sensor',
          repo: 'acme/imported',
          unit: 'Sensor',
          role: 'sensor',
          humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-shared', channelId: 'C_BAD' },
        },
      ],
    }
  );
  const impCtrl = parsed.subscriptions.find((s) => s.role === 'control');
  assert.equal(impCtrl?.id, 'sub:custom-ctrl-id');
  assert.equal(impCtrl?.humanChannel?.channelId, 'C_IMP');
  const fakeCtrl = parsed.subscriptions.find((s) => s.unit === 'FakeCtrl');
  assert.equal(fakeCtrl?.role, 'custom');
  const impSensor = parsed.subscriptions.find((s) => s.role === 'sensor');
  assert.equal(impSensor?.humanChannel, undefined);

  // 5. Hand-edited duplicate active Control subs in the same repo are deduplicated at runtime
  const dirtyCfg = createDefaultConfig();
  dirtyCfg.subscriptions.push(
    {
      id: 'sub:dup-1',
      repo: 'acme/dirty',
      unit: 'Control',
      role: 'control',
      enabled: true,
      humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-1', channelId: 'C_1' },
    },
    {
      id: 'sub:dup-2',
      repo: 'Acme/Dirty',
      unit: 'Control2',
      role: 'control',
      enabled: true,
      humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-2', channelId: 'C_2' },
    }
  );
  const active = selectActiveControlChannelSubs(dirtyCfg);
  assert.deepEqual(
    active.map((s) => s.id),
    ['sub:dup-1']
  );
});

test('Shared bot polling isolates channel_not_found/is_archived from account health, while isolating escalation pushes per repo', async () => {
  const env = makeTempEnv('gtd-shared-poll-isolation-');
  try {
    let cfg = createDefaultConfig();
    cfg = upsertChannelAccount(cfg, {
      id: 'acct-shared',
      provider: 'slack',
      workspaceId: 'T_ISO',
      accountId: 'U_BOT',
      botId: 'B_BOT',
      accountName: 'SharedBot',
      transportMode: 'polling',
    }).config;
    cfg = upsertSubscription(cfg, {
      id: 'sub:acme__healthy:control',
      repo: 'acme/healthy',
      unit: 'Control',
      role: 'control',
      enabled: true,
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-shared',
        channelId: 'C_HEALTHY',
        channelName: 'ctrl-healthy',
      },
    }).config;
    cfg = upsertSubscription(cfg, {
      id: 'sub:acme__archived:control',
      repo: 'acme/archived',
      unit: 'Control',
      role: 'control',
      enabled: true,
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-shared',
        channelId: 'C_ARCHIVED',
        channelName: 'ctrl-archived',
      },
    }).config;
    saveConfig(cfg, env.cfgPath);
    setChannelSecret('acct-shared', { botToken: 'xoxb-mock-shared' }, env.secretsPath);

    env.db.upsertChannelCursor('sub:acme__healthy:control', 'slack', 'C_HEALTHY', {
      cursor: '1700000000.000000',
    });
    env.db.upsertChannelCursor('sub:acme__archived:control', 'slack', 'C_ARCHIVED', {
      cursor: '1700000000.000000',
    });

    let authFail = false;
    const fakeFetch = async (url) => {
      const u = String(url);
      if (authFail) {
        return { ok: true, status: 200, json: async () => ({ ok: false, error: 'invalid_auth' }) };
      }
      if (u.includes('channel=C_ARCHIVED')) {
        return { ok: true, status: 200, json: async () => ({ ok: false, error: 'is_archived' }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, messages: [] }),
      };
    };

    const runner = createSidecarRunner({
      loadConfigFn: () => loadConfig(env.cfgPath),
      getDbFn: () => env.db,
      closeDbFn: () => {},
      configPath: env.cfgPath,
      secretsPath: env.secretsPath,
      fetchFn: fakeFetch,
      configWatchIntervalMs: 0,
      sleepWatchIntervalMs: 0,
      socketReconcileIntervalMs: 0,
      factoryRefreshIntervalMs: 0,
      userSyncIntervalMs: 0,
      runTickFn: async () => ({}),
      unrefTimers: true,
    });

    runner.start();
    await runner.triggerChannelPollNow();

    // 1. C_ARCHIVED cursor gets error, C_HEALTHY stays clean, and shared channel_runtime_status stays polling (no pollution!)
    const rtAfterChannelErr = env.db.getKv('channel_runtime_status', {});
    assert.equal(rtAfterChannelErr['acct-shared'].status, 'polling');
    assert.equal(rtAfterChannelErr['acct-shared'].lastError, '');
    assert.equal(
      env.db.getChannelCursor('sub:acme__healthy:control', 'slack', 'C_HEALTHY').last_error,
      ''
    );
    assert.match(
      env.db.getChannelCursor('sub:acme__archived:control', 'slack', 'C_ARCHIVED').last_error,
      /is_archived/
    );

    // 2. Account-wide invalid_auth still turns channel_runtime_status to error
    authFail = true;
    await runner.triggerChannelPollNow();
    const rtAfterAuthErr = env.db.getKv('channel_runtime_status', {});
    assert.equal(rtAfterAuthErr['acct-shared'].status, 'error');
    assert.match(rtAfterAuthErr['acct-shared'].lastError, /invalid_auth/);

    await runner.stop({ closeDb: false });

    // 3. Hand-edited duplicate active sub on same repo still only pushes 1 escalation per repo
    const dupEscalationCfg = structuredClone(cfg);
    dupEscalationCfg.subscriptions.push({
      id: 'sub:acme__healthy:control-hand-dup',
      repo: 'acme/healthy',
      unit: 'ControlDup',
      role: 'control',
      enabled: true,
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-shared',
        channelId: 'C_DUP',
      },
    });
    const sentChannels = [];
    const escRes = await pushControlEscalationsForRepo(
      env.db,
      dupEscalationCfg,
      { repo: 'acme/healthy' },
      {
        allRepoItems: [
          {
            repo: 'acme/healthy',
            number: 99,
            kind: 'issue',
            state: 'open',
            title: 'Need approval',
            stage: 'stage:human-gate',
            updated_at_iso: '2026-12-18T10:00:00Z',
          },
        ],
        secretsPath: env.secretsPath,
        fetchFn: async (_url, init) => {
          const body = JSON.parse(String(init?.body || '{}'));
          sentChannels.push(body.channel);
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, channel: body.channel, ts: '1700000001.000100' }),
          };
        },
      }
    );
    assert.equal(escRes.length, 1);
    assert.deepEqual(sentChannels, ['C_HEALTHY']);

    // Classifier sanity check
    assert.equal(isChannelScopedSlackError('is_archived', 'is_archived'), true);
    assert.equal(isChannelScopedSlackError('invalid_auth', 'invalid_auth'), false);
    assert.equal(isRateLimitSlackError('Slack HTTP 429 on conversations.history', 'ratelimited'), true);
  } finally {
    env.cleanup();
  }
});

test('Shared bot rate-limit (429) short-circuits sibling channels and daemon paces multi-repo HTTP polling', async () => {
  const env = makeTempEnv('gtd-shared-pacing-');
  try {
    let cfg = createDefaultConfig();
    cfg.channelPollIntervalSec = 3;
    cfg = upsertChannelAccount(cfg, {
      id: 'acct-pace',
      provider: 'slack',
      workspaceId: 'T_PACE',
      accountId: 'U_PACE',
      botId: 'B_PACE',
      accountName: 'PaceBot',
      transportMode: 'polling',
    }).config;
    for (const slug of ['acme/r1', 'acme/r2', 'acme/r3']) {
      cfg = upsertSubscription(cfg, {
        id: `sub:${slug.replace('/', '__')}:control`,
        repo: slug,
        unit: 'Control',
        role: 'control',
        enabled: true,
        humanChannel: {
          enabled: true,
          provider: 'slack',
          accountId: 'acct-pace',
          channelId: `C_${slug.split('/')[1].toUpperCase()}`,
        },
      }).config;
      env.db.upsertChannelCursor(
        `sub:${slug.replace('/', '__')}:control`,
        'slack',
        `C_${slug.split('/')[1].toUpperCase()}`,
        { cursor: '1700000000.000000' }
      );
    }
    saveConfig(cfg, env.cfgPath);
    setChannelSecret('acct-pace', { botToken: 'xoxb-mock-pace' }, env.secretsPath);

    // 1. Direct slackApiCall 429 attaches retryAfterMs, and pollControlChannels short-circuits sibling channels
    await assert.rejects(
      () =>
        slackApiCall(
          'conversations.history',
          'xoxb-mock-pace',
          { channel: 'C_R1' },
          {
            retries: 0,
            fetchFn: async () => ({
              ok: false,
              status: 429,
              headers: new Map([['retry-after', '7']]),
            }),
          }
        ),
      (err) => err?.slackError === 'ratelimited' && err?.retryAfterMs === 7000
    );

    const fetchedChannels = [];
    const rlResults = await pollControlChannels(env.db, cfg, {
      secretsPath: env.secretsPath,
      sleepFn: async () => {},
      fetchFn: async (url) => {
        const u = String(url);
        fetchedChannels.push(u);
        if (u.includes('C_R1')) {
          return {
            ok: false,
            status: 429,
            headers: new Map([['retry-after', '9']]),
          };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, messages: [] }) };
      },
    });
    // C_R1 attempted (3 calls due to retries=2), C_R2 & C_R3 skipped without Slack fetch!
    assert.equal(fetchedChannels.some((u) => u.includes('C_R2')), false);
    assert.equal(fetchedChannels.some((u) => u.includes('C_R3')), false);
    assert.equal(rlResults[0].errorScope, 'account');
    assert.equal(rlResults[0].retryAfterMs, 9000);
    assert.equal(rlResults[1].skipped, true);
    assert.equal(rlResults[1].reason, 'account_rate_limited');
    assert.equal(rlResults[2].skipped, true);
    assert.equal(rlResults[2].reason, 'account_rate_limited');
    assert.equal(
      env.db.getChannelCursor('sub:acme__r2:control', 'slack', 'C_R2').last_error,
      ''
    );

    // 2. Daemon pacing across 3 repos (minIntervalMs = max(3000, 3*2000) = 6000ms) + forcePoll bypass
    let nowMs = 10_000;
    const pollTicks = [];
    let runner;
    runner = createSidecarRunner({
      loadConfigFn: () => cfg,
      getDbFn: () => env.db,
      closeDbFn: () => {},
      configPath: env.cfgPath,
      secretsPath: env.secretsPath,
      nowFn: () => nowMs,
      configWatchIntervalMs: 0,
      sleepWatchIntervalMs: 0,
      socketReconcileIntervalMs: 0,
      factoryRefreshIntervalMs: 0,
      userSyncIntervalMs: 0,
      runTickFn: async () => ({}),
      pollChannelsFn: async (_db, _cfg, opts) => {
        const out = [];
        for (const sub of cfg.subscriptions) {
          const skip = opts.shouldSkipSubscriptionPoll?.(sub, { cursor: '1700.1' });
          if (skip) {
            out.push({ subscriptionId: sub.id, skipped: true, reason: 'paced' });
          } else {
            out.push({ subscriptionId: sub.id, fetchedCount: 0 });
          }
        }
        pollTicks.push({ nowMs, skippedAll: out.every((r) => r.skipped) });
        return out;
      },
      unrefTimers: true,
    });

    runner.start();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(pollTicks[0].skippedAll, false);

    // Advance by 3000ms (< 6000ms minInterval): automatic timer tick is paced (skipped), while triggerChannelPollNow forces execution!
    nowMs = 13_000;
    await new Promise((r) => setTimeout(r, 3050));
    const autoTickAt13k = pollTicks.filter((t) => t.nowMs >= 13_000);
    assert.ok(autoTickAt13k.length >= 1 && autoTickAt13k[0].skippedAll === true);

    nowMs = 13_500;
    await runner.triggerChannelPollNow();
    const manualTick = pollTicks[pollTicks.length - 1];
    assert.equal(manualTick.nowMs, 13_500);
    assert.equal(manualTick.skippedAll, false);

    await runner.stop({ closeDb: false });
  } finally {
    env.cleanup();
  }
});
