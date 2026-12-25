import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { countFileLines } from '../scripts/static-hygiene.mjs';
import { runCli } from '../src/cli/run-cli.mjs';
import { applySpecRevToBody, parseSpecRev } from '../src/cli/spec-sync.mjs';
import { PLAYBOOK_REL_PATHS } from '../src/cli/playbook-sync.mjs';
import { setChannelSecret } from '../src/shared/channels/index.mjs';
import { createDefaultConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import { buildFactoryScaffoldFiles } from '../src/shared/factory-init.mjs';
import { githubSecretKey } from '../src/shared/github-accounts.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function makeTempEnv(prefix = 'gtd-sync-test-') {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dataDir = path.join(rootDir, 'data');
  const workDir = path.join(rootDir, 'repo');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  const cfgPath = path.join(dataDir, 'config.json');
  const secretsPath = path.join(dataDir, 'secrets.json');
  const cfg = createDefaultConfig();
  cfg.repos = [
    {
      id: 'repo:acme/sync-demo',
      repo: 'acme/sync-demo',
      alias: 'sync-demo',
      localPath: workDir,
      enabled: true,
      githubAccountId: 'ghacct:spec-bot',
    },
  ];
  cfg.githubAccounts = [
    {
      id: 'ghacct:spec-bot',
      label: 'Spec Bot',
      source: 'token',
      host: 'github.com',
      login: 'spec-bot',
    },
  ];
  saveConfig(cfg, cfgPath);
  const botToken = ['ghp', 'A'.repeat(36)].join('_');
  setChannelSecret(githubSecretKey('ghacct:spec-bot'), { token: botToken }, secretsPath);
  return { rootDir, dataDir, workDir, cfgPath, secretsPath, botToken };
}

test('parseSpecRev and applySpecRevToBody handle initialization, increments, and preservation', () => {
  assert.deepEqual(parseSpecRev('No version header here'), {
    currentRevNum: 0,
    currentRev: null,
    nextRevNum: 1,
    nextRev: 'r1',
  });
  assert.deepEqual(parseSpecRev('Spec-Rev: r1\n\n## Details'), {
    currentRevNum: 1,
    currentRev: 'r1',
    nextRevNum: 2,
    nextRev: 'r2',
  });
  assert.deepEqual(parseSpecRev('**Spec-Rev**: r9\nBody'), {
    currentRevNum: 9,
    currentRev: 'r9',
    nextRevNum: 10,
    nextRev: 'r10',
  });

  assert.equal(applySpecRevToBody('## Body\nText', 'r1'), 'Spec-Rev: r1\n\n## Body\nText');
  assert.equal(applySpecRevToBody('Spec-Rev: r1\n\n## Body', 'r2'), 'Spec-Rev: r2\n\n## Body');
  assert.equal(applySpecRevToBody('Spec-Rev: rN\n\n## Body', 'r1'), 'Spec-Rev: r1\n\n## Body');
});

