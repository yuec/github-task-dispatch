import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runMergeQueueCliCommand } from '../src/cli/merge-queue.mjs';
import { runCli } from '../src/cli/run-cli.mjs';
import { openReadOnlyDispatchDb } from '../src/cli/worktree-prune-core.mjs';
import { AUTO_MERGE_QUEUE_STATE_KV, evaluateAutoMergeQueueForRepo } from '../src/shared/auto-merge-queue.mjs';
import { saveConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';
import {
  NOW_BASE, REPO_SLUG, SLACK_CHANNEL_ID, createSandbox, execFileAsync, makeFakeGhHandler,
} from './helpers/merge-queue-worktree-sandbox.mjs';

installHostEnvIsolationHooks(test);

test('E2E safety guards preserve worktree without failing merge: occupancy, open issue, dirty dir, and cwd inside worktree', async (t) => {
  const cases = [
    { name: 'active worker_occupancy', expectedReason: 'skip-occupancy-active', setup: (ctx) => ctx.seedOccupancy(10), checkAfter: (ctx) => assert.equal(ctx.countOccupancy(10), 1, 'Must never force-delete worker_occupancy') },
    { name: 'issue stays open (no Closes #10)', expectedReason: 'skip-issue-open', scenarioOpts: { autoCloseOnMerge: false, prTitle: 'feat: slice (#10)', prBody: 'Spec-Rev: r1\n' } },
    { name: 'dirty worktree', expectedReason: 'skip-dirty', setup: (ctx) => fs.writeFileSync(path.join(ctx.wt10.path, 'dirty.tmp'), 'wip\n') },
    { name: 'cwd inside target worktree', expectedReason: 'skip-primary', runOpts: (ctx) => ({ cwd: ctx.wt10.path }) },
  ];
  for (const tc of cases) {
    await t.test(tc.name, async (st) => {
      const ctx = createSandbox(st);
      if (tc.setup) tc.setup(ctx);
      const mergedSha = ctx.squashOntoOrigin('slice-10.txt', `feat: squash #10 ${tc.name}`);
      const res = await ctx.runCliBin(
        ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10'],
        ctx.makeScenario({ mergedSha, ...(tc.scenarioOpts || {}) }),
        tc.runOpts ? tc.runOpts(ctx) : {}
      );
      assert.equal(res.status, 0, `${tc.name}: ${res.stdout}\n${res.stderr}`);
      assert.equal(res.data?.ok, true, tc.name);
      assert.notEqual(res.data?.partial, true, tc.name);
      assert.equal(fs.existsSync(ctx.wt10.path), true, `${tc.name} must preserve worktree`);
      assert.equal(ctx.branchExists(ctx.wt10.branch), true, `${tc.name} must preserve branch`);
      assert.ok(JSON.stringify(res.data?.worktreePrune || {}).includes(tc.expectedReason), `${tc.name} expected ${tc.expectedReason}, got ${JSON.stringify(res.data?.worktreePrune)}`);
      if (tc.checkAfter) tc.checkAfter(ctx);
    });
  }
});

test('Passthrough configPath, db.dbPath, in-memory cfg, controlSub fallback, WAL busy_timeout, and auto-merge-queue boundary', async (t) => {
  await t.test('openReadOnlyDispatchDb sets PRAGMA busy_timeout >= 5000 on WAL db', (st) => {
    const walCtx = createSandbox(st, { journalMode: 'WAL', withWorktree10: false, withWorktree99: false });
    const ro = openReadOnlyDispatchDb(walCtx.dbPath);
    try {
      const busyTimeout = ro.conn.prepare('PRAGMA busy_timeout').get();
      assert.ok(Number(busyTimeout?.timeout ?? busyTimeout?.busy_timeout ?? 0) >= 5000, `Expected busy_timeout >= 5000, got ${JSON.stringify(busyTimeout)}`);
    } finally { ro.close(); }
  });

  await t.test('runMergeQueueCliCommand forwards db.dbPath, in-memory cfg, configPath, and controlSub fallback', async (st) => {
    const ptCtx = createSandbox(st, { withRepoAccount: false, slackBound: false, withWorktree99: false });
    const separateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-mq-pt-')));
    st.after(() => fs.rmSync(separateDir, { recursive: true, force: true }));
    const customDbPath = path.join(separateDir, 'alt-dispatch.db');
    fs.copyFileSync(ptCtx.dbPath, customDbPath);
    ptCtx.seedOccupancy(10, customDbPath);
    const customConfigPath = path.join(separateDir, 'missing-config.json');
    const scenario = ptCtx.makeScenario({ mergedSha: ptCtx.squashOntoOrigin('slice-10.txt', 'feat: passthrough #10') });
    const execFn = async (bin, args = [], opts = {}) => {
      if (bin === 'gh' || String(bin).endsWith('/gh')) {
        let stdout = '';
        let stderr = '';
        const code = makeFakeGhHandler(args, scenario, { log: () => {}, saveState: () => {}, writeStdout: (s) => { stdout += s; }, writeStderr: (s) => { stderr += s; } });
        if (code !== 0) throw Object.assign(new Error(stderr || `gh exited ${code}`), { code, status: code, stdout, stderr });
        return { stdout, stderr };
      }
      return execFileAsync(bin, args, { cwd: opts?.cwd || ptCtx.primaryRepo, env: opts?.env || ptCtx.baseEnv, encoding: 'utf8' });
    };
    const altDb = new DispatchDb(customDbPath);
    try {
      const mqRes = await runMergeQueueCliCommand({
        db: altDb, cfg: ptCtx.cfg, configPath: customConfigPath,
        flags: { repo: REPO_SLUG, number: '10', notify: false },
        cwd: ptCtx.primaryRepo, env: ptCtx.baseEnv, execFn, secretsPath: ptCtx.secretsPath,
      });
      assert.equal(mqRes.ok, true, JSON.stringify(mqRes.data));
      assert.notEqual(mqRes.data?.partial, true);
      assert.equal(fs.existsSync(ptCtx.wt10.path), true, 'Must read occupancy from db.dbPath and keep worktree');
      assert.ok(JSON.stringify(mqRes.data?.worktreePrune || {}).includes('skip-occupancy-active'), `Expected skip-occupancy-active from alt db.dbPath, got ${JSON.stringify(mqRes.data?.worktreePrune)}`);
    } finally { altDb.close(); }
  });

  await t.test('runCli forwards configPath to merge-queue run', async (st) => {
    const cliCtx = createSandbox(st, { slackBound: false, withWorktree99: false });
    const altCfgDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-mq-cfg-')));
    st.after(() => fs.rmSync(altCfgDir, { recursive: true, force: true }));
    const altCfgPath = path.join(altCfgDir, 'config.json');
    saveConfig(cliCtx.cfg, altCfgPath);
    fs.copyFileSync(cliCtx.dbPath, path.join(altCfgDir, 'dispatch.db'));
    fs.rmSync(cliCtx.configPath, { force: true });
    const cliScenario = cliCtx.makeScenario({ mergedSha: cliCtx.squashOntoOrigin('slice-10.txt', 'feat: runCli configPath #10') });
    fs.writeFileSync(path.join(cliCtx.root, 'gh-state.json'), JSON.stringify(cliScenario, null, 2));
    const emptyDataDir = path.join(altCfgDir, 'empty-data');
    fs.mkdirSync(emptyDataDir, { recursive: true });
    const cliEnv = { ...cliCtx.baseEnv, GITHUB_TASK_DISPATCH_DATA_DIR: emptyDataDir };
    const cliExecFn = async (bin, args = [], opts = {}) => {
      if (bin === 'gh' || String(bin).endsWith('/gh')) {
        let stdout = '';
        let stderr = '';
        const code = makeFakeGhHandler(args, cliScenario, { log: () => {}, saveState: () => {}, writeStdout: (s) => { stdout += s; }, writeStderr: (s) => { stderr += s; } });
        if (code !== 0) throw Object.assign(new Error(stderr || `gh exited ${code}`), { code, status: code, stdout, stderr });
        return { stdout, stderr };
      }
      return execFileAsync(bin, args, { cwd: opts?.cwd || cliCtx.primaryRepo, env: opts?.env || cliEnv, encoding: 'utf8' });
    };
    const cliRes = await runCli(
      ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--no-notify'],
      { cwd: cliCtx.primaryRepo, env: cliEnv, execFn: cliExecFn, configPath: altCfgPath, secretsPath: cliCtx.secretsPath }
    );
    assert.equal(cliRes.ok, true, JSON.stringify(cliRes.data));
    assert.equal(fs.existsSync(cliCtx.wt10.path), false, 'runCli must forward configPath to merge-queue and prune worktree #10');
  });

  await t.test('auto-merge-queue (sync: false) never triggers build/install/prune or partial: true alert', async (st) => {
    const amqCtx = createSandbox(st, { slackBound: true, withWorktree99: false });
    const amqScenario = amqCtx.makeScenario({ mergedSha: amqCtx.squashOntoOrigin('slice-10.txt', 'feat: auto-merge #10') });
    const amqCalls = [];
    const amqExec = async (bin, args = []) => {
      const line = `${bin} ${args.join(' ')}`;
      amqCalls.push(line);
      if (/(^|\/)(npm|npx)$/.test(String(bin)) || line.includes('install-local.mjs') || /\bgit\b.*\bpull\b/.test(line)) {
        throw new Error(`Unexpected sync/install call during auto-merge: ${line}`);
      }
      let stdout = '';
      let stderr = '';
      const code = makeFakeGhHandler(args, amqScenario, { log: () => {}, saveState: () => {}, writeStdout: (s) => { stdout += s; }, writeStderr: (s) => { stderr += s; } });
      if (code !== 0) throw Object.assign(new Error(stderr || `gh exited ${code}`), { code, status: code, stdout, stderr });
      return { stdout, stderr };
    };
    const amqCfg = structuredClone(amqCtx.cfg);
    amqCfg.repos[0].approvalMode = 'full-auto';
    amqCfg.repos[0].autoMergeQueue = { enabled: true };
    const amqDb = new DispatchDb(amqCtx.dbPath);
    try {
      const tickRes = await evaluateAutoMergeQueueForRepo(amqDb, amqCfg, amqCfg.repos[0], {
        nowMs: NOW_BASE, env: amqCtx.baseEnv, execFn: amqExec, secretsPath: amqCtx.secretsPath,
        fetchFn: async () => new Response(JSON.stringify({ ok: true, channel: SLACK_CHANNEL_ID, ts: '1700000009.000900' }), { status: 200, headers: { 'content-type': 'application/json' } }),
        allRepoItems: [{ number: 10, kind: 'issue', state: 'open', labels: ['stage:merge-queue', 'P2'], title: 'Slice 10', body: 'Spec-Rev: r1\n', scope_key: amqCtx.scopeKey, repo: REPO_SLUG }],
      });
      assert.equal(tickRes.merged, 1, JSON.stringify(tickRes));
      const kv = amqDb.getKv(AUTO_MERGE_QUEUE_STATE_KV, {});
      assert.equal(Object.values(kv).some((e) => e?.partial === true), false, `Auto-merge must never record partial: true: ${JSON.stringify(kv)}`);
      assert.equal(fs.existsSync(amqCtx.wt10.path), true, 'Auto-merge (sync: false) must leave worktree untouched');
      assert.equal(amqCalls.some((c) => c.includes('state=closed')), false, 'Auto-merge must not scan closed PRs for prune');
    } finally { amqDb.close(); }
  });
});
