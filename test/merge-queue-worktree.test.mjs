import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { BOOLEAN_FLAGS, CLI_COMMANDS, parseArgs } from '../src/cli/commands.mjs';
import { COMMAND_HELP } from '../src/cli/help.mjs';
import { buildMergeQueueGitEnv } from '../src/cli/merge-queue-worktree.mjs';
import { countFileLines, runStaticHygiene } from '../scripts/static-hygiene.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';
import { FAKE_GH_TOKEN, MIDDLE_DOT, REPO_SLUG, WORKTREE_ROOT, createSandbox } from './helpers/merge-queue-worktree-sandbox.mjs';

installHostEnvIsolationHooks(test);

test('CLI flags, conflict docs, extracted module, git env helper, and file-size budgets', () => {
  assert.equal(CLI_COMMANDS.length, 57);
  assert.equal(BOOLEAN_FLAGS.has('prune-worktree'), true, 'BOOLEAN_FLAGS must include prune-worktree');
  assert.equal(BOOLEAN_FLAGS.has('no-prune-worktree'), false, 'BOOLEAN_FLAGS must not include no-prune-worktree');
  assert.equal(BOOLEAN_FLAGS.has('delete-branches'), true, 'BOOLEAN_FLAGS must include delete-branches');

  const parsedNo = parseArgs(['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--no-prune-worktree']);
  assert.equal(parsedNo.flags['prune-worktree'], false);
  const parsedYes = parseArgs(['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--prune-worktree', '--delete-branches']);
  assert.equal(parsedYes.flags['prune-worktree'], true);
  assert.equal(parsedYes.flags['delete-branches'], true);

  assert.match(COMMAND_HELP['merge-queue'] || '', /prune-worktree/);
  assert.match(COMMAND_HELP['merge-queue'] || '', /delete-branches/);

  const skillText = fs.readFileSync(path.join(WORKTREE_ROOT, 'skills', 'dispatch-tasks', 'SKILL.md'), 'utf8');
  assert.match(skillText, /prune-worktree/);
  assert.match(skillText, /delete-branches/);

  const dryNoCreds = buildMergeQueueGitEnv({ creds: null, env: { FOO: 'bar', GIT_OPTIONAL_LOCKS: '1' }, dryRun: true });
  assert.equal(dryNoCreds.GIT_OPTIONAL_LOCKS, '0');
  assert.equal(dryNoCreds.FOO, 'bar');
  const applyNoCreds = buildMergeQueueGitEnv({ creds: null, env: { FOO: 'bar' }, dryRun: false });
  assert.equal(applyNoCreds.GIT_OPTIONAL_LOCKS, undefined);

  const dryCreds = buildMergeQueueGitEnv({
    creds: { token: 'tok-test', host: 'github.com' },
    ghBin: '/usr/bin/gh',
    env: { FOO: 'bar', GIT_OPTIONAL_LOCKS: '1' },
    dryRun: true,
  });
  assert.equal(dryCreds.GIT_OPTIONAL_LOCKS, '0');
  assert.equal(dryCreds.GH_TOKEN, 'tok-test');
  const applyCreds = buildMergeQueueGitEnv({
    creds: { token: 'tok-test', host: 'github.com' },
    ghBin: '/usr/bin/gh',
    env: { FOO: 'bar' },
    dryRun: false,
  });
  assert.equal(applyCreds.GIT_OPTIONAL_LOCKS, undefined);
  assert.equal(applyCreds.GH_TOKEN, 'tok-test');

  const helperPath = path.join(WORKTREE_ROOT, 'src', 'cli', 'merge-queue-worktree.mjs');
  assert.equal(fs.existsSync(helperPath), true, 'Expected extracted module src/cli/merge-queue-worktree.mjs');

  const budgets = [
    ['src/cli/merge-queue.mjs', 800], ['src/cli/merge-queue-worktree.mjs', 800],
    ['src/cli/worktree-prune.mjs', 800], ['src/cli/worktree-prune-core.mjs', 800],
    ['src/shared/auto-merge-queue.mjs', 800], ['src/sidecar/daemon.mjs', 1040],
  ];
  for (const [rel, maxLines] of budgets) {
    const content = fs.readFileSync(path.join(WORKTREE_ROOT, rel), 'utf8');
    assert.ok(countFileLines(content) <= maxLines, `${rel} exceeded ${maxLines} lines`);
    assert.equal(content.includes(MIDDLE_DOT), false, `${rel} must not contain U+00B7`);
  }
  const hygiene = runStaticHygiene({ rootDir: WORKTREE_ROOT, files: budgets.map(([r]) => r) });
  assert.equal(hygiene.ok, true, JSON.stringify(hygiene.violations || hygiene));
});

