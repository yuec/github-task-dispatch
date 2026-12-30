import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setChannelSecret } from '../src/shared/channels/secret-store.mjs';
import { normalizeConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { buildPresetSubscriptions } from '../src/shared/factory-init.mjs';
import { evaluateAndDispatchRepo } from '../src/shared/orchestrator.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

function makeTempEnv(prefix = 'gtd-pr-misplaced-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const db = new DispatchDb(path.join(dir, 'dispatch.db'));
  const secretsPath = path.join(dir, 'secrets.json');
  return {
    dir,
    db,
    secretsPath,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeFactoryCfg(repo, { workerItemKinds = ['issue'], dispatchEnabled = true } = {}) {
  const subs = buildPresetSubscriptions(repo, 'factory-v3', { authLogin: 'octo' }).map((s) => {
    if (s.role === 'control') {
      return {
        ...s,
        routeMode: 'per-role',
        conversationId: 'conv-control-1',
        cooldownSec: 0,
        humanChannel: {
          enabled: true,
          provider: 'slack',
          accountId: 'acct-slack',
          channelId: 'C-CTRL',
          notifyOnEscalation: true,
        },
      };
    }
    if (s.role === 'worker') {
      return {
        ...s,
        cooldownSec: 0,
        rules: {
          ...s.rules,
          itemKinds: workerItemKinds,
        },
      };
    }
    return { ...s, cooldownSec: 0 };
  });

  return normalizeConfig({
    dispatchEnabled,
    repos: [{ repo, enabled: true, allowSelfWakeMarkers: true }],
    channelAccounts: [
      {
        id: 'acct-slack',
        provider: 'slack',
        label: 'Control Bot',
        botUserId: 'U_BOT',
      },
    ],
    subscriptions: subs,
  });
}

function seedPr(db, repo, number, {
  title = `feat: fix issue (#${number - 2})`,
  body = '',
  state = 'open',
  labels = [],
  updatedAtMs = 1000,
} = {}) {
  const stage = labels.find((l) => l.startsWith('stage:')) || '';
  db.upsertRepoItem(
    {
      scopeKey: `github.com|default|${repo}`,
      repo,
      number,
      kind: 'pr',
      title,
      body,
      state,
      labels,
      stage,
      html_url: `https://github.com/${repo}/pull/${number}`,
      updated_at_ms: updatedAtMs,
    },
    updatedAtMs
  );
}

test('orchestrator emits deduplicated fail-loud alert without dispatching worker or mutating labels when PR has stage:work', async () => {
  const env = makeTempEnv('gtd-pr-stage-work-');
  try {
    const repo = 'acme/pr-misplaced-stage';
    const cfg = makeFactoryCfg(repo);
    setChannelSecret('acct-slack', { botToken: 'test-slack-bot-token' }, env.secretsPath);

    seedPr(env.db, repo, 145, {
      title: 'feat(ui): settings center updates',
      body: 'Implements settings.\n\nCloses #143',
      labels: ['stage:work', 'rc:code'],
      updatedAtMs: 1000,
    });

    const ghLabelMutations = [];
    const agentDispatches = [];
    const slackPosts = [];
    const notifyCalls = [];

    const execFn = async (bin, args) => {
      const binName = path.basename(String(bin || ''));
      if (binName === 'gh') {
        ghLabelMutations.push(args);
        return { stdout: '{}', stderr: '' };
      }
      agentDispatches.push({ bin, args });
      return { stdout: JSON.stringify({ conversationId: `conv-${agentDispatches.length}` }), stderr: '' };
    };

    const fetchFn = async (url, init = {}) => {
      const body = init?.body ? JSON.parse(init.body) : {};
      slackPosts.push({ url, body });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, ts: `1700000000.000${slackPosts.length}`, channel: body.channel || 'C-CTRL' }),
        text: async () => JSON.stringify({ ok: true }),
      };
    };

    const notifyFn = async (title, message) => {
      notifyCalls.push({ title, message });
    };

    // Tick 1: fires fail-loud alert once, ZERO worker dispatches, ZERO GitHub label mutations
    const tick1 = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 10_000,
      execFn,
      fetchFn,
      notifyFn,
      secretsPath: env.secretsPath,
    });

    assert.equal(tick1.dispatched.filter((d) => d.subscriptionId.includes('worker')).length, 0);
    assert.equal(ghLabelMutations.length, 0);
    assert.equal(tick1.prMisplacedWorkAlerts.length, 1);

    const alert = tick1.prMisplacedWorkAlerts[0];
    assert.equal(alert.kind, 'pr_misplaced_work');
    assert.equal(alert.prNumber, 145);
    assert.deepEqual(alert.linkedIssueNumbers, [143]);
    assert.equal(alert.hasStageWorkLabel, true);
    assert.match(alert.message, /#145/);
    assert.match(alert.message, /feat\(ui\): settings center updates/);
    assert.match(alert.message, /stage:work/);
    assert.match(alert.message, /#143/);
    assert.match(alert.message, /移至关联 Issue #143/);
    assert.ok(tick1.escalations.some((e) => e.kind === 'pr_misplaced_work' && e.prNumber === 145));

    assert.equal(slackPosts.length, 1);
    assert.match(slackPosts[0].body.text, /#145/);
    assert.match(slackPosts[0].body.text, /#143/);
    assert.equal(notifyCalls.length, 1);
    assert.equal(agentDispatches.length, 1); // Control alert dispatch only, zero Worker dispatches

    // Tick 2 & Tick 3 (same PR, even if unrelated updated_at_ms changes): deduplicated, NO spam
    seedPr(env.db, repo, 145, {
      title: 'feat(ui): settings center updates',
      body: 'Implements settings.\n\nCloses #143',
      labels: ['stage:work', 'rc:code'],
      updatedAtMs: 20_000,
    });
    const tick2 = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 40_000,
      execFn,
      fetchFn,
      notifyFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(tick2.prMisplacedWorkAlerts.length, 0);
    assert.equal(slackPosts.length, 1);
    assert.equal(notifyCalls.length, 1);
    assert.equal(agentDispatches.length, 1);

    // Tick 4: stage:work removed from PR #145 -> alert clears cleanly without firing
    seedPr(env.db, repo, 145, {
      title: 'feat(ui): settings center updates',
      body: 'Implements settings.\n\nCloses #143',
      labels: ['rc:code'],
      updatedAtMs: 50_000,
    });
    const tick4 = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 70_000,
      execFn,
      fetchFn,
      notifyFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(tick4.prMisplacedWorkAlerts.length, 0);
    assert.equal(slackPosts.length, 1);
    assert.equal(notifyCalls.length, 1);

    // Tick 5: if stage:work is mistakenly re-applied later, alert triggers again
    seedPr(env.db, repo, 145, {
      title: 'feat(ui): settings center updates',
      body: 'Implements settings.\n\nCloses #143',
      labels: ['stage:work'],
      updatedAtMs: 80_000,
    });
    const tick5 = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 100_000,
      execFn,
      fetchFn,
      notifyFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(tick5.prMisplacedWorkAlerts.length, 1);
    assert.equal(notifyCalls.length, 2);
  } finally {
    env.cleanup();
  }
});

test('orchestrator alerts once on PR wake:worker marker, avoids re-alert when stage:work is removed, and ignores closed/merged PRs', async () => {
  const env = makeTempEnv('gtd-pr-wake-worker-');
  try {
    const repo = 'acme/pr-misplaced-wake';
    const cfg = makeFactoryCfg(repo);
    setChannelSecret('acct-slack', { botToken: 'test-slack-bot-token' }, env.secretsPath);

    seedPr(env.db, repo, 202, {
      title: 'fix(core): prevent stall (#200)',
      body: 'PR body without Closes keyword',
      labels: ['stage:work'],
      updatedAtMs: 1000,
    });
    env.db.upsertRepoEvents(`github.com|default|${repo}`, 202, [
      {
        event_uid: 'review-99',
        author_login: 'judge-bot',
        body: '<!-- wake:worker:rework from=Judge -->\n【Judge】请补充回归测试',
        created_at_ms: 900,
      },
    ]);

    const slackPosts = [];
    const notifyCalls = [];
    const execFn = async () => ({ stdout: JSON.stringify({ conversationId: 'conv-ctrl-1' }), stderr: '' });
    const fetchFn = async (_url, init = {}) => {
      const body = init?.body ? JSON.parse(init.body) : {};
      slackPosts.push(body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, ts: `1700000100.000${slackPosts.length}`, channel: body.channel || 'C-CTRL' }),
        text: async () => JSON.stringify({ ok: true }),
      };
    };
    const notifyFn = async (title, message) => notifyCalls.push({ title, message });

    // Tick 1: emits ONE combined alert containing both stage:work, wake:worker:rework, and linked #200
    const tick1 = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 10_000,
      execFn,
      fetchFn,
      notifyFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(tick1.prMisplacedWorkAlerts.length, 1);
    assert.deepEqual(tick1.prMisplacedWorkAlerts[0].linkedIssueNumbers, [200]);
    assert.match(tick1.prMisplacedWorkAlerts[0].message, /stage:work/);
    assert.match(tick1.prMisplacedWorkAlerts[0].message, /wake:worker:rework/);
    assert.match(tick1.prMisplacedWorkAlerts[0].message, /#200/);
    assert.equal(tick1.dispatched.filter((d) => d.subscriptionId.includes('worker')).length, 0);
    assert.equal(slackPosts.length, 1);
    assert.equal(notifyCalls.length, 1);

    // Tick 2: Human removes stage:work from PR #202 while historical review comment remains -> must NOT spam a second alert
    seedPr(env.db, repo, 202, {
      title: 'fix(core): prevent stall (#200)',
      body: 'PR body without Closes keyword',
      labels: [],
      updatedAtMs: 20_000,
    });
    const tick2 = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 30_000,
      execFn,
      fetchFn,
      notifyFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(tick2.prMisplacedWorkAlerts.length, 0);
    assert.equal(slackPosts.length, 1);
    assert.equal(notifyCalls.length, 1);

    // Closed/merged PR with wake:worker or stage:work -> never alerts
    seedPr(env.db, repo, 203, {
      title: 'merged pr (#201)',
      body: 'Closes #201',
      state: 'closed',
      labels: ['stage:work'],
      updatedAtMs: 25_000,
    });
    env.db.upsertRepoEvents(`github.com|default|${repo}`, 203, [
      {
        event_uid: 'review-closed',
        author_login: 'judge-bot',
        body: '<!-- wake:worker:rework from=Judge -->',
        created_at_ms: 24_000,
      },
    ]);
    const tick3 = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 40_000,
      execFn,
      fetchFn,
      notifyFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(tick3.prMisplacedWorkAlerts.length, 0);
    assert.equal(notifyCalls.length, 1);
  } finally {
    env.cleanup();
  }
});

test('orchestrator does not false-alert when worker subscription explicitly enables itemKinds: [issue, pr]', async () => {
  const env = makeTempEnv('gtd-pr-custom-kinds-');
  try {
    const repo = 'acme/pr-custom-kinds';
    const cfg = makeFactoryCfg(repo, { workerItemKinds: ['issue', 'pr'] });

    seedPr(env.db, repo, 305, {
      title: 'feat: custom PR workflow (#300)',
      body: 'Closes #300',
      labels: ['stage:work'],
      updatedAtMs: 1000,
    });
    env.db.upsertRepoEvents(`github.com|default|${repo}`, 305, [
      {
        event_uid: 'c-305',
        author_login: 'judge-bot',
        body: '<!-- wake:worker:rework from=Judge -->',
        created_at_ms: 900,
      },
    ]);

    const notifyCalls = [];
    const execFn = async (_bin, args) => {
      if (args.includes('new-conversation') || args[0] === 'new-conversation') {
        return { stdout: JSON.stringify({ conversationId: 'conv-custom-worker' }), stderr: '' };
      }
      return { stdout: 'ok', stderr: '' };
    };

    const tick = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 10_000,
      execFn,
      secretsPath: env.secretsPath,
      notifyFn: async (title, message) => notifyCalls.push({ title, message }),
    });

    assert.equal(tick.prMisplacedWorkAlerts.length, 0);
    assert.equal(notifyCalls.length, 0);
    assert.equal(
      tick.dispatched.filter((d) => d.subscriptionId.includes('worker') && d.status === 'sent').length >= 1,
      true
    );
  } finally {
    env.cleanup();
  }
});

