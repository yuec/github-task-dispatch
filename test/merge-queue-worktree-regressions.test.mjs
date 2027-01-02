import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runMergeQueueCliCommand } from '../src/cli/merge-queue.mjs';
import { runCli } from '../src/cli/run-cli.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';
import {
  FAKE_GH_TOKEN, REAL_GIT, REPO_SLUG, createSandbox, execFileAsync, gitSync, makeFakeGhHandler,
} from './helpers/merge-queue-worktree-sandbox.mjs';

installHostEnvIsolationHooks(test);

test('Regression (Judge #1): runCli unifies config/db resolution across dual-dir, configPath-only, same-dir, no-occupancy, and unknown occupancy', async (t) => {
  const buildExecFn = (ctx, scenario, envForGit) => async (bin, args = [], opts = {}) => {
    if (bin === 'gh' || String(bin).endsWith('/gh')) {
      let stdout = '';
      let stderr = '';
      const code = makeFakeGhHandler(args, scenario, {
        log: () => {}, saveState: () => {},
        writeStdout: (s) => { stdout += s; }, writeStderr: (s) => { stderr += s; },
      });
      if (code !== 0) throw Object.assign(new Error(stderr || `gh exited ${code}`), { code, status: code, stdout, stderr });
      return { stdout, stderr };
    }
    return execFileAsync(bin, args, { cwd: opts?.cwd || ctx.primaryRepo, env: opts?.env || envForGit, encoding: 'utf8' });
  };

  for (const mode of ['dual_env_and_config', 'dual_config_only_no_data_dir', 'same_dir_occupied', 'dual_no_occupancy_control']) {
    await t.test(mode, async (st) => {
      const ctx = createSandbox(st, { slackBound: false });
      const dirA = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-mq-dirA-')));
      st.after(() => fs.rmSync(dirA, { recursive: true, force: true }));
      const prevProcessDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
      process.env.GITHUB_TASK_DISPATCH_DATA_DIR = mode === 'same_dir_occupied' ? ctx.dataDir : dirA;
      st.after(() => {
        if (prevProcessDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
        else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevProcessDataDir;
      });

      const shouldOccupy = mode !== 'dual_no_occupancy_control';
      if (shouldOccupy) ctx.seedOccupancy(10);
      const mergedSha = ctx.squashOntoOrigin('slice-10.txt', `feat: ${mode} #10`);
      const scenario = ctx.makeScenario({ mergedSha });

      const envForRun = mode === 'dual_config_only_no_data_dir'
        ? (() => { const e = { ...ctx.baseEnv }; delete e.GITHUB_TASK_DISPATCH_DATA_DIR; return e; })()
        : ctx.baseEnv;
      const res = await runCli(
        ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--no-notify'],
        { cwd: ctx.primaryRepo, env: envForRun, execFn: buildExecFn(ctx, scenario, envForRun), configPath: ctx.configPath, secretsPath: ctx.secretsPath }
      );

      assert.equal(res.ok, true, JSON.stringify(res.data));
      assert.equal(res.exitCode, 0);
      assert.notEqual(res.data?.partial, true);
      if (mode !== 'same_dir_occupied') {
        assert.equal(fs.existsSync(path.join(dirA, 'dispatch.db')), false, `${mode} must never create dispatch.db in ambient dirA`);
      }
      assert.equal(fs.existsSync(ctx.wt99.path), true, 'Unrelated #99 worktree must stay untouched');
      assert.equal(ctx.branchExists(ctx.wt99.branch), true);

      if (shouldOccupy) {
        assert.equal(fs.existsSync(ctx.wt10.path), true, `${mode} must preserve occupied #10 worktree`);
        assert.equal(ctx.branchExists(ctx.wt10.branch), true, `${mode} must preserve occupied #10 branch`);
        assert.equal(ctx.countOccupancy(10), 1, `${mode} must preserve #10 occupancy row`);
        assert.ok(JSON.stringify(res.data?.worktreePrune || {}).includes('skip-occupancy-active'), JSON.stringify(res.data?.worktreePrune));
      } else {
        assert.equal(fs.existsSync(ctx.wt10.path), false, 'Control without occupancy must remove #10 worktree');
        assert.equal(ctx.branchExists(ctx.wt10.branch), true, 'Option 1 default keeps local branch');
        assert.equal(ctx.countOccupancy(10), 0);
        assert.equal(res.data?.worktreePrune?.summary?.removed, 1);
      }
    });
  }

  await t.test('skips prune safely when occupancy cannot be confirmed (missing DB or :memory: db)', async (st) => {
    const missingCtx = createSandbox(st, { slackBound: false, withWorktree99: false });
    fs.rmSync(missingCtx.dbPath, { force: true });
    const mergedSha1 = missingCtx.squashOntoOrigin('slice-10.txt', 'feat: missing db #10');
    const missingRes = await missingCtx.runCliBin(
      ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--no-notify'],
      missingCtx.makeScenario({ mergedSha: mergedSha1 })
    );
    assert.equal(missingRes.status, 0, `${missingRes.stdout}\n${missingRes.stderr}`);
    assert.equal(missingRes.data?.ok, true);
    assert.equal(fs.existsSync(missingCtx.wt10.path), true, 'Missing pre-existing DB must skip prune safely');
    assert.equal(missingCtx.branchExists(missingCtx.wt10.branch), true);
    assert.equal(missingRes.data?.worktreePrune?.skipped, true);
    assert.equal(missingRes.data?.worktreePrune?.reason, 'dispatch_db_not_found');

    const memCtx = createSandbox(st, { slackBound: false, withWorktree99: false });
    const mergedSha2 = memCtx.squashOntoOrigin('slice-10.txt', 'feat: mem db #10');
    const memScenario = memCtx.makeScenario({ mergedSha: mergedSha2 });
    const memDb = new DispatchDb(':memory:');
    try {
      const memRes = await runMergeQueueCliCommand({
        db: memDb, cfg: memCtx.cfg, configPath: memCtx.configPath,
        flags: { repo: REPO_SLUG, number: '10', notify: false },
        cwd: memCtx.primaryRepo, env: memCtx.baseEnv, execFn: buildExecFn(memCtx, memScenario, memCtx.baseEnv), secretsPath: memCtx.secretsPath,
      });
      assert.equal(memRes.ok, true, JSON.stringify(memRes.data));
      assert.equal(fs.existsSync(memCtx.wt10.path), true, 'In-memory injected DB must skip disk prune safely');
      assert.equal(memRes.data?.worktreePrune?.skipped, true);
      assert.equal(memRes.data?.worktreePrune?.reason, 'in_memory_db_unsupported');
    } finally { memDb.close(); }
  });
});

test('Regression (Judge #2): real bin --dry-run has zero DB writes across missing DB, DELETE DB, and WAL DB', async (t) => {
  await t.test('missing dispatch.db stays absent and reports reason in worktreePrunePlan', async (st) => {
    const ctx = createSandbox(st, { slackBound: false, withWorktree99: false });
    fs.rmSync(ctx.dbPath, { force: true });
    fs.rmSync(`${ctx.dbPath}-wal`, { force: true });
    fs.rmSync(`${ctx.dbPath}-shm`, { force: true });

    const res = await ctx.runCliBin(
      ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--dry-run', '--no-notify'],
      ctx.makeScenario({ mergedSha: 'c'.repeat(40) })
    );
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.equal(res.data?.ok, true);
    assert.equal(res.data?.dryRun, true);
    assert.equal(fs.existsSync(ctx.dbPath), false, 'Real bin --dry-run must not create dispatch.db');
    assert.equal(fs.existsSync(`${ctx.dbPath}-wal`), false);
    assert.equal(fs.existsSync(`${ctx.dbPath}-shm`), false);
    assert.equal(res.data?.worktreePrunePlan?.skipped, true);
    assert.equal(res.data?.worktreePrunePlan?.reason, 'dispatch_db_not_found');
    assert.match(String(res.data?.worktreePrunePlan?.detail || ''), /not found/i);
    assert.equal(fs.existsSync(ctx.wt10.path), true);
  });

  for (const journalMode of ['DELETE', 'WAL']) {
    await t.test(`existing ${journalMode} dispatch.db is byte-identical after real bin --dry-run`, async (st) => {
      const ctx = createSandbox(st, { slackBound: false, withWorktree99: false, journalMode });
      const beforeBytes = fs.readFileSync(ctx.dbPath);

      const res = await ctx.runCliBin(
        ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--dry-run', '--no-notify'],
        ctx.makeScenario({ mergedSha: 'c'.repeat(40) })
      );
      assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
      assert.equal(res.data?.ok, true);
      assert.equal(res.data?.dryRun, true);
      assert.equal(Buffer.compare(fs.readFileSync(ctx.dbPath), beforeBytes), 0, `${journalMode} DB bytes must remain identical`);
      if (journalMode === 'DELETE') {
        assert.equal(fs.existsSync(`${ctx.dbPath}-wal`), false, 'DELETE DB must not gain -wal');
        assert.equal(fs.existsSync(`${ctx.dbPath}-shm`), false, 'DELETE DB must not gain -shm');
      }
      assert.ok(res.data?.worktreePrunePlan && typeof res.data.worktreePrunePlan === 'object');
      assert.equal(res.data.worktreePrunePlan.dryRun, true);
    });
  }
});

test('Regression (Judge #3): mixed prune outcomes (removed + skip-dirty / removed + redacted failed) appear in Slack receipt while keeping #99', async (t) => {
  const addSensorWorktree10 = (ctx) => {
    const sensorDir = path.join(ctx.worktreesRoot, 'sensor-issue-10');
    const branch = 'sensor/issue-10';
    gitSync(ctx.primaryRepo, ['worktree', 'add', '-b', branch, sensorDir, ctx.baseSha], ctx.gitEnv);
    return { path: fs.realpathSync(sensorDir), branch };
  };

  await t.test('work/issue-10 removed + sensor/issue-10 skip-dirty', async (st) => {
    const ctx = createSandbox(st);
    const sensorWt = addSensorWorktree10(ctx);
    fs.writeFileSync(path.join(sensorWt.path, 'untracked.tmp'), 'keep me\n');
    const mergedSha = ctx.squashOntoOrigin('slice-10.txt', 'feat: mixed skip-dirty #10');
    const res = await ctx.runCliBin(['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10'], ctx.makeScenario({ mergedSha }));

    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.equal(res.data?.ok, true);
    assert.notEqual(res.data?.partial, true);
    assert.equal(fs.existsSync(ctx.wt10.path), false, 'Clean work/issue-10 must be removed');
    assert.equal(fs.existsSync(sensorWt.path), true, 'Dirty sensor/issue-10 must be preserved');
    assert.equal(fs.existsSync(ctx.wt99.path), true, 'Unrelated #99 must be preserved');
    assert.equal(res.data?.worktreePrune?.summary?.removed, 1);
    assert.equal(res.data?.worktreePrune?.skipped?.some((s) => s.branch === 'sensor/issue-10' && s.reason === 'skip-dirty'), true);

    const post = res.slackLogs.find((e) => e.method === 'chat.postMessage');
    assert.ok(post, 'Expected Slack receipt');
    assert.match(post.body.text, /已移除 1 个（保留本地分支）/);
    assert.match(post.body.text, /已跳过 1 个/);
    assert.match(post.body.text, /sensor\/issue-10: skip-dirty/);
  });

  await t.test('work/issue-10 removed + sensor/issue-10 simulated remove failure with redacted secret', async (st) => {
    const ctx = createSandbox(st);
    const sensorWt = addSensorWorktree10(ctx);
    const failGitBin = path.join(ctx.root, 'bin', 'git-fail-sensor');
    fs.writeFileSync(failGitBin, `#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
const args = process.argv.slice(2);
if (process.env.FAKE_GIT_LOG_FILE) fs.appendFileSync(process.env.FAKE_GIT_LOG_FILE, JSON.stringify({ args }) + '\\n');
if (args[0] === 'worktree' && args[1] === 'remove' && args.some((a) => a.includes('sensor-issue-10'))) {
  process.stderr.write('simulated remove failure token=${FAKE_GH_TOKEN}\\n');
  process.exit(1);
}
process.exit(spawnSync(${JSON.stringify(REAL_GIT)}, args, { stdio: 'inherit', env: process.env }).status ?? 1);
`, { mode: 0o755 });

    const mergedSha = ctx.squashOntoOrigin('slice-10.txt', 'feat: mixed failed #10');
    const res = await ctx.runCliBin(
      ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10'],
      ctx.makeScenario({ mergedSha }),
      { extraEnv: { GITHUB_TASK_DISPATCH_GIT_BIN: failGitBin } }
    );

    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.equal(res.data?.ok, true);
    assert.notEqual(res.data?.partial, true);
    assert.equal(fs.existsSync(ctx.wt10.path), false, 'Clean work/issue-10 must be removed');
    assert.equal(fs.existsSync(sensorWt.path), true, 'Failed sensor/issue-10 must remain on disk');
    assert.equal(fs.existsSync(ctx.wt99.path), true, 'Unrelated #99 must be preserved');
    assert.equal(res.data?.worktreePrune?.summary?.removed, 1);
    assert.equal(res.data?.worktreePrune?.summary?.failed, 1);
    assert.equal(res.stdout.includes(FAKE_GH_TOKEN), false, 'CLI output must redact secrets');

    const post = res.slackLogs.find((e) => e.method === 'chat.postMessage');
    assert.ok(post, 'Expected Slack receipt');
    assert.equal(post.body.text.includes(FAKE_GH_TOKEN), false, 'Slack receipt must redact secrets');
    assert.match(post.body.text, /已移除 1 个（保留本地分支）/);
    assert.match(post.body.text, /失败 1 个 \(non-fatal:/);
    assert.match(post.body.text, /sensor\/issue-10/);
  });
});
