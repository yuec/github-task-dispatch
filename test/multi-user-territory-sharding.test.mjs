import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli } from '../src/cli/run-cli.mjs';
import { buildAgentStatesForRepo } from '../src/shared/agent-state.mjs';
import { loadConfig, normalizeConfig, normalizeSubscriptionRules, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import {
  getActiveLeasesBySlot,
  getExpiredLeases,
  parseFactoryConfigToSubscriptions,
} from '../src/shared/factory-protocol.mjs';
import { claimAndVerifyLeaseWithReadback } from '../src/shared/lease-claim.mjs';
import { evaluateAndDispatchRepo } from '../src/shared/orchestrator.mjs';
import { opUpsertRole } from '../src/shared/operations/factory.mjs';
import { opListTasks, opReadTask } from '../src/shared/operations/tasks.mjs';
import { evaluateEventTriggers, matchesLabelCompoundRule } from '../src/shared/rule-engine.mjs';
import { createUiTestHarness } from './helpers/ui-harness.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function makeTempEnv(prefix = 'gtd-multiuser-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const cfgPath = path.join(dir, 'config.json');
  const db = new DispatchDb(dbPath);
  return {
    dir,
    dbPath,
    cfgPath,
    db,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function createSharedRemoteGitHubMock({
  repo = 'acme/team-repo',
  issueNumber = 104,
  initialAssignees = [],
  initialComments = [],
  actorLogin = 'yuec',
  onBeforeReadback = null,
} = {}) {
  const state = {
    assignees: [...initialAssignees],
    comments: [...initialComments],
    nextCommentId: 1000,
    calls: [],
    readbackCounter: 0,
  };

  function makeExecFn(customActor = actorLogin) {
    return async (bin, args) => {
      state.calls.push({ bin, args: [...args], actor: customActor });
      const binName = path.basename(String(bin || ''));
      if (binName === 'gh' && args[0] === 'api') {
        const isPost = args.includes('-X') && args[args.indexOf('-X') + 1] === 'POST';
        const isDelete = args.includes('-X') && args[args.indexOf('-X') + 1] === 'DELETE';
        const endpoint = args.find((a) => String(a).startsWith('/repos/')) || '';

        if (isPost && endpoint === `/repos/${repo}/issues/${issueNumber}/comments`) {
          const bodyFlag = args.find((a) => String(a).startsWith('body=')) || '';
          const body = bodyFlag.slice('body='.length);
          const comment = {
            id: ++state.nextCommentId,
            body,
            user: { login: customActor, type: 'User' },
            created_at: '2026-12-21T12:00:00Z',
            html_url: `https://github.com/${repo}/issues/${issueNumber}#issuecomment-${state.nextCommentId}`,
          };
          state.comments.push(comment);
          return { stdout: JSON.stringify(comment), stderr: '' };
        }

        if (isPost && endpoint === `/repos/${repo}/issues/${issueNumber}/assignees`) {
          for (const a of args) {
            if (String(a).startsWith('assignees[]=')) {
              const login = String(a).slice('assignees[]='.length);
              if (login && !state.assignees.includes(login)) {
                state.assignees.push(login);
              }
            }
          }
          return {
            stdout: JSON.stringify({
              number: issueNumber,
              assignees: state.assignees.map((login) => ({ login })),
            }),
            stderr: '',
          };
        }

        if (isDelete && endpoint === `/repos/${repo}/issues/${issueNumber}/assignees`) {
          const toRemove = new Set();
          for (const a of args) {
            if (String(a).startsWith('assignees[]=')) {
              toRemove.add(String(a).slice('assignees[]='.length).toLowerCase());
            }
          }
          state.assignees = state.assignees.filter((l) => !toRemove.has(l.toLowerCase()));
          return {
            stdout: JSON.stringify({
              number: issueNumber,
              assignees: state.assignees.map((login) => ({ login })),
            }),
            stderr: '',
          };
        }

        if (!isPost && !isDelete && endpoint === `/repos/${repo}/issues/${issueNumber}`) {
          state.readbackCounter += 1;
          if (typeof onBeforeReadback === 'function') {
            await onBeforeReadback(state, state.readbackCounter);
          }
          return {
            stdout: JSON.stringify({
              number: issueNumber,
              title: 'Multi-user territory sharding test',
              body: 'Body',
              state: 'open',
              labels: [{ name: 'stage:work' }, { name: 'P2' }],
              assignees: state.assignees.map((login) => ({ login })),
              updated_at: '2026-12-21T12:00:00Z',
              html_url: `https://github.com/${repo}/issues/${issueNumber}`,
            }),
            stderr: '',
          };
        }

        if (!isPost && !isDelete && endpoint.startsWith(`/repos/${repo}/issues/${issueNumber}/comments`)) {
          return {
            stdout: JSON.stringify(state.comments),
            stderr: '',
          };
        }
      }

      // Antigravity agentapi mock: return new conversation ID
      return {
        stdout: JSON.stringify({ conversationId: `conv-${customActor}-${Math.random().toString(36).slice(2, 6)}` }),
        stderr: '',
      };
    };
  }

  return { state, makeExecFn };
}

test('config, factory-protocol, and zod schema normalize and preserve rules.assignees and rules.unassignedOnly', () => {
  const norm = normalizeSubscriptionRules({
    allLabels: ['stage:work'],
    assignees: [' @Alice ', 'alice', 'BOB', ''],
    unassignedOnly: true,
    claimReadback: true,
  });
  assert.deepEqual(norm.assignees, ['alice', 'bob']);
  assert.equal(norm.unassignedOnly, true);
  assert.equal(norm.claimReadback, true);

  const defaultNorm = normalizeSubscriptionRules({ allLabels: ['stage:work'] });
  assert.deepEqual(defaultNorm.assignees, []);
  assert.equal(defaultNorm.unassignedOnly, false);
  assert.equal('claimReadback' in defaultNorm, false);

  // factory/config.json import + re-import preservation
  const parsed = parseFactoryConfigToSubscriptions(
    {
      repo: 'acme/multi',
      units: {
        control: { id: 'Control', github: 'alice' },
        workers: [{ id: 'Worker-A', github: 'alice', modelFamily: 'gemini' }],
        workerPool: { rules: { assignees: ['@Alice'], unassignedOnly: true } },
        customRoles: [
          {
            id: 'reviewer-bob',
            unit: 'Reviewer-Bob',
            role: 'custom',
            allLabels: ['stage:judge'],
            rules: { assignees: ['Bob'] },
          },
          {
            id: 'ignored-top-level',
            unit: 'Ignored-TopLevel',
            role: 'custom',
            allLabels: ['stage:judge'],
            assignees: ['Mallory'],
            unassignedOnly: true,
            claimReadback: true,
          },
        ],
      },
    },
    { repo: 'acme/multi' }
  );

  const workerSub = parsed.subscriptions.find((s) => s.role === 'worker');
  assert.deepEqual(workerSub.rules.assignees, ['alice']);
  assert.equal(workerSub.rules.unassignedOnly, true);

  const customSub = parsed.subscriptions.find((s) => s.unit === 'Reviewer-Bob');
  assert.deepEqual(customSub.rules.assignees, ['bob']);
  assert.equal(customSub.rules.unassignedOnly, false);

  const ignoredTopLevelSub = parsed.subscriptions.find((s) => s.unit === 'Ignored-TopLevel');
  assert.deepEqual(ignoredTopLevelSub.rules.assignees, []);
  assert.equal(ignoredTopLevelSub.rules.unassignedOnly, false);
  assert.equal('claimReadback' in ignoredTopLevelSub.rules, false);

  // Re-import without assignees in factory/config.json preserves previous territory rules
  const reimported = parseFactoryConfigToSubscriptions(
    {
      repo: 'acme/multi',
      units: {
        control: { id: 'Control', github: 'alice' },
        workers: [{ id: 'Worker-A', github: 'alice', modelFamily: 'gemini' }],
      },
    },
    { repo: 'acme/multi', existingSubscriptions: parsed.subscriptions }
  );
  const workerReimported = reimported.subscriptions.find((s) => s.role === 'worker');
  assert.deepEqual(workerReimported.rules.assignees, ['alice']);
  assert.equal(workerReimported.rules.unassignedOnly, true);

  // Zod schema via opUpsertRole
  const env = makeTempEnv('gtd-mu-op-');
  try {
    const cfg = normalizeConfig({
      repos: [{ repo: 'acme/multi', enabled: true }],
      subscriptions: [],
    });
    saveConfig(cfg, env.cfgPath);
    const res = opUpsertRole(
      cfg,
      {
        repo: 'acme/multi',
        unit: 'Worker-Alice',
        role: 'worker',
        rules: {
          itemKinds: ['issue'],
          allLabels: ['stage:work'],
          assignees: ['@Alice', 'CaroL'],
          unassignedOnly: true,
        },
      },
      { configPath: env.cfgPath }
    );
    assert.deepEqual(res.subscription.rules.assignees, ['alice', 'carol']);
    assert.equal(res.subscription.rules.unassignedOnly, true);
    const reloaded = loadConfig(env.cfgPath);
    assert.deepEqual(reloaded.subscriptions[0].rules.assignees, ['alice', 'carol']);
  } finally {
    env.cleanup();
  }
});

test('rule-engine, event triggers, agent-state, and frontend UI status filter consistently by assignees and unassignedOnly', async (t) => {
  const env = makeTempEnv('gtd-mu-filter-');
  const harness = createUiTestHarness(t, { prefix: 'gtd-mu-ui-lib-' });
  try {
    const ui = await harness.loadBundle({
      exports: [
        `export { resolveRepoAgentStates, resolveTaskTerritoryStatus } from '@/lib/status';`,
      ],
    });
    const repo = 'acme/sharded';

    const itemUnassigned = {
      repo,
      number: 1,
      kind: 'issue',
      title: 'Unassigned work',
      state: 'open',
      labels: ['stage:work'],
      assignees: [],
      updated_at_ms: 1000,
    };
    const itemAlice = {
      repo,
      number: 2,
      kind: 'issue',
      title: 'Alice work',
      state: 'open',
      labels: ['stage:work'],
      assignees: ['Alice'],
      updated_at_ms: 1001,
    };
    const itemBob = {
      repo,
      number: 3,
      kind: 'issue',
      title: 'Bob work',
      state: 'open',
      labels: ['stage:work'],
      assignees: ['bob'],
      updated_at_ms: 1002,
    };
    const tasks = [itemUnassigned, itemAlice, itemBob];

    const subDefault = {
      id: 'sub:default',
      repo,
      name: 'Default',
      unit: 'Worker-Default',
      role: 'worker',
      enabled: true,
      routeMode: 'ephemeral',
      rules: normalizeSubscriptionRules({ allLabels: ['stage:work'], wakeAgentIds: ['worker'] }),
    };
    const subAliceOnly = {
      id: 'sub:alice',
      repo,
      name: 'Alice Only',
      unit: 'Worker-Alice',
      role: 'worker',
      enabled: true,
      routeMode: 'ephemeral',
      rules: normalizeSubscriptionRules({
        allLabels: ['stage:work'],
        wakeAgentIds: ['worker'],
        assignees: ['alice'],
      }),
    };
    const subUnassignedOnly = {
      id: 'sub:unassigned',
      repo,
      name: 'Unassigned Only',
      unit: 'Worker-Pickup',
      role: 'worker',
      enabled: true,
      routeMode: 'ephemeral',
      rules: normalizeSubscriptionRules({
        allLabels: ['stage:work'],
        wakeAgentIds: ['worker'],
        unassignedOnly: true,
      }),
    };
    const subAliceOrUnassigned = {
      id: 'sub:alice-union',
      repo,
      name: 'Alice + Unassigned',
      unit: 'Worker-Alice-Union',
      role: 'worker',
      enabled: true,
      routeMode: 'ephemeral',
      rules: normalizeSubscriptionRules({
        allLabels: ['stage:work'],
        wakeAgentIds: ['worker'],
        assignees: ['alice'],
        unassignedOnly: true,
      }),
    };

    const subs = [subDefault, subAliceOnly, subUnassignedOnly, subAliceOrUnassigned];

    // 1. matchesLabelCompoundRule
    assert.deepEqual(
      tasks.filter((t) => matchesLabelCompoundRule(t, subDefault.rules)).map((t) => t.number),
      [1, 2, 3]
    );
    assert.deepEqual(
      tasks.filter((t) => matchesLabelCompoundRule(t, subAliceOnly.rules)).map((t) => t.number),
      [2]
    );
    assert.deepEqual(
      tasks.filter((t) => matchesLabelCompoundRule(t, subUnassignedOnly.rules)).map((t) => t.number),
      [1]
    );
    assert.deepEqual(
      tasks.filter((t) => matchesLabelCompoundRule(t, subAliceOrUnassigned.rules)).map((t) => t.number),
      [1, 2]
    );

    // 2. evaluateEventTriggers (wake markers must NOT cross territory boundaries)
    const wakeEvents = [
      {
        event_uid: 'comment:w1',
        author_login: 'judge',
        body: '<!-- wake:worker:rework -->\nPlease fix',
        created_at_ms: 2000,
      },
    ];
    assert.equal(evaluateEventTriggers(subAliceOnly, itemBob, wakeEvents).length, 0);
    assert.equal(evaluateEventTriggers(subAliceOnly, itemUnassigned, wakeEvents).length, 0);
    assert.equal(evaluateEventTriggers(subAliceOnly, itemAlice, wakeEvents).length, 1);
    assert.equal(evaluateEventTriggers(subAliceOrUnassigned, itemUnassigned, wakeEvents).length, 1);
    assert.equal(evaluateEventTriggers(subAliceOrUnassigned, itemBob, wakeEvents).length, 0);

    // 3. Backend buildAgentStatesForRepo vs Frontend resolveRepoAgentStates parity
    const backendState = buildAgentStatesForRepo({
      repo,
      subscriptions: subs,
      tasks,
    });
    const frontendState = ui.resolveRepoAgentStates({
      repo,
      subscriptions: subs,
      tasks,
    });

    const expectedById = {
      'sub:default': [1, 2, 3],
      'sub:alice': [2],
      'sub:unassigned': [1],
      'sub:alice-union': [1, 2],
    };
    for (const [subId, expectedNums] of Object.entries(expectedById)) {
      const bNums = backendState.agents
        .find((a) => a.subscriptionId === subId)
        .pendingTasks.map((t) => t.number)
        .sort((a, b) => a - b);
      const fNums = frontendState
        .find((a) => a.subscriptionId === subId)
        .pendingTasks.map((t) => t.number)
        .sort((a, b) => a - b);
      assert.deepEqual(bNums, expectedNums, `backend mismatch for ${subId}`);
      assert.deepEqual(fNums, expectedNums, `frontend mismatch for ${subId}`);
    }

    // 4. resolveTaskTerritoryStatus
    assert.equal(ui.resolveTaskTerritoryStatus(itemAlice, [subAliceOnly]).matched, true);
    assert.equal(ui.resolveTaskTerritoryStatus(itemBob, [subAliceOnly]).matched, false);
    assert.equal(ui.resolveTaskTerritoryStatus(itemUnassigned, [subAliceOrUnassigned]).matched, true);
    assert.equal(ui.resolveTaskTerritoryStatus(itemUnassigned, [subDefault]).shardingActive, false);
  } finally {
    env.cleanup();
  }
});

test('simulated dual-machine concurrent claim under same GitHub login triggers readback backoff on loser without double-dispatch', async () => {
  const envA = makeTempEnv('gtd-mu-host-a-');
  const envB = makeTempEnv('gtd-mu-host-b-');
  try {
    const repo = 'acme/team-repo';
    const issueNumber = 104;
    const nowMs = Date.parse('2026-12-21T12:00:00.000Z');

    // Seed identical Layer 1 issue in both machines BEFORE the race
    const scopeKey = `github.com|default|${repo}`;
    const seedItem = {
      scopeKey,
      repo,
      number: issueNumber,
      kind: 'issue',
      title: 'Concurrent pickup issue',
      state: 'open',
      labels: ['stage:work', 'P2'],
      assignees: [],
      stage: 'stage:work',
      priority: 'P2',
      priority_rank: 2,
      updated_at_ms: nowMs - 5000,
    };
    envA.db.upsertRepoItem(seedItem, nowMs);
    envB.db.upsertRepoItem(seedItem, nowMs);

    const makeCfg = (subId, dir) =>
      normalizeConfig({
        dispatchEnabled: true,
        notifyDesktop: false,
        repos: [{ repo, localPath: dir, enabled: true }],
        subscriptions: [
          {
            id: subId,
            repo,
            name: 'Worker-A',
            unit: 'Worker-A',
            role: 'worker',
            enabled: true,
            routeMode: 'ephemeral',
            cooldownSec: 0,
            rules: {
              itemKinds: ['issue'],
              allLabels: ['stage:work'],
              excludeLabels: ['stage:blocked'],
              assignees: ['yuec'],
              unassignedOnly: true,
              respectLeases: true,
            },
          },
        ],
      });

    const cfgA = makeCfg('sub:acme__team-repo:worker-pool', envA.dir);
    const cfgB = makeCfg('sub:acme__team-repo:worker-pool', envB.dir);

    // Shared remote GitHub mock where Machine A writes first and Machine B writes second
    // under the SAME GitHub login ('yuec'), same subscriptionId, and same unit ('Worker-A').
    const remote = createSharedRemoteGitHubMock({ repo, issueNumber, actorLogin: 'yuec' });

    let bStarted = false;
    const execA = async (bin, args) => {
      const binName = path.basename(String(bin || ''));
      // Intercept Machine A right before its readback so Machine B writes its competing claim concurrently
      if (
        binName === 'gh' &&
        args[0] === 'api' &&
        !args.includes('-X') &&
        args.includes(`/repos/${repo}/issues/${issueNumber}`) &&
        !bStarted
      ) {
        bStarted = true;
        // Machine B runs concurrently AFTER A posted its claim but BEFORE A finishes readback
        await evaluateAndDispatchRepo(envB.db, cfgB, cfgB.repos[0], {
          authLogin: 'yuec',
          instanceId: 'inst-machine-b',
          nowMs: nowMs + 100,
          execFn: remote.makeExecFn('yuec'),
        });
      }
      return remote.makeExecFn('yuec')(bin, args);
    };

    const resA = await evaluateAndDispatchRepo(envA.db, cfgA, cfgA.repos[0], {
      authLogin: 'yuec',
      instanceId: 'inst-machine-a',
      nowMs,
      execFn: execA,
    });

    // Machine A wrote first -> Machine A wins and launches its Worker once
    const sentA = resA.dispatched.filter((d) => d.status === 'sent');
    assert.equal(sentA.length, 1);

    // Machine B wrote second -> Machine B saw Machine A's lease on readback, backed off, and NEVER launched a Worker
    const logsB = envB.db.listDispatchLogs({ scopeKey, number: issueNumber });
    assert.equal(logsB.length, 1);
    assert.equal(logsB[0].status, 'claim_backoff');
    assert.match(logsB[0].detail, /lease_readback_conflict/);
    assert.equal(envB.db.listActiveOccupancy({ scopeKey, number: issueNumber, nowMs }).length, 0);

    // Machine B's backoff release MUST NOT clear Machine A's active lease even with identical unit='Worker-A' & login='yuec'
    const remoteEvents = remote.state.comments.map((c) => ({
      event_uid: `comment:${c.id}`,
      body: c.body,
      author_login: c.user.login,
      created_at_iso: c.created_at,
    }));
    const activeAfter = getActiveLeasesBySlot(remoteEvents, nowMs + 200);
    assert.ok(activeAfter.default, 'Machine A active lease must remain intact after Machine B backoff release');
    assert.equal(activeAfter.default.instanceId, 'inst-machine-a');
    assert.equal(remoteEvents.filter((e) => e.body.includes('"status":"released"')).length, 1);

    // Exactly ONE agentapi/session launch occurred across both machines
    const agentLaunchCalls = remote.state.calls.filter((c) => path.basename(c.bin) !== 'gh');
    assert.equal(agentLaunchCalls.length, 1);

    // Winner self-assigned 'yuec' AFTER winning lease readback; loser backoff MUST NOT remove winner's assignee
    assert.deepEqual(remote.state.assignees, ['yuec']);
    assert.deepEqual(envA.db.getRepoItem(scopeKey, issueNumber).assignees, ['yuec']);
    const deleteAssigneeCalls = remote.state.calls.filter(
      (c) =>
        path.basename(c.bin) === 'gh' &&
        c.args.includes('DELETE') &&
        c.args.some((a) => String(a).endsWith('/assignees'))
    );
    assert.equal(deleteAssigneeCalls.length, 0);
  } finally {
    envA.cleanup();
    envB.cleanup();
  }
});

test('remote assignee drift during claim causes automatic lease release and backoff without launching worker', async () => {
  const env = makeTempEnv('gtd-mu-drift-');
  try {
    const repo = 'acme/team-repo';
    const issueNumber = 105;
    const nowMs = Date.parse('2026-12-21T12:00:00.000Z');

    const scopeKey = `github.com|default|${repo}`;

    env.db.upsertRepoItem(
      {
        scopeKey,
        repo,
        number: issueNumber,
        kind: 'issue',
        title: 'Assignee drift during claim',
        state: 'open',
        labels: ['stage:work', 'P1'],
        assignees: ['alice'],
        stage: 'stage:work',
        priority: 'P1',
        priority_rank: 1,
        updated_at_ms: nowMs - 1000,
      },
      nowMs
    );

    const cfg = normalizeConfig({
      dispatchEnabled: true,
      notifyDesktop: false,
      repos: [{ repo, localPath: env.dir, enabled: true }],
      subscriptions: [
        {
          id: 'sub:alice-worker',
          repo,
          name: 'Worker-Alice',
          unit: 'Worker-Alice',
          role: 'worker',
          enabled: true,
          routeMode: 'ephemeral',
          cooldownSec: 0,
          rules: {
            itemKinds: ['issue'],
            allLabels: ['stage:work'],
            assignees: ['alice'],
            unassignedOnly: false,
            respectLeases: true,
          },
        },
      ],
    });

    // Simulate remote assignee reassigned from alice -> charlie right before readback completes
    const remote = createSharedRemoteGitHubMock({
      repo,
      issueNumber,
      initialAssignees: ['alice'],
      actorLogin: 'alice',
      onBeforeReadback: (state) => {
        state.assignees = ['charlie'];
      },
    });

    const tick = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      authLogin: 'alice',
      instanceId: 'inst-alice',
      nowMs,
      execFn: remote.makeExecFn('alice'),
    });

    assert.equal(tick.dispatched.length, 1);
    assert.equal(tick.dispatched[0].status, 'claim_backoff');
    assert.match(tick.dispatched[0].reason, /remote_assignee_conflict/);
    assert.equal(env.db.listActiveOccupancy({ scopeKey, number: issueNumber, nowMs }).length, 0);
    // Lease was posted and immediately released
    assert.equal(remote.state.comments.length, 2);
    assert.match(remote.state.comments[1].body, /"status":"released"/);
    // Local DB reflects fresh remote assignee
    assert.deepEqual(env.db.getRepoItem(scopeKey, issueNumber).assignees, ['charlie']);
    // Zero agentapi launches
    assert.equal(remote.state.calls.filter((c) => path.basename(c.bin) !== 'gh').length, 0);
  } finally {
    env.cleanup();
  }
});

