import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../src/cli/run-cli.mjs';
import { createStateRuntime } from '../src/server/state.mjs';
import {
  drainChannelInbox,
  isSharedTaskThread,
  listTasksAnchoredToThread,
  pushControlEscalationsForRepo,
  sendControlChannelMessage,
  setChannelSecret,
} from '../src/shared/channels/index.mjs';
import { createDefaultConfig, saveConfig, upsertChannelAccount } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import { opChannelSend } from '../src/shared/operations/channels.mjs';
import { evaluateAndDispatchRepo } from '../src/shared/orchestrator.mjs';
import { createUiTestHarness } from './helpers/ui-harness.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const stubHostAdapter = {
  id: 'antigravity',
  capabilities: { livenessProbe: 'none', dispatchTransport: 'cli-session' },
  parseConversationId: (v) => String(v || ''),
};

function makeTempEnv(prefix = 'gtd-split-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  return {
    dir,
    dbPath,
    secretsPath,
    cleanup: () => {
      closeSharedDb();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function setupTestRepoAndControl(env, repo = 'acme/app', { includeWorker = false } = {}) {
  setChannelSecret(
    'acct-1',
    { botToken: 'xoxb-mock-split-token', appId: 'A_SPLIT', teamId: 'T_SPLIT' },
    env.secretsPath
  );

  let cfg = createDefaultConfig();
  cfg.dispatchEnabled = true;
  cfg.repos.push({
    id: `repo:${repo}`,
    repo,
    alias: 'app',
    localPath: '',
    enabled: true,
    factoryConfigPath: '',
    allowSelfWakeMarkers: true,
  });
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-1',
    provider: 'slack',
    label: 'Acme Slack',
    workspaceId: 'T_SPLIT',
    workspaceName: 'Acme',
    accountId: 'U_BOT',
    botId: 'B_BOT',
    appId: 'A_SPLIT',
    accountName: 'Control',
    tokenMask: 'xoxb-***oken',
    scopes: ['channels:history', 'chat:write', 'reactions:write'],
  }).config;

  const sub = {
    id: `sub:${repo.replace('/', '__')}:control`,
    repo,
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    routeMode: 'per-role',
    conversationId: 'conv-ctrl',
    maxConcurrent: 1,
    humanChannel: {
      enabled: true,
      provider: 'slack',
      accountId: 'acct-1',
      channelId: 'C_CTRL',
      channelName: 'ctrl-acme-app',
      triggerMode: 'all',
      triggerKeywords: [],
      notifyOnEscalation: true,
      maxAutomatedHops: 8,
    },
    rules: {
      itemKinds: ['issue', 'pr'],
      anyLabels: ['stage:spec', 'stage:human-gate', 'stage:blocked'],
    },
  };
  cfg.subscriptions.push(sub);

  if (includeWorker) {
    cfg.subscriptions.push({
      id: `sub:${repo.replace('/', '__')}:worker`,
      repo,
      name: 'Worker',
      unit: 'Worker-A',
      role: 'worker',
      enabled: true,
      routeMode: 'per-role',
      conversationId: 'conv-worker',
      maxConcurrent: 1,
      rules: {
        itemKinds: ['issue'],
        allLabels: ['stage:work'],
      },
    });
  }

  return { cfg, sub };
}

test('listTasksAnchoredToThread and isSharedTaskThread detect >= 2 distinct tasks per thread accurately', () => {
  const env = makeTempEnv('gtd-shared-check-');
  try {
    const db = new DispatchDb(env.dbPath);
    const subId = 'sub:acme__app:control';

    assert.deepEqual(
      listTasksAnchoredToThread(db, {
        subscriptionId: subId,
        provider: 'slack',
        channelId: 'C_CTRL',
        threadId: '1700.100',
      }),
      []
    );
    assert.equal(
      isSharedTaskThread(db, {
        subscriptionId: subId,
        provider: 'slack',
        channelId: 'C_CTRL',
        threadId: '1700.100',
      }),
      false
    );

    db.upsertTaskChannelThread({
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number: 101,
      subscriptionId: subId,
      provider: 'slack',
      channelId: 'C_CTRL',
      threadId: '1700.100',
    });
    assert.equal(
      isSharedTaskThread(db, {
        subscriptionId: subId,
        provider: 'slack',
        channelId: 'C_CTRL',
        threadId: '1700.100',
      }),
      false
    );

    // Different thread does not count as shared
    db.upsertTaskChannelThread({
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number: 102,
      subscriptionId: subId,
      provider: 'slack',
      channelId: 'C_CTRL',
      threadId: '1700.200',
    });
    assert.equal(
      isSharedTaskThread(db, {
        subscriptionId: subId,
        provider: 'slack',
        channelId: 'C_CTRL',
        threadId: '1700.100',
      }),
      false
    );

    // Moving #102 to 1700.100 makes 1700.100 shared
    db.upsertTaskChannelThread({
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number: 102,
      subscriptionId: subId,
      provider: 'slack',
      channelId: 'C_CTRL',
      threadId: '1700.100',
    });
    const anchored = listTasksAnchoredToThread(db, {
      subscriptionId: subId,
      provider: 'slack',
      channelId: 'C_CTRL',
      threadId: '1700.100',
    });
    assert.equal(anchored.length, 2);
    assert.equal(
      isSharedTaskThread(db, {
        subscriptionId: subId,
        provider: 'slack',
        channelId: 'C_CTRL',
        threadId: '1700.100',
      }),
      true
    );
  } finally {
    env.cleanup();
  }
});

