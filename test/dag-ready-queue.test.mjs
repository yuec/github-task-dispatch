import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { runCli } from '../src/cli/run-cli.mjs';
import { createDefaultConfig, saveConfig } from '../src/shared/config.mjs';
import {
  DAG_EXEMPT_ROLES,
  DAG_GATED_STAGES,
  evaluateRepoDag,
  evaluateRepoDagFromDb,
  isDagDependencyGated,
} from '../src/shared/dag.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { buildFactoryScaffoldFiles } from '../src/shared/factory-init.mjs';
import { syncIssueDependencies, syncRepo } from '../src/shared/github-sync.mjs';
import { opListTasks, opReadTask, opStatus } from '../src/shared/operations.mjs';
import { evaluateAndDispatchRepo, processDueRetries } from '../src/shared/orchestrator.mjs';
import { createStateRuntime } from '../src/server/state.mjs';
import { getHostAdapter } from '../src/shared/hosts/index.mjs';
import { setChannelSecret } from '../src/shared/channels/secret-store.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function makeTempEnv(prefix = 'gtd-dag-') {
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
    cleanup() {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeRepoAndSubs(repo = 'acme/dag', { strictPriorityBarrier = false, withSlack = false } = {}) {
  const cfg = createDefaultConfig();
  cfg.dispatchEnabled = true;
  cfg.strictPriorityBarrier = strictPriorityBarrier;
  cfg.repos.push({
    id: `repo:${repo}`,
    repo,
    alias: 'dag',
    localPath: '',
    enabled: true,
    factoryConfigPath: 'factory/config.json',
    allowSelfWakeMarkers: true,
  });

  cfg.subscriptions.push(
    {
      id: `sub:${repo.replace('/', '__')}:control`,
      repo,
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      routeMode: 'per-role',
      conversationId: 'conv-control',
      maxConcurrent: 1,
      model: 'pro',
      fallbackModels: ['flash'],
      playbookPath: 'factory/playbooks/control.md',
      promptTemplate: '',
      cooldownSec: 0,
      rules: {
        itemKinds: ['issue', 'pr'],
        matchAllOpen: false,
        allLabels: [],
        anyLabels: ['stage:spec', 'stage:human-gate', 'stage:blocked', 'stage:merge-queue'],
        excludeLabels: ['叫停'],
        wakeAgentIds: ['control'],
        watchMentions: [],
        allowSelfWakeMarkers: true,
        respectLeases: false,
        bestOf2Enabled: false,
        bestOf2Slots: ['candidate-a', 'candidate-b'],
      },
      poolMembers: [],
      humanChannel: withSlack
        ? {
            enabled: true,
            provider: 'slack',
            accountId: 'chacct:slack:dag',
            channelId: 'C_DAG_CTRL',
            channelName: 'ctrl-dag',
            triggerMode: 'all',
            triggerKeywords: [],
            notifyOnEscalation: true,
            ackReaction: false,
            maxAutomatedHops: 8,
          }
        : undefined,
    },
    {
      id: `sub:${repo.replace('/', '__')}:worker-pool`,
      repo,
      name: 'Worker Pool',
      unit: 'Worker',
      role: 'worker',
      enabled: true,
      routeMode: 'pool',
      conversationId: '',
      maxConcurrent: 2,
      model: 'inherit',
      fallbackModels: ['flash'],
      playbookPath: 'factory/playbooks/worker.md',
      promptTemplate: '',
      cooldownSec: 0,
      rules: {
        itemKinds: ['issue'],
        matchAllOpen: false,
        allLabels: ['stage:work'],
        anyLabels: [],
        excludeLabels: ['stage:blocked', '叫停'],
        wakeAgentIds: ['worker'],
        watchMentions: [],
        allowSelfWakeMarkers: true,
        respectLeases: true,
        bestOf2Enabled: true,
        bestOf2Slots: ['candidate-a', 'candidate-b'],
      },
      poolMembers: [
        {
          memberId: 'worker-a',
          unit: 'Worker-A',
          windowMode: 'ephemeral',
          conversationId: '',
          model: 'inherit',
          fallbackModels: ['flash'],
          modelFamily: 'gemini',
          capabilities: ['fullstack'],
          maxConcurrent: 1,
          enabled: true,
        },
        {
          memberId: 'worker-b',
          unit: 'Worker-B',
          windowMode: 'ephemeral',
          conversationId: '',
          model: 'inherit',
          fallbackModels: ['flash'],
          modelFamily: 'claude',
          capabilities: ['fullstack'],
          maxConcurrent: 1,
          enabled: true,
        },
      ],
    }
  );
  return cfg;
}

function seedIssue(db, repo, number, {
  title = `Issue #${number}`,
  state = 'open',
  stage = 'stage:work',
  priority = 'P2',
  priorityRank = 2,
  labels = null,
  updatedAtMs = 1000 + number,
} = {}) {
  const effectiveLabels = labels || [stage, priority, 'track:fast'].filter(Boolean);
  return db.upsertRepoItem(
    {
      scopeKey: `github.com|default|${repo}`,
      repo,
      number,
      kind: 'issue',
      title,
      body: '',
      state,
      author_login: 'alice',
      html_url: `https://github.com/${repo}/issues/${number}`,
      labels: effectiveLabels,
      stage,
      priority,
      priority_rank: priorityRank,
      track: 'track:fast',
      updated_at_iso: new Date(updatedAtMs).toISOString(),
      updated_at_ms: updatedAtMs,
      events_synced_at: updatedAtMs,
    },
    updatedAtMs
  );
}

test('syncRepo & syncIssueDependencies paginate blocked_by past 100 and replace deleted edges authoritatively', async () => {
  const env = makeTempEnv('gtd-dag-sync-');
  try {
    const repo = 'acme/dag-sync';
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      number: 1000 + i,
      title: `Dep ${1000 + i}`,
      state: 'open',
      labels: [{ name: 'stage:work' }],
      html_url: `https://github.com/${repo}/issues/${1000 + i}`,
    }));
    const page2 = [
      {
        number: 1100,
        title: 'Dep 1100',
        state: 'closed',
        labels: [{ name: 'stage:done' }],
        html_url: `https://github.com/${repo}/issues/1100`,
      },
    ];

    let phase = 1;
    const execFn = async (_bin, args) => {
      const url = args.find((a) => String(a).includes('/repos/')) || '';
      if (url.includes('/issues?state=open')) {
        return {
          stdout: `HTTP/2 200 OK\r\nETag: "e-${phase}"\r\n\r\n${JSON.stringify([
            {
              number: 50,
              title: 'Downstream #50',
              state: 'open',
              user: { login: 'alice' },
              labels: [{ name: 'stage:work' }, { name: 'P1' }],
              updated_at: `2026-12-21T0${phase}:00:00Z`,
              html_url: `https://github.com/${repo}/issues/50`,
            },
          ])}`,
          stderr: '',
        };
      }
      if (url.includes('/issues/50/comments')) {
        return { stdout: 'HTTP/2 200 OK\r\n\r\n[]', stderr: '' };
      }
      if (url.includes('/issues/50/dependencies/blocked_by')) {
        if (phase === 1) {
          const payload = url.includes('page=2') ? page2 : page1;
          return { stdout: `HTTP/2 200 OK\r\n\r\n${JSON.stringify(payload)}`, stderr: '' };
        }
        return {
          stdout: `HTTP/2 200 OK\r\n\r\n${JSON.stringify([
            {
              number: 1005,
              title: 'Dep 1005',
              state: 'open',
              labels: [{ name: 'stage:work' }],
              html_url: `https://github.com/${repo}/issues/1005`,
            },
          ])}`,
          stderr: '',
        };
      }
      return { stdout: 'HTTP/2 200 OK\r\n\r\n[]', stderr: '' };
    };

    const scopeKey = `github.com|default|${repo}`;
    const res1 = await syncRepo(env.db, { scopeKey, repo, enabled: true }, { nowMs: 10_000, execFn });
    assert.equal(res1.syncedCount, 1);
    const deps1 = env.db.listIssueDependencies({ scopeKey, issueNumber: 50 });
    assert.equal(deps1.length, 101);
    assert.equal(deps1.find((d) => d.blocked_by_number === 1100)?.blocked_by_state, 'closed');
    assert.equal(deps1.find((d) => d.blocked_by_number === 1100)?.blocked_by_stage, 'stage:done');

    // Phase 2: 100 edges removed on GitHub; only #1005 remains
    phase = 2;
    await syncRepo(env.db, { scopeKey, repo, enabled: true }, { nowMs: 20_000, execFn, forceFull: true });
    const deps2 = env.db.listIssueDependencies({ scopeKey, issueNumber: 50 });
    assert.equal(deps2.length, 1);
    assert.equal(deps2[0].blocked_by_number, 1005);

    // Direct syncIssueDependencies also clears when empty array returned
    const directRes = await syncIssueDependencies(env.db, { scopeKey, repo }, 50, {
      nowMs: 30_000,
      execFn: async () => ({ stdout: 'HTTP/2 200 OK\r\n\r\n[]', stderr: '' }),
    });
    assert.equal(directRes.ok, true);
    assert.equal(directRes.count, 0);
    assert.equal(env.db.listIssueDependencies({ scopeKey, issueNumber: 50 }).length, 0);
  } finally {
    env.cleanup();
  }
});

test('syncRepo degrades gracefully on 404/403 blocked_by endpoint and does not block normal dispatch', async () => {
  const env = makeTempEnv('gtd-dag-degrade-');
  try {
    const repo = 'acme/ghes-legacy';
    const cfg = makeRepoAndSubs(repo);
    saveConfig(cfg, env.cfgPath);

    for (const statusCode of [404, 403]) {
      const syncRes = await syncRepo(
        env.db,
        cfg.repos[0],
        {
          nowMs: 1000 + statusCode,
          forceFull: true,
          execFn: async (_bin, args) => {
            const url = args.find((a) => String(a).includes('/repos/')) || '';
            if (url.includes('/issues?state=open')) {
              return {
                stdout: `HTTP/2 200 OK\r\n\r\n${JSON.stringify([
                  {
                    number: 1,
                    title: 'Ready task on legacy GHES',
                    state: 'open',
                    user: { login: 'alice' },
                    labels: [{ name: 'stage:work' }, { name: 'P1' }],
                    updated_at: '2026-12-21T01:00:00Z',
                    html_url: `https://github.com/${repo}/issues/1`,
                  },
                ])}`,
                stderr: '',
              };
            }
            if (url.includes('/comments')) {
              return { stdout: 'HTTP/2 200 OK\r\n\r\n[]', stderr: '' };
            }
            if (url.includes('/dependencies/blocked_by')) {
              const err = new Error(`gh: HTTP ${statusCode} Not Found / Forbidden`);
              err.stderr = `HTTP ${statusCode}: feature unavailable`;
              throw err;
            }
            return { stdout: 'HTTP/2 200 OK\r\n\r\n[]', stderr: '' };
          },
        }
      );
      assert.equal(syncRes.error, undefined);
      assert.ok(syncRes.dependencyWarning && syncRes.dependencyWarning.includes('降级'));
    }

    const statusRes = await opStatus(env.db, cfg, { repo });
    assert.ok(statusRes.dependencySummary.warning);

    const evalRes = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 5000,
      execFn: async () => ({ stdout: JSON.stringify({ conversationId: 'conv-w-1' }), stderr: '' }),
    });
    assert.equal(evalRes.dispatched.length, 1);
    assert.equal(evalRes.dispatched[0].number, 1);
    assert.equal(evalRes.dispatched[0].status, 'sent');
  } finally {
    env.cleanup();
  }
});

test('DAG Ready Queue gates blocked stage:work items cleanly without slot/failure/retry cost and auto-unlocks when blocker closes or reaches stage:done', async () => {
  const env = makeTempEnv('gtd-dag-gate-');
  try {
    const repo = 'acme/dag-gate';
    const cfg = makeRepoAndSubs(repo);
    // Single worker slot so only ready task takes it; verify blocked P0 never occupies slot
    cfg.subscriptions[1].maxConcurrent = 2;

    seedIssue(env.db, repo, 1, { stage: 'stage:work', priority: 'P1', priorityRank: 1 });
    seedIssue(env.db, repo, 2, { stage: 'stage:work', priority: 'P0', priorityRank: 0 });
    seedIssue(env.db, repo, 3, { stage: 'stage:work', priority: 'P2', priorityRank: 2 });

    // #2 (P0) is blocked_by #1 (P1 open); #3 (P2) is blocked_by #4 (closed) -> #3 is ready!
    const scopeKey = `github.com|default|${repo}`;
    env.db.replaceIssueDependencies(
      scopeKey,
      2,
      [{ blocked_by_scope_key: scopeKey, blocked_by_repo: repo, blocked_by_number: 1, blocked_by_state: 'open', blocked_by_title: 'Issue #1' }],
      1000
    );
    env.db.replaceIssueDependencies(
      scopeKey,
      3,
      [{ blocked_by_scope_key: scopeKey, blocked_by_repo: repo, blocked_by_number: 4, blocked_by_state: 'closed', blocked_by_title: 'Issue #4' }],
      1000
    );

    let seq = 0;
    const execFn = async () => ({
      stdout: JSON.stringify({ conversationId: `conv-w-${++seq}` }),
      stderr: '',
    });

    const tick1 = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], { nowMs: 10_000, execFn });
    const dispatchedNums1 = tick1.dispatched.filter((d) => d.status === 'sent').map((d) => d.number).sort((a, b) => a - b);
    assert.deepEqual(dispatchedNums1, [1, 3]);
    assert.equal(tick1.deferredByDependency.length, 1);
    assert.equal(tick1.deferredByDependency[0].number, 2);
    assert.equal(tick1.deferredByDependency[0].dependencyState, 'blocked');

    // #2 must have zero occupancy, zero dispatch_log failure/retry, and uncommitted label epoch
    assert.equal(env.db.listActiveOccupancy({ scopeKey, number: 2, nowMs: 10_000 }).length, 0);
    assert.equal(env.db.listDispatchLogs({ scopeKey, number: 2 }).length, 0);
    assert.equal(env.db.getLabelEpoch(cfg.subscriptions[1].id, scopeKey, 2, 'stage_rule').is_active, 0);

    // Upstream #1 finishes via stage:done -> releases #1 occupancy & auto-unlocks #2 on next tick!
    seedIssue(env.db, repo, 1, { stage: 'stage:done', priority: 'P1', priorityRank: 1, updatedAtMs: 20_000 });
    const tick2 = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], { nowMs: 20_000, execFn });
    const dispatchedNums2 = tick2.dispatched.filter((d) => d.status === 'sent').map((d) => d.number);
    assert.deepEqual(dispatchedNums2, [2]);
    assert.equal(tick2.deferredByDependency.length, 0);
    assert.equal(env.db.listActiveOccupancy({ scopeKey, number: 2, nowMs: 20_000 }).length, 1);
  } finally {
    env.cleanup();
  }
});

test('DAG cycle detection marks cycle, alerts Control once (Slack + notifyFn), avoids Worker dispatch, and recovers when edge is removed', async () => {
  const env = makeTempEnv('gtd-dag-cycle-');
  try {
    const repo = 'acme/dag-cycle';
    const cfg = makeRepoAndSubs(repo, { withSlack: true });
    setChannelSecret('chacct:slack:dag', { botToken: 'mock-bot-token' }, env.secretsPath);

    seedIssue(env.db, repo, 10, { title: 'Task A', stage: 'stage:work', priority: 'P1', priorityRank: 1 });
    seedIssue(env.db, repo, 11, { title: 'Task B', stage: 'stage:work', priority: 'P1', priorityRank: 1 });

    const scopeKey = `github.com|default|${repo}`;
    env.db.replaceIssueDependencies(scopeKey, 10, [{ blocked_by_scope_key: scopeKey, blocked_by_repo: repo, blocked_by_number: 11, blocked_by_state: 'open' }], 1000);
    env.db.replaceIssueDependencies(scopeKey, 11, [{ blocked_by_scope_key: scopeKey, blocked_by_repo: repo, blocked_by_number: 10, blocked_by_state: 'open' }], 1000);

    const slackPosts = [];
    const fetchFn = async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      slackPosts.push(body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, channel: body.channel, ts: `1700000.${slackPosts.length}` }),
      };
    };
    const notifyCalls = [];
    const notifyFn = async (title, body) => notifyCalls.push({ title, body });
    const execCalls = [];
    const execFn = async (_bin, args) => {
      execCalls.push(args);
      return { stdout: JSON.stringify({ conversationId: `conv-${execCalls.length}` }), stderr: '' };
    };

    const tick1 = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 10_000,
      execFn,
      notifyFn,
      fetchFn,
      secretsPath: env.secretsPath,
    });

    assert.equal(tick1.dispatched.filter((d) => d.subscriptionId.includes('worker')).length, 0);
    assert.equal(tick1.dependencySummary.cycleCount, 2);
    assert.equal(tick1.dependencyAlerts.length, 1);
    assert.equal(tick1.dependencyAlerts[0].kind, 'dependency_cycle');
    assert.deepEqual(tick1.dependencyAlerts[0].numbers, [10, 11]);
    assert.equal(slackPosts.length, 1);
    assert.match(slackPosts[0].text, /循环依赖/);
    assert.equal(notifyCalls.length, 1);
    assert.equal(env.db.listActiveOccupancy({ scopeKey, nowMs: 10_000 }).length, 0);

    // Repeat tick does not re-spam Control
    const tick2 = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 20_000,
      execFn,
      notifyFn,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(tick2.dependencyAlerts.length, 0);
    assert.equal(slackPosts.length, 1);
    assert.equal(notifyCalls.length, 1);

    // Remove #11 -> #10 dependency edge: cycle resolves, #11 becomes ready and #10 stays blocked by #11
    env.db.replaceIssueDependencies(scopeKey, 11, [], 30_000);
    const tick3 = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 30_000,
      execFn,
      notifyFn,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(tick3.dependencySummary.cycleCount, 0);
    const workerDispatched = tick3.dispatched.filter((d) => d.subscriptionId.includes('worker') && d.status === 'sent');
    assert.deepEqual(workerDispatched.map((d) => d.number), [11]);
    assert.equal(tick3.deferredByDependency.map((d) => d.number).join(','), '10');
  } finally {
    env.cleanup();
  }
});

test('dynamic P0 line-jumping takes next free slot without preempting running Worker, and in-flight newly-added blocker warns without killing worktree', async () => {
  const env = makeTempEnv('gtd-dag-inflight-');
  try {
    const repo = 'acme/dag-inflight';
    const cfg = makeRepoAndSubs(repo);

    seedIssue(env.db, repo, 20, { title: 'Running P2', stage: 'stage:work', priority: 'P2', priorityRank: 2 });
    let seq = 0;
    const execFn = async () => ({
      stdout: JSON.stringify({ conversationId: `conv-run-${++seq}` }),
      stderr: '',
    });

    const tick1 = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], { nowMs: 1000, execFn });
    assert.equal(tick1.dispatched.length, 1);
    assert.equal(tick1.dispatched[0].number, 20);
    assert.equal(tick1.dispatched[0].unit, 'Worker-A');

    // Dynamically add urgent P0 #21 (ready) AND add blocker #22 onto already-running #20
    seedIssue(env.db, repo, 21, { title: 'Urgent P0', stage: 'stage:work', priority: 'P0', priorityRank: 0 });
    seedIssue(env.db, repo, 22, { title: 'New Blocker', stage: 'stage:spec', priority: 'P1', priorityRank: 1 });
    const scopeKey = `github.com|default|${repo}`;
    env.db.replaceIssueDependencies(
      scopeKey,
      20,
      [{ blocked_by_scope_key: scopeKey, blocked_by_repo: repo, blocked_by_number: 22, blocked_by_state: 'open', blocked_by_title: 'New Blocker' }],
      2000
    );

    const notifyCalls = [];
    const tick2 = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 2000,
      execFn,
      notifyFn: async (title, body) => notifyCalls.push({ title, body }),
    });

    // P0 #21 takes free Worker-B without preempting Worker-A on #20
    const workerDispatched = tick2.dispatched.filter((d) => d.subscriptionId.includes('worker') && d.status === 'sent');
    assert.deepEqual(workerDispatched.map((d) => d.number), [21]);
    assert.equal(workerDispatched[0].unit, 'Worker-B');

    // #20 occupancy is NOT killed/released, and Control receives inflight warning
    assert.equal(env.db.listActiveOccupancy({ scopeKey, number: 20, nowMs: 2000 }).length, 1);
    assert.equal(tick2.dependencyAlerts.length, 1);
    assert.equal(tick2.dependencyAlerts[0].kind, 'inflight_dependency_added');
    assert.equal(tick2.dependencyAlerts[0].number, 20);
    assert.equal(notifyCalls.length, 1);
    assert.match(notifyCalls[0].body, /不强杀/);
  } finally {
    env.cleanup();
  }
});

test('strictPriorityBarrier defaults to false (parallel) and when true defers lower-priority work until higher-priority stage:work/judge/merge-queue completes', async () => {
  const envOff = makeTempEnv('gtd-dag-barrier-off-');
  const envOn = makeTempEnv('gtd-dag-barrier-on-');
  try {
    const repo = 'acme/barrier';
    let seq = 0;
    const execFn = async () => ({ stdout: JSON.stringify({ conversationId: `conv-b-${++seq}` }), stderr: '' });

    // 1. Default strictPriorityBarrier=false -> P0 (#30) and P2 (#31) run in parallel
    const cfgOff = makeRepoAndSubs(repo, { strictPriorityBarrier: false });
    assert.equal(cfgOff.strictPriorityBarrier, false);
    seedIssue(envOff.db, repo, 30, { stage: 'stage:work', priority: 'P0', priorityRank: 0 });
    seedIssue(envOff.db, repo, 31, { stage: 'stage:work', priority: 'P2', priorityRank: 2 });
    const resOff = await evaluateAndDispatchRepo(envOff.db, cfgOff, cfgOff.repos[0], { nowMs: 1000, execFn });
    assert.deepEqual(
      resOff.dispatched.filter((d) => d.status === 'sent').map((d) => d.number).sort((a, b) => a - b),
      [30, 31]
    );
    assert.equal(resOff.deferredByPriorityBarrier.length, 0);

    // 2. strictPriorityBarrier=true -> P2 (#31) deferred while P0 (#30) is in stage:work / stage:judge / stage:merge-queue
    const cfgOn = makeRepoAndSubs(repo, { strictPriorityBarrier: true });
    seedIssue(envOn.db, repo, 30, { stage: 'stage:work', priority: 'P0', priorityRank: 0 });
    seedIssue(envOn.db, repo, 31, { stage: 'stage:work', priority: 'P2', priorityRank: 2 });

    const tickWork = await evaluateAndDispatchRepo(envOn.db, cfgOn, cfgOn.repos[0], { nowMs: 1000, execFn });
    assert.deepEqual(tickWork.dispatched.filter((d) => d.status === 'sent').map((d) => d.number), [30]);
    assert.equal(tickWork.deferredByPriorityBarrier.length, 1);
    assert.equal(tickWork.deferredByPriorityBarrier[0].number, 31);

    // Move #30 to stage:judge -> #31 still deferred
    seedIssue(envOn.db, repo, 30, { stage: 'stage:judge', priority: 'P0', priorityRank: 0, updatedAtMs: 2000 });
    const tickJudge = await evaluateAndDispatchRepo(envOn.db, cfgOn, cfgOn.repos[0], { nowMs: 2000, execFn });
    assert.equal(tickJudge.dispatched.filter((d) => d.subscriptionId.includes('worker')).length, 0);
    assert.equal(tickJudge.deferredByPriorityBarrier.length, 1);

    // Move #30 to stage:merge-queue -> #31 still deferred
    seedIssue(envOn.db, repo, 30, { stage: 'stage:merge-queue', priority: 'P0', priorityRank: 0, updatedAtMs: 3000 });
    const tickMerge = await evaluateAndDispatchRepo(envOn.db, cfgOn, cfgOn.repos[0], { nowMs: 3000, execFn });
    assert.equal(tickMerge.dispatched.filter((d) => d.subscriptionId.includes('worker')).length, 0);
    assert.equal(tickMerge.deferredByPriorityBarrier.length, 1);

    // #30 reaches stage:done -> #31 unlocks and dispatches!
    seedIssue(envOn.db, repo, 30, { stage: 'stage:done', priority: 'P0', priorityRank: 0, updatedAtMs: 4000 });
    const tickDone = await evaluateAndDispatchRepo(envOn.db, cfgOn, cfgOn.repos[0], { nowMs: 4000, execFn });
    assert.deepEqual(tickDone.dispatched.filter((d) => d.status === 'sent').map((d) => d.number), [31]);
    assert.equal(tickDone.deferredByPriorityBarrier.length, 0);

    // Blocked P0 (#40) waiting on ready P2 (#41) must NOT deadlock when strictPriorityBarrier=true
    seedIssue(envOn.db, repo, 40, { stage: 'stage:work', priority: 'P0', priorityRank: 0, updatedAtMs: 5000 });
    seedIssue(envOn.db, repo, 41, { stage: 'stage:work', priority: 'P2', priorityRank: 2, updatedAtMs: 5000 });
    const scopeKey = `github.com|default|${repo}`;
    envOn.db.replaceIssueDependencies(scopeKey, 40, [{ blocked_by_scope_key: scopeKey, blocked_by_repo: repo, blocked_by_number: 41, blocked_by_state: 'open' }], 5000);
    const tickNoDeadlock = await evaluateAndDispatchRepo(envOn.db, cfgOn, cfgOn.repos[0], { nowMs: 5000, execFn });
    assert.deepEqual(tickNoDeadlock.dispatched.filter((d) => d.status === 'sent').map((d) => d.number), [41]);
  } finally {
    envOff.cleanup();
    envOn.cleanup();
  }
});

test('opStatus, opListTasks, opReadTask, ui_get_state, CLI config/repo, and TasksView/TaskSheet UI expose readonly dependencyState and blockedByOpen', async () => {
  const env = makeTempEnv('gtd-dag-obs-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  try {
    process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dir;
    const repo = 'acme/dag-obs';
    const cfg = makeRepoAndSubs(repo);
    saveConfig(cfg, env.cfgPath);

    seedIssue(env.db, repo, 77, { title: 'Upstream #77', stage: 'stage:work', priority: 'P1', priorityRank: 1 });
    seedIssue(env.db, repo, 86, { title: 'Downstream #86', stage: 'stage:work', priority: 'P2', priorityRank: 2 });
    seedIssue(env.db, repo, 90, { title: 'Cycle A', stage: 'stage:work', priority: 'P2', priorityRank: 2 });
    seedIssue(env.db, repo, 91, { title: 'Cycle B', stage: 'stage:work', priority: 'P2', priorityRank: 2 });

    const scopeKey = `github.com|default|${repo}`;
    env.db.replaceIssueDependencies(scopeKey, 86, [{ blocked_by_scope_key: scopeKey, blocked_by_repo: repo, blocked_by_number: 77, blocked_by_state: 'open', blocked_by_title: 'Upstream #77' }], 1000);
    env.db.replaceIssueDependencies(scopeKey, 90, [{ blocked_by_scope_key: scopeKey, blocked_by_repo: repo, blocked_by_number: 91, blocked_by_state: 'open', blocked_by_title: 'Cycle B' }], 1000);
    env.db.replaceIssueDependencies(scopeKey, 91, [{ blocked_by_scope_key: scopeKey, blocked_by_repo: repo, blocked_by_number: 90, blocked_by_state: 'open', blocked_by_title: 'Cycle A' }], 1000);

    // 1. opListTasks / opReadTask / opStatus
    const listRes = opListTasks(env.db, { repo });
    const task86List = listRes.tasks.find((t) => t.number === 86);
    const task90List = listRes.tasks.find((t) => t.number === 90);
    assert.equal(task86List.dependencyState, 'blocked');
    assert.equal(task86List.blockedByOpen.length, 1);
    assert.equal(task86List.blockedByOpen[0].number, 77);
    assert.equal(task90List.dependencyState, 'cycle');

    const read86 = await opReadTask(env.db, { repo, number: 86 });
    assert.equal(read86.dependencyState, 'blocked');
    assert.equal(read86.blockedByOpen[0].number, 77);

    const statusRes = await opStatus(env.db, cfg, { repo });
    assert.equal(statusRes.dependencySummary.readyCount, 1);
    assert.equal(statusRes.dependencySummary.blockedCount, 1);
    assert.equal(statusRes.dependencySummary.cycleCount, 2);

    // 2. ui_get_state (createStateRuntime)
    const runtime = createStateRuntime({
      hostAdapter: getHostAdapter('antigravity'),
      sidecarWatch: { health: (_db, _cfg, h) => h },
      slackOAuthManager: { getStatus: () => ({ status: 'idle' }) },
      server: null,
    });
    const uiState = runtime.buildUiState(env.db, cfg, {});
    const uiTask86 = uiState.tasks.find((t) => t.number === 86);
    const uiTask90 = uiState.tasks.find((t) => t.number === 90);
    assert.equal(uiTask86.dependencyState, 'blocked');
    assert.equal(uiTask86.blockedByOpen[0].number, 77);
    assert.equal(uiTask90.dependencyState, 'cycle');

    const workerAgent = uiState.agentStates[scopeKey].find((a) => a.role === 'worker');
    assert.equal(workerAgent.pendingTasks.find((p) => p.number === 86)?.dependencyState, 'blocked');
    assert.equal(workerAgent.pendingTasks.find((p) => p.number === 90)?.dependencyState, 'cycle');

    // 3. CLI config update / repo upsert strictPriorityBarrier
    const cliCfgRes = await runCli(['config', 'update', '--strict-priority-barrier', 'true']);
    assert.equal(cliCfgRes.data.strictPriorityBarrier, true);
    const cliRepoRes = await runCli(['repo', 'upsert', '--repo', repo, '--strict-priority-barrier', 'false']);
    assert.equal(cliRepoRes.data.repo.strictPriorityBarrier, false);

    // 4. TasksView & TaskSheet readonly UI rendering (using esbuild + renderToStaticMarkup)
    const bundleOut = path.join(env.dir, 'ui-test.cjs');
    const entryCode = `
      export * as React from 'react';
      export { renderToStaticMarkup } from 'react-dom/server';
      export { TasksView } from ${JSON.stringify(path.join(PROJECT_ROOT, 'src/ui/components/TasksView.tsx'))};
      export { TaskRow } from ${JSON.stringify(path.join(PROJECT_ROOT, 'src/ui/components/TaskRow.tsx'))};
      export { TaskSheet } from ${JSON.stringify(path.join(PROJECT_ROOT, 'src/ui/components/TaskSheet.tsx'))};
      export { TooltipProvider } from ${JSON.stringify(path.join(PROJECT_ROOT, 'src/ui/components/ui/tooltip.tsx'))};
    `;
    const entryFile = path.join(env.dir, 'entry.tsx');
    fs.writeFileSync(entryFile, entryCode, 'utf8');
    fs.symlinkSync(
      path.join(PROJECT_ROOT, 'node_modules'),
      path.join(env.dir, 'node_modules'),
      'dir'
    );
    await esbuild.build({
      entryPoints: [entryFile],
      outfile: bundleOut,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      jsx: 'automatic',
      absWorkingDir: PROJECT_ROOT,
      nodePaths: [path.join(PROJECT_ROOT, 'node_modules')],
      external: ['react', 'react-dom', 'react-dom/server'],
      alias: { '@': path.join(PROJECT_ROOT, 'src/ui') },
      plugins: [
        {
          name: 'radix-dialog-inline-portal',
          setup(build) {
            build.onResolve({ filter: /^@radix-ui\/react-(dialog|alert-dialog)$/ }, () => ({
              path: 'radix-dialog-inline',
              namespace: 'radix-inline',
            }));
            build.onLoad({ filter: /.*/, namespace: 'radix-inline' }, () => ({
              contents: `
                import * as React from 'react';
                const makeEl = (Tag) => React.forwardRef(({ asChild, children, ...props }, ref) =>
                  asChild && React.isValidElement(children)
                    ? React.cloneElement(children, { ...props, ref })
                    : React.createElement(Tag, { ...props, ref }, children)
                );
                export const createDialogScope = () => () => ({});
                export const Root = ({ open, children }) => (open === false ? null : React.createElement('div', null, children));
                export const Portal = ({ children }) => React.createElement(React.Fragment, null, children);
                export const Overlay = makeEl('div');
                export const Content = React.forwardRef(({ children, onOpenAutoFocus, onCloseAutoFocus, ...props }, ref) =>
                  React.createElement('div', { ...props, ref }, children)
                );
                export const Trigger = makeEl('button');
                export const Close = makeEl('button');
                export const Action = makeEl('button');
                export const Cancel = makeEl('button');
                export const Title = makeEl('h2');
                export const Description = makeEl('p');
              `,
              loader: 'jsx',
            }));
          },
        },
      ],
    });
    const uiMod = await import(pathToFileURL(bundleOut).href);
    const ui = uiMod.default || uiMod;

    const tasksHtml = ui.renderToStaticMarkup(
      ui.React.createElement(
        ui.TooltipProvider,
        null,
        ui.React.createElement(ui.TasksView, {
          repo,
          tasks: uiState.tasks,
          subscriptions: cfg.subscriptions,
          agentStates: uiState.agentStates[scopeKey],
          onInspectTask: () => {},
          onSyncNow: () => {},
        })
      )
    );
    assert.match(tasksHtml, /循环依赖告警/);

    const blockedRowHtml = ui.renderToStaticMarkup(
      ui.React.createElement(
        ui.TooltipProvider,
        null,
        ui.React.createElement(ui.TaskRow, {
          repo,
          number: uiTask86.number,
          kind: uiTask86.kind,
          title: uiTask86.title,
          stage: uiTask86.stage,
          priority: uiTask86.priority,
          dependencyState: uiTask86.dependencyState,
          blockedByOpen: uiTask86.blockedByOpen,
          onInspect: () => {},
        })
      )
    );
    assert.match(blockedRowHtml, /等待前置: #77/);

    const cycleRowHtml = ui.renderToStaticMarkup(
      ui.React.createElement(
        ui.TooltipProvider,
        null,
        ui.React.createElement(ui.TaskRow, {
          repo,
          number: uiTask90.number,
          kind: uiTask90.kind,
          title: uiTask90.title,
          stage: uiTask90.stage,
          priority: uiTask90.priority,
          dependencyState: uiTask90.dependencyState,
          blockedByOpen: uiTask90.blockedByOpen,
          onInspect: () => {},
        })
      )
    );
    assert.match(cycleRowHtml, /循环依赖告警/);

    const sheetHtml = ui.renderToStaticMarkup(
      ui.React.createElement(
        ui.TooltipProvider,
        null,
        ui.React.createElement(ui.TaskSheet, {
          task: uiTask86,
          events: [],
          taskLogs: [],
          subscriptions: cfg.subscriptions,
          triggerSubId: cfg.subscriptions[1].id,
          triggerSlot: 'default',
          dryRunResult: null,
          busy: false,
          onChangeTriggerSubId: () => {},
          onChangeTriggerSlot: () => {},
          onClose: () => {},
          onRefreshTask: () => {},
          onTriggerDispatch: async () => true,
          onPostComment: async () => true,
        })
      )
    );
    assert.match(sheetHtml, /等待前置: #77/);
    assert.match(sheetHtml, /Upstream #77/);
  } finally {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    env.cleanup();
  }
});

test('Factory scaffold templates and dispatch-tasks skill document native blocked_by DAG Ready Queue without custom HTML comments', () => {
  const files = buildFactoryScaffoldFiles('acme/new-project', { authLogin: 'octo' });
  const controlMd = files.find((f) => f.relPath === 'factory/playbooks/control.md')?.content || '';
  const plannerMd = files.find((f) => f.relPath === 'factory/playbooks/planner.md')?.content || '';
  const factoryCfg = JSON.parse(files.find((f) => f.relPath === 'factory/config.json')?.content || '{}');

  assert.equal(factoryCfg.strictPriorityBarrier, false);
  for (const md of [controlMd, plannerMd]) {
    assert.ok(md.includes('blocked_by'), 'playbook must reference native blocked_by');
    assert.ok(md.includes('gh issue edit'), 'playbook must show gh issue edit --add-blocked-by');
    assert.ok(md.includes('DAG Ready Queue'), 'playbook must mention DAG Ready Queue');
    assert.ok(md.includes('stage:work'), 'playbook must mention stage:work');
    assert.equal(md.includes('depends-on'), false, 'must not mention custom depends-on protocol');
  }

  const skillMd = fs.readFileSync(path.join(PROJECT_ROOT, 'skills', 'dispatch-tasks', 'SKILL.md'), 'utf8');
  assert.ok(skillMd.includes('blocked_by'));
  assert.ok(skillMd.includes('dependencyState'));
  assert.ok(skillMd.includes('blockedByOpen'));
  assert.ok(skillMd.includes('DAG Ready Queue'));
});

test('evaluateRepoDag handles cross-repo blockers and self-loops cleanly', () => {
  const items = [
    { repo: 'acme/a', number: 1, kind: 'issue', state: 'open', labels: ['stage:work'] },
    { repo: 'acme/a', number: 2, kind: 'issue', state: 'open', labels: ['stage:work'] },
  ];
  const deps = [
    {
      repo: 'acme/a',
      issue_number: 1,
      blocked_by_repo: 'acme/a',
      blocked_by_number: 1,
      blocked_by_state: 'open',
      blocked_by_stage: '',
      blocked_by_title: 'Self',
    },
    {
      repo: 'acme/a',
      issue_number: 2,
      blocked_by_repo: 'acme/other',
      blocked_by_number: 99,
      blocked_by_state: 'open',
      blocked_by_stage: '',
      blocked_by_title: 'External',
    },
  ];
  const dag = evaluateRepoDag('acme/a', items, deps);
  assert.equal(dag.metaByNumber.get(1)?.dependencyState, 'cycle');
  assert.equal(dag.metaByNumber.get(2)?.dependencyState, 'blocked');
  assert.equal(dag.metaByNumber.get(2)?.blockedByOpen[0].repo, 'acme/other');

  // Standalone evaluateRepoDagFromDb with null db degrades cleanly
  const emptyDag = evaluateRepoDagFromDb(null, 'acme/a', items);
  assert.equal(emptyDag.metaByNumber.get(1)?.dependencyState, 'ready');
});

test('DAG gate blocks planner/sensor/worker/stage:work-custom on blocked or cyclic issues while exempting control, judge, and mention-only custom without altering strictPriorityBarrier scope', async () => {
  const env = makeTempEnv('gtd-dag-wake-role-');
  try {
    const repo = 'acme/dag-wake-role';
    const cfg = makeRepoAndSubs(repo, { strictPriorityBarrier: true });

    // Add planner, judge, sensor, custom (mention-only), and custom (stage:work) subscriptions
    cfg.subscriptions.push(
      {
        id: `sub:${repo.replace('/', '__')}:planner`,
        repo,
        name: 'Planner',
        unit: 'Planner',
        role: 'planner',
        enabled: true,
        routeMode: 'per-role',
        conversationId: 'conv-planner',
        maxConcurrent: 1,
        model: 'pro',
        fallbackModels: ['flash'],
        playbookPath: 'factory/playbooks/planner.md',
        promptTemplate: '',
        cooldownSec: 0,
        rules: {
          itemKinds: ['issue'],
          matchAllOpen: false,
          allLabels: ['stage:plan'],
          anyLabels: [],
          excludeLabels: ['stage:blocked', '叫停'],
          wakeAgentIds: ['planner'],
          watchMentions: [],
          allowSelfWakeMarkers: true,
          respectLeases: false,
        },
        poolMembers: [],
      },
      {
        id: `sub:${repo.replace('/', '__')}:judge`,
        repo,
        name: 'Judge',
        unit: 'Judge',
        role: 'judge',
        enabled: true,
        routeMode: 'per-role',
        conversationId: 'conv-judge',
        maxConcurrent: 1,
        model: 'pro',
        fallbackModels: ['flash'],
        playbookPath: 'factory/playbooks/judge.md',
        promptTemplate: '',
        cooldownSec: 0,
        rules: {
          itemKinds: ['issue', 'pr'],
          matchAllOpen: false,
          allLabels: [],
          anyLabels: ['stage:judge'],
          excludeLabels: ['stage:blocked', '叫停'],
          wakeAgentIds: ['judge'],
          watchMentions: [],
          allowSelfWakeMarkers: true,
          respectLeases: false,
        },
        poolMembers: [],
      },
      {
        id: `sub:${repo.replace('/', '__')}:custom-mention`,
        repo,
        name: 'Security Advisor',
        unit: 'Security',
        role: 'custom',
        enabled: true,
        routeMode: 'per-role',
        conversationId: 'conv-sec',
        maxConcurrent: 1,
        model: 'pro',
        fallbackModels: ['flash'],
        playbookPath: '',
        promptTemplate: '',
        cooldownSec: 0,
        rules: {
          itemKinds: ['issue'],
          matchAllOpen: false,
          allLabels: [],
          anyLabels: [],
          excludeLabels: [],
          wakeAgentIds: ['security'],
          watchMentions: ['security'],
          allowSelfWakeMarkers: true,
          respectLeases: false,
        },
        poolMembers: [],
      },
      {
        id: `sub:${repo.replace('/', '__')}:custom-worker`,
        repo,
        name: 'Custom Frontend Worker',
        unit: 'FrontendWorker',
        role: 'custom',
        enabled: true,
        routeMode: 'per-role',
        conversationId: 'conv-fe',
        maxConcurrent: 1,
        model: 'inherit',
        fallbackModels: ['flash'],
        playbookPath: '',
        promptTemplate: '',
        cooldownSec: 0,
        rules: {
          itemKinds: ['issue'],
          matchAllOpen: false,
          allLabels: ['stage:work', 'area:fe'],
          anyLabels: [],
          excludeLabels: ['stage:blocked', '叫停'],
          wakeAgentIds: [],
          watchMentions: [],
          allowSelfWakeMarkers: true,
          respectLeases: false,
        },
        poolMembers: [],
      }
    );

    // #1: P0 ready & running (creates strictPriorityBarrier rank 0)
    // #2: P2 stage:work blocked by #1, receives <!-- wake:control:... -->, <!-- wake:judge:... -->, and <!-- wake:planner:... -->
    // #3: P2 stage:work in cycle with #4, receives <!-- wake:control:... --> and <!-- wake:security:... -->
    // #5: P2 stage:work ready (NOT blocked), receives <!-- wake:control:... --> while P0 #1 is active (tests strictPriorityBarrier)
    // #7: P2 stage:plan ready (NOT blocked) while P0 #1 is active -> strictPriorityBarrier must NOT defer planner
    seedIssue(env.db, repo, 1, { stage: 'stage:work', priority: 'P0', priorityRank: 0, updatedAtMs: 1000 });
    seedIssue(env.db, repo, 2, {
      stage: 'stage:work',
      priority: 'P2',
      priorityRank: 2,
      labels: ['stage:work', 'P2', 'track:fast', 'area:fe'],
      updatedAtMs: 1001,
    });
    seedIssue(env.db, repo, 3, { stage: 'stage:work', priority: 'P2', priorityRank: 2, updatedAtMs: 1002 });
    seedIssue(env.db, repo, 4, { stage: 'stage:work', priority: 'P2', priorityRank: 2, updatedAtMs: 1003 });
    seedIssue(env.db, repo, 5, { stage: 'stage:work', priority: 'P2', priorityRank: 2, updatedAtMs: 1004 });
    seedIssue(env.db, repo, 7, { stage: 'stage:plan', priority: 'P2', priorityRank: 2, updatedAtMs: 1005 });

    const scopeKey = `github.com|default|${repo}`;
    env.db.replaceIssueDependencies(scopeKey, 2, [{ blocked_by_scope_key: scopeKey, blocked_by_repo: repo, blocked_by_number: 1, blocked_by_state: 'open' }], 1000);
    env.db.replaceIssueDependencies(scopeKey, 3, [{ blocked_by_scope_key: scopeKey, blocked_by_repo: repo, blocked_by_number: 4, blocked_by_state: 'open' }], 1000);
    env.db.replaceIssueDependencies(scopeKey, 4, [{ blocked_by_scope_key: scopeKey, blocked_by_repo: repo, blocked_by_number: 3, blocked_by_state: 'open' }], 1000);

    env.db.upsertRepoEvents(scopeKey, 2, [
      {
        event_uid: 'comment:wake-ctrl-2',
        event_type: 'comment',
        author_login: 'judge',
        is_bot: false,
        body: '<!-- wake:control:rework from=Judge -->\n请 Control 核查依赖阻塞',
        created_at_iso: new Date(1500).toISOString(),
        created_at_ms: 1500,
      },
      {
        event_uid: 'comment:wake-judge-2',
        event_type: 'comment',
        author_login: 'control',
        is_bot: false,
        body: '<!-- wake:judge:audit from=Control -->\n请 Judge 复核阻塞态',
        created_at_iso: new Date(1501).toISOString(),
        created_at_ms: 1501,
      },
      {
        event_uid: 'comment:wake-plan-2',
        event_type: 'comment',
        author_login: 'judge',
        is_bot: false,
        body: '<!-- wake:planner:replan from=Judge -->\n请 Planner 评估前置拆分',
        created_at_iso: new Date(1502).toISOString(),
        created_at_ms: 1502,
      },
    ]);
    env.db.upsertRepoEvents(scopeKey, 3, [
      {
        event_uid: 'comment:wake-ctrl-3',
        event_type: 'comment',
        author_login: 'sensor',
        is_bot: false,
        body: '<!-- wake:control:cycle from=Sensor -->\n检测到循环依赖请解环',
        created_at_iso: new Date(1503).toISOString(),
        created_at_ms: 1503,
      },
      {
        event_uid: 'comment:wake-sec-3',
        event_type: 'comment',
        author_login: 'alice',
        is_bot: false,
        body: '<!-- wake:security:review from=Alice -->\n顺便检查安全影响',
        created_at_iso: new Date(1504).toISOString(),
        created_at_ms: 1504,
      },
    ]);
    env.db.upsertRepoEvents(scopeKey, 5, [
      {
        event_uid: 'comment:wake-ctrl-5',
        event_type: 'comment',
        author_login: 'alice',
        is_bot: false,
        body: '<!-- wake:control:triage from=Alice -->\n低优先级任务在 barrier 下仍需唤醒 Control',
        created_at_iso: new Date(1505).toISOString(),
        created_at_ms: 1505,
      },
    ]);

    let seq = 0;
    const execFn = async () => ({ stdout: JSON.stringify({ conversationId: `conv-wr-${++seq}` }), stderr: '' });
    const tick = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], { nowMs: 2000, execFn });

    const sentBySubAndNum = tick.dispatched
      .filter((d) => d.status === 'sent' || d.status === 'queued_busy')
      .map((d) => `${d.subscriptionId.split(':').pop()}#${d.number}`);

    // Control, Judge, and custom mention-only Security fire; ready stage:plan Planner #7 is NOT blocked by strictPriorityBarrier
    assert.ok(sentBySubAndNum.includes('control#2'), `expected control#2 in ${sentBySubAndNum}`);
    assert.ok(sentBySubAndNum.includes('judge#2'), `expected judge#2 in ${sentBySubAndNum}`);
    assert.ok(sentBySubAndNum.includes('control#3'), `expected control#3 in ${sentBySubAndNum}`);
    assert.ok(sentBySubAndNum.includes('control#5'), `expected control#5 in ${sentBySubAndNum}`);
    assert.ok(sentBySubAndNum.includes('custom-mention#3'), `expected custom-mention#3 in ${sentBySubAndNum}`);
    assert.ok(sentBySubAndNum.includes('planner#7'), `expected planner#7 in ${sentBySubAndNum}`);

    // Control, Judge, and custom-mention are exempt from DAG gating; Planner on blocked #2 IS gated
    assert.equal(tick.deferredByDependency.some((d) => d.subscriptionId.endsWith(':control')), false);
    assert.equal(tick.deferredByDependency.some((d) => d.subscriptionId.endsWith(':judge')), false);
    assert.equal(tick.deferredByDependency.some((d) => d.subscriptionId.endsWith(':custom-mention')), false);
    assert.equal(tick.deferredByPriorityBarrier.some((d) => d.subscriptionId.endsWith(':control')), false);
    assert.equal(tick.deferredByPriorityBarrier.some((d) => d.subscriptionId.endsWith(':planner')), false);

    assert.ok(tick.deferredByDependency.some((d) => d.subscriptionId.endsWith(':planner') && d.number === 2));
    assert.ok(tick.deferredByDependency.some((d) => d.subscriptionId.endsWith(':worker-pool') && d.number === 2));
    assert.ok(tick.deferredByDependency.some((d) => d.subscriptionId.endsWith(':custom-worker') && d.number === 2));
    assert.ok(tick.deferredByDependency.some((d) => d.subscriptionId.endsWith(':worker-pool') && d.number === 3));
    assert.ok(tick.deferredByPriorityBarrier.some((d) => d.subscriptionId.endsWith(':worker-pool') && d.number === 5));

    // processDueRetries reuses isDagDependencyGated: Control & Judge retries on blocked #6 succeed, Worker retry stays deferred
    seedIssue(env.db, repo, 6, { stage: 'stage:work', priority: 'P2', priorityRank: 2, updatedAtMs: 2500 });
    env.db.replaceIssueDependencies(scopeKey, 6, [{ blocked_by_scope_key: scopeKey, blocked_by_repo: repo, blocked_by_number: 1, blocked_by_state: 'open' }], 2500);

    const ctrlSub = cfg.subscriptions.find((s) => s.role === 'control');
    const judgeSub = cfg.subscriptions.find((s) => s.role === 'judge');
    const workerSub = cfg.subscriptions.find((s) => s.role === 'worker');
    env.db.releaseOccupancy({ subscriptionId: ctrlSub.id });
    env.db.releaseOccupancy({ subscriptionId: judgeSub.id });
    const ctrlRetryKey = `wake:${ctrlSub.id}:${scopeKey}#6:retry-test`;
    const judgeRetryKey = `wake:${judgeSub.id}:${scopeKey}#6:retry-test`;
    const workerRetryKey = `rule:${workerSub.id}:${scopeKey}#6:retry-test`;

    env.db.claimDispatchEvent({ eventKey: ctrlRetryKey, subscriptionId: ctrlSub.id, scopeKey, repo, number: 6, unit: 'Control', slot: 'default', nowMs: 3000 });
    env.db.updateDispatchStatus(ctrlRetryKey, 'failed', { nextRetryAt: 3100, retryCount: 1 }, 3000);
    env.db.claimDispatchEvent({ eventKey: judgeRetryKey, subscriptionId: judgeSub.id, scopeKey, repo, number: 6, unit: 'Judge', slot: 'default', nowMs: 3000 });
    env.db.updateDispatchStatus(judgeRetryKey, 'failed', { nextRetryAt: 3100, retryCount: 1 }, 3000);
    env.db.claimDispatchEvent({ eventKey: workerRetryKey, subscriptionId: workerSub.id, scopeKey, repo, number: 6, unit: 'Worker-B', slot: 'default', nowMs: 3000 });
    env.db.updateDispatchStatus(workerRetryKey, 'failed', { nextRetryAt: 3100, retryCount: 1 }, 3000);

    const retried = await processDueRetries(env.db, cfg, { nowMs: 4000, execFn });
    assert.deepEqual(
      retried.map((r) => ({ eventKey: r.eventKey, status: r.status })),
      [
        { eventKey: ctrlRetryKey, status: 'sent' },
        { eventKey: judgeRetryKey, status: 'sent' },
      ]
    );

    // Once blocker #1 reaches stage:done, Worker retry on #6 proceeds!
    seedIssue(env.db, repo, 1, { stage: 'stage:done', priority: 'P0', priorityRank: 0, updatedAtMs: 5000 });
    const retriedAfterUnlock = await processDueRetries(env.db, cfg, { nowMs: 5000, execFn });
    assert.deepEqual(
      retriedAfterUnlock.map((r) => ({ eventKey: r.eventKey, status: r.status })),
      [{ eventKey: workerRetryKey, status: 'sent' }]
    );
  } finally {
    env.cleanup();
  }
});

