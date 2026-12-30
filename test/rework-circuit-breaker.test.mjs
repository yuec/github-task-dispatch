import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../src/cli/run-cli.mjs';
import { setChannelSecret } from '../src/shared/channels/secret-store.mjs';
import { normalizeConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import {
  buildDefaultFactoryConfigJson,
  buildFactoryScaffoldFiles,
  buildPresetSubscriptions,
} from '../src/shared/factory-init.mjs';
import { parseFactoryConfigToSubscriptions } from '../src/shared/factory-protocol.mjs';
import { githubSecretKey } from '../src/shared/github-accounts.mjs';
import { evaluateAndDispatchRepo } from '../src/shared/orchestrator.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

function makeTempEnv(prefix = 'gtd-rework-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const configPath = path.join(dir, 'config.json');
  const secretsPath = path.join(dir, 'secrets.json');
  const db = new DispatchDb(dbPath);
  return {
    dir,
    db,
    dbPath,
    configPath,
    secretsPath,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeWorkerControlCfg(repo, { maxRework, accountId = 'gh-work' } = {}) {
  return normalizeConfig({
    dispatchEnabled: true,
    repos: [{ repo, enabled: true, githubAccountId: accountId }],
    githubAccounts: [
      {
        id: accountId,
        label: 'work',
        source: 'token',
        host: 'github.com',
        login: 'bot-worker',
        tokenMask: 'ghp_***',
      },
    ],
    subscriptions: [
      {
        id: `sub:${repo.replace('/', '__')}:control`,
        repo,
        name: 'Control',
        unit: 'Control',
        role: 'control',
        enabled: true,
        routeMode: 'per-role',
        conversationId: 'conv-control-1',
        cooldownSec: 0,
        rules: {
          itemKinds: ['issue', 'pr'],
          allLabels: [],
          anyLabels: ['stage:spec', 'stage:human-gate', 'stage:blocked', 'stage:merge-queue'],
          excludeLabels: ['叫停'],
          respectLeases: false,
        },
      },
      {
        id: `sub:${repo.replace('/', '__')}:worker`,
        repo,
        name: 'Worker',
        unit: 'Worker-A',
        role: 'worker',
        enabled: true,
        routeMode: 'ephemeral',
        cooldownSec: 0,
        githubAccountId: accountId,
        rules: {
          itemKinds: ['issue'],
          allLabels: ['stage:work'],
          anyLabels: [],
          excludeLabels: ['stage:blocked', '叫停'],
          wakeAgentIds: ['worker'],
          allowSelfWakeMarkers: true,
          respectLeases: false,
          ...(maxRework ? { maxRework } : {}),
        },
      },
    ],
  });
}

test('orchestrator trips maxRework circuit breaker on e5, applies stage:blocked with scoped account, prevents repeat spam, and recovers after unblock', async () => {
  const env = makeTempEnv('gtd-orch-rework-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dir;
  try {
    const repo = 'acme/rework-demo';
    const cfg = makeWorkerControlCfg(repo);
    setChannelSecret(githubSecretKey('gh-work'), { token: 'test-scoped-token-value' }, env.secretsPath);

    const ghCalls = [];
    const dispatchCalls = [];
    const notifyCalls = [];
    let currentLabels = ['stage:work', 'P2'];

    const execFn = async (bin, args, opts = {}) => {
      const binName = path.basename(String(bin || ''));
      if (binName === 'gh' || String(bin).endsWith('/gh')) {
        ghCalls.push({ args, env: opts.env || {} });
        if (args.includes('/user') || args.includes('user')) {
          return {
            stdout: JSON.stringify({ login: 'bot-worker', name: 'Bot Worker' }),
            stderr: '',
          };
        }
        return {
          stdout: JSON.stringify({ id: 901, user: { login: 'bot-worker' } }),
          stderr: '',
        };
      }
      dispatchCalls.push({ bin, args });
      if (args.includes('new-conversation') || args[0] === 'new-conversation') {
        return {
          stdout: JSON.stringify({ conversationId: `conv-worker-${dispatchCalls.length}` }),
          stderr: '',
        };
      }
      return { stdout: 'ok', stderr: '' };
    };

    const notifyFn = async (title, body) => {
      notifyCalls.push({ title, body });
    };

    const syncLabels = (labels, ts) => {
      currentLabels = labels;
      const stage = labels.find((l) => l.startsWith('stage:')) || '';
      env.db.upsertRepoItem(
        {
          scopeKey: `github.com|gh-work|${repo}`,
          repo,
          number: 42,
          kind: 'issue',
          title: 'Test rework circuit breaker',
          state: 'open',
          labels,
          stage,
          updated_at_ms: ts,
        },
        ts
      );
    };

    // Simulate e1 (initial) + e2, e3, e4 (3 reworks)
    for (let epoch = 1; epoch <= 4; epoch++) {
      const tEnter = epoch * 10_000;
      syncLabels(['stage:work', 'P2'], tEnter);
      const res = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
        nowMs: tEnter,
        execFn,
        notifyFn,
        secretsPath: env.secretsPath,
      });
      const workerDispatches = res.dispatched.filter((d) => d.subscriptionId.endsWith(':worker'));
      assert.equal(workerDispatches.length, 1, `epoch e${epoch} should dispatch worker`);
      assert.equal(workerDispatches[0].status, 'sent');
      assert.equal(res.circuitBreaks.length, 0);

      // Exit to stage:judge
      syncLabels(['stage:judge', 'P2'], tEnter + 5_000);
      await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
        nowMs: tEnter + 5_000,
        execFn,
        notifyFn,
        secretsPath: env.secretsPath,
      });
    }

    const workerCallsBeforeBreak = dispatchCalls.length;
    assert.equal(workerCallsBeforeBreak, 4);

    // 5th re-entry into stage:work (with wake marker from Judge) -> MUST trip circuit breaker, NOT dispatch worker!
    syncLabels(['stage:work', 'P2'], 50_000);
    env.db.upsertRepoEvents(`github.com|gh-work|${repo}`, 42, [
      {
        event_uid: 'c-judge-reject-4',
        author_login: 'judge-bot',
        body: '<!-- wake:worker:rework from=Judge -->\n【Judge】第4次打回',
        created_at_ms: 49_500,
      },
    ]);

    const breakTick = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 50_000,
      execFn,
      notifyFn,
      secretsPath: env.secretsPath,
    });

    assert.equal(breakTick.circuitBreaks.length, 1);
    assert.equal(breakTick.circuitBreaks[0].reason, 'rework_limit_exceeded');
    assert.equal(breakTick.circuitBreaks[0].epoch, 5);
    assert.equal(breakTick.circuitBreaks[0].reworkCount, 4);
    assert.equal(breakTick.circuitBreaks[0].maxRework, 3);
    assert.equal(breakTick.circuitBreaks[0].labelUpdateOk, true);
    assert.equal(breakTick.circuitBreaks[0].commentPosted, true);

    // Worker must NOT be dispatched on e5 (neither stage_reentry nor wake marker)
    const workerDispatchesOnBreak = breakTick.dispatched.filter((d) =>
      d.subscriptionId.endsWith(':worker')
    );
    assert.equal(workerDispatchesOnBreak.length, 0);

    // Scoped GitHub account token was used for stage:blocked label + comment
    const labelAddCall = ghCalls.find(
      (c) =>
        c.args.includes(`/repos/${repo}/issues/42/labels`) &&
        c.args.some((a) => a.includes('stage:blocked'))
    );
    assert.ok(labelAddCall, 'must add stage:blocked label on GitHub');
    assert.equal(labelAddCall.env.GH_TOKEN, 'test-scoped-token-value');

    const labelDelWorkCall = ghCalls.find((c) =>
      c.args.includes(`/repos/${repo}/issues/42/labels/${encodeURIComponent('stage:work')}`)
    );
    assert.ok(labelDelWorkCall, 'must clear stage:work label on block');

    const commentCall = ghCalls.find((c) => c.args.includes(`/repos/${repo}/issues/42/comments`));
    assert.ok(commentCall, 'must post circuit-break explanation comment');
    assert.match(commentCall.args.join(' '), /rework_limit_exceeded/);
    assert.match(commentCall.args.join(' '), /task release-slot .*--reset-rework/);

    // Local item & dispatch_log reflect stage:blocked + circuit_broken
    const blockedItem = env.db.getRepoItem(`github.com|gh-work|${repo}`, 42);
    assert.equal(blockedItem.stage, 'stage:blocked');
    const cbLog = env.db.getDispatchByEventKey(`rule:sub:${repo.replace('/', '__')}:worker:github.com|gh-work|${repo}#42:e5`);
    assert.ok(cbLog);
    assert.equal(cbLog.status, 'circuit_broken');
    assert.equal(notifyCalls.length, 1);

    // Subsequent poll ticks while stage:blocked must NOT re-dispatch Worker or emit duplicate comments/alerts
    const ghCountAfterBreak = ghCalls.length;
    const repeatTick = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 60_000,
      execFn,
      notifyFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(repeatTick.circuitBreaks.length, 0);
    assert.equal(
      repeatTick.dispatched.filter((d) => d.subscriptionId.endsWith(':worker')).length,
      0
    );
    assert.equal(ghCalls.length, ghCountAfterBreak);
    assert.equal(notifyCalls.length, 1);

    // Human resolves problem, removes stage:blocked and moves back to stage:work -> resumes cleanly at e6!
    syncLabels(['stage:work', 'P2'], 70_000);
    const recoverTick = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 70_000,
      execFn,
      notifyFn,
      secretsPath: env.secretsPath,
    });
    const recoveredWorker = recoverTick.dispatched.filter((d) =>
      d.subscriptionId.endsWith(':worker')
    );
    assert.equal(recoveredWorker.length, 1);
    assert.equal(recoveredWorker[0].status, 'sent');
    assert.equal(
      env.db.getLabelEpoch(`sub:${repo.replace('/', '__')}:worker`, `github.com|gh-work|${repo}`, 42, 'stage_rule').epoch,
      6
    );
  } finally {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    env.cleanup();
  }
});