test('E2E Option 1 default ON: prunes issue #10 worktree, preserves branch and unrelated worktree #99, appends Slack receipt', async (t) => {
  const ctx = createSandbox(t);
  const mergedSha = ctx.squashOntoOrigin('slice-10.txt', 'feat: squash merged #10');
  const res = await ctx.runCliBin(['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10'], ctx.makeScenario({ mergedSha }));

  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.equal(res.data?.ok, true);
  assert.notEqual(res.data?.partial, true);
  assert.equal(fs.existsSync(ctx.wt10.path), false, 'Expected worktree #10 to be removed after merge+sync');
  assert.equal(ctx.branchExists(ctx.wt10.branch), true, 'Option 1 default must keep local branch work/issue-10');
  assert.equal(fs.existsSync(ctx.wt99.path), true, 'Unrelated worktree #99 must remain untouched');
  assert.equal(ctx.branchExists(ctx.wt99.branch), true);

  assert.ok(res.data?.worktreePrune && typeof res.data.worktreePrune === 'object', 'Expected data.worktreePrune object');
  assert.equal(res.data.worktreePrune.summary?.removed ?? res.data.worktreePrune.removed?.length, 1);
  assert.equal((res.data.worktreePrune.deletedBranches || []).length, 0);
  assert.equal(res.gitLogs.some((g) => g.args.includes('fetch')), false, 'merge-queue prune must not invoke git fetch');
  assert.equal(res.gitLogs.some((g) => g.args.includes('remove') && (g.args.includes('--force') || g.args.includes('-f'))), false);

  const post = res.slackLogs.find((e) => e.method === 'chat.postMessage');
  assert.ok(post, 'Expected Slack receipt');
  assert.match(post.body.text, /worktree/i);
});

test('E2E --delete-branches removes worktree #10 and CAS-deletes branch while keeping unrelated worktree #99', async (t) => {
  const ctx = createSandbox(t);
  const mergedSha = ctx.squashOntoOrigin('slice-10.txt', 'feat: squash merged #10');
  const res = await ctx.runCliBin(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--delete-branches'],
    ctx.makeScenario({ mergedSha })
  );
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.equal(res.data?.ok, true);
  assert.notEqual(res.data?.partial, true);
  assert.equal(fs.existsSync(ctx.wt10.path), false);
  assert.equal(ctx.branchExists(ctx.wt10.branch), false, 'Expected local branch work/issue-10 to be CAS-deleted');
  assert.equal(fs.existsSync(ctx.wt99.path), true, 'Unrelated worktree #99 must remain untouched');
  assert.equal(ctx.branchExists(ctx.wt99.branch), true);
  assert.ok(JSON.stringify(res.data?.worktreePrune || {}).includes('work/issue-10'));
});