test('1:1 exclusive thread does NOT split on stage:human-gate, stage:blocked, or DAG alerts', async () => {
  const env = makeTempEnv('gtd-1to1-nosplit-');
  try {
    const db = new DispatchDb(env.dbPath);
    const { cfg, sub } = setupTestRepoAndControl(env, 'acme/app', { includeWorker: true });
    const repo = 'acme/app';
    const scopeKey = 'github.com|default|acme/app';

    db.upsertRepoItem({
      scopeKey,
      repo,
      number: 101,
      kind: 'issue',
      title: 'Single 1:1 issue',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate'],
      updated_at_iso: '2026-12-23T01:00:00Z',
    });
    db.upsertTaskChannelThread({
      scopeKey,
      repo,
      number: 101,
      subscriptionId: sub.id,
      provider: 'slack',
      channelId: 'C_CTRL',
      threadId: '1700.101',
    });

    const posted = [];
    let seq = 0;
    const fetchFn = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('chat.postMessage')) {
        seq += 1;
        const body = JSON.parse(String(init.body || '{}'));
        posted.push(body);
        return new Response(
          JSON.stringify({
            ok: true,
            channel: body.channel,
            ts: `1700.900${seq}`,
            message: { ts: `1700.900${seq}`, thread_ts: body.thread_ts || '' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    };

    const res = await pushControlEscalationsForRepo(db, cfg, cfg.repos[0], {
      nowMs: 10_000,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(res.length, 1);
    assert.equal(res[0].status, 'sent');
    assert.equal(res[0].splitApplied, false);
    assert.equal(res[0].threadId, '1700.101');
    assert.equal(posted.length, 1);
    assert.equal(posted[0].thread_ts, '1700.101');
    assert.equal(
      db.getTaskChannelThread({ scopeKey, number: 101, subscriptionId: sub.id })?.thread_id,
      '1700.101'
    );

    // stage:blocked on 1:1 exclusive thread also stays in 1700.101 without splitting
    db.upsertRepoItem({
      ...db.getRepoItem(scopeKey, 101),
      stage: 'stage:blocked',
      labels: ['stage:blocked'],
      updated_at_iso: '2026-12-23T01:05:00Z',
    });
    const resBlocked = await pushControlEscalationsForRepo(db, cfg, cfg.repos[0], {
      nowMs: 20_000,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(resBlocked.length, 1);
    assert.equal(resBlocked[0].status, 'sent');
    assert.equal(resBlocked[0].splitApplied, false);
    assert.equal(resBlocked[0].threadId, '1700.101');
    assert.equal(posted.length, 2);
    assert.equal(posted[1].thread_ts, '1700.101');
    assert.equal(
      db.getTaskChannelThread({ scopeKey, number: 101, subscriptionId: sub.id })?.thread_id,
      '1700.101'
    );

    // DAG alert (inflight_dependency_added) on a 1:1 exclusive thread also stays in its 1:1 thread
    db.upsertRepoItem({
      scopeKey,
      repo,
      number: 102,
      kind: 'issue',
      title: 'Single 1:1 DAG issue',
      state: 'open',
      stage: 'stage:work',
      labels: ['stage:work', 'P1'],
      priority: 'P1',
      priority_rank: 1,
    });
    db.upsertRepoItem({
      scopeKey,
      repo,
      number: 103,
      kind: 'issue',
      title: 'Open blocker 103',
      state: 'open',
      stage: 'stage:spec',
      labels: ['stage:spec', 'P1'],
      priority: 'P1',
      priority_rank: 1,
    });
    db.upsertTaskChannelThread({
      scopeKey,
      repo,
      number: 102,
      subscriptionId: sub.id,
      provider: 'slack',
      channelId: 'C_CTRL',
      threadId: '1700.102',
    });
    let execSeq = 0;
    const execFn = async () => ({
      stdout: JSON.stringify({ conversationId: `conv-1to1-${++execSeq}` }),
      stderr: '',
    });
    const tickStart = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: 30_000,
      execFn,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(tickStart.dispatched.some((d) => d.number === 102 && d.status === 'sent'), true);
    const postsBeforeDag = posted.length;

    db.replaceIssueDependencies(
      scopeKey,
      102,
      [{ blocked_by_scope_key: scopeKey, blocked_by_repo: repo, blocked_by_number: 103, blocked_by_state: 'open', blocked_by_title: 'Open blocker 103' }],
      31_000
    );
    const tickDag = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: 31_000,
      execFn,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(tickDag.dependencyAlerts.length, 1);
    assert.equal(tickDag.dependencyAlerts[0].kind, 'inflight_dependency_added');
    assert.equal(Boolean(tickDag.dependencyAlerts[0].splitApplied), false);
    assert.equal(tickDag.dependencyAlerts[0].threadId, '1700.102');
    const dagPosts = posted.slice(postsBeforeDag);
    assert.equal(dagPosts.length, 1);
    assert.equal(dagPosts[0].thread_ts, '1700.102');
    assert.equal(
      db.getTaskChannelThread({ scopeKey, number: 102, subscriptionId: sub.id })?.thread_id,
      '1700.102'
    );
  } finally {
    env.cleanup();
  }
});

test('shared thread splits stage:human-gate and stage:blocked into 1:1 decision threads, preserves peer anchors, leaves lightweight notice, and reuses 1:1 thread later', async () => {
  const env = makeTempEnv('gtd-shared-split-');
  try {
    const db = new DispatchDb(env.dbPath);
    const { cfg, sub } = setupTestRepoAndControl(env, 'acme/app');
    const repo = 'acme/app';
    const scopeKey = 'github.com|default|acme/app';
    const sharedThread = '1700.100';

    db.upsertRepoItem({
      scopeKey,
      repo,
      number: 101,
      kind: 'issue',
      title: 'Sub-task A',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate', 'P1'],
      updated_at_iso: '2026-12-23T01:00:00Z',
    });
    db.upsertRepoItem({
      scopeKey,
      repo,
      number: 102,
      kind: 'issue',
      title: 'Sub-task B',
      state: 'open',
      stage: 'stage:work',
      labels: ['stage:work', 'P1'],
      updated_at_iso: '2026-12-23T01:00:00Z',
    });
    db.upsertRepoItem({
      scopeKey,
      repo,
      number: 103,
      kind: 'issue',
      title: 'Sub-task C',
      state: 'open',
      stage: 'stage:work',
      labels: ['stage:work', 'P2'],
      updated_at_iso: '2026-12-23T01:00:00Z',
    });

    for (const num of [101, 102, 103]) {
      db.upsertTaskChannelThread({
        scopeKey,
        repo,
        number: num,
        subscriptionId: sub.id,
        provider: 'slack',
        channelId: 'C_CTRL',
        threadId: sharedThread,
      });
    }

    const posted = [];
    let seq = 0;
    const fetchFn = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('chat.postMessage')) {
        seq += 1;
        const body = JSON.parse(String(init.body || '{}'));
        const ts = `1700.500${seq}`;
        posted.push({ ts, ...body });
        return new Response(
          JSON.stringify({
            ok: true,
            channel: body.channel,
            ts,
            message: { ts, thread_ts: body.thread_ts || '' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (u.includes('chat.getPermalink')) {
        const parsed = new URL(u);
        const msgTs = parsed.searchParams.get('message_ts');
        return new Response(
          JSON.stringify({
            ok: true,
            channel: 'C_CTRL',
            permalink: `https://acme.slack.com/archives/C_CTRL/p${msgTs.replace('.', '')}`,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    };

    // 1. Tick 1: #101 enters stage:human-gate -> creates new top-level 1:1 decision thread + lightweight notice in sharedThread
    const esc1 = await pushControlEscalationsForRepo(db, cfg, cfg.repos[0], {
      nowMs: 10_000,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(esc1.length, 1);
    assert.equal(esc1[0].number, 101);
    assert.equal(esc1[0].splitApplied, true);
    assert.equal(esc1[0].originThreadId, sharedThread);

    const newThread101 = esc1[0].threadId;
    assert.ok(newThread101 && newThread101 !== sharedThread);
    assert.equal(posted.length, 2);
    // Primary 1:1 message has NO thread_ts (top-level)
    assert.equal(posted[0].thread_ts, undefined);
    assert.match(posted[0].text, /\[需要人工审批\] Issue acme\/app #101/);
    // Lightweight notice posted into origin shared thread
    assert.equal(posted[1].thread_ts, sharedThread);
    assert.match(posted[1].text, /^\[决策已分流\] Issue #101/);
    assert.match(posted[1].text, /https:\/\/acme\.slack\.com\/archives\/C_CTRL\/p17005001/);

    // Verify metadata originThreadId stored on new 1:1 message, and NOT on decision_split_notice
    const storedPrimary = db.getChannelMessage({
      subscriptionId: sub.id,
      provider: 'slack',
      channelId: 'C_CTRL',
      messageId: newThread101,
    });
    assert.equal(storedPrimary?.raw?.originThreadId, sharedThread);
    assert.equal(storedPrimary?.raw?.issueNumber, 101);
    const storedNotice = db.getChannelMessage({
      subscriptionId: sub.id,
      provider: 'slack',
      channelId: 'C_CTRL',
      messageId: esc1[0].splitNoticeMessageId,
    });
    assert.equal(storedNotice?.raw?.source, 'decision_split_notice');
    assert.equal(storedNotice?.raw?.originThreadId, undefined);

    // Anchor isolation: ONLY #101 updated; #102 and #103 remain on sharedThread
    assert.equal(
      db.getTaskChannelThread({ scopeKey, number: 101, subscriptionId: sub.id })?.thread_id,
      newThread101
    );
    assert.equal(
      db.getTaskChannelThread({ scopeKey, number: 102, subscriptionId: sub.id })?.thread_id,
      sharedThread
    );
    assert.equal(
      db.getTaskChannelThread({ scopeKey, number: 103, subscriptionId: sub.id })?.thread_id,
      sharedThread
    );

    // 2. Repeated poll while staying in stage:human-gate does NOT duplicate
    const escRepeat = await pushControlEscalationsForRepo(db, cfg, cfg.repos[0], {
      nowMs: 20_000,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(escRepeat.length, 0);
    assert.equal(posted.length, 2);

    // 3. #102 enters stage:blocked while still sharing sharedThread with #103 -> splits into its own 1:1 thread
    db.upsertRepoItem({
      ...db.getRepoItem(scopeKey, 102),
      stage: 'stage:blocked',
      labels: ['stage:blocked', 'P1'],
      updated_at_iso: '2026-12-23T01:05:00Z',
    });
    const esc2 = await pushControlEscalationsForRepo(db, cfg, cfg.repos[0], {
      nowMs: 30_000,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(esc2.length, 1);
    assert.equal(esc2[0].number, 102);
    assert.equal(esc2[0].splitApplied, true);
    const newThread102 = esc2[0].threadId;
    assert.ok(newThread102 && newThread102 !== sharedThread && newThread102 !== newThread101);
    assert.equal(
      db.getTaskChannelThread({ scopeKey, number: 103, subscriptionId: sub.id })?.thread_id,
      sharedThread
    );

    // 4. #101 exits stage:human-gate -> stage:work, then re-enters stage:human-gate, then enters stage:done
    //    Must REUSE newThread101 and never create a 3rd thread!
    db.upsertRepoItem({
      ...db.getRepoItem(scopeKey, 101),
      stage: 'stage:work',
      labels: ['stage:work', 'P1'],
      updated_at_iso: '2026-12-23T01:06:00Z',
    });
    await pushControlEscalationsForRepo(db, cfg, cfg.repos[0], {
      nowMs: 40_000,
      fetchFn,
      secretsPath: env.secretsPath,
    });

    db.upsertRepoItem({
      ...db.getRepoItem(scopeKey, 101),
      stage: 'stage:human-gate',
      labels: ['stage:human-gate', 'P1'],
      updated_at_iso: '2026-12-23T01:07:00Z',
    });
    const escReenter = await pushControlEscalationsForRepo(db, cfg, cfg.repos[0], {
      nowMs: 50_000,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(escReenter.length, 1);
    assert.equal(escReenter[0].splitApplied, false);
    assert.equal(escReenter[0].threadId, newThread101);
    assert.equal(posted[posted.length - 1].thread_ts, newThread101);

    db.upsertRepoItem({
      ...db.getRepoItem(scopeKey, 101),
      state: 'closed',
      stage: 'stage:done',
      labels: ['stage:done', 'P1'],
      updated_at_iso: '2026-12-23T01:08:00Z',
    });
    const escDone = await pushControlEscalationsForRepo(db, cfg, cfg.repos[0], {
      nowMs: 60_000,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(escDone.length, 1);
    assert.equal(escDone[0].splitApplied, false);
    assert.equal(escDone[0].threadId, newThread101);
    assert.equal(posted[posted.length - 1].thread_ts, newThread101);
  } finally {
    env.cleanup();
  }
});

test('DAG inflight_dependency_added alert splits shared thread into 1:1 decision thread without touching peer anchors', async () => {
  const env = makeTempEnv('gtd-dag-split-');
  try {
    const db = new DispatchDb(env.dbPath);
    const { cfg, sub } = setupTestRepoAndControl(env, 'acme/app', { includeWorker: true });
    const repo = 'acme/app';
    const scopeKey = 'github.com|default|acme/app';
    const sharedThread = '1700.200';

    db.upsertRepoItem({
      scopeKey,
      repo,
      number: 201,
      kind: 'issue',
      title: 'Running Issue 201',
      state: 'open',
      stage: 'stage:work',
      labels: ['stage:work', 'P1'],
      priority: 'P1',
      priority_rank: 1,
    });
    db.upsertRepoItem({
      scopeKey,
      repo,
      number: 202,
      kind: 'issue',
      title: 'Sibling Issue 202',
      state: 'open',
      stage: 'stage:spec',
      labels: ['stage:spec', 'P2'],
      priority: 'P2',
      priority_rank: 2,
    });
    db.upsertRepoItem({
      scopeKey,
      repo,
      number: 203,
      kind: 'issue',
      title: 'Newly Added Blocker 203',
      state: 'open',
      stage: 'stage:spec',
      labels: ['stage:spec', 'P1'],
      priority: 'P1',
      priority_rank: 1,
    });

    db.upsertTaskChannelThread({
      scopeKey,
      repo,
      number: 201,
      subscriptionId: sub.id,
      provider: 'slack',
      channelId: 'C_CTRL',
      threadId: sharedThread,
    });
    db.upsertTaskChannelThread({
      scopeKey,
      repo,
      number: 202,
      subscriptionId: sub.id,
      provider: 'slack',
      channelId: 'C_CTRL',
      threadId: sharedThread,
    });

    let seq = 0;
    const execFn = async () => ({
      stdout: JSON.stringify({ conversationId: `conv-run-${++seq}` }),
      stderr: '',
    });
    const posted = [];
    let slackSeq = 0;
    const fetchFn = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('chat.postMessage')) {
        slackSeq += 1;
        const body = JSON.parse(String(init.body || '{}'));
        const ts = `1700.700${slackSeq}`;
        posted.push({ ts, ...body });
        return new Response(
          JSON.stringify({
            ok: true,
            channel: body.channel,
            ts,
            message: { ts, thread_ts: body.thread_ts || '' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      // Simulate getPermalink unavailable -> graceful fallback without failing split
      throw new Error(`Unexpected fetch URL: ${u}`);
    };

    // Tick 1: Worker-A starts #201 (syncs progress card in sharedThread)
    const tick1 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: 1_000,
      execFn,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(tick1.dispatched.some((d) => d.number === 201 && d.status === 'sent'), true);
    const postsBeforeTick2 = posted.length;

    // Dynamically add open blocker #203 onto in-flight #201
    db.replaceIssueDependencies(
      scopeKey,
      201,
      [{ blocked_by_scope_key: scopeKey, blocked_by_repo: repo, blocked_by_number: 203, blocked_by_state: 'open', blocked_by_title: 'Newly Added Blocker 203' }],
      2_000
    );

    const tick2 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: 2_000,
      execFn,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(tick2.dependencyAlerts.length, 1);
    const alert = tick2.dependencyAlerts[0];
    assert.equal(alert.kind, 'inflight_dependency_added');
    assert.equal(alert.splitApplied, true);
    assert.equal(alert.originThreadId, sharedThread);
    assert.ok(alert.threadId && alert.threadId !== sharedThread);

    const tick2Posts = posted.slice(postsBeforeTick2);
    assert.equal(tick2Posts.length, 2);
    assert.equal(tick2Posts[0].thread_ts, undefined);
    assert.match(tick2Posts[0].text, /DAG 在途依赖变更告警/);
    assert.equal(tick2Posts[1].thread_ts, sharedThread);
    assert.match(tick2Posts[1].text, /^\[决策已分流\] Issue #201/);

    assert.equal(
      db.getTaskChannelThread({ scopeKey, number: 201, subscriptionId: sub.id })?.thread_id,
      alert.threadId
    );
    assert.equal(
      db.getTaskChannelThread({ scopeKey, number: 202, subscriptionId: sub.id })?.thread_id,
      sharedThread
    );

    // Repeat poll does not duplicate
    const tick3 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: 3_000,
      execFn,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(tick3.dependencyAlerts.length, 0);
    assert.equal(posted.length, postsBeforeTick2 + 2);
  } finally {
    env.cleanup();
  }
});

test('transient failure during split respects dedup cooldown and never creates duplicate 1:1 threads', async () => {
  const env = makeTempEnv('gtd-split-retry-');
  try {
    const db = new DispatchDb(env.dbPath);
    const { cfg, sub } = setupTestRepoAndControl(env, 'acme/app');
    const repo = 'acme/app';
    const scopeKey = 'github.com|default|acme/app';
    const sharedThread = '1700.300';

    db.upsertRepoItem({
      scopeKey,
      repo,
      number: 301,
      kind: 'issue',
      title: 'Split retry issue',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate'],
      updated_at_iso: '2026-12-23T01:00:00Z',
    });
    db.upsertRepoItem({
      scopeKey,
      repo,
      number: 302,
      kind: 'issue',
      title: 'Peer issue',
      state: 'open',
      stage: 'stage:work',
      labels: ['stage:work'],
      updated_at_iso: '2026-12-23T01:00:00Z',
    });
    db.upsertTaskChannelThread({
      scopeKey,
      repo,
      number: 301,
      subscriptionId: sub.id,
      provider: 'slack',
      channelId: 'C_CTRL',
      threadId: sharedThread,
    });
    db.upsertTaskChannelThread({
      scopeKey,
      repo,
      number: 302,
      subscriptionId: sub.id,
      provider: 'slack',
      channelId: 'C_CTRL',
      threadId: sharedThread,
    });

    let failPrimary = true;
    let failNotice = false;
    let seq = 0;
    const topLevelPosts = [];
    const fetchFn = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('chat.postMessage')) {
        const body = JSON.parse(String(init.body || '{}'));
        if (!body.thread_ts && failPrimary) {
          return new Response(JSON.stringify({ ok: false, error: 'internal_error' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (body.thread_ts === sharedThread && failNotice) {
          return new Response(JSON.stringify({ ok: false, error: 'transient_notice_err' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        seq += 1;
        const ts = `1700.800${seq}`;
        if (!body.thread_ts) topLevelPosts.push({ ts, ...body });
        return new Response(
          JSON.stringify({
            ok: true,
            channel: body.channel,
            ts,
            message: { ts, thread_ts: body.thread_ts || '' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    };

    // 1. Primary 1:1 send fails -> status='failed', anchor stays on sharedThread
    const rFail = await pushControlEscalationsForRepo(db, cfg, cfg.repos[0], {
      nowMs: 100_000,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(rFail.length, 1);
    assert.equal(rFail[0].status, 'failed');
    assert.equal(
      db.getTaskChannelThread({ scopeKey, number: 301, subscriptionId: sub.id })?.thread_id,
      sharedThread
    );

    // 2. Retry within 60s cooldown is suppressed even when Slack recovers
    failPrimary = false;
    const rCooldown = await pushControlEscalationsForRepo(db, cfg, cfg.repos[0], {
      nowMs: 120_000,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(rCooldown.length, 0);
    assert.equal(topLevelPosts.length, 0);

    // 3. After cooldown, primary succeeds even if notice fails; dedup becomes 'sent' and never opens a 2nd 1:1 thread
    failNotice = true;
    const rOk = await pushControlEscalationsForRepo(db, cfg, cfg.repos[0], {
      nowMs: 200_000,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(rOk.length, 1);
    assert.equal(rOk[0].status, 'sent');
    assert.equal(rOk[0].splitApplied, true);
    assert.equal(topLevelPosts.length, 1);
    assert.equal(
      db.getTaskChannelThread({ scopeKey, number: 301, subscriptionId: sub.id })?.thread_id,
      topLevelPosts[0].ts
    );

    // 4. Subsequent poll must NOT create another 1:1 thread
    failNotice = false;
    const rAfter = await pushControlEscalationsForRepo(db, cfg, cfg.repos[0], {
      nowMs: 300_000,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(rAfter.length, 0);
    assert.equal(topLevelPosts.length, 1);
  } finally {
    env.cleanup();
  }
});

test('BossInboxSheet reflects independent thread_id per task after split & explicit decision baseline rules (no heuristics)', async (t) => {
  const env = makeTempEnv('gtd-boss-split-baseline-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dir;
  try {
    const db = new DispatchDb(env.dbPath);
    const { cfg, sub } = setupTestRepoAndControl(env, 'acme/app');
    const repo = 'acme/app';
    const scopeKey = 'github.com|default|acme/app';
    const sharedThread = '1700.400';

    const T0 = 1_750_000_000_000;
    const T1 = 1_750_000_100_000;
    const T2 = 1_750_000_200_000;
    const T3 = 1_750_000_300_000;
    const T4 = 1_750_000_400_000;
    const T5 = 1_750_000_500_000;

    db.upsertRepoItem({
      scopeKey,
      repo,
      number: 401,
      kind: 'issue',
      title: 'Gate A',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate', 'P1'],
      priority: 'P1',
      priority_rank: 1,
      updated_at_ms: T1,
    });
    db.upsertRepoItem({
      scopeKey,
      repo,
      number: 402,
      kind: 'issue',
      title: 'Gate B',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate', 'P1'],
      priority: 'P1',
      priority_rank: 1,
      updated_at_ms: T1,
    });

    db.upsertTaskChannelThread(
      { scopeKey, repo, number: 401, subscriptionId: sub.id, provider: 'slack', channelId: 'C_CTRL', threadId: sharedThread },
      T0
    );
    db.upsertTaskChannelThread(
      { scopeKey, repo, number: 402, subscriptionId: sub.id, provider: 'slack', channelId: 'C_CTRL', threadId: sharedThread },
      T0
    );
    db.setLabelEpoch(sub.id, scopeKey, 401, 'escalation:stage:human-gate', { isActive: true, epoch: 1 }, T1);
    db.setLabelEpoch(sub.id, scopeKey, 402, 'escalation:stage:human-gate', { isActive: true, epoch: 1 }, T1);

    // Human replies to #402 at T2 in sharedThread -> #402 dismissed, #401 still pending
    db.upsertChannelMessages(sub.id, 'slack', 'C_CTRL', [
      {
        messageId: '1700.400.2',
        threadId: sharedThread,
        senderId: 'U_BOSS',
        senderName: 'Boss',
        botId: '',
        isBot: false,
        direction: 'inbound',
        text: '[#402] 先按这个方案跑',
        createdAtMs: T2,
        raw: { targetIssueNumber: 402 },
      },
    ]);

    const stateRuntime = createStateRuntime({
      hostAdapter: stubHostAdapter,
      sidecarWatch: { health: () => ({ running: true, status: 'running', lastTickAt: T2, lastError: '', updatedAt: T2, stale: false }) },
      slackOAuthManager: { getStatus: () => ({ status: 'idle' }) },
      server: null,
    });

    const uiHarness = createUiTestHarness(t);
    const ui = await uiHarness.loadBundle({
      exports: [
        `export { buildBossTodos } from '@/lib/boss-todos';`,
        `export { BossInboxSheet } from '@/components/BossInboxSheet';`,
        `export { TooltipProvider } from '@/components/ui/tooltip';`,
      ],
    });

    // Normal progress message (even with misleading text!) at T3 > T2 MUST NOT advance #402's baseline
    let seq = 0;
    const fetchFn = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('chat.postMessage')) {
        seq += 1;
        const body = JSON.parse(String(init.body || '{}'));
        const ts = `1700.900${seq}`;
        return new Response(
          JSON.stringify({
            ok: true,
            channel: body.channel,
            ts,
            message: { ts, thread_ts: body.thread_ts || '' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    };

    await sendControlChannelMessage(db, cfg, {
      subscriptionId: sub.id,
      channelId: 'C_CTRL',
      threadId: sharedThread,
      repo,
      issueNumber: 402,
      source: 'agent_sent',
      noDecision: true,
      text: '[#402] 常规进度同步：需要人工审批状态继续观察中',
      nowMs: T3,
      fetchFn,
      secretsPath: env.secretsPath,
    });

    const stateAfterProgress = stateRuntime.buildUiState(db, cfg, {});
    const todosAfterProgress = ui.buildBossTodos({
      repo,
      tasks: stateAfterProgress.tasks,
      subscriptions: cfg.subscriptions,
      taskChannelThreads: stateAfterProgress.taskChannelThreads,
    });
    assert.equal(
      todosAfterProgress.some((td) => td.number === 402),
      false,
      'Normal progress message must NOT cause #402 to reappear in Boss Inbox'
    );
    assert.equal(
      todosAfterProgress.some((td) => td.number === 401),
      true,
      '#401 must remain in Boss Inbox'
    );

    // Explicit structured decision request (--option) for #402 at T4 > T2 DOES advance baseline -> #402 reappears!
    await sendControlChannelMessage(db, cfg, {
      subscriptionId: sub.id,
      channelId: 'C_CTRL',
      threadId: sharedThread,
      repo,
      issueNumber: 402,
      source: 'agent_sent',
      options: ['同意合并 #402', '打回修改 #402'],
      text: '[#402] 终审就绪，请拍板',
      nowMs: T4,
      fetchFn,
      secretsPath: env.secretsPath,
    });

    const stateAfterDecision = stateRuntime.buildUiState(db, cfg, {});
    const task402 = stateAfterDecision.tasks.find((item) => item.number === 402);
    assert.equal(task402?.humanGateEnteredAt, T4);
    assert.equal(task402?.lastHumanReplyAt, T2);

    const todosShared = ui.buildBossTodos({
      repo,
      tasks: stateAfterDecision.tasks,
      subscriptions: cfg.subscriptions,
      taskChannelThreads: stateAfterDecision.taskChannelThreads,
    });
    assert.equal(todosShared.some((td) => td.number === 401), true);
    assert.equal(todosShared.some((td) => td.number === 402), true, '#402 must reappear after explicit --option decision request');

    // Before split, BossInboxSheet shows 共享线程 badge on both
    const mountedShared = await uiHarness.mount(
      (props) =>
        ui.createElement(
          ui.TooltipProvider,
          null,
          ui.createElement(ui.BossInboxSheet, props)
        ),
      {
        open: true,
        onOpenChange: () => {},
        repo,
        todos: todosShared,
        onOpenTodo: () => {},
      },
      { ui }
    );
    assert.ok(mountedShared.textOf().includes('共享线程'));

    // Now split #401 into a dedicated 1:1 decision thread via pushControlEscalationsForRepo
    // Clear #401's epoch so pushControlEscalationsForRepo triggers escalation_push(stage:human-gate) at T5
    db.setLabelEpoch(sub.id, scopeKey, 401, 'escalation:stage:human-gate', { isActive: false, epoch: 1 }, T4);
    const splitRes = await pushControlEscalationsForRepo(db, cfg, cfg.repos[0], {
      nowMs: T5,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(splitRes.length, 1);
    assert.equal(splitRes[0].number, 401);
    assert.equal(splitRes[0].splitApplied, true);
    const splitThread401 = splitRes[0].threadId;

    const stateAfterSplit = stateRuntime.buildUiState(db, cfg, {});
    const todosAfterSplit = ui.buildBossTodos({
      repo,
      tasks: stateAfterSplit.tasks,
      subscriptions: cfg.subscriptions,
      taskChannelThreads: stateAfterSplit.taskChannelThreads,
    });
    const todo401 = todosAfterSplit.find((td) => td.number === 401);
    const todo402 = todosAfterSplit.find((td) => td.number === 402);
    assert.equal(todo401?.thread?.threadId, splitThread401);
    assert.equal(todo402?.thread?.threadId, sharedThread);
    assert.notEqual(todo401?.thread?.threadId, todo402?.thread?.threadId);

    const mountedSplit = await uiHarness.mount(
      (props) =>
        ui.createElement(
          ui.TooltipProvider,
          null,
          ui.createElement(ui.BossInboxSheet, props)
        ),
      {
        open: true,
        onOpenChange: () => {},
        repo,
        todos: todosAfterSplit,
        onOpenTodo: () => {},
      },
      { ui }
    );
    assert.equal(
      mountedSplit.textOf().includes('共享线程'),
      false,
      'After split, #401 and #402 own distinct thread_ids and must no longer show shared-thread badge'
    );
  } finally {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    env.cleanup();
  }
});

test('opChannelSend supports explicit --decision flag and escalation_push(stage:human-gate) advances baseline within same round', async () => {
  const env = makeTempEnv('gtd-op-decision-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dir;
  try {
    const db = new DispatchDb(env.dbPath);
    const { cfg, sub } = setupTestRepoAndControl(env, 'acme/app');
    const repo = 'acme/app';
    const scopeKey = 'github.com|default|acme/app';
    const T1 = 1_750_000_100_000;
    const T2 = 1_750_000_200_000;
    const T3 = 1_750_000_300_000;

    db.upsertRepoItem({
      scopeKey,
      repo,
      number: 501,
      kind: 'issue',
      title: 'Explicit decision flag issue',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate'],
      updated_at_ms: T1,
    });
    db.upsertTaskChannelThread(
      { scopeKey, repo, number: 501, subscriptionId: sub.id, provider: 'slack', channelId: 'C_CTRL', threadId: '1700.501' },
      T1
    );
    db.setLabelEpoch(sub.id, scopeKey, 501, 'escalation:stage:human-gate', { isActive: true, epoch: 1 }, T1);
    db.upsertChannelMessages(sub.id, 'slack', 'C_CTRL', [
      {
        messageId: '1700.501.1',
        threadId: '1700.501',
        senderId: 'U_BOSS',
        senderName: 'Boss',
        botId: '',
        isBot: false,
        direction: 'inbound',
        text: 'Early reply',
        createdAtMs: T2,
        raw: {},
      },
    ]);

    const stateRuntime = createStateRuntime({
      hostAdapter: stubHostAdapter,
      sidecarWatch: { health: () => ({ running: true, status: 'running', lastTickAt: T2, lastError: '', updatedAt: T2, stale: false }) },
      slackOAuthManager: { getStatus: () => ({ status: 'idle' }) },
      server: null,
    });

    const origFetch = globalThis.fetch;
    let seq = 0;
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('chat.postMessage')) {
        seq += 1;
        const body = JSON.parse(String(init.body || '{}'));
        return new Response(
          JSON.stringify({
            ok: true,
            channel: body.channel,
            ts: `1700.501.${seq + 5}`,
            message: { ts: `1700.501.${seq + 5}`, thread_ts: body.thread_ts || '' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected fetch: ${u}`);
    };
    try {
      // Explicit escalation_push(stage:human-gate) in same round advances humanGateEnteredAt > T2
      await sendControlChannelMessage(db, cfg, {
        subscriptionId: sub.id,
        channelId: 'C_CTRL',
        threadId: '1700.501',
        repo,
        issueNumber: 501,
        source: 'escalation_push',
        stage: 'stage:human-gate',
        options: ['同意发布 #501', '暂缓发布 #501'],
        text: '需要再次确认终审',
        nowMs: T3,
        secretsPath: env.secretsPath,
      });
      const sMid = stateRuntime.buildUiState(db, cfg, {});
      assert.equal(sMid.tasks.find((it) => it.number === 501)?.humanGateEnteredAt, T3);

      const sent = await opChannelSend(db, cfg, {
        subscriptionId: sub.id,
        text: '请确认是否继续发布',
        repo,
        issueNumber: 501,
        decisionRequest: true,
        options: ['同意继续发布', '打回修改后再发'],
      });
      assert.equal(sent.ok, true);
      const anchor = db.getTaskChannelThread({ scopeKey, number: 501, subscriptionId: sub.id });
      assert.ok(Number(anchor?.decision_baseline_at || 0) >= T3);

      // Explicitly staged stage:blocked message with --option must NOT advance stage:human-gate baseline
      const blockedCreatedAt = Number(anchor?.decision_baseline_at || 0) + 500;
      await sendControlChannelMessage(db, cfg, {
        subscriptionId: sub.id,
        channelId: 'C_CTRL',
        threadId: '1700.501',
        repo,
        issueNumber: 501,
        source: 'agent_sent',
        stage: 'stage:blocked',
        options: ['补充阻塞原因', '暂缓等待处理'],
        text: '阻塞选项不应推进 human-gate 基线',
        nowMs: blockedCreatedAt,
        secretsPath: env.secretsPath,
      });
      const explicitDecisionTs = db.getLatestExplicitDecisionAtForThread({
        subscriptionId: sub.id,
        provider: 'slack',
        channelId: 'C_CTRL',
        threadId: '1700.501',
        targetIssueNumber: 501,
        allowQuickRepliesAfterMs: T2,
      });
      assert.notEqual(explicitDecisionTs, blockedCreatedAt);
    } finally {
      globalThis.fetch = origFetch;
    }
  } finally {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    env.cleanup();
  }
});

test('runCli channel send parses --decision and --approval as boolean flags without swallowing flags or bypassing --dry-run', async () => {
  const env = makeTempEnv('gtd-cli-decision-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  closeSharedDb();
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dir;
  const cfgPath = path.join(env.dir, 'config.json');

  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  let seq = 0;
  globalThis.fetch = async (url, init = {}) => {
    fetchCalls += 1;
    const u = String(url);
    if (u.includes('chat.postMessage')) {
      seq += 1;
      const body = JSON.parse(String(init.body || '{}'));
      return new Response(
        JSON.stringify({
          ok: true,
          channel: body.channel,
          ts: `1700.600.${seq}`,
          message: { ts: `1700.600.${seq}`, thread_ts: body.thread_ts || '' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    throw new Error(`Unexpected fetch URL: ${u}`);
  };

  try {
    const { cfg, sub } = setupTestRepoAndControl(env, 'acme/app');
    saveConfig(cfg, cfgPath);
    const db = new DispatchDb(env.dbPath);
    const repo = 'acme/app';
    const scopeKey = 'github.com|default|acme/app';

    db.upsertRepoItem({
      scopeKey,
      repo,
      number: 701,
      kind: 'issue',
      title: 'CLI boolean flag test',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate'],
      updated_at_ms: 1_000,
    });
    db.upsertTaskChannelThread(
      { scopeKey, repo, number: 701, subscriptionId: sub.id, provider: 'slack', channelId: 'C_CTRL', threadId: '1700.701' },
      1_000
    );

    // 1. --decision before --text with --dry-run must NOT swallow --text and must NOT call fetch
    const dryBeforeText = await runCli(
      [
        'channel',
        'send',
        '--sub',
        sub.id,
        '--issue',
        '701',
        '--decision',
        '--option',
        '同意发布 #701',
        '--option',
        '暂缓等待复核',
        '--text',
        '请审批发布',
        '--dry-run',
      ],
      { configPath: cfgPath, secretsPath: env.secretsPath }
    );
    assert.equal(dryBeforeText.data.dryRun, true);
    assert.equal(dryBeforeText.data.decisionRequest, true);
    assert.equal(dryBeforeText.data.text, '请审批发布\n\n1. 同意发布 #701\n2. 暂缓等待复核');
    assert.equal(fetchCalls, 0);

    // 2. --decision immediately before --dry-run must NOT swallow --dry-run and must NOT send live message
    const dryTrailing = await runCli(
      [
        'channel',
        'send',
        '--sub',
        sub.id,
        '--issue',
        '701',
        '--text',
        '请审批发布',
        '--option',
        '同意发布 #701',
        '--option',
        '暂缓等待复核',
        '--decision',
        '--dry-run',
      ],
      { configPath: cfgPath, secretsPath: env.secretsPath }
    );
    assert.equal(dryTrailing.data.dryRun, true);
    assert.equal(dryTrailing.data.decisionRequest, true);
    assert.equal(fetchCalls, 0);

    // 3. --decision=false must NOT exempt stage:human-gate from MISSING_DECISION_OPTIONS; --no-decision is the explicit exemption
    await assert.rejects(
      () =>
        runCli(
          ['channel', 'send', '--sub', sub.id, '--issue', '701', '--text', '普通同步', '--decision=false', '--dry-run'],
          { configPath: cfgPath, secretsPath: env.secretsPath }
        ),
      (err) => err?.code === 'MISSING_DECISION_OPTIONS'
    );
    assert.equal(fetchCalls, 0);

    const dryNoDecision = await runCli(
      ['channel', 'send', '--sub', sub.id, '--issue', '701', '--text', '普通同步', '--no-decision', '--dry-run'],
      { configPath: cfgPath, secretsPath: env.secretsPath }
    );
    assert.equal(dryNoDecision.data.dryRun, true);
    assert.equal(dryNoDecision.data.noDecision, true);
    assert.equal(dryNoDecision.data.decisionRequest, undefined);
    assert.equal(fetchCalls, 0);

    const liveNoDecision = await runCli(
      ['channel', 'send', '--sub', sub.id, '--issue', '701', '--text', '普通同步', '--no-decision'],
      { configPath: cfgPath, secretsPath: env.secretsPath }
    );
    assert.equal(liveNoDecision.data.ok, true);
    assert.equal(liveNoDecision.data.noDecision, true);
    assert.equal(fetchCalls, 1);
    const anchorAfterNoDecision = db.getTaskChannelThread({ scopeKey, number: 701, subscriptionId: sub.id });
    assert.equal(Number(anchorAfterNoDecision?.decision_baseline_at || 0), 0);
    const msgAfterNoDecision = db.getChannelMessage({
      subscriptionId: sub.id,
      provider: 'slack',
      channelId: 'C_CTRL',
      messageId: liveNoDecision.data.messageId,
    });
    assert.equal(Boolean(msgAfterNoDecision?.raw?.decisionRequest), false);
    assert.equal(msgAfterNoDecision?.raw?.noDecision, true);

    // 4. --decision at end (no value) succeeds and advances decision_baseline_at
    const liveDecision = await runCli(
      [
        'channel',
        'send',
        '--sub',
        sub.id,
        '--issue',
        '701',
        '--text',
        '请拍板发布',
        '--option',
        '同意发布 #701',
        '--option',
        '暂缓等待复核',
        '--decision',
      ],
      { configPath: cfgPath, secretsPath: env.secretsPath }
    );
    assert.equal(liveDecision.data.ok, true);
    assert.equal(fetchCalls, 2);
    const anchorAfterDecision = db.getTaskChannelThread({ scopeKey, number: 701, subscriptionId: sub.id });
    const baselineAfterDecision = Number(anchorAfterDecision?.decision_baseline_at || 0);
    assert.ok(baselineAfterDecision > 0);
    const msgAfterDecision = db.getChannelMessage({
      subscriptionId: sub.id,
      provider: 'slack',
      channelId: 'C_CTRL',
      messageId: liveDecision.data.messageId,
    });
    assert.equal(msgAfterDecision?.raw?.decisionRequest, true);

    // 5. --approval works identically in both dry-run and live send
    const dryApproval = await runCli(
      [
        'channel',
        'send',
        '--sub',
        sub.id,
        '--issue',
        '701',
        '--approval',
        '--option',
        '同意合并 PR',
        '--option',
        '打回修改 PR',
        '--text',
        '请审批 PR',
        '--dry-run',
      ],
      { configPath: cfgPath, secretsPath: env.secretsPath }
    );
    assert.equal(dryApproval.data.dryRun, true);
    assert.equal(dryApproval.data.decisionRequest, true);
    assert.equal(fetchCalls, 2);

    const liveApproval = await runCli(
      [
        'channel',
        'send',
        '--sub',
        sub.id,
        '--issue',
        '701',
        '--text',
        '请审批 PR',
        '--option',
        '同意合并 PR',
        '--option',
        '打回修改 PR',
        '--approval',
      ],
      { configPath: cfgPath, secretsPath: env.secretsPath }
    );
    assert.equal(liveApproval.data.ok, true);
    assert.equal(fetchCalls, 3);
    const msgAfterApproval = db.getChannelMessage({
      subscriptionId: sub.id,
      provider: 'slack',
      channelId: 'C_CTRL',
      messageId: liveApproval.data.messageId,
    });
    assert.equal(msgAfterApproval?.raw?.decisionRequest, true);
    const anchorAfterApproval = db.getTaskChannelThread({ scopeKey, number: 701, subscriptionId: sub.id });
    assert.ok(Number(anchorAfterApproval?.decision_baseline_at || 0) >= baselineAfterDecision);
  } finally {
    globalThis.fetch = origFetch;
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    env.cleanup();
  }
});

test('drainChannelInbox prefers anchoredTask.replyToMessageId over newer cross-repo replyToMessageId', async () => {
  const env = makeTempEnv('gtd-drain-coalesce-');
  try {
    const db = new DispatchDb(env.dbPath);
    const { cfg, sub } = setupTestRepoAndControl(env, 'acme/app');
    const repo = 'acme/app';

    db.upsertRepoItem({
      scopeKey: 'github.com|default|acme/app',
      repo,
      number: 601,
      kind: 'issue',
      title: 'Target issue 601',
      state: 'open',
      stage: 'stage:work',
      labels: ['stage:work'],
    });
    db.upsertChannelMessages(sub.id, 'slack', 'C_CTRL', [
      {
        messageId: '1700.10',
        threadId: '1700.600',
        senderId: 'U_BOT',
        senderName: 'Control',
        botId: 'B_BOT',
        isBot: true,
        direction: 'outbound',
        text: 'Update for #601',
        createdAtMs: 1000,
        raw: { repo: 'acme/app', issueNumber: 601 },
      },
      {
        messageId: '1700.11',
        threadId: '1700.600',
        senderId: 'U_BOSS',
        senderName: 'Boss',
        botId: '',
        isBot: false,
        direction: 'inbound',
        text: 'Confirm #601',
        createdAtMs: 2000,
        raw: { replyToMessageId: '1700.10' },
      },
      {
        messageId: '1700.99',
        threadId: '1700.600',
        senderId: 'U_BOT',
        senderName: 'Other',
        botId: 'B_BOT',
        isBot: true,
        direction: 'outbound',
        text: 'Other repo msg',
        createdAtMs: 2500,
        raw: { repo: 'other/repo', issueNumber: 999 },
      },
      {
        messageId: '1700.12',
        threadId: '1700.600',
        senderId: 'U_BOSS',
        senderName: 'Boss',
        botId: '',
        isBot: false,
        direction: 'inbound',
        text: 'Cross repo spoofed reply',
        createdAtMs: 3000,
        raw: { replyToMessageId: '1700.99', repo: 'other/repo', targetIssueNumber: 999 },
      },
    ]);

    db.enqueueChannelInbox(
      {
        eventKey: 'ev-601-1',
        subscriptionId: sub.id,
        provider: 'slack',
        channelId: 'C_CTRL',
        messageId: '1700.11',
        threadId: '1700.600',
        senderId: 'U_BOSS',
        senderName: 'Boss',
        textPreview: 'Confirm #601',
        matchedReason: 'all_messages',
        prompt: 'single-1',
      },
      2000
    );
    db.enqueueChannelInbox(
      {
        eventKey: 'ev-601-2',
        subscriptionId: sub.id,
        provider: 'slack',
        channelId: 'C_CTRL',
        messageId: '1700.12',
        threadId: '1700.600',
        senderId: 'U_BOSS',
        senderName: 'Boss',
        textPreview: 'Cross repo spoofed reply',
        matchedReason: 'all_messages',
        prompt: 'single-2',
      },
      3000
    );

    const execCalls = [];
    const execFn = async (bin, args) => {
      execCalls.push({ bin, args });
      return { stdout: 'ok', stderr: '' };
    };
    const fetchFn = async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    const drainRes = await drainChannelInbox(db, cfg, {
      subscriptionId: sub.id,
      nowMs: 4000,
      execFn,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(drainRes.dispatchedCount, 1);
    const dispatchedPrompt = String(execCalls.at(-1)?.args?.at(-1) || '');
    assert.match(dispatchedPrompt, /task: acme\/app#601/);
    assert.match(dispatchedPrompt, /reply_to: 1700\.10/);
  } finally {
    env.cleanup();
  }
});