test('single-machine default (no assignees/unassignedOnly/claimReadback) performs zero extra GitHub write/readback calls', async () => {
  const env = makeTempEnv('gtd-mu-single-');
  try {
    const repo = 'acme/single-repo';
    const issueNumber = 106;
    const nowMs = Date.parse('2026-12-21T12:00:00.000Z');
    const scopeKey = `github.com|default|${repo}`;
    env.db.upsertRepoItem(
      {
        scopeKey,
        repo,
        number: issueNumber,
        kind: 'issue',
        title: 'Single-machine task',
        state: 'open',
        labels: ['stage:work'],
        assignees: [],
        stage: 'stage:work',
        updated_at_ms: nowMs - 1000,
      },
      nowMs
    );
    const cfg = normalizeConfig({
      dispatchEnabled: true,
      notifyDesktop: false,
      repos: [{ repo, localPath: env.dir, enabled: true }],
      subscriptions: [
        {
          id: 'sub:single-worker',
          repo,
          name: 'Worker',
          unit: 'Worker-A',
          role: 'worker',
          enabled: true,
          routeMode: 'ephemeral',
          cooldownSec: 0,
          rules: { itemKinds: ['issue'], allLabels: ['stage:work'], respectLeases: true },
        },
      ],
    });
    const remote = createSharedRemoteGitHubMock({ repo, issueNumber });
    const tick = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      authLogin: 'yuec',
      nowMs,
      execFn: remote.makeExecFn('yuec'),
    });
    assert.equal(tick.dispatched[0].status, 'sent');
    assert.equal(
      remote.state.calls.filter((c) => path.basename(c.bin) === 'gh').length,
      0,
      'Single-machine default must not issue extra gh lease write/readback calls'
    );
  } finally {
    env.cleanup();
  }
});