test('E2E opt-out and conflict flags: --no-prune-worktree, --no-sync, and --no-prune-worktree --delete-branches', async (t) => {
  const ctxOptOut = createSandbox(t);
  const sha1 = ctxOptOut.squashOntoOrigin('slice-10.txt', 'feat: merged #10 opt-out');
  const resOptOut = await ctxOptOut.runCliBin(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--no-prune-worktree'],
    ctxOptOut.makeScenario({ mergedSha: sha1 })
  );
  assert.equal(resOptOut.status, 0, `${resOptOut.stdout}\n${resOptOut.stderr}`);
  assert.equal(fs.existsSync(ctxOptOut.wt10.path), true);
  assert.equal(ctxOptOut.branchExists(ctxOptOut.wt10.branch), true);
  assert.equal(resOptOut.data?.worktreePrune?.skipped, true);

  const ctxNoSync = createSandbox(t);
  const sha2 = ctxNoSync.squashOntoOrigin('slice-10.txt', 'feat: merged #10 no-sync');
  const resNoSync = await ctxNoSync.runCliBin(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--no-sync'],
    ctxNoSync.makeScenario({ mergedSha: sha2 })
  );
  assert.equal(resNoSync.status, 0, `${resNoSync.stdout}\n${resNoSync.stderr}`);
  assert.equal(fs.existsSync(ctxNoSync.wt10.path), true);
  assert.equal(resNoSync.data?.worktreePrune?.skipped, true);
  assert.equal(resNoSync.data?.worktreePrune?.reason, 'no_sync_flag');
  assert.equal(resNoSync.ghLogs.some((e) => e.stateParam === 'closed'), false);

  const ctxConflict = createSandbox(t);
  const sha3 = ctxConflict.squashOntoOrigin('slice-10.txt', 'feat: merged #10 conflict');
  const resConflict = await ctxConflict.runCliBin(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--no-prune-worktree', '--delete-branches'],
    ctxConflict.makeScenario({ mergedSha: sha3 })
  );
  assert.notEqual(resConflict.status, 0, 'Expected conflict failure for --no-prune-worktree --delete-branches');
  assert.equal(resConflict.ghLogs.some((e) => e.kind === 'pr_merge'), false, 'Must not merge PR on conflicting flags');
  assert.equal(fs.existsSync(ctxConflict.wt10.path), true);
});