test('orchestrator logs explicit warning and still fails closed when stage:blocked label update fails', async () => {
  const env = makeTempEnv('gtd-orch-rework-fail-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dir;
  try {
    const repo = 'acme/rework-fail';
    const cfg = makeWorkerControlCfg(repo, { maxRework: 1 });
    setChannelSecret(githubSecretKey('gh-work'), { token: 'test-scoped-token-value' }, env.secretsPath);

    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...args) => warnings.push(args.map(String).join(' '));

    const execFn = async (bin, args) => {
      const binName = path.basename(String(bin || ''));
      if (binName === 'gh' || String(bin).endsWith('/gh')) {
        if (args.includes('/user') || args.includes('user')) {
          return { stdout: JSON.stringify({ login: 'bot-worker', name: 'Bot Worker' }), stderr: '' };
        }
        if (args.some((a) => String(a).includes('/labels'))) {
          throw new Error('HTTP 502 Bad Gateway');
        }
        return { stdout: JSON.stringify({ id: 902, user: { login: 'bot-worker' } }), stderr: '' };
      }
      if (args[0] === 'new-conversation') {
        return { stdout: JSON.stringify({ conversationId: 'conv-w-1' }), stderr: '' };
      }
      return { stdout: 'ok', stderr: '' };
    };

    try {
      const upsert = (labels, ts) =>
        env.db.upsertRepoItem(
          {
            scopeKey: `github.com|gh-work|${repo}`,
            repo,
            number: 7,
            kind: 'issue',
            title: 'Label failure fail-closed',
            state: 'open',
            labels,
            stage: labels.find((l) => l.startsWith('stage:')) || '',
            updated_at_ms: ts,
          },
          ts
        );

      // e1 + e2 (maxRework=1)
      upsert(['stage:work'], 1000);
      await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
        nowMs: 1000,
        execFn,
        secretsPath: env.secretsPath,
      });
      upsert(['stage:judge'], 2000);
      await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
        nowMs: 2000,
        execFn,
        secretsPath: env.secretsPath,
      });
      upsert(['stage:work'], 3000);
      await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
        nowMs: 3000,
        execFn,
        secretsPath: env.secretsPath,
      });
      upsert(['stage:judge'], 4000);
      await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
        nowMs: 4000,
        execFn,
        secretsPath: env.secretsPath,
      });

      // e3 -> exceeds maxRework=1, remote label update fails
      upsert(['stage:work'], 5000);
      const tick3 = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
        nowMs: 5000,
        execFn,
        secretsPath: env.secretsPath,
      });
      assert.equal(tick3.circuitBreaks.length, 1);
      assert.equal(tick3.circuitBreaks[0].labelUpdateOk, false);
      assert.match(tick3.circuitBreaks[0].labelUpdateError, /502/);
      assert.ok(
        warnings.some((w) => w.includes('rework-circuit-breaker') && w.includes('stage:blocked')),
        'must explicitly log warning instead of silently swallowing label update error'
      );

      // Even if remote sync brings stage:work back on next tick, must NOT dispatch Worker or re-spam
      upsert(['stage:work'], 6000);
      env.db.upsertRepoEvents(`github.com|gh-work|${repo}`, 7, [
        {
          event_uid: 'c-wake-after-fail',
          author_login: 'judge-bot',
          body: '<!-- wake:worker:rework from=Judge -->\nretry',
          created_at_ms: 5500,
        },
      ]);
      const tick4 = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
        nowMs: 6000,
        execFn,
        secretsPath: env.secretsPath,
      });
      assert.equal(tick4.circuitBreaks.length, 0);
      assert.equal(
        tick4.dispatched.filter((d) => d.subscriptionId.endsWith(':worker')).length,
        0
      );

      // Explicit CLI task release-slot --reset-rework restores clean dispatch
      saveConfig(cfg, env.configPath);
      const cliRes = await runCli(
        ['task', 'release-slot', '--repo', repo, '--number', '7', '--reset-rework'],
        { dataDir: env.dir, configPath: env.configPath }
      );
      assert.equal(cliRes.exitCode, 0);
      assert.equal(cliRes.data.ok, true);
      assert.equal(cliRes.data.resetRework, true);
      assert.equal(cliRes.data.resetSubscriptions.length, 1);

      const tick5 = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
        nowMs: 7000,
        execFn,
        secretsPath: env.secretsPath,
      });
      assert.equal(
        tick5.dispatched.filter((d) => d.subscriptionId.endsWith(':worker')).length,
        1
      );
    } finally {
      console.warn = origWarn;
    }
  } finally {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    env.cleanup();
  }
});