test('syncRepo treats 403 rate-limit errors on blocked_by as transient instead of featureUnsupported', async () => {
  const env = makeTempEnv('gtd-dag-ratelimit-');
  try {
    const repo = 'acme/dag-ratelimit';
    const syncRes = await syncRepo(
      env.db,
      { repo, enabled: true },
      {
        nowMs: 1000,
        forceFull: true,
        execFn: async (_bin, args) => {
          const url = args.find((a) => String(a).includes('/repos/')) || '';
          if (url.includes('/issues?state=open')) {
            return {
              stdout: `HTTP/2 200 OK\r\n\r\n${JSON.stringify([
                {
                  number: 404,
                  title: 'Issue 404',
                  state: 'open',
                  user: { login: 'alice' },
                  labels: [{ name: 'stage:work' }],
                  updated_at: '2026-12-21T01:00:00Z',
                  html_url: `https://github.com/${repo}/issues/404`,
                },
                {
                  number: 405,
                  title: 'Issue 405',
                  state: 'open',
                  user: { login: 'alice' },
                  labels: [{ name: 'stage:work' }],
                  updated_at: '2026-12-21T01:00:00Z',
                  html_url: `https://github.com/${repo}/issues/405`,
                },
              ])}`,
              stderr: '',
            };
          }
          if (url.includes('/comments')) {
            return { stdout: 'HTTP/2 200 OK\r\n\r\n[]', stderr: '' };
          }
          if (url.includes('/dependencies/blocked_by')) {
            const err = new Error('gh: HTTP 403 API rate limit exceeded');
            err.stderr = 'HTTP 403: API rate limit exceeded';
            throw err;
          }
          return { stdout: 'HTTP/2 200 OK\r\n\r\n[]', stderr: '' };
        },
      }
    );
    assert.equal(syncRes.error, undefined);
    assert.ok(syncRes.dependencyWarning && syncRes.dependencyWarning.includes('同步失败'));
    assert.equal(syncRes.dependencyWarning.includes('不可用或权限不足'), false);
  } finally {
    env.cleanup();
  }
});

test('isDagDependencyGated predicate enforces kind, exempt roles, gated stages, worker fallback, and custom stage:work boundary', () => {
  assert.deepEqual([...DAG_GATED_STAGES].sort(), ['stage:plan', 'stage:sensor', 'stage:work']);
  assert.deepEqual([...DAG_EXEMPT_ROLES].sort(), ['control', 'judge']);

  // Positive cases
  assert.equal(isDagDependencyGated({ kind: 'issue', stage: 'stage:plan', role: 'planner' }), true);
  assert.equal(isDagDependencyGated({ kind: 'issue', stage: 'stage:sensor', role: 'sensor' }), true);
  assert.equal(isDagDependencyGated({ kind: 'issue', stage: 'stage:work', role: 'worker' }), true);
  assert.equal(isDagDependencyGated({ kind: 'issue', stage: '', role: 'worker' }), true);
  assert.equal(isDagDependencyGated({ kind: 'issue', stage: 'stage:plan', role: '' }), true);
  assert.equal(
    isDagDependencyGated({ kind: 'issue', stage: 'stage:work', role: 'custom', customTargetsStageWork: true }),
    true
  );

  // Negative & boundary cases
  assert.equal(isDagDependencyGated({ kind: 'pr', stage: 'stage:work', role: 'worker' }), false);
  assert.equal(isDagDependencyGated({ kind: 'pr', stage: 'stage:plan', role: 'planner' }), false);
  assert.equal(isDagDependencyGated({ kind: '', stage: 'stage:work', role: 'worker' }), false);
  assert.equal(isDagDependencyGated({ kind: 'issue', stage: 'stage:work', role: 'control' }), false);
  assert.equal(isDagDependencyGated({ kind: 'issue', stage: 'stage:plan', role: 'control' }), false);
  assert.equal(isDagDependencyGated({ kind: 'issue', stage: 'stage:work', role: 'judge' }), false);
  assert.equal(isDagDependencyGated({ kind: 'issue', stage: 'stage:judge', role: 'judge' }), false);
  assert.equal(isDagDependencyGated({ kind: 'issue', stage: '', role: 'planner' }), false);
  assert.equal(isDagDependencyGated({ kind: 'issue', stage: 'stage:spec', role: 'planner' }), false);
  assert.equal(isDagDependencyGated({ kind: 'issue', stage: '', role: 'sensor' }), false);
  assert.equal(isDagDependencyGated({ kind: 'issue', stage: 'stage:done', role: 'planner' }), false);
  assert.equal(
    isDagDependencyGated({ kind: 'issue', stage: 'stage:work', role: 'custom', customTargetsStageWork: false }),
    false
  );
});

test('DAG admission gates blocked/cyclic planner (stage:plan) and sensor (stage:sensor) and auto-unlocks on blocker completion', async () => {
  const env = makeTempEnv('gtd-dag-plan-sensor-');
  try {
    const repo = 'acme/dag-plan-sensor';
    const cfg = makeRepoAndSubs(repo);
    cfg.subscriptions.push(
      {
        id: `sub:${repo.replace('/', '__')}:planner`,
        repo,
        name: 'Planner',
        unit: 'Planner',
        role: 'planner',
        enabled: true,
        routeMode: 'ephemeral',
        conversationId: '',
        maxConcurrent: 2,
        model: 'pro',
        fallbackModels: ['flash'],
        playbookPath: 'factory/playbooks/planner.md',
        promptTemplate: '',
        cooldownSec: 0,
        rules: {
          itemKinds: ['issue'],
          matchAllOpen: false,
          allLabels: ['stage:plan'],
          anyLabels: [],
          excludeLabels: ['stage:blocked', '叫停'],
          wakeAgentIds: ['planner'],
          watchMentions: [],
          allowSelfWakeMarkers: true,
          respectLeases: false,
        },
        poolMembers: [],
      },
      {
        id: `sub:${repo.replace('/', '__')}:sensor`,
        repo,
        name: 'Sensor',
        unit: 'Sensor',
        role: 'sensor',
        enabled: true,
        routeMode: 'ephemeral',
        conversationId: '',
        maxConcurrent: 2,
        model: 'pro',
        fallbackModels: ['flash'],
        playbookPath: 'factory/playbooks/sensor.md',
        promptTemplate: '',
        cooldownSec: 0,
        rules: {
          itemKinds: ['issue'],
          matchAllOpen: false,
          allLabels: ['stage:sensor'],
          anyLabels: [],
          excludeLabels: ['stage:blocked', '叫停'],
          wakeAgentIds: ['sensor'],
          watchMentions: [],
          allowSelfWakeMarkers: true,
          respectLeases: false,
        },
        poolMembers: [],
      }
    );

    // #217 upstream open worker; #219 stage:plan blocked_by #217; #220 stage:sensor blocked_by #219
    // #230 & #231 cyclic stage:plan / stage:sensor
    seedIssue(env.db, repo, 217, { stage: 'stage:work', priority: 'P1', priorityRank: 1 });
    seedIssue(env.db, repo, 219, { stage: 'stage:plan', priority: 'P0', priorityRank: 0 });
    seedIssue(env.db, repo, 220, { stage: 'stage:sensor', priority: 'P0', priorityRank: 0 });
    seedIssue(env.db, repo, 230, { stage: 'stage:plan', priority: 'P1', priorityRank: 1 });
    seedIssue(env.db, repo, 231, { stage: 'stage:sensor', priority: 'P1', priorityRank: 1 });

    const scopeKey = `github.com|default|${repo}`;
    env.db.replaceIssueDependencies(scopeKey, 219, [{ blocked_by_scope_key: scopeKey, blocked_by_repo: repo, blocked_by_number: 217, blocked_by_state: 'open' }], 1000);
    env.db.replaceIssueDependencies(scopeKey, 220, [{ blocked_by_scope_key: scopeKey, blocked_by_repo: repo, blocked_by_number: 219, blocked_by_state: 'open' }], 1000);
    env.db.replaceIssueDependencies(scopeKey, 230, [{ blocked_by_scope_key: scopeKey, blocked_by_repo: repo, blocked_by_number: 231, blocked_by_state: 'open' }], 1000);
    env.db.replaceIssueDependencies(scopeKey, 231, [{ blocked_by_scope_key: scopeKey, blocked_by_repo: repo, blocked_by_number: 230, blocked_by_state: 'open' }], 1000);

    let seq = 0;
    const execFn = async () => ({ stdout: JSON.stringify({ conversationId: `conv-ps-${++seq}` }), stderr: '' });

    const tick1 = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], { nowMs: 10_000, execFn });
    const sentNums1 = tick1.dispatched.filter((d) => d.status === 'sent').map((d) => d.number);
    assert.deepEqual(sentNums1, [217]);
    assert.deepEqual(
      tick1.deferredByDependency.map((d) => d.number).sort((a, b) => a - b),
      [219, 220, 230, 231]
    );
    for (const gatedNum of [219, 220, 230, 231]) {
      assert.equal(env.db.listActiveOccupancy({ scopeKey, number: gatedNum, nowMs: 10_000 }).length, 0);
      assert.equal(
        env.db
          .listDispatchLogs({ scopeKey, number: gatedNum })
          .filter((l) => !String(l.subscription_id || '').endsWith(':control')).length,
        0
      );
    }
    assert.equal(env.db.listDispatchLogs({ scopeKey, number: 219 }).length, 0);
    assert.equal(env.db.listDispatchLogs({ scopeKey, number: 220 }).length, 0);

    // Also verify processDueRetries blocks planner/sensor retries while blocked
    const plannerSub = cfg.subscriptions.find((s) => s.role === 'planner');
    const sensorSub = cfg.subscriptions.find((s) => s.role === 'sensor');
    const planRetryKey = `rule:${plannerSub.id}:${scopeKey}#219:retry`;
    const sensorRetryKey = `rule:${sensorSub.id}:${scopeKey}#220:retry`;
    env.db.claimDispatchEvent({ eventKey: planRetryKey, subscriptionId: plannerSub.id, scopeKey, repo, number: 219, unit: 'Planner', slot: 'default', nowMs: 11_000 });
    env.db.updateDispatchStatus(planRetryKey, 'failed', { nextRetryAt: 11_100, retryCount: 1 }, 11_000);
    env.db.claimDispatchEvent({ eventKey: sensorRetryKey, subscriptionId: sensorSub.id, scopeKey, repo, number: 220, unit: 'Sensor', slot: 'default', nowMs: 11_000 });
    env.db.updateDispatchStatus(sensorRetryKey, 'failed', { nextRetryAt: 11_100, retryCount: 1 }, 11_000);
    const blockedRetries = await processDueRetries(env.db, cfg, { nowMs: 12_000, execFn });
    assert.equal(blockedRetries.length, 0);

    // #217 finishes -> #219 (stage:plan) retry unlocks while #220 (still blocked by #219) stays deferred!
    seedIssue(env.db, repo, 217, { stage: 'stage:done', priority: 'P1', priorityRank: 1, updatedAtMs: 20_000 });
    const unlockedPlanRetries = await processDueRetries(env.db, cfg, { nowMs: 20_000, execFn });
    assert.deepEqual(
      unlockedPlanRetries.map((r) => ({ eventKey: r.eventKey, status: r.status })),
      [{ eventKey: planRetryKey, status: 'sent' }]
    );

    // Next sync tick keeps #220 deferred while #219 is still in stage:plan
    const tick2 = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], { nowMs: 25_000, execFn });
    assert.equal(tick2.deferredByDependency.some((d) => d.number === 220), true);
    assert.equal(tick2.deferredByDependency.some((d) => d.number === 219), false);

    // #219 reaches stage:done -> #220 (stage:sensor) retry unlocks!
    seedIssue(env.db, repo, 219, { stage: 'stage:done', priority: 'P0', priorityRank: 0, updatedAtMs: 30_000 });
    const unlockedSensorRetries = await processDueRetries(env.db, cfg, { nowMs: 30_000, execFn });
    assert.deepEqual(
      unlockedSensorRetries.map((r) => ({ eventKey: r.eventKey, status: r.status })),
      [{ eventKey: sensorRetryKey, status: 'sent' }]
    );
  } finally {
    env.cleanup();
  }
});