test('E2E --dry-run has zero side effects, keeps .git/index byte-identical on mtime drift (creds & no-creds), rejects real dirty repo, and degrades planning errors', async (t) => {
  await t.test('default credentialed path keeps .git/index identical after mtime touch and degrades planning errors', async (st) => {
    const ctx = createSandbox(st);
    const indexPath = path.join(ctx.primaryRepo, '.git', 'index');
    fs.utimesSync(path.join(ctx.primaryRepo, 'package.json'), 1672500000, 1672500000);
    const indexBefore = fs.readFileSync(indexPath);

    const okDry = await ctx.runCliBin(
      ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--dry-run', '--no-notify'],
      ctx.makeScenario({ mergedSha: 'c'.repeat(40) })
    );
    assert.equal(okDry.status, 0, `${okDry.stdout}\n${okDry.stderr}`);
    assert.equal(okDry.data?.ok, true);
    assert.equal(okDry.data?.dryRun, true);
    assert.equal(Buffer.compare(fs.readFileSync(indexPath), indexBefore), 0, 'Real bin --dry-run (creds) must not refresh .git/index on mtime touch');
    assert.equal(
      okDry.gitLogs.filter((g) => g.args[0] === 'status').every((g) => g.optionalLocks === '0'),
      true,
      `Expected GIT_OPTIONAL_LOCKS=0 for all status calls: ${JSON.stringify(okDry.gitLogs)}`
    );
    assert.ok(okDry.data?.worktreePrunePlan && typeof okDry.data.worktreePrunePlan === 'object', 'Expected data.worktreePrunePlan');
    assert.equal(fs.existsSync(ctx.wt10.path), true);
    assert.equal(ctx.branchExists(ctx.wt10.branch), true);
    assert.equal(okDry.ghLogs.some((e) => e.kind === 'pr_merge'), false);
    assert.equal(okDry.gitLogs.some((g) => g.args.includes('remove') || g.args.includes('update-ref')), false);

    const errDry = await ctx.runCliBin(
      ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--dry-run'],
      ctx.makeScenario({ mergedSha: 'c'.repeat(40), failClosedPrsMessage: `boom ${FAKE_GH_TOKEN}` })
    );
    assert.equal(errDry.status, 0, `Planning failure must degrade in --dry-run: ${errDry.stdout}\n${errDry.stderr}`);
    assert.equal(errDry.data?.ok, true);
    assert.ok(errDry.data?.worktreePrunePlan && typeof errDry.data.worktreePrunePlan === 'object');
    assert.equal(JSON.stringify(errDry.data.worktreePrunePlan).includes(FAKE_GH_TOKEN), false, 'Secret must be redacted');
  });

  await t.test('credential-less path keeps .git/index identical after mtime touch and rejects real dirty working tree', async (st) => {
    const ctx = createSandbox(st, { withRepoAccount: false, withControlAccount: false, slackBound: false, withWorktree99: false });
    const indexPath = path.join(ctx.primaryRepo, '.git', 'index');
    fs.utimesSync(path.join(ctx.primaryRepo, 'package.json'), 1672500000, 1672500000);
    const indexBefore = fs.readFileSync(indexPath);

    const cleanDry = await ctx.runCliBin(
      ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--dry-run', '--no-notify'],
      ctx.makeScenario({ mergedSha: 'c'.repeat(40) })
    );
    assert.equal(cleanDry.status, 0, `${cleanDry.stdout}\n${cleanDry.stderr}`);
    assert.equal(cleanDry.data?.ok, true);
    assert.equal(Buffer.compare(fs.readFileSync(indexPath), indexBefore), 0, 'Real bin --dry-run (no-creds) must not refresh .git/index on mtime touch');
    assert.equal(
      cleanDry.gitLogs.filter((g) => g.args[0] === 'status').every((g) => g.optionalLocks === '0'),
      true,
      `Expected GIT_OPTIONAL_LOCKS=0 on no-creds path: ${JSON.stringify(cleanDry.gitLogs)}`
    );

    fs.writeFileSync(path.join(ctx.primaryRepo, 'README.md'), 'real dirty modification\n');
    const dirtyDry = await ctx.runCliBin(
      ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--dry-run', '--no-notify'],
      ctx.makeScenario({ mergedSha: 'c'.repeat(40) })
    );
    assert.notEqual(dirtyDry.status, 0, 'Real dirty change must still be rejected during --dry-run');
    assert.equal(dirtyDry.data?.code, 'DIRTY_WORKING_TREE');
  });
});

test('E2E non-fatal failure decoupling keeps ok=true, forbids partial=true, sends Slack receipt, and redacts secrets', async (t) => {
  const ctx = createSandbox(t);
  const mergedSha = ctx.squashOntoOrigin('slice-10.txt', 'feat: squash merged #10 fail-prune');
  const res = await ctx.runCliBin(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10'],
    ctx.makeScenario({ mergedSha, failClosedPrsMessage: `closed PR list failed with ${FAKE_GH_TOKEN}` })
  );
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.equal(res.data?.ok, true);
  assert.notEqual(res.data?.partial, true, 'Prune error must never set partial: true');
  assert.equal(['SYNC_INSTALL_FAILED', 'PR_MERGE_FAILED', 'CHANNEL_NOTIFY_FAILED'].includes(res.data?.code), false);
  assert.equal(fs.existsSync(ctx.wt10.path), true);
  assert.equal(ctx.branchExists(ctx.wt10.branch), true);
  assert.ok(res.data?.worktreePrune && typeof res.data.worktreePrune === 'object');
  assert.equal(res.stdout.includes(FAKE_GH_TOKEN), false, 'CLI output must redact secrets');
  assert.equal(res.data?.notify?.ok, true, 'Slack receipt must still be delivered');
  const post = res.slackLogs.find((e) => e.method === 'chat.postMessage');
  assert.ok(post, 'Expected Slack receipt');
  assert.equal(post.body.text.includes(FAKE_GH_TOKEN), false, 'Slack receipt must redact secrets');
  assert.match(post.body.text, /worktree/i);
});