test('CLI role upsert (--assignees / --unassigned-only) and task list / read include and filter assignees', async () => {
  const env = makeTempEnv('gtd-mu-cli-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dir;
  try {
    const repo = 'acme/cli-sharded';
    const cfg = normalizeConfig({
      repos: [{ repo, enabled: true }],
      subscriptions: [],
    });
    saveConfig(cfg, env.cfgPath);

    const up1 = await runCli([
      'role',
      'upsert',
      '--repo',
      repo,
      '--unit',
      'Worker-Alice',
      '--role',
      'worker',
      '--all-labels',
      'stage:work',
      '--assignees',
      '@Alice,bob',
      '--unassigned-only',
      '--no-sync-labels',
    ]);
    assert.deepEqual(up1.data.subscription.rules.assignees, ['alice', 'bob']);
    assert.equal(up1.data.subscription.rules.unassignedOnly, true);

    // Clear assignees and unset unassignedOnly
    const up2 = await runCli([
      'role',
      'upsert',
      '--id',
      up1.data.subscription.id,
      '--assignees',
      '',
      '--no-unassigned-only',
      '--no-sync-labels',
    ]);
    assert.deepEqual(up2.data.subscription.rules.assignees, []);
    assert.equal(up2.data.subscription.rules.unassignedOnly, false);

    // Seed tasks and verify task list + task read include assignees
    const scopeKey = `github.com|default|${repo}`;
    env.db.upsertRepoItem(
      {
        scopeKey,
        repo,
        number: 11,
        kind: 'issue',
        title: 'Task for Alice',
        state: 'open',
        labels: ['stage:work'],
        assignees: ['alice'],
        stage: 'stage:work',
        updated_at_ms: 1000,
      },
      1000
    );
    env.db.upsertRepoItem(
      {
        scopeKey,
        repo,
        number: 12,
        kind: 'issue',
        title: 'Unassigned task',
        state: 'open',
        labels: ['stage:work'],
        assignees: [],
        stage: 'stage:work',
        updated_at_ms: 2000,
      },
      2000
    );

    const listAll = await runCli(['task', 'list', '--repo', repo]);
    assert.equal(listAll.data.tasks.length, 2);
    assert.deepEqual(listAll.data.tasks.find((t) => t.number === 11).assignees, ['alice']);
    assert.deepEqual(listAll.data.tasks.find((t) => t.number === 12).assignees, []);

    const listAlice = await runCli(['task', 'list', '--repo', repo, '--assignee', '@Alice']);
    assert.deepEqual(listAlice.data.tasks.map((t) => t.number), [11]);

    const readTask = await opReadTask(env.db, { repo, number: 11 });
    assert.deepEqual(readTask.item.assignees, ['alice']);
    assert.deepEqual(opListTasks(env.db, { repo }).tasks.find((t) => t.number === 11).assignees, ['alice']);

    // Verify --assignee SQLite filtering does not miss items when open tasks exceed 250
    for (let i = 100; i < 370; i += 1) {
      env.db.upsertRepoItem(
        {
          scopeKey,
          repo,
          number: i,
          kind: 'issue',
          title: `Filler ${i}`,
          state: 'open',
          labels: ['stage:work'],
          assignees: ['bob'],
          stage: 'stage:work',
          priority: 'P1',
          priority_rank: 1,
          updated_at_ms: 10_000 + i,
        },
        10_000 + i
      );
    }
    env.db.upsertRepoItem(
      {
        scopeKey,
        repo,
        number: 999,
        kind: 'issue',
        title: 'Alice tail task',
        state: 'open',
        labels: ['stage:work'],
        assignees: ['Alice'],
        stage: 'stage:work',
        priority: 'P3',
        priority_rank: 3,
        updated_at_ms: 500,
      },
      500
    );
    const listAliceTail = opListTasks(env.db, { repo, assignee: '@Alice', limit: 10 });
    assert.deepEqual(listAliceTail.tasks.map((t) => t.number), [999, 11]);
  } finally {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    env.cleanup();
  }
});

test('UI RoleSettingsForm, RoleDetailSheet, TasksView, TaskRow, and TaskSheet support territory rules and Assignee observability', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-mu-ui-comp-' });
  const ui = await harness.loadBundle({
    exports: [
      `export { RoleSettingsForm } from '@/components/RoleSettingsForm';`,
      `export { RoleDetailSheet } from '@/components/RoleDetailSheet';`,
      `export { TasksView } from '@/components/TasksView';`,
      `export { TaskSheet } from '@/components/TaskSheet';`,
    ],
  });
  {
    const repo = 'acme/ui-sharded';
    const sub = {
      id: 'sub:acme__ui-sharded:worker',
      repo,
      name: 'Worker-Alice',
      unit: 'Worker-Alice',
      role: 'worker',
      enabled: true,
      routeMode: 'ephemeral',
      conversationId: '',
      maxConcurrent: 1,
      model: 'inherit',
      fallbackModels: ['flash'],
      playbookPath: '',
      promptTemplate: '',
      cooldownSec: 20,
      rules: {
        itemKinds: ['issue'],
        matchAllOpen: false,
        allLabels: ['stage:work'],
        anyLabels: [],
        excludeLabels: ['stage:blocked'],
        wakeAgentIds: ['worker'],
        watchMentions: [],
        allowSelfWakeMarkers: true,
        respectLeases: true,
        bestOf2Enabled: false,
        bestOf2Slots: ['candidate-a', 'candidate-b'],
        assignees: ['alice'],
        unassignedOnly: true,
      },
      poolMembers: [],
    };

    // 1. RoleSettingsForm edits assignees and unassignedOnly
    const savedSubs = [];
    const formMount = ui.__mount((props) => ui.createElement(ui.RoleSettingsForm, props), {
      sub,
      repos: [repo],
      onSave: async (nextSub) => {
        savedSubs.push(nextSub);
      },
      onDelete: async () => {},
    });
    const assigneesInput = formMount.findAll(
      (el) => el.tag === 'input' && String(el.props?.value ?? '') === 'alice'
    )[0];
    assert.ok(assigneesInput, 'RoleSettingsForm must render assignees input');
    formMount.changeValue(assigneesInput, '@Alice, Bob');

    const unassignedCb = formMount.findAll(
      (el) => el.tag === 'button' && el.props?.['aria-label']?.includes('unassignedOnly')
    )[0];
    assert.ok(unassignedCb, 'RoleSettingsForm must render unassignedOnly checkbox');
    formMount.clickElement(unassignedCb); // toggle off

    const formEl = formMount.findAll((el) => el.tag === 'form')[0];
    await formEl.props.onSubmit({ preventDefault() {} });
    formMount.settle();
    assert.equal(savedSubs.length, 1);
    assert.deepEqual(savedSubs[0].rules.assignees, ['alice', 'bob']);
    assert.equal(savedSubs[0].rules.unassignedOnly, false);
    formMount.unmount();

    // 2. RoleDetailSheet displays territory summary badges
    const detailMount = ui.__mount((props) => ui.createElement(ui.RoleDetailSheet, props), {
      sub,
      repos: [repo],
      occupancies: [],
      conversationTitles: {},
      bindingWait: null,
      activeTab: 'overview',
      onTabChange: () => {},
      onClose: () => {},
      onOpenBindDialog: () => {},
      onUnbind: () => {},
      onOpenHumanChannel: () => {},
      onSaveSub: async () => {},
      onDeleteSub: async () => {},
    });
    const detailText = detailMount.textOf();
    assert.equal(detailText.includes('@alice'), true);
    assert.equal(detailText.includes('含未指派任务'), true);
    detailMount.unmount();

    // 3. TasksView (stages mode) renders Assignee & territory badges
    const tasks = [
      {
        repo,
        number: 201,
        kind: 'issue',
        title: 'Alice task',
        body: 'Body',
        state: 'open',
        is_draft: false,
        is_merged: false,
        author_login: 'yuec',
        html_url: `https://github.com/${repo}/issues/201`,
        labels: ['stage:work', 'P2'],
        assignees: ['alice'],
        stage: 'stage:work',
        priority: 'P2',
        priority_rank: 2,
        track: 'track:fast',
        is_best_of_2: false,
        has_winner: false,
        has_human_override: false,
        active_leases: {},
        updated_at_iso: '2026-12-21T12:00:00Z',
        updated_at_ms: 1000,
      },
      {
        repo,
        number: 202,
        kind: 'issue',
        title: 'Bob task',
        body: 'Body',
        state: 'open',
        is_draft: false,
        is_merged: false,
        author_login: 'yuec',
        html_url: `https://github.com/${repo}/issues/202`,
        labels: ['stage:work', 'P2'],
        assignees: ['bob'],
        stage: 'stage:work',
        priority: 'P2',
        priority_rank: 2,
        track: 'track:fast',
        is_best_of_2: false,
        has_winner: false,
        has_human_override: false,
        active_leases: {},
        updated_at_iso: '2026-12-21T12:00:00Z',
        updated_at_ms: 1001,
      },
      {
        repo,
        number: 203,
        kind: 'issue',
        title: 'Unassigned task',
        body: 'Body',
        state: 'open',
        is_draft: false,
        is_merged: false,
        author_login: 'yuec',
        html_url: `https://github.com/${repo}/issues/203`,
        labels: ['stage:work', 'P2'],
        assignees: [],
        stage: 'stage:work',
        priority: 'P2',
        priority_rank: 2,
        track: 'track:fast',
        is_best_of_2: false,
        has_winner: false,
        has_human_override: false,
        active_leases: {},
        updated_at_iso: '2026-12-21T12:00:00Z',
        updated_at_ms: 1002,
      },
    ];

    const tasksMount = ui.__mount((props) => ui.createElement(ui.TasksView, props), {
      repo,
      tasks,
      subscriptions: [sub],
      onInspectTask: () => {},
      onSyncNow: () => {},
    });
    const stageSwitchBtn = tasksMount.findAll(
      (el) => el.tag === 'button' && tasksMount.textOf(el).trim() === '阶段列表'
    )[0];
    tasksMount.clickElement(stageSwitchBtn);
    const stagesText = tasksMount.textOf();
    assert.equal(stagesText.includes('@alice'), true);
    assert.equal(stagesText.includes('@bob'), true);
    assert.equal(stagesText.includes('未指派 | 命中领地'), true);
    tasksMount.unmount();

    // 4. TaskSheet shows Assignee and territory match badge
    const sheetMount = ui.__mount((props) => ui.createElement(ui.TaskSheet, props), {
      task: tasks[0],
      events: [],
      taskLogs: [],
      subscriptions: [sub],
      triggerSubId: sub.id,
      triggerSlot: 'default',
      dryRunResult: null,
      busy: false,
      onChangeTriggerSubId: () => {},
      onChangeTriggerSlot: () => {},
      onClose: () => {},
      onRefreshTask: () => {},
      onTriggerDispatch: async () => {},
      onPostComment: async () => true,
    });
    const sheetText = sheetMount.textOf();
    assert.equal(sheetText.includes('Assignee 与领地'), true);
    assert.equal(sheetText.includes('@alice'), true);
    // 5. README and dispatch-roles skill documentation
    assert.equal(sheetText.includes('命中订阅领地 (Worker-Alice)'), true);
    sheetMount.unmount();
  }
});