test('factory-init built-in templates keep 5 roles, enforce thresholds/4-elements/rc-routing/maxRework/layering, and zero U+00B7', () => {
  const repo = 'acme/template-check';
  const factoryCfg = buildDefaultFactoryConfigJson(repo, { authLogin: 'octo' });
  const parsed = parseFactoryConfigToSubscriptions(factoryCfg, { repo });
  assert.equal(parsed.subscriptions.length, 5);
  assert.deepEqual(
    parsed.subscriptions.map((s) => s.role),
    ['control', 'planner', 'sensor', 'worker', 'judge']
  );

  const files = buildFactoryScaffoldFiles(repo, { authLogin: 'octo' });
  for (const f of files) {
    assert.equal(f.content.includes('\u00b7'), false, `${f.relPath} must not contain U+00B7`);
  }

  const controlMd = files.find((f) => f.relPath === 'factory/playbooks/control.md')?.content || '';
  const plannerMd = files.find((f) => f.relPath === 'factory/playbooks/planner.md')?.content || '';
  const workerMd = files.find((f) => f.relPath === 'factory/playbooks/worker.md')?.content || '';
  const judgeMd = files.find((f) => f.relPath === 'factory/playbooks/judge.md')?.content || '';

  // Single-entity lifecycle contract across Control, Planner, Worker, Judge + itemKinds=['issue']
  for (const [name, md] of [
    ['control', controlMd],
    ['planner', plannerMd],
    ['worker', workerMd],
    ['judge', judgeMd],
  ]) {
    assert.match(md, /唯一真相源/, `${name} playbook must state Issue is the single source of truth`);
    assert.match(md, /stage:work/, `${name} playbook must mention stage:work rule`);
    assert.match(md, /PR/, `${name} playbook must clarify PR role`);
  }
  assert.match(judgeMd, /严禁仅在 PR 上打回 `stage:work`/);
  assert.match(judgeMd, /在关联 Issue 上打回 `stage:work`/);
  assert.match(workerMd, /itemKinds:\s*\['issue'\]/);
  assert.match(workerMd, /将关联 Issue 流转到 `stage:judge`/);

  const simpleSubs = buildPresetSubscriptions(repo, 'simple', { authLogin: 'octo' });
  const coderSub = simpleSubs.find((s) => s.unit === 'Coder');
  assert.deepEqual(coderSub?.rules?.itemKinds, ['issue']);
  const workerPoolSub = parsed.subscriptions.find((s) => s.role === 'worker');
  assert.deepEqual(workerPoolSub?.rules?.itemKinds, ['issue']);

  // Planner: track:fast vs forced split threshold, 4 mandatory elements, adversarial layering
  assert.match(plannerMd, /track:fast/);
  assert.match(plannerMd, /<=\s*5/);
  assert.match(plannerMd, />\s*8/);
  assert.match(plannerMd, /跨\s*3\s*层/);
  assert.match(plannerMd, /Vertical Slicing/);
  assert.match(plannerMd, /Contract-First/);
  assert.match(plannerMd, /热区文件清单/);
  assert.match(plannerMd, /Non-Goals/);
  assert.match(plannerMd, /可独立验收闭环/);
  assert.match(plannerMd, /blocked_by/);
  assert.match(plannerMd, /Challenger/);
  assert.match(plannerMd, /Judge/);
  assert.match(plannerMd, /禁止挂 `stage:blocked`/);
  assert.match(plannerMd, /stage:work.*stage:sensor/);
  assert.match(plannerMd, /cycle.*破环/);

  // Control: aligned threshold + rework_limit_exceeded / maxRework human decision flow
  assert.match(controlMd, /track:fast/);
  assert.match(controlMd, /<=\s*5/);
  assert.match(controlMd, />\s*8/);
  assert.match(controlMd, /rework_limit_exceeded/);
  assert.match(controlMd, /maxRework/);
  assert.match(controlMd, /stage:blocked/);
  assert.match(controlMd, /blocked_by/);
  assert.match(controlMd, /禁止挂 `stage:blocked`/);
  assert.match(controlMd, /立即摘除 `stage:blocked`/);
  assert.match(controlMd, /立即在 GitHub 摘除 `stage:human-gate` 并流转至下一阶段/);
  assert.match(controlMd, /cycle.*破环/);
  assert.match(controlMd, /task release-slot .*--reset-rework/);
  // Control stage:spec 3-column spec, 6 Must-Ask items, and template upgrade sync reminder
  assert.match(controlMd, /规格定稿 3 栏/);
  assert.match(controlMd, /本质根因/);
  assert.match(controlMd, /Anti-Goals/);
  assert.match(controlMd, /热区文件与规模预算/);
  assert.match(controlMd, /Must-Ask/);
  assert.match(controlMd, /禁止脑补直接流转 `stage:work`/);
  assert.match(controlMd, /5 工具红线/);
  assert.match(controlMd, /3 依赖红线/);
  assert.match(controlMd, /模板升级同步提醒/);
  assert.match(controlMd, /factory\/playbooks\//);

  // Judge: adversarial layering, rc:* upstream routing, maxRework hint
  assert.match(judgeMd, /对抗分层/);
  assert.match(judgeMd, /stage:judge/);
  assert.match(judgeMd, /stage:plan/);
  assert.match(judgeMd, /将关联 Issue 推进到 `stage:merge-queue`/);
  assert.match(judgeMd, /rc:code.*rc:ui.*rc:ci-ops.*stage:work/s);
  assert.match(judgeMd, /rc:spec.*stage:spec/s);
  assert.match(judgeMd, /rc:split.*stage:plan/s);
  assert.match(judgeMd, /maxRework/);
  assert.match(judgeMd, /3.*轮/);
  // Judge anti-slacking & anti-bloat hard checklist
  assert.match(judgeMd, /反偷懒 & 反膨胀硬清单/);
  assert.match(judgeMd, /双入口 \/ 双路径 \/ 兼容转发壳/);
  assert.match(judgeMd, /正则猜文本/);
  assert.match(judgeMd, /静默吞错/);
  assert.match(judgeMd, /超阈值大文件净膨胀/);
  assert.match(judgeMd, /弱化\/跳过断言/);
});