test('orchestrator alerts on PR with wake:worker alone (even in simple preset where Reviewer matches all open PRs)', async () => {
  const env = makeTempEnv('gtd-pr-simple-wake-');
  try {
    const repo = 'acme/pr-simple-wake';
    const subs = buildPresetSubscriptions(repo, 'simple', { authLogin: 'octo' }).map((s) => ({
      ...s,
      cooldownSec: 0,
    }));
    const cfg = normalizeConfig({
      dispatchEnabled: true,
      repos: [{ repo, enabled: true, allowSelfWakeMarkers: true }],
      subscriptions: subs,
    });

    seedPr(env.db, repo, 88, {
      title: 'fix: handle edge case (#85)',
      body: 'Fixes #85',
      labels: [],
      updatedAtMs: 1000,
    });
    env.db.upsertRepoEvents(`github.com|default|${repo}`, 88, [
      {
        event_uid: 'c-wake-88',
        author_login: 'reviewer-bot',
        body: '<!-- wake:worker:rework from=Reviewer -->\nPlease fix null check',
        created_at_ms: 950,
      },
    ]);

    const notifyCalls = [];
    const execFn = async (_bin, args) => {
      if (args.includes('new-conversation') || args[0] === 'new-conversation') {
        return { stdout: JSON.stringify({ conversationId: 'conv-rev-88' }), stderr: '' };
      }
      return { stdout: 'ok', stderr: '' };
    };

    const tick1 = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 10_000,
      execFn,
      secretsPath: env.secretsPath,
      notifyFn: async (title, message) => notifyCalls.push({ title, message }),
    });
    assert.equal(tick1.prMisplacedWorkAlerts.length, 1);
    assert.equal(tick1.prMisplacedWorkAlerts[0].hasStageWorkLabel, false);
    assert.deepEqual(tick1.prMisplacedWorkAlerts[0].linkedIssueNumbers, [85]);
    assert.match(tick1.prMisplacedWorkAlerts[0].message, /wake:worker:rework/);
    assert.equal(tick1.dispatched.filter((d) => d.subscriptionId.includes('coder')).length, 0);
    assert.equal(notifyCalls.length, 1);

    // Repeat poll does not spam
    const tick2 = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 20_000,
      execFn,
      secretsPath: env.secretsPath,
      notifyFn: async (title, message) => notifyCalls.push({ title, message }),
    });
    assert.equal(tick2.prMisplacedWorkAlerts.length, 0);
    assert.equal(notifyCalls.length, 1);
  } finally {
    env.cleanup();
  }
});