test('task sync-spec: bumps Spec-Rev (r1->r2 & none->r1), honors scoped gh_account, uploads --attach, and sends in-flight alerts only for stage:work/judge', async () => {
  const env = makeTempEnv('gtd-spec-sync-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dataDir;

  try {
    const bodyFile = path.join(env.rootDir, 'new-spec.md');
    fs.writeFileSync(bodyFile, 'Spec-Rev: r1\n\n## Updated Spec\n- AC-1: Works\n', 'utf8');
    const imgFile = path.join(env.rootDir, 'mockup.png');
    fs.writeFileSync(imgFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    let currentIssue = {
      number: 172,
      title: 'Sync Demo',
      body: 'Spec-Rev: r1\n\nOld body',
      labels: [{ name: 'stage:work' }, { name: 'P2' }],
      html_url: 'https://github.com/acme/sync-demo/issues/172',
    };
    const ghCalls = [];
    let editedBodyCaptured = '';

    const mockExec = async (bin, args, opts = {}) => {
      const token = opts?.env?.GH_TOKEN || '';
      ghCalls.push({ bin, args: [...args], token });
      const cmdLine = args.join(' ');
      if (args[0] === 'api' && args[1] === '/repos/acme/sync-demo/issues/172') {
        return { stdout: JSON.stringify(currentIssue), stderr: '' };
      }
      if (args[0] === 'issue' && args[1] === 'edit') {
        const bfIdx = args.indexOf('--body-file');
        assert.ok(bfIdx >= 0, 'gh issue edit must receive --body-file');
        editedBodyCaptured = fs.readFileSync(args[bfIdx + 1], 'utf8');
        return { stdout: 'https://github.com/acme/sync-demo/issues/172\n', stderr: '' };
      }
      if (args[0] === 'api' && cmdLine.includes('/issues/172/comments') && args.includes('POST')) {
        const bodyArg = args.find((a) => String(a).startsWith('body=')) || '';
        return {
          stdout: JSON.stringify({
            id: 9001,
            html_url: 'https://github.com/acme/sync-demo/issues/172#issuecomment-9001',
            body: bodyArg.slice(5),
          }),
          stderr: '',
        };
      }
      if (args[0] === 'api') {
        return { stdout: '[]', stderr: '' };
      }
      throw new Error(`Unexpected gh call: ${cmdLine}`);
    };

    // 1. --dry-run must NOT call gh issue edit or POST comment
    const dryRes = await runCli(
      [
        'task',
        'sync-spec',
        '--dry-run',
        '--repo',
        'acme/sync-demo',
        '--number',
        '172',
        '--body-file',
        bodyFile,
        '--attach',
        `${imgFile}#Updated Mockup`,
        '--reason',
        'Slack clarification',
      ],
      {
        cwd: env.workDir,
        configPath: env.cfgPath,
        secretsPath: env.secretsPath,
        execFn: mockExec,
      }
    );
    assert.equal(dryRes.data.ok, true);
    assert.equal(dryRes.data.dryRun, true);
    assert.equal(dryRes.data.previousSpecRev, 'r1');
    assert.equal(dryRes.data.nextSpecRev, 'r2');
    assert.equal(dryRes.data.inFlightAlert, true);
    assert.deepEqual(dryRes.data.inFlightStages, ['stage:work']);
    assert.equal(dryRes.data.attachments.length, 1);
    assert.equal(dryRes.data.attachments[0].name, 'mockup.png');
    assert.equal(dryRes.data.attachments[0].alt, 'Updated Mockup');
    assert.equal(dryRes.data.attachments[0].safe, true);
    assert.equal(
      ghCalls.some((c) => c.args[0] === 'issue' || c.args.includes('POST')),
      false,
      '--dry-run must perform zero write/upload calls'
    );

    // 2. Live execution on stage:work -> bumps r1->r2, passes --attach, posts alert comment, uses scoped token
    ghCalls.length = 0;
    const liveWorkRes = await runCli(
      [
        'task',
        'sync-spec',
        '--repo',
        'acme/sync-demo',
        '--number',
        '172',
        '--body-file',
        bodyFile,
        '--attach',
        `${imgFile}#Updated Mockup`,
        '--reason',
        'Aligned button order',
      ],
      {
        cwd: env.workDir,
        configPath: env.cfgPath,
        secretsPath: env.secretsPath,
        execFn: mockExec,
      }
    );
    assert.equal(liveWorkRes.data.ok, true);
    assert.equal(liveWorkRes.data.dryRun, false);
    assert.equal(liveWorkRes.data.previousSpecRev, 'r1');
    assert.equal(liveWorkRes.data.nextSpecRev, 'r2');
    assert.equal(liveWorkRes.data.inFlightAlert, true);
    assert.equal(liveWorkRes.data.accountId, 'ghacct:spec-bot');
    assert.match(editedBodyCaptured, /^Spec-Rev: r2\n/);

    const editCall = ghCalls.find((c) => c.args[0] === 'issue' && c.args[1] === 'edit');
    assert.ok(editCall, 'Expected gh issue edit call');
    assert.equal(editCall.token, env.botToken, 'Must use scoped gh_account token');
    assert.ok(editCall.args.includes('--attach'));
    assert.ok(editCall.args.includes(`${imgFile}#Updated Mockup`));

    const commentCall = ghCalls.find(
      (c) => c.args[0] === 'api' && c.args.includes('POST') && c.args.join(' ').includes('/comments')
    );
    assert.ok(commentCall, 'Expected in-flight alert comment for stage:work');
    assert.equal(commentCall.token, env.botToken);
    const postedBody = (commentCall.args.find((a) => a.startsWith('body=')) || '').slice(5);
    assert.match(postedBody, /Spec-Rev r1 -> r2/);
    assert.match(postedBody, /Aligned button order/);
    assert.match(postedBody, /请基于最新 Spec-Rev 重新核对/);
    assert.match(postedBody, /\d{4}-\d{2}-\d{2}T/);

    // 3. Live execution on stage:judge with no initial Spec-Rev -> initializes to r1 & posts alert comment
    ghCalls.length = 0;
    currentIssue = {
      number: 172,
      title: 'Sync Demo',
      body: 'Initial spec without version',
      labels: [{ name: 'stage:judge' }],
      html_url: 'https://github.com/acme/sync-demo/issues/172',
    };
    const noHeaderBodyFile = path.join(env.rootDir, 'no-header.md');
    fs.writeFileSync(noHeaderBodyFile, '## Clean Spec\n- AC-1: Checked\n', 'utf8');
    const liveJudgeRes = await runCli(
      [
        'task',
        'sync-spec',
        '--dry-run=false',
        '--repo',
        'acme/sync-demo',
        '--number',
        '172',
        '--body-file',
        noHeaderBodyFile,
        '--reason',
        'Clarified judge gate',
      ],
      {
        cwd: env.workDir,
        configPath: env.cfgPath,
        secretsPath: env.secretsPath,
        execFn: mockExec,
      }
    );
    assert.equal(liveJudgeRes.data.previousSpecRev, null);
    assert.equal(liveJudgeRes.data.nextSpecRev, 'r1');
    assert.equal(liveJudgeRes.data.inFlightAlert, true);
    assert.deepEqual(liveJudgeRes.data.inFlightStages, ['stage:judge']);
    assert.match(editedBodyCaptured, /^Spec-Rev: r1\n\n## Clean Spec/);
    assert.equal(
      ghCalls.some((c) => c.args.includes('POST') && c.args.join(' ').includes('/comments')),
      true
    );

    // 4. Non-in-flight stage (stage:spec) -> NO redundant alert comment
    ghCalls.length = 0;
    currentIssue = {
      number: 172,
      title: 'Sync Demo',
      body: 'Spec-Rev: r2\n\nDraft',
      labels: [{ name: 'stage:spec' }],
      html_url: 'https://github.com/acme/sync-demo/issues/172',
    };
    const specStageRes = await runCli(
      [
        'task',
        'sync-spec',
        '--repo',
        'acme/sync-demo',
        '--number',
        '172',
        '--body-file',
        bodyFile,
      ],
      {
        cwd: env.workDir,
        configPath: env.cfgPath,
        secretsPath: env.secretsPath,
        execFn: mockExec,
      }
    );
    assert.equal(specStageRes.data.previousSpecRev, 'r2');
    assert.equal(specStageRes.data.nextSpecRev, 'r3');
    assert.equal(specStageRes.data.inFlightAlert, false);
    assert.equal(specStageRes.data.alertComment, null);
    assert.equal(
      ghCalls.some((c) => c.args.includes('POST') && c.args.join(' ').includes('/comments')),
      false,
      'Non-in-flight issue must not receive redundant alert comment'
    );
  } finally {
    closeSharedDb();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    fs.rmSync(env.rootDir, { recursive: true, force: true });
  }
});

test('task sync-spec fails closed on sensitive attachments (.env, .ssh, .aws, private key, token) even in --dry-run', async () => {
  const env = makeTempEnv('gtd-spec-sec-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dataDir;

  try {
    const bodyFile = path.join(env.rootDir, 'spec.md');
    fs.writeFileSync(bodyFile, 'Spec-Rev: r1\n\nBody', 'utf8');

    const dotEnvPath = path.join(env.rootDir, '.env');
    fs.writeFileSync(dotEnvPath, 'SECRET=123\n', 'utf8');

    const sshDir = path.join(env.rootDir, '.ssh');
    fs.mkdirSync(sshDir, { recursive: true });
    const sshNotePath = path.join(sshDir, 'config.txt');
    fs.writeFileSync(sshNotePath, 'Host demo\n', 'utf8');

    const awsDir = path.join(env.rootDir, '.aws');
    fs.mkdirSync(awsDir, { recursive: true });
    const awsPath = path.join(awsDir, 'config');
    fs.writeFileSync(awsPath, '[default]\nregion=us-east-1\n', 'utf8');

    const pemPath = path.join(env.rootDir, 'key.txt');
    const pemHeader = ['-----BEGIN', 'RSA PRIVATE', 'KEY-----'].join(' ');
    fs.writeFileSync(pemPath, `${pemHeader}\nMIIE...\n`, 'utf8');

    const tokenLeakPath = path.join(env.rootDir, 'notes.txt');
    const leakedToken = ['ghp', 'Z'.repeat(38)].join('_');
    fs.writeFileSync(tokenLeakPath, `token=${leakedToken}\n`, 'utf8');

    let ghCalled = false;
    const failIfCalled = async () => {
      ghCalled = true;
      throw new Error('gh must not be called when attachment fails security check');
    };

    for (const badPath of [dotEnvPath, sshNotePath, awsPath, pemPath, tokenLeakPath]) {
      await assert.rejects(
        () =>
          runCli(
            [
              'task',
              'sync-spec',
              '--repo',
              'acme/sync-demo',
              '--number',
              '172',
              '--body-file',
              bodyFile,
              '--attach',
              badPath,
              '--dry-run',
            ],
            {
              cwd: env.workDir,
              configPath: env.cfgPath,
              secretsPath: env.secretsPath,
              execFn: failIfCalled,
            }
          ),
        /密钥|凭证|检测到/
      );
      assert.equal(ghCalled, false, `gh must not be invoked for ${badPath}`);
    }
  } finally {
    closeSharedDb();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    fs.rmSync(env.rootDir, { recursive: true, force: true });
  }
});

test('factory sync-playbooks: defaults to preview without modifying disk, detects custom diffs, backs up & applies idempotently with --apply', async () => {
  const env = makeTempEnv('gtd-pb-sync-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dataDir;

  try {
    const playbooksDir = path.join(env.workDir, 'factory', 'playbooks');
    fs.mkdirSync(playbooksDir, { recursive: true });

    // Seed outdated worker.md with a custom local section, and leave others missing or outdated
    const customWorkerContent = '# Old Worker\n\n## Custom Team Rule\n- Keep custom note\n';
    fs.writeFileSync(path.join(playbooksDir, 'worker.md'), customWorkerContent, 'utf8');

    const rendered = buildFactoryScaffoldFiles('acme/sync-demo');
    const renderedControl = rendered.find((f) => f.relPath === 'factory/playbooks/control.md')?.content || '';
    fs.writeFileSync(path.join(playbooksDir, 'control.md'), renderedControl, 'utf8');

    // 1. Default preview (no --apply) must NOT touch disk
    const previewRes = await runCli(
      ['factory', 'sync-playbooks', '--repo', 'acme/sync-demo', '--local-path', env.workDir],
      { cwd: env.workDir, configPath: env.cfgPath }
    );
    assert.equal(previewRes.data.ok, true);
    assert.equal(previewRes.data.dryRun, true);
    assert.equal(previewRes.data.applied, false);
    assert.equal(previewRes.data.totalFiles, 5);
    assert.equal(previewRes.data.inSyncCount, 1);
    assert.equal(previewRes.data.diffCount, 4);
    assert.equal(previewRes.data.customDiffCount, 1);
    assert.equal(previewRes.data.backupsCreated.length, 0);
    assert.ok(previewRes.data.warnings.some((w) => w.includes('worker.md') && w.includes('--apply')));

    const workerEntry = previewRes.data.files.find((f) => f.relPath === 'factory/playbooks/worker.md');
    assert.equal(workerEntry.status, 'modified_or_outdated');
    assert.equal(workerEntry.hasDiff, true);
    assert.equal(workerEntry.action, 'would_update');
    assert.equal(workerEntry.diff.hasCustomContent, true);
    assert.ok(workerEntry.diff.localOnlyHeadings.includes('## Custom Team Rule'));

    // Disk must remain untouched
    assert.equal(fs.readFileSync(path.join(playbooksDir, 'worker.md'), 'utf8'), customWorkerContent);
    assert.equal(fs.existsSync(path.join(playbooksDir, 'judge.md')), false);

    // 2. Boolean flag regression: leading --apply, --apply=false, and --apply --dry-run
    const disabledApplyRes = await runCli(
      ['factory', 'sync-playbooks', '--apply=false', '--repo', 'acme/sync-demo', '--local-path', env.workDir],
      { cwd: env.workDir, configPath: env.cfgPath }
    );
    assert.equal(disabledApplyRes.data.applied, false);
    assert.equal(disabledApplyRes.data.dryRun, true);
    assert.equal(fs.existsSync(path.join(playbooksDir, 'judge.md')), false);

    const dryOverrideRes = await runCli(
      ['factory', 'sync-playbooks', '--apply', '--dry-run', '--repo', 'acme/sync-demo', '--local-path', env.workDir],
      { cwd: env.workDir, configPath: env.cfgPath }
    );
    assert.equal(dryOverrideRes.data.applied, false);
    assert.equal(dryOverrideRes.data.dryRun, true);
    assert.equal(fs.existsSync(path.join(playbooksDir, 'judge.md')), false);

    // 3. Leading --apply applies changes and backs up customized worker.md first
    const applyRes = await runCli(
      ['factory', 'sync-playbooks', '--apply', '--repo', 'acme/sync-demo', '--local-path', env.workDir],
      { cwd: env.workDir, configPath: env.cfgPath }
    );
    assert.equal(applyRes.data.ok, true);
    assert.equal(applyRes.data.applied, true);
    assert.equal(applyRes.data.dryRun, false);
    assert.equal(applyRes.data.backupsCreated.length, 1);
    const backupFile = applyRes.data.backupsCreated[0];
    assert.equal(fs.existsSync(backupFile), true);
    assert.equal(fs.readFileSync(backupFile, 'utf8'), customWorkerContent);

    for (const relPath of PLAYBOOK_REL_PATHS) {
      const expected = rendered.find((f) => f.relPath === relPath)?.content || '';
      const actual = fs.readFileSync(path.join(env.workDir, relPath), 'utf8');
      assert.equal(actual, expected, `${relPath} should match rendered template after --apply`);
    }

    // 4. Second --apply is strictly idempotent (0 diffs, 0 backups, 5 unchanged)
    const secondApplyRes = await runCli(
      ['factory', 'sync-playbooks', '--repo', 'acme/sync-demo', '--local-path', env.workDir, '--apply'],
      { cwd: env.workDir, configPath: env.cfgPath }
    );
    assert.equal(secondApplyRes.data.diffCount, 0);
    assert.equal(secondApplyRes.data.inSyncCount, 5);
    assert.equal(secondApplyRes.data.backupsCreated.length, 0);
    assert.equal(secondApplyRes.data.files.every((f) => f.action === 'unchanged'), true);
  } finally {
    closeSharedDb();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    fs.rmSync(env.rootDir, { recursive: true, force: true });
  }
});

test('help output, boolean flag positions, and module line budgets hold', async () => {
  const rootHelp = await runCli([]);
  assert.match(rootHelp.text, /task sync-spec/);
  assert.match(rootHelp.text, /factory sync-playbooks/);

  const taskHelp = await runCli(['task', '--help']);
  assert.match(taskHelp.text, /task sync-spec --repo <owner\/repo> --number <n> --body-file <path> \[--attach <absPath>\.\.\.\] \[--reason <text>\].*\[--dry-run\]/);

  const factoryHelp = await runCli(['factory', '--help']);
  assert.match(factoryHelp.text, /factory sync-playbooks --repo <owner\/repo> \[--local-path <dir>\] \[--apply\] \[--dry-run\]/);

  // Leading --dry-run on task sync-spec must not swallow --repo
  const env = makeTempEnv('gtd-flag-pos-');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dataDir;
  try {
    const bodyFile = path.join(env.rootDir, 'spec.md');
    fs.writeFileSync(bodyFile, 'Spec-Rev: r1\n\nBody', 'utf8');
    const db = new DispatchDb(path.join(env.dataDir, 'dispatch.db'));
    db.upsertRepoItem(
      {
        scopeKey: 'github.com|ghacct:spec-bot|acme/sync-demo',
        repo: 'acme/sync-demo',
        number: 18,
        kind: 'issue',
        title: 'Cached issue',
        body: 'Spec-Rev: r2\n\nCached body',
        labels: ['stage:judge'],
        stage: 'stage:judge',
        state: 'open',
      },
      Date.now()
    );
    db.close();

    const leadingDryRes = await runCli(
      ['task', 'sync-spec', '--dry-run', '--repo', 'acme/sync-demo', '--number', '18', '--body-file', bodyFile],
      {
        cwd: env.workDir,
        configPath: env.cfgPath,
        secretsPath: env.secretsPath,
        execFn: async () => {
          const err = new Error('ENOENT');
          err.code = 'ENOENT';
          throw err;
        },
      }
    );
    assert.equal(leadingDryRes.data.dryRun, true);
    assert.equal(leadingDryRes.data.source, 'cache');
    assert.equal(leadingDryRes.data.previousSpecRev, 'r2');
    assert.equal(leadingDryRes.data.nextSpecRev, 'r3');
    assert.equal(leadingDryRes.data.inFlightAlert, true);
  } finally {
    closeSharedDb();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    fs.rmSync(env.rootDir, { recursive: true, force: true });
  }

  for (const relPath of ['src/cli/spec-sync.mjs', 'src/cli/playbook-sync.mjs', 'src/cli/help.mjs']) {
    const lines = countFileLines(fs.readFileSync(path.join(PROJECT_ROOT, relPath), 'utf8'));
    assert.ok(lines <= 400, `${relPath} (${lines} lines) must stay <= 400 lines`);
  }
});
