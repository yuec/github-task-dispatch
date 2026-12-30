import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  extractLinkedIssueNumbers,
  pushControlEscalationsForRepo,
  resolveTaskThreadAnchor,
  sendControlChannelMessage,
  syncControlProgressCardsForRepo,
} from '../src/shared/channels/channel-engine.mjs';
import {
  SLACK_BOT_SCOPES,
  setChannelSecret,
} from '../src/shared/channels/index.mjs';
import { createDefaultConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { evaluateAndDispatchRepo } from '../src/shared/orchestrator.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(PROJECT_ROOT, 'bin', 'dispatch.mjs');

function makeTempEnv(prefix = 'gtd-anchor-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const cfgPath = path.join(dir, 'config.json');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const db = new DispatchDb(dbPath);
  return {
    dir,
    dbPath,
    cfgPath,
    secretsPath,
    db,
    cleanup: () => {
      try {
        db.close();
      } catch {
        // ignore close errors
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeSlackResponse(body, { status = 200 } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    json: async () => body,
  };
}

function buildBaseSetup(env, overrides = {}) {
  const accountId = overrides.accountId || 'chacct:slack:ctrl';
  const account = {
    id: accountId,
    provider: 'slack',
    label: 'Acme / Control',
    appId: 'A_CTRL_1',
    workspaceId: 'T_ACME',
    workspaceName: 'Acme Workspace',
    accountId: 'U_BOT_CTRL',
    botId: 'B_BOT_CTRL',
    accountName: 'Control',
    installerUserId: 'U_INSTALLER',
    scopes: [...SLACK_BOT_SCOPES],
    tokenMask: 'xoxb-***mock',
    transportMode: 'polling',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  if (overrides.withSecret !== false) {
    setChannelSecret(
      accountId,
      {
        botToken: 'xoxb-mock-anchor-token',
        appId: account.appId,
      },
      env.secretsPath
    );
  }

  const sub = {
    id: overrides.subId || 'sub:acme__app:control',
    repo: overrides.repo || 'acme/app',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    routeMode: 'per-role',
    conversationId: 'conv-ctrl-1',
    maxConcurrent: 1,
    cooldownSec: 0,
    rules: {
      itemKinds: ['issue', 'pr'],
      allLabels: [],
      anyLabels: [],
      excludeLabels: [],
      allowSelfWakeMarkers: false,
      respectLeases: false,
    },
    humanChannel: {
      enabled: true,
      provider: 'slack',
      accountId,
      channelId: overrides.channelId || 'C_CTRL_1',
      channelName: 'ctrl-app',
      triggerMode: 'mention',
      triggerKeywords: [],
      notifyOnEscalation: true,
      ackReaction: false,
      maxAutomatedHops: 2,
    },
  };

  const cfg = createDefaultConfig();
  cfg.dispatchEnabled = true;
  cfg.repos = [
    {
      id: `repo:${sub.repo}`,
      repo: sub.repo,
      alias: 'app',
      localPath: '',
      enabled: true,
      factoryConfigPath: 'factory/config.json',
      allowSelfWakeMarkers: false,
    },
  ];
  cfg.channelAccounts = [account];
  cfg.subscriptions = [sub];
  return { cfg, sub, account };
}

test('extractLinkedIssueNumbers parses closing keywords, title fallback, deduplicates, and excludes self', () => {
  assert.deepEqual(extractLinkedIssueNumbers(null), []);
  assert.deepEqual(
    extractLinkedIssueNumbers({
      kind: 'issue',
      number: 17,
      title: 'Fix bug (#12)',
      body: 'Closes #12',
    }),
    []
  );

  assert.deepEqual(
    extractLinkedIssueNumbers({
      kind: 'pr',
      number: 30,
      title: 'feat: thread inheritance (#99)',
      body: 'closes #17\nFIX #18\nFixed #18\nResolves: #19\nresolved #17\nCloses #30',
    }),
    [17, 18, 19]
  );

  // Fallback to title (#N) when body has no closing keywords (or only self-reference)
  assert.deepEqual(
    extractLinkedIssueNumbers({
      kind: 'pr',
      number: 30,
      title: 'feat(ui): update card (#26) (#25) (#26) (#30)',
      body: 'See #12 for context. Closes #30',
    }),
    [26, 25]
  );
});

test('PR inherits linked Issue Slack thread anchor in pushControlEscalationsForRepo, sendControlChannelMessage, and watchdog while protecting parent progress card', async () => {
  const env = makeTempEnv('gtd-pr-anchor-');
  try {
    const { cfg, sub } = buildBaseSetup(env);
    const parentThreadTs = '1700000017.000100';
    const parentProgressMsgId = '1700000017.000200';

    env.db.upsertRepoItem({
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number: 17,
      kind: 'issue',
      state: 'open',
      title: 'Parent requirement issue',
      stage: 'stage:work',
      labels: ['stage:work'],
      updated_at_iso: '2026-12-19T01:00:00Z',
      updated_at_ms: 1000,
    });
    env.db.upsertRepoItem({
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number: 22,
      kind: 'pr',
      state: 'open',
      title: 'Implement requirement',
      body: 'Summary\n\nCloses #17',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate'],
      updated_at_iso: '2026-12-19T01:05:00Z',
      updated_at_ms: 2000,
    });
    env.db.upsertTaskChannelThread({
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number: 17,
      subscriptionId: sub.id,
      provider: 'slack',
      channelId: 'C_CTRL_1',
      threadId: parentThreadTs,
    });
    env.db.updateTaskChannelThreadProgress({
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number: 17,
      subscriptionId: sub.id,
      progressMessageId: parentProgressMsgId,
      progressStateHash: 'initial-hash',
    });

    // Direct resolveTaskThreadAnchor verification
    const resolvedForPr = resolveTaskThreadAnchor(env.db, {
      repo: 'acme/app',
      number: 22,
      subscriptionId: sub.id,
      provider: 'slack',
      channelId: 'C_CTRL_1',
    });
    assert.equal(resolvedForPr?.thread_id, parentThreadTs);
    assert.equal(resolvedForPr?.inherited, true);
    assert.equal(resolvedForPr?.inheritedFromNumber, 17);

    const posted = [];
    const updated = [];
    let msgSeq = 0;
    const mockFetch = async (url, init) => {
      const u = String(url);
      const payload = JSON.parse(String(init?.body || '{}'));
      if (u.includes('chat.postMessage')) {
        msgSeq += 1;
        posted.push(payload);
        return makeSlackResponse({
          ok: true,
          channel: payload.channel,
          ts: `1700000022.00010${msgSeq}`,
          message: { thread_ts: payload.thread_ts || '' },
        });
      }
      if (u.includes('chat.update')) {
        updated.push(payload);
        return makeSlackResponse({
          ok: true,
          channel: payload.channel,
          ts: payload.ts,
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    // 1. PR stage:human-gate escalation inherits parent Issue thread
    const esc1 = await pushControlEscalationsForRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 10_000,
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });
    assert.equal(esc1.length, 1);
    assert.equal(esc1[0].number, 22);
    assert.equal(esc1[0].threadId, parentThreadTs);
    assert.equal(posted.length, 1);
    assert.equal(posted[0].thread_ts, parentThreadTs);
    assert.match(posted[0].text, /#22/);

    // Reverse lookup on parentThreadTs still resolves to parent Issue #17
    const reverseRow = env.db.getTaskByChannelThread({
      subscriptionId: sub.id,
      provider: 'slack',
      channelId: 'C_CTRL_1',
      threadId: parentThreadTs,
    });
    assert.equal(reverseRow?.number, 17);

    // 2. syncControlProgressCardsForRepo refreshes Issue #17's card in-place and does not overwrite or duplicate PR #22
    const progressRes = await syncControlProgressCardsForRepo(env.db, cfg, cfg.repos[0], {
      escalations: esc1,
      nowMs: 11_000,
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });
    assert.equal(progressRes.length, 1);
    assert.equal(progressRes[0].number, 17);
    assert.equal(progressRes[0].status, 'updated');
    assert.equal(updated.length, 1);
    assert.equal(updated[0].ts, parentProgressMsgId);
    assert.equal(
      env.db.getTaskChannelThread({ scopeKey: 'github.com|default|acme/app', number: 17, subscriptionId: sub.id })
        .progress_message_id,
      parentProgressMsgId
    );
    assert.equal(posted.length, 1);

    // 3. PR stage:blocked escalation also inherits parent Issue thread
    env.db.upsertRepoItem({
      ...env.db.getRepoItem('github.com|default|acme/app', 22),
      stage: 'stage:blocked',
      labels: ['stage:blocked'],
      updated_at_iso: '2026-12-19T01:06:00Z',
      updated_at_ms: 3000,
    });
    const esc2 = await pushControlEscalationsForRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 12_000,
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });
    assert.equal(esc2.length, 1);
    assert.equal(esc2[0].stage, 'stage:blocked');
    assert.equal(posted.length, 2);
    assert.equal(posted[1].thread_ts, parentThreadTs);

    // 4. sendControlChannelMessage with issueNumber=22 and no threadId inherits parent Issue thread
    const dryRes = await sendControlChannelMessage(env.db, cfg, {
      subscriptionId: sub.id,
      repo: 'acme/app',
      issueNumber: 22,
      options: ['[推荐] 解除阻塞并推进', '暂缓等待确认'],
      text: 'Preview reply for PR',
      dryRun: true,
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });
    assert.equal(dryRes.threadId, parentThreadTs);
    assert.equal(dryRes.anchoredThreadId, parentThreadTs);

    const liveRes = await sendControlChannelMessage(env.db, cfg, {
      subscriptionId: sub.id,
      repo: 'acme/app',
      issueNumber: 22,
      options: ['[推荐] 解除阻塞并推进', '暂缓等待确认'],
      text: 'Follow-up on PR #22',
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });
    assert.equal(liveRes.threadId, parentThreadTs);
    assert.equal(liveRes.anchoredThreadId, parentThreadTs);
    assert.equal(posted.length, 3);
    assert.equal(posted[2].thread_ts, parentThreadTs);

    // 5. Watchdog alert in orchestrator.mjs on PR #22 also routes into parent Issue thread
    const workerCfg = structuredClone(cfg);
    workerCfg.subscriptions.push({
      id: 'sub:acme__app:judge',
      repo: 'acme/app',
      name: 'Judge',
      unit: 'Judge',
      role: 'judge',
      enabled: true,
      routeMode: 'ephemeral',
      conversationId: '',
      maxConcurrent: 1,
      cooldownSec: 0,
      rules: {
        itemKinds: ['pr'],
        allLabels: ['stage:judge'],
        anyLabels: [],
        excludeLabels: [],
        allowSelfWakeMarkers: false,
        respectLeases: true,
      },
    });
    env.db.upsertRepoItem({
      ...env.db.getRepoItem('github.com|default|acme/app', 22),
      stage: 'stage:judge',
      labels: ['stage:judge'],
      active_leases_json: JSON.stringify({
        default: {
          unit: 'Judge',
          slot: 'default',
          nonce: 'wdog1',
          acquiredAt: new Date(1000).toISOString(),
          expiresAt: new Date(200_000).toISOString(),
        },
      }),
      updated_at_iso: '2026-12-19T01:07:00Z',
      updated_at_ms: 4000,
    });
    const staleAtMs = 500_000;
    env.db.setKv('lease_liveness_observations', {
      'acme/app#22:default:wdog1': {
        firstSeenAtMs: 100_000,
        lastProgressAtMs: 100_000,
        retryCount: 2,
      },
    });
    await evaluateAndDispatchRepo(env.db, workerCfg, workerCfg.repos[0], {
      nowMs: staleAtMs,
      execFn: async () => ({ stdout: 'ok', stderr: '' }),
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });
    const watchdogPost = posted.find((p) => String(p.text || '').includes('看门狗') || String(p.text || '').includes('#22'));
    assert.ok(watchdogPost);
    assert.equal(posted[posted.length - 1].thread_ts, parentThreadTs);
  } finally {
    env.cleanup();
  }
});

test('pushControlEscalationsForRepo deduplicates PR stage:done when linked Issue is closed or stage:done, while preserving independent and open-issue PRs', async () => {
  const env = makeTempEnv('gtd-pr-done-dedupe-');
  try {
    const { cfg, sub } = buildBaseSetup(env);

    // Case A: Issue #17 is closed, PR #22 (Closes #17) is stage:done -> PR #22 skipped
    // Case B: Issue #23 and PR #24 (Closes #23) are BOTH stage:done in same tick (PR #24 listed BEFORE Issue #23) -> only #23 fires
    // Case C: Independent PR #29 (no linked issue) is stage:done -> fires
    // Case D: Issue #25 is open + stage:work, PR #26 (Closes #25) is stage:done -> #26 fires into #25's thread
    // Case E: PR #22 also has stage:human-gate earlier -> non-stage:done never deduped (verified separately below)
    env.db.upsertTaskChannelThread({
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number: 23,
      subscriptionId: sub.id,
      provider: 'slack',
      channelId: 'C_CTRL_1',
      threadId: '1700000023.000100',
    });
    env.db.upsertTaskChannelThread({
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number: 25,
      subscriptionId: sub.id,
      provider: 'slack',
      channelId: 'C_CTRL_1',
      threadId: '1700000025.000100',
    });

    const items = [
      {
        repo: 'acme/app',
        number: 17,
        kind: 'issue',
        state: 'closed',
        title: 'Closed issue without stage:done',
        stage: '',
        labels: [],
        updated_at_iso: '2026-12-19T01:00:00Z',
      },
      {
        repo: 'acme/app',
        number: 22,
        kind: 'pr',
        state: 'closed',
        title: 'PR for closed issue',
        body: 'Closes #17',
        stage: 'stage:done',
        labels: ['stage:done'],
        updated_at_iso: '2026-12-19T01:01:00Z',
      },
      {
        repo: 'acme/app',
        number: 24,
        kind: 'pr',
        state: 'closed',
        title: 'PR listed before issue',
        body: 'Fixes #23',
        stage: 'stage:done',
        labels: ['stage:done'],
        updated_at_iso: '2026-12-19T01:02:00Z',
      },
      {
        repo: 'acme/app',
        number: 23,
        kind: 'issue',
        state: 'open',
        title: 'Issue also entering stage:done in same tick',
        stage: 'stage:done',
        labels: ['stage:done'],
        updated_at_iso: '2026-12-19T01:02:30Z',
      },
      {
        repo: 'acme/app',
        number: 29,
        kind: 'pr',
        state: 'closed',
        title: 'Independent maintenance PR',
        body: 'Chore cleanup',
        stage: 'stage:done',
        labels: ['stage:done'],
        updated_at_iso: '2026-12-19T01:03:00Z',
      },
      {
        repo: 'acme/app',
        number: 25,
        kind: 'issue',
        state: 'open',
        title: 'Parent issue still open and in progress',
        stage: 'stage:work',
        labels: ['stage:work'],
        updated_at_iso: '2026-12-19T01:04:00Z',
      },
      {
        repo: 'acme/app',
        number: 26,
        kind: 'pr',
        state: 'closed',
        title: 'First sub-PR merged while issue remains open',
        body: 'Resolves #25',
        stage: 'stage:done',
        labels: ['stage:done'],
        updated_at_iso: '2026-12-19T01:04:30Z',
      },
    ];
    for (const item of items) {
      env.db.upsertRepoItem({ scopeKey: 'github.com|default|acme/app', ...item });
    }

    const posted = [];
    let seq = 0;
    const mockFetch = async (url, init) => {
      if (String(url).includes('chat.postMessage')) {
        seq += 1;
        const payload = JSON.parse(String(init?.body || '{}'));
        posted.push(payload);
        return makeSlackResponse({
          ok: true,
          channel: payload.channel,
          ts: `170000050${seq}.000100`,
          message: { thread_ts: payload.thread_ts || '' },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const res = await pushControlEscalationsForRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 20_000,
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });

    const pushedNumbers = res.map((r) => r.number).sort((a, b) => a - b);
    assert.deepEqual(pushedNumbers, [23, 26, 29]);

    const post23 = posted.find((p) => p.text.includes('#23'));
    const post26 = posted.find((p) => p.text.includes('#26'));
    const post29 = posted.find((p) => p.text.includes('#29'));
    assert.equal(post23?.thread_ts, '1700000023.000100');
    assert.equal(post26?.thread_ts, '1700000025.000100');
    assert.equal(post29?.thread_ts, undefined);
    assert.equal(posted.some((p) => p.text.includes('#22')), false);
    assert.equal(posted.some((p) => p.text.includes('#24')), false);
  } finally {
    env.cleanup();
  }
});

test('CLI channel send --issues and channel anchor batch-write task_channel_threads cleanly', () => {
  const env = makeTempEnv('gtd-cli-anchor-');
  try {
    const { cfg, sub } = buildBaseSetup(env);
    saveConfig(cfg, env.cfgPath);
    env.db.close();

    const postLogPath = path.join(env.dir, 'posts.jsonl');
    const preloadPath = path.join(env.dir, 'fetch-preload.mjs');
    fs.writeFileSync(
      preloadPath,
      `
      import fs from 'node:fs';
      let n = 0;
      globalThis.fetch = async (url, init = {}) => {
        if (String(url).includes('chat.postMessage')) {
          n += 1;
          const body = JSON.parse(String(init.body || '{}'));
          fs.appendFileSync(${JSON.stringify(postLogPath)}, JSON.stringify(body) + '\\n');
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => ({
              ok: true,
              channel: body.channel,
              ts: '170000090' + n + '.000100',
              message: { thread_ts: body.thread_ts || '' },
            }),
          };
        }
        throw new Error('Unexpected fetch: ' + url);
      };
      `
    );

    const runBin = (args, { withPreload = false } = {}) =>
      execFileSync(process.execPath, [BIN_PATH, ...args], {
        encoding: 'utf8',
        env: {
          ...process.env,
          GITHUB_TASK_DISPATCH_DATA_DIR: env.dir,
          ...(withPreload ? { NODE_OPTIONS: `--import=${preloadPath}` } : {}),
        },
      });

    // 1. Help text includes channel anchor and --issues
    const channelHelp = runBin(['channel', '--help']);
    assert.equal(channelHelp.includes('channel anchor'), true);
    assert.equal(channelHelp.includes('--issues'), true);
    assert.equal(channelHelp.includes('\u00b7'), false);

    // 2. Invalid --issues rejected before sending
    assert.throws(
      () =>
        runBin(
          ['channel', 'send', '--sub', sub.id, '--repo', 'acme/app', '--issues', '17,0', '--text', 'bad'],
          { withPreload: true }
        ),
      /Invalid issue number|status 1/i
    );
    assert.throws(
      () =>
        runBin(
          ['channel', 'send', '--sub', sub.id, '--repo', 'acme/app', '--issues', '17,abc', '--text', 'bad'],
          { withPreload: true }
        ),
      /Invalid issue number|status 1/i
    );
    assert.equal(fs.existsSync(postLogPath), false);

    // 3. channel send --issue 17 --issues 18,17,19 sends once and anchors 17, 18, 19
    const sendOut = JSON.parse(
      runBin(
        [
          'channel',
          'send',
          '--sub',
          sub.id,
          '--repo',
          'acme/app',
          '--issue',
          '17',
          '--issues',
          '18,17,19',
          '--text',
          'Split sub-issues #17, #18, #19',
        ],
        { withPreload: true }
      )
    );
    assert.equal(sendOut.ok, true);
    assert.equal(sendOut.anchoredThreadId, '1700000901.000100');
    assert.deepEqual(sendOut.anchoredIssues, [17, 18, 19]);

    const posts = fs.readFileSync(postLogPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(posts.length, 1);

    // 4. channel anchor idempotently anchors #20, #26 without Slack network calls
    const anchorOut = JSON.parse(
      runBin([
        'channel',
        'anchor',
        '--sub',
        sub.id,
        '--channel',
        'C_CTRL_1',
        '--thread',
        '1700000901.000100',
        '--repo',
        'acme/app',
        '--issues',
        '20,26,20',
      ])
    );
    assert.equal(anchorOut.ok, true);
    assert.deepEqual(anchorOut.issues, [20, 26]);
    assert.equal(anchorOut.anchoredCount, 2);

    // Repeat idempotently
    const anchorRepeat = JSON.parse(
      runBin([
        'channel',
        'anchor',
        '--sub',
        sub.id,
        '--channel',
        'C_CTRL_1',
        '--thread',
        '1700000901.000100',
        '--repo',
        'acme/app',
        '--issues',
        '20,26',
      ])
    );
    assert.equal(anchorRepeat.anchoredCount, 2);

    // Verify no extra network post happened
    const postsAfterAnchor = fs.readFileSync(postLogPath, 'utf8').trim().split('\n');
    assert.equal(postsAfterAnchor.length, 1);

    // Verify all 5 rows in task_channel_threads
    const verifyDb = new DispatchDb(env.dbPath);
    try {
      for (const num of [17, 18, 19, 20, 26]) {
        const row = verifyDb.getTaskChannelThread({
          scopeKey: 'github.com|default|acme/app',
          number: num,
          subscriptionId: sub.id,
        });
        assert.equal(row?.channel_id, 'C_CTRL_1', `Missing channel_id for #${num}`);
        assert.equal(row?.thread_id, '1700000901.000100', `Missing thread_id for #${num}`);
      }
    } finally {
      verifyDb.close();
    }
  } finally {
    env.cleanup();
  }
});

test('CLI channel send --issue <pr> preserves parent Issue anchor ownership and pending --issues with --thread anchors all issues', () => {
  const env = makeTempEnv('gtd-cli-pr-inherit-');
  const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-upload-'));
  try {
    const { cfg, sub } = buildBaseSetup(env);
    saveConfig(cfg, env.cfgPath);

    const parentThreadTs = '1700000017.000100';
    env.db.upsertRepoItem({
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number: 17,
      kind: 'issue',
      state: 'open',
      title: 'Parent issue',
      stage: 'stage:work',
      labels: ['stage:work'],
      updated_at_iso: '2026-12-19T01:00:00Z',
      updated_at_ms: 1000,
    });
    env.db.upsertRepoItem({
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number: 22,
      kind: 'pr',
      state: 'open',
      title: 'PR linked to parent issue',
      body: 'Closes #17',
      stage: 'stage:judge',
      labels: ['stage:judge'],
      updated_at_iso: '2026-12-19T01:05:00Z',
      updated_at_ms: 2000,
    });
    env.db.upsertTaskChannelThread({
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number: 17,
      subscriptionId: sub.id,
      provider: 'slack',
      channelId: 'C_CTRL_1',
      threadId: parentThreadTs,
    });
    env.db.close();

    const postLogPath = path.join(env.dir, 'posts.jsonl');
    const preloadPath = path.join(env.dir, 'fetch-preload.mjs');
    const sampleFilePath = path.join(uploadDir, 'note.txt');
    fs.writeFileSync(sampleFilePath, 'attachment body');
    fs.writeFileSync(
      preloadPath,
      `
      import fs from 'node:fs';
      let n = 0;
      globalThis.fetch = async (url, init = {}) => {
        const u = String(url);
        if (u.includes('chat.postMessage')) {
          n += 1;
          const body = JSON.parse(String(init.body || '{}'));
          fs.appendFileSync(${JSON.stringify(postLogPath)}, JSON.stringify(body) + '\\n');
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => ({
              ok: true,
              channel: body.channel,
              ts: '170000095' + n + '.000100',
              message: { thread_ts: body.thread_ts || '' },
            }),
          };
        }
        if (u.includes('files.getUploadURLExternal')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => ({
              ok: true,
              upload_url: 'https://files.slack.com/upload/v1/mock',
              file_id: 'F_PENDING_1',
            }),
          };
        }
        if (u.includes('files.slack.com/upload/v1/mock')) {
          return { ok: true, status: 200, headers: new Headers(), text: async () => 'OK' };
        }
        if (u.includes('files.completeUploadExternal')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => ({ ok: true, files: [{ id: 'F_PENDING_1', title: 'note.txt' }] }),
          };
        }
        if (u.includes('files.info')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => ({ ok: false, error: 'missing_scope' }),
          };
        }
        throw new Error('Unexpected fetch: ' + url);
      };
      `
    );

    const runBin = (args) =>
      execFileSync(process.execPath, [BIN_PATH, ...args], {
        encoding: 'utf8',
        env: {
          ...process.env,
          GITHUB_TASK_DISPATCH_DATA_DIR: env.dir,
          NODE_OPTIONS: `--import=${preloadPath}`,
        },
      });

    // 1. CLI channel send --issue 22 inherits Issue #17's thread without hijacking task_channel_threads
    const prReplyOut = JSON.parse(
      runBin([
        'channel',
        'send',
        '--sub',
        sub.id,
        '--repo',
        'acme/app',
        '--issue',
        '22',
        '--text',
        'Reply for PR #22',
      ])
    );
    assert.equal(prReplyOut.ok, true);
    assert.equal(prReplyOut.threadId, parentThreadTs);
    assert.equal(prReplyOut.anchoredThreadId, parentThreadTs);
    assert.equal('anchoredIssues' in prReplyOut, false);

    const posts = fs.readFileSync(postLogPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(posts.length, 1);
    assert.equal(posts[0].thread_ts, parentThreadTs);

    const checkDb1 = new DispatchDb(env.dbPath);
    try {
      assert.equal(
        checkDb1.getTaskChannelThread({
          scopeKey: 'github.com|default|acme/app',
          number: 22,
          subscriptionId: sub.id,
        }),
        null
      );
      assert.equal(
        checkDb1.getTaskByChannelThread({
          subscriptionId: sub.id,
          provider: 'slack',
          channelId: 'C_CTRL_1',
          threadId: parentThreadTs,
        })?.number,
        17
      );
    } finally {
      checkDb1.close();
    }

    // 2. Pending file upload with explicit --thread and --issues still anchors all issues
    const pendingOut = JSON.parse(
      runBin([
        'channel',
        'send',
        '--sub',
        sub.id,
        '--repo',
        'acme/app',
        '--issues',
        '30,31',
        '--thread',
        parentThreadTs,
        '--file',
        sampleFilePath,
        '--text',
        'Pending upload for #30 and #31',
      ])
    );
    assert.equal(pendingOut.ok, true);
    assert.equal(pendingOut.pending, true);
    assert.equal(pendingOut.anchoredThreadId, parentThreadTs);
    assert.deepEqual(pendingOut.anchoredIssues, [30, 31]);

    const checkDb2 = new DispatchDb(env.dbPath);
    try {
      for (const num of [30, 31]) {
        const row = checkDb2.getTaskChannelThread({
          scopeKey: 'github.com|default|acme/app',
          number: num,
          subscriptionId: sub.id,
        });
        assert.equal(row?.channel_id, 'C_CTRL_1');
        assert.equal(row?.thread_id, parentThreadTs);
      }
    } finally {
      checkDb2.close();
    }
  } finally {
    fs.rmSync(uploadDir, { recursive: true, force: true });
    env.cleanup();
  }
});