test('orchestrator does not false-alert when PR comment/review only cites wake:worker inside backticks or fenced blocks, but alerts on real marker outside code', async () => {
  const env = makeTempEnv('gtd-pr-code-quoted-wake-');
  try {
    const repo = 'acme/pr-code-quoted';
    const cfg = makeFactoryCfg(repo);
    setChannelSecret('acct-slack', { botToken: 'test-slack-bot-token' }, env.secretsPath);

    seedPr(env.db, repo, 204, {
      title: 'fix(core): sample (#200)',
      body: 'Closes #200\n\n注意示例 `<!-- wake:worker:rework from=Judge -->` 不应误触发',
      labels: [],
      updatedAtMs: 1000,
    });
    env.db.upsertRepoEvents(`github.com|default|${repo}`, 204, [
      {
        event_uid: 'review-quoted',
        author_login: 'judge-bot',
        body: '已将 `<!-- wake:worker:rework from=Judge -->` 写在关联 Issue #200。\n```md\n<!-- wake:worker:rework from=Judge -->\n```',
        created_at_ms: 900,
      },
    ]);

    const notifyCalls = [];
    const execFn = async () => ({ stdout: JSON.stringify({ conversationId: 'conv-ctrl-quoted' }), stderr: '' });
    const fetchFn = async (_url, init = {}) => {
      const body = init?.body ? JSON.parse(init.body) : {};
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, ts: '1700000200.0001', channel: body.channel || 'C-CTRL' }),
        text: async () => JSON.stringify({ ok: true }),
      };
    };

    const tickQuoted = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 10_000,
      execFn,
      fetchFn,
      notifyFn: async (title, message) => notifyCalls.push({ title, message }),
      secretsPath: env.secretsPath,
    });
    assert.equal(tickQuoted.prMisplacedWorkAlerts.length, 0);
    assert.equal(notifyCalls.length, 0);

    // Real wake:worker outside code blocks/backticks still triggers alert
    env.db.upsertRepoEvents(`github.com|default|${repo}`, 204, [
      {
        event_uid: 'review-quoted',
        author_login: 'judge-bot',
        body: '已将 `<!-- wake:worker:rework from=Judge -->` 写在关联 Issue #200。',
        created_at_ms: 900,
      },
      {
        event_uid: 'review-real',
        author_login: 'judge-bot',
        body: '<!-- wake:worker:rework from=Judge -->\n请修复',
        created_at_ms: 950,
      },
    ]);
    const tickReal = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 20_000,
      execFn,
      fetchFn,
      notifyFn: async (title, message) => notifyCalls.push({ title, message }),
      secretsPath: env.secretsPath,
    });
    assert.equal(tickReal.prMisplacedWorkAlerts.length, 1);
    assert.equal(notifyCalls.length, 1);
  } finally {
    env.cleanup();
  }
});