test('inflight_dependency_added ignores parent tracking issues after stage:plan removal and exempt roles while still alerting stage:plan/stage:sensor and label-stripped active worker leases', async () => {
  const env = makeTempEnv('gtd-dag-inflight-unified-');
  try {
    const repo = 'acme/dag-inflight-unified';
    const cfg = makeRepoAndSubs(repo);
    cfg.subscriptions.push(
      {
        id: `sub:${repo.replace('/', '__')}:planner`,
        repo,
        name: 'Planner',
        unit: 'Planner',
        role: 'planner',
        enabled: true,
        routeMode: 'ephemeral',
        conversationId: '',
        maxConcurrent: 2,
        model: 'pro',
        fallbackModels: ['flash'],
        playbookPath: 'factory/playbooks/planner.md',
        promptTemplate: '',
        cooldownSec: 0,
        rules: {
          itemKinds: ['issue'],
          matchAllOpen: false,
          allLabels: ['stage:plan'],
          anyLabels: [],
          excludeLabels: ['stage:blocked', '叫停'],
          wakeAgentIds: ['planner'],
          watchMentions: [],
          allowSelfWakeMarkers: true,
          respectLeases: false,
        },
        poolMembers: [],
      },
      {
        id: `sub:${repo.replace('/', '__')}:sensor`,
        repo,
        name: 'Sensor',
        unit: 'Sensor',
        role: 'sensor',
        enabled: true,
        routeMode: 'ephemeral',
        conversationId: '',
        maxConcurrent: 2,
        model: 'pro',
        fallbackModels: ['flash'],
        playbookPath: 'factory/playbooks/sensor.md',
        promptTemplate: '',
        cooldownSec: 0,
        rules: {
          itemKinds: ['issue'],
          matchAllOpen: false,
          allLabels: ['stage:sensor'],
          anyLabels: [],
          excludeLabels: ['stage:blocked', '叫停'],
          wakeAgentIds: ['sensor'],
          watchMentions: [],
          allowSelfWakeMarkers: true,
          respectLeases: false,
        },
        poolMembers: [],
      },
      {
        id: `sub:${repo.replace('/', '__')}:judge`,
        repo,
        name: 'Judge',
        unit: 'Judge',
        role: 'judge',
        enabled: true,
        routeMode: 'per-role',
        conversationId: 'conv-judge',
        maxConcurrent: 1,
        model: 'pro',
        fallbackModels: ['flash'],
        playbookPath: 'factory/playbooks/judge.md',
        promptTemplate: '',
        cooldownSec: 0,
        rules: {
          itemKinds: ['issue', 'pr'],
          matchAllOpen: false,
          allLabels: [],
          anyLabels: ['stage:judge'],
          excludeLabels: ['stage:blocked', '叫停'],
          wakeAgentIds: ['judge'],
          watchMentions: [],
          allowSelfWakeMarkers: true,
          respectLeases: false,
        },
        poolMembers: [],
      }
    );

    const scopeKey = `github.com|default|${repo}`;
    const plannerSubId = `sub:${repo.replace('/', '__')}:planner`;
    const sensorSubId = `sub:${repo.replace('/', '__')}:sensor`;
    const judgeSubId = `sub:${repo.replace('/', '__')}:judge`;

    // 1. Parent tracking issue #100: Planner finished splitting, removed stage:plan (stage=''), attached blocked_by #101,
    //    even while Planner occupancy / Planner lease has not yet released -> MUST NOT emit inflight_dependency_added!
    seedIssue(env.db, repo, 101, { title: 'Child slice', stage: 'stage:work', priority: 'P1', priorityRank: 1 });
    seedIssue(env.db, repo, 100, {
      title: 'Parent tracking issue',
      stage: '',
      labels: ['P1', 'track:full'],
      priority: 'P1',
      priorityRank: 1,
    });
    env.db.replaceIssueDependencies(scopeKey, 100, [{ blocked_by_scope_key: scopeKey, blocked_by_repo: repo, blocked_by_number: 101, blocked_by_state: 'open' }], 1000);
    env.db.acquireOccupancy({
      memberId: 'planner',
      subscriptionId: plannerSubId,
      scopeKey,
      repo,
      number: 100,
      slot: 'default',
      unit: 'Planner',
      ttlMinutes: 45,
      nowMs: 1000,
    });
    env.db.upsertRepoEvents(scopeKey, 100, [
      {
        event_uid: 'comment:planner-lease-100',
        event_type: 'comment',
        author_login: 'alice',
        is_bot: false,
        body: `<!-- factory:lease ${JSON.stringify({ issue: 100, slot: 'default', unit: 'Planner', nonce: 'plan100', acquiredAt: new Date(1000).toISOString(), expiresAt: new Date(1000 + 45 * 60_000).toISOString(), status: 'active' })} -->`,
        created_at_iso: new Date(1000).toISOString(),
        created_at_ms: 1000,
      },
    ]);

    // 2. Exempt role Judge running on #102 (stage:work) with blocked_by #101 -> MUST NOT emit inflight_dependency_added!
    seedIssue(env.db, repo, 102, { title: 'Judge exempt task', stage: 'stage:work', priority: 'P1', priorityRank: 1 });
    env.db.replaceIssueDependencies(scopeKey, 102, [{ blocked_by_scope_key: scopeKey, blocked_by_repo: repo, blocked_by_number: 101, blocked_by_state: 'open' }], 1000);
    env.db.acquireOccupancy({
      memberId: 'judge',
      subscriptionId: judgeSubId,
      scopeKey,
      repo,
      number: 102,
      slot: 'default',
      unit: 'Judge',
      ttlMinutes: 45,
      nowMs: 1000,
    });

    // 3. In-flight stage:plan (#103) with Planner occupancy, stage:sensor (#104) with Sensor occupancy,
    //    and label-stripped #105 (stage='') with active Worker-A lease -> ALL THREE MUST emit inflight_dependency_added!
    seedIssue(env.db, repo, 103, { title: 'Active plan', stage: 'stage:plan', priority: 'P1', priorityRank: 1 });
    env.db.replaceIssueDependencies(scopeKey, 103, [{ blocked_by_scope_key: scopeKey, blocked_by_repo: repo, blocked_by_number: 101, blocked_by_state: 'open' }], 1000);
    env.db.acquireOccupancy({
      memberId: 'planner',
      subscriptionId: plannerSubId,
      scopeKey,
      repo,
      number: 103,
      slot: 'default',
      unit: 'Planner',
      ttlMinutes: 45,
      nowMs: 1000,
    });

    seedIssue(env.db, repo, 104, { title: 'Active sensor', stage: 'stage:sensor', priority: 'P1', priorityRank: 1 });
    env.db.replaceIssueDependencies(scopeKey, 104, [{ blocked_by_scope_key: scopeKey, blocked_by_repo: repo, blocked_by_number: 101, blocked_by_state: 'open' }], 1000);
    env.db.acquireOccupancy({
      memberId: 'sensor',
      subscriptionId: sensorSubId,
      scopeKey,
      repo,
      number: 104,
      slot: 'default',
      unit: 'Sensor',
      ttlMinutes: 45,
      nowMs: 1000,
    });

    seedIssue(env.db, repo, 105, {
      title: 'Label stripped worker task',
      stage: '',
      labels: ['P1'],
      priority: 'P1',
      priorityRank: 1,
    });
    env.db.replaceIssueDependencies(scopeKey, 105, [{ blocked_by_scope_key: scopeKey, blocked_by_repo: repo, blocked_by_number: 101, blocked_by_state: 'open' }], 1000);
    env.db.upsertRepoEvents(scopeKey, 105, [
      {
        event_uid: 'comment:worker-lease-105',
        event_type: 'comment',
        author_login: 'alice',
        is_bot: false,
        body: `<!-- factory:lease ${JSON.stringify({ issue: 105, slot: 'default', unit: 'Worker-A', nonce: 'wrk105', acquiredAt: new Date(1000).toISOString(), expiresAt: new Date(1000 + 45 * 60_000).toISOString(), status: 'active' })} -->`,
        created_at_iso: new Date(1000).toISOString(),
        created_at_ms: 1000,
      },
    ]);

    const notifyCalls = [];
    const execFn = async () => ({ stdout: JSON.stringify({ conversationId: 'conv-inf-1' }), stderr: '' });
    const tick = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 2000,
      execFn,
      notifyFn: async (title, body) => notifyCalls.push({ title, body }),
    });

    const inflightNumbers = tick.dependencyAlerts
      .filter((a) => a.kind === 'inflight_dependency_added')
      .map((a) => a.number)
      .sort((a, b) => a - b);
    assert.deepEqual(inflightNumbers, [103, 104, 105]);
    assert.equal(inflightNumbers.includes(100), false);
    assert.equal(inflightNumbers.includes(102), false);
    assert.equal(notifyCalls.length, 3);
    assert.deepEqual(
      tick.dependencyAlerts.find((a) => a.number === 105)?.activeUnits,
      ['Worker-A']
    );
  } finally {
    env.cleanup();
  }
});