test('strict nonce lease matching, strict readback winner check, and failed delivery receipt cleanup', async () => {
  // 1. Strict nonce release matching in getActiveLeasesBySlot & getExpiredLeases (Override #2)
  const t0 = Date.parse('2026-12-21T12:00:00.000Z');
  const activeWithManualRelease = [
    {
      body: `<!-- factory:lease ${JSON.stringify({
        issue: 201,
        slot: 'default',
        unit: 'Worker-A',
        nonce: 'real-1',
        acquiredAt: new Date(t0).toISOString(),
        expiresAt: new Date(t0 + 45 * 60_000).toISOString(),
        status: 'active',
      })} -->`,
    },
    {
      body: `<!-- factory:lease ${JSON.stringify({
        issue: 201,
        slot: 'default',
        unit: 'Worker-A',
        nonce: 'manual',
        status: 'released',
      })} -->`,
    },
    {
      body: `<!-- factory:lease ${JSON.stringify({
        issue: 201,
        slot: 'default',
        unit: 'Worker-A',
        status: 'released',
      })} -->`,
    },
  ];
  const stillActive = getActiveLeasesBySlot(activeWithManualRelease, t0 + 10_000);
  assert.equal(stillActive.default?.nonce, 'real-1');
  const stillExpired = getExpiredLeases(activeWithManualRelease, t0 + 50 * 60_000);
  assert.equal(stillExpired.length, 1);
  assert.equal(stillExpired[0].nonce, 'real-1');

  // Matching nonce releases cleanly
  const releasedEvents = [
    ...activeWithManualRelease,
    {
      body: `<!-- factory:lease ${JSON.stringify({
        issue: 201,
        slot: 'default',
        unit: 'Worker-A',
        nonce: 'real-1',
        status: 'released',
      })} -->`,
    },
  ];
  assert.deepEqual(getActiveLeasesBySlot(releasedEvents, t0 + 10_000), {});
  assert.deepEqual(getExpiredLeases(releasedEvents, t0 + 50 * 60_000), []);

  // 2. Strict isOwnWinner & no mock readback backfill in claimAndVerifyLeaseWithReadback (Override #3)
  const envStrict = makeTempEnv('gtd-mu-strict-');
  try {
    const repo = 'acme/strict-claim';
    const sub = {
      id: 'sub:acme__strict-claim:worker',
      repo,
      name: 'Worker-A',
      unit: 'Worker-A',
      role: 'worker',
      model: 'inherit',
      rules: { assignees: ['alice'], unassignedOnly: true, respectLeases: true },
    };
    const item = {
      repo,
      number: 202,
      kind: 'issue',
      title: 'Strict claim test',
      state: 'open',
      labels: ['stage:work'],
      assignees: [],
      updated_at_ms: t0,
    };
    // Remote readback omits our comment (e.g. stale/missing readback) -> MUST back off instead of backfilling
    const missingReadbackExec = async (bin, args) => {
      if (path.basename(String(bin)) === 'gh' && args[0] === 'api') {
        const isPost = args.includes('-X') && args[args.indexOf('-X') + 1] === 'POST';
        if (isPost) {
          return {
            stdout: JSON.stringify({
              id: 5001,
              body: args.find((a) => String(a).startsWith('body='))?.slice(5) || '',
              user: { login: 'alice' },
              created_at: new Date(t0).toISOString(),
            }),
            stderr: '',
          };
        }
        if (args.some((a) => String(a).includes('/comments'))) {
          return { stdout: JSON.stringify([]), stderr: '' };
        }
        return {
          stdout: JSON.stringify({
            number: 202,
            title: 'Strict claim test',
            body: '',
            state: 'open',
            labels: [{ name: 'stage:work' }],
            assignees: [],
            updated_at: new Date(t0).toISOString(),
          }),
          stderr: '',
        };
      }
      return { stdout: '{}', stderr: '' };
    };
    const resMissing = await claimAndVerifyLeaseWithReadback(envStrict.db, {
      subscription: sub,
      target: { slot: 'default', unit: 'Worker-A', model: 'inherit' },
      item,
      authLogin: 'alice',
      instanceId: 'inst-1',
      nowMs: t0,
      execFn: missingReadbackExec,
    });
    assert.equal(resMissing.ok, false);
    assert.equal(resMissing.status, 'claim_backoff');
    assert.match(resMissing.reason, /no_active_winner/);
  } finally {
    envStrict.cleanup();
  }

    // 3. Dispatcher receipt status === 'failed' triggers onDispatchAbort (releases lease + self-assignee),
  //    while status === 'unconfirmed' preserves lease to prevent double-dispatch.
  const createFakeCodexBin = (turnStatus) => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-mu-codex-'));
    const binPath = path.join(binDir, 'codex.cjs');
    const script = `#!/usr/bin/env node
const readline = require('node:readline');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (!msg.method || msg.method === 'initialized') return;
  const ok = (result) => process.stdout.write(JSON.stringify({ id: msg.id, result }) + '\\n');
  if (msg.method === 'initialize') return ok({ userAgent: 'fake-codex' });
  if (msg.method === 'thread/start') return ok({ thread: { id: '01a28cfe-0000-7000-8000-000000000099' } });
  if (msg.method === 'thread/name/set') return ok({});
  if (msg.method === 'turn/start') {
    if (${JSON.stringify(turnStatus)} === 'unconfirmed') return ok({});
    return ok({ turn: { id: 'turn-1', status: ${JSON.stringify(turnStatus)} } });
  }
  return ok({});
});
`;
    fs.writeFileSync(binPath, script, { mode: 0o755 });
    return {
      binPath,
      cleanup: () => fs.rmSync(binDir, { recursive: true, force: true }),
    };
  };

  // Also verify strict isOwnWinner rejects missing instanceId/subscriptionId even if nonce matches (Override #3)
  const envStrictWinner = makeTempEnv('gtd-mu-strict-winner-');
  try {
    const repo = 'acme/strict-winner';
    const sub = {
      id: 'sub:acme__strict-winner:worker',
      repo,
      name: 'Worker-A',
      unit: 'Worker-A',
      role: 'worker',
      model: 'inherit',
      rules: { assignees: ['alice'], unassignedOnly: true, respectLeases: true },
    };
    const item = {
      repo,
      number: 205,
      kind: 'issue',
      title: 'Strict winner fields test',
      state: 'open',
      labels: ['stage:work'],
      assignees: [],
      updated_at_ms: t0,
    };
    const partialWinnerExec = async (bin, args) => {
      if (path.basename(String(bin)) === 'gh' && args[0] === 'api') {
        const isPost = args.includes('-X') && args[args.indexOf('-X') + 1] === 'POST';
        if (isPost) {
          return {
            stdout: JSON.stringify({
              id: 5002,
              body: args.find((a) => String(a).startsWith('body='))?.slice(5) || '',
              user: { login: 'alice' },
              created_at: new Date(t0).toISOString(),
            }),
            stderr: '',
          };
        }
        if (args.some((a) => String(a).includes('/comments'))) {
          // Return a lease with matching nonce ONLY if we extract it, but omit instanceId/subscriptionId
          const postCall = partialWinnerExec.lastPostedBody || '';
          const m = postCall.match(/"nonce":"([^"]+)"/);
          const nonce = m ? m[1] : 'unknown';
          return {
            stdout: JSON.stringify([
              {
                id: 5002,
                body: `<!-- factory:lease ${JSON.stringify({
                  issue: 205,
                  slot: 'default',
                  unit: 'Worker-A',
                  nonce,
                  acquiredAt: new Date(t0).toISOString(),
                  expiresAt: new Date(t0 + 45 * 60_000).toISOString(),
                  status: 'active',
                })} -->`,
                user: { login: 'alice' },
                created_at: new Date(t0).toISOString(),
              },
            ]),
            stderr: '',
          };
        }
        return {
          stdout: JSON.stringify({
            number: 205,
            title: 'Strict winner fields test',
            body: '',
            state: 'open',
            labels: [{ name: 'stage:work' }],
            assignees: [],
            updated_at: new Date(t0).toISOString(),
          }),
          stderr: '',
        };
      }
      return { stdout: '{}', stderr: '' };
    };
    const wrappedExec = async (bin, args) => {
      if (args.includes('POST')) {
        wrappedExec.lastPostedBody = args.find((a) => String(a).startsWith('body='))?.slice(5) || '';
      }
      partialWinnerExec.lastPostedBody = wrappedExec.lastPostedBody;
      return partialWinnerExec(bin, args);
    };
    const resPartial = await claimAndVerifyLeaseWithReadback(envStrictWinner.db, {
      subscription: sub,
      target: { slot: 'default', unit: 'Worker-A', model: 'inherit' },
      item,
      authLogin: 'alice',
      instanceId: 'inst-strict',
      nowMs: t0,
      execFn: wrappedExec,
    });
    assert.equal(resPartial.ok, false);
    assert.equal(resPartial.status, 'claim_backoff');
    assert.match(resPartial.reason, /lease_readback_conflict/);
  } finally {
    envStrictWinner.cleanup();
  }

  const envDisp = makeTempEnv('gtd-mu-disp-abort-');
  const prevHostId = process.env.GTD_HOST_ID;
  const prevCodexBin = process.env.GITHUB_TASK_DISPATCH_CODEX_BIN;
  const fakeFailed = createFakeCodexBin('failed');
  const fakeUnconf = createFakeCodexBin('unconfirmed');
  try {
    const repo = 'acme/disp-abort';
    const issueNumber = 203;
    const makeTestCfg = () =>
      normalizeConfig({
        dispatchEnabled: true,
        notifyDesktop: false,
        repos: [{ repo, localPath: envDisp.dir, enabled: true }],
        subscriptions: [
          {
            id: 'sub:acme__disp-abort:worker',
            repo,
            name: 'Worker-A',
            unit: 'Worker-A',
            role: 'worker',
            enabled: true,
            routeMode: 'ephemeral',
            cooldownSec: 0,
            rules: {
              itemKinds: ['issue'],
              allLabels: ['stage:work'],
              assignees: ['yuec'],
              unassignedOnly: true,
              respectLeases: true,
            },
          },
        ],
      });

    const scopeKey = `github.com|default|${repo}`;
    envDisp.db.upsertRepoItem(
      {
        scopeKey,
        repo,
        number: issueNumber,
        kind: 'issue',
        title: 'Failed receipt cleanup',
        state: 'open',
        labels: ['stage:work'],
        assignees: [],
        stage: 'stage:work',
        updated_at_ms: t0,
      },
      t0
    );

    process.env.GTD_HOST_ID = 'codex';
    process.env.GITHUB_TASK_DISPATCH_CODEX_BIN = fakeFailed.binPath;
    const remoteFailed = createSharedRemoteGitHubMock({ repo, issueNumber, actorLogin: 'yuec' });
    const tickFailed = await evaluateAndDispatchRepo(envDisp.db, makeTestCfg(), makeTestCfg().repos[0], {
      authLogin: 'yuec',
      instanceId: 'inst-fail',
      nowMs: t0,
      execFn: remoteFailed.makeExecFn('yuec'),
    });
    assert.equal(tickFailed.dispatched.length, 1);
    assert.equal(tickFailed.dispatched[0].status, 'failed');
    assert.deepEqual(remoteFailed.state.assignees, []);
    const activeAfterFail = getActiveLeasesBySlot(
      remoteFailed.state.comments.map((c) => ({
        event_uid: `comment:${c.id}`,
        body: c.body,
        author_login: c.user.login,
        created_at_iso: c.created_at,
      })),
      t0 + 1000
    );
    assert.deepEqual(activeAfterFail, {});

    // Unconfirmed receipt must NOT release lease
    const issueUnconf = 204;
    envDisp.db.upsertRepoItem(
      {
        scopeKey,
        repo,
        number: issueUnconf,
        kind: 'issue',
        title: 'Unconfirmed receipt keeps lease',
        state: 'open',
        labels: ['stage:work'],
        assignees: [],
        stage: 'stage:work',
        updated_at_ms: t0,
      },
      t0
    );
    process.env.GITHUB_TASK_DISPATCH_CODEX_BIN = fakeUnconf.binPath;
    const remoteUnconf = createSharedRemoteGitHubMock({
      repo,
      issueNumber: issueUnconf,
      actorLogin: 'yuec',
    });
    const tickUnconf = await evaluateAndDispatchRepo(envDisp.db, makeTestCfg(), makeTestCfg().repos[0], {
      authLogin: 'yuec',
      instanceId: 'inst-unconf',
      nowMs: t0 + 1000,
      execFn: remoteUnconf.makeExecFn('yuec'),
    });
    const unconfItem = tickUnconf.dispatched.find((d) => d.number === issueUnconf);
    assert.equal(unconfItem?.status, 'unconfirmed');
    assert.deepEqual(remoteUnconf.state.assignees, ['yuec']);
    const activeAfterUnconf = getActiveLeasesBySlot(
      remoteUnconf.state.comments.map((c) => ({
        event_uid: `comment:${c.id}`,
        body: c.body,
        author_login: c.user.login,
        created_at_iso: c.created_at,
      })),
      t0 + 2000
    );
    assert.ok(activeAfterUnconf.default, 'unconfirmed dispatch must retain active lease');
  } finally {
    if (prevHostId === undefined) delete process.env.GTD_HOST_ID;
    else process.env.GTD_HOST_ID = prevHostId;
    if (prevCodexBin === undefined) delete process.env.GITHUB_TASK_DISPATCH_CODEX_BIN;
    else process.env.GITHUB_TASK_DISPATCH_CODEX_BIN = prevCodexBin;
    fakeFailed.cleanup();
    fakeUnconf.cleanup();
    envDisp.cleanup();
  }
});

test('README and dispatch-roles skill document multi-user sharding, native gates, topologies, dual-layer Slack, and Stage 2 triggers cleanly', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const skill = fs.readFileSync(path.join(ROOT, 'skills', 'dispatch-roles', 'SKILL.md'), 'utf8');

  for (const doc of [readme, skill]) {
    assert.equal(doc.includes('\u00b7'), false);
    assert.equal(doc.includes('Branch Protection'), true);
    assert.equal(doc.includes('CODEOWNERS'), true);
    assert.equal(doc.includes('Mode A'), true);
    assert.equal(doc.includes('Mode B'), true);
    assert.equal(doc.includes('Mode C'), true);
    assert.equal(doc.includes('#ctrl-<repo>'), true);
    assert.equal(doc.includes('#ctrl-<repo>-<user>'), true);
    assert.equal(doc.includes('Stage 2'), true);
  }
});
