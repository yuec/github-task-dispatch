import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  evaluateHumanGateSuppression,
  hasApprovedHumanGateMarker,
  hasMergedLinkedPrState,
} from '../src/shared/channels/engine/human-gate-suppression.mjs';
import { pushControlEscalationsForRepo, setChannelSecret } from '../src/shared/channels/index.mjs';
import { runCli } from '../src/cli/run-cli.mjs';
import { createDefaultConfig, saveConfig, upsertChannelAccount } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import {
  buildFactoryScaffoldFiles,
  renderControlPlaybook,
  renderJudgePlaybook,
} from '../src/shared/factory-init.mjs';
import { evaluateAndDispatchRepo } from '../src/shared/orchestrator.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

function makeTempEnv(prefix = 'gtd-hg-suppress-') {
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

function setupControlRepo(env, repo = 'acme/app') {
  setChannelSecret(
    'acct-1',
    { botToken: 'xoxb-mock-hg-token', appId: 'A_HG', teamId: 'T_HG' },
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
  });
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-1',
    provider: 'slack',
    label: 'Acme Slack',
    workspaceId: 'T_HG',
    workspaceName: 'Acme',
    accountId: 'U_BOT',
    botId: 'B_BOT',
    appId: 'A_HG',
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
    },
    rules: {
      itemKinds: ['issue', 'pr'],
      anyLabels: ['stage:spec', 'stage:human-gate', 'stage:blocked', 'stage:done'],
    },
  };
  cfg.subscriptions.push(sub);
  return { cfg, sub };
}

function createSlackMockFetch() {
  const posted = [];
  let seq = 1;
  const fetchFn = async (url, init = {}) => {
    const u = String(url);
    const body = init?.body ? JSON.parse(init.body) : {};
    if (u.includes('chat.postMessage')) {
      const ts = `1700900${seq}.000100`;
      seq += 1;
      posted.push(body);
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
          permalink: `https://acme.slack.com/archives/C_CTRL/p${String(msgTs || '').replace('.', '')}`,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    throw new Error(`Unexpected fetch URL: ${u}`);
  };
  return { posted, fetchFn };
}

test('hasApprovedHumanGateMarker enforces strict non-code marker parsing and revocation semantics', () => {
  // Positive cases
  assert.equal(hasApprovedHumanGateMarker({ body: 'Ready\n<!-- gtd:approved -->' }, []), true);
  assert.equal(
    hasApprovedHumanGateMarker(
      { body: 'Normal spec' },
      [{ body: 'Approved by lead\n<!-- gtd:approved {"by":"reviewer"} -->' }]
    ),
    true
  );
  assert.equal(
    hasApprovedHumanGateMarker(
      { body: '<!-- gtd:approved {"status":"revoked"} -->' },
      [{ body: '<!-- gtd:approved {"by":"reviewer"} -->' }]
    ),
    true
  );

  // Negative & boundary cases
  assert.equal(
    hasApprovedHumanGateMarker(
      { body: '已批准 / approved / LGTM' },
      [{ body: 'Looks good, LGTM, approved by me!' }]
    ),
    false
  );
  assert.equal(
    hasApprovedHumanGateMarker(
      { body: 'Example: `<!-- gtd:approved -->` and ``<!-- gtd:approved {"by":"x"} -->``' },
      []
    ),
    false
  );
  assert.equal(
    hasApprovedHumanGateMarker(
      {
        body: '```md\n<!-- gtd:approved -->\n```\n~~~\n<!-- gtd:approved {"by":"x"} -->\n~~~',
      },
      []
    ),
    false
  );
  assert.equal(
    hasApprovedHumanGateMarker({ body: '<!-- gtd:approved {"status":"revoked"} -->' }, []),
    false
  );
  assert.equal(
    hasApprovedHumanGateMarker(
      { body: '<!-- gtd:approved {"by":"reviewer"} -->' },
      [{ body: 'Wait, need changes: <!-- gtd:approved {"status":"revoked"} -->' }]
    ),
    false
  );
  assert.equal(hasApprovedHumanGateMarker({ body: '<!-- gtd:approved_custom -->' }, []), false);
});

test('hasMergedLinkedPrState suppresses merged PRs and issues whose linked PRs are all merged within scopeKey', () => {
  const scopeKey = 'github.com|default|acme/app';
  const otherScopeKey = 'github.com|default|acme/other';

  assert.equal(hasMergedLinkedPrState({ kind: 'pr', number: 50, is_merged: true }), true);
  assert.equal(hasMergedLinkedPrState({ kind: 'pr', number: 50, is_merged: false }), false);

  const issue = { scope_key: scopeKey, repo: 'acme/app', kind: 'issue', number: 12 };

  // 1 merged linked PR -> suppressed
  assert.equal(
    hasMergedLinkedPrState(issue, {
      scopeKey,
      allRepoItems: [
        issue,
        {
          scope_key: scopeKey,
          repo: 'acme/app',
          kind: 'pr',
          number: 101,
          state: 'closed',
          is_merged: true,
          body: 'Closes #12',
          title: 'feat: fix',
        },
      ],
    }),
    true
  );

  // 1 merged linked PR + 1 closed-unmerged linked PR (0 open unmerged) -> still suppressed
  assert.equal(
    hasMergedLinkedPrState(issue, {
      scopeKey,
      allRepoItems: [
        issue,
        {
          scope_key: scopeKey,
          repo: 'acme/app',
          kind: 'pr',
          number: 101,
          state: 'closed',
          is_merged: true,
          body: 'Closes #12',
        },
        {
          scope_key: scopeKey,
          repo: 'acme/app',
          kind: 'pr',
          number: 102,
          state: 'closed',
          is_merged: false,
          body: 'Closes #12',
        },
      ],
    }),
    true
  );

  // 1 merged linked PR + 1 open unmerged linked PR -> NOT suppressed
  assert.equal(
    hasMergedLinkedPrState(issue, {
      scopeKey,
      allRepoItems: [
        issue,
        {
          scope_key: scopeKey,
          repo: 'acme/app',
          kind: 'pr',
          number: 101,
          state: 'closed',
          is_merged: true,
          body: 'Closes #12',
        },
        {
          scope_key: scopeKey,
          repo: 'acme/app',
          kind: 'pr',
          number: 103,
          state: 'open',
          is_merged: false,
          body: 'Fixes #12',
        },
      ],
    }),
    false
  );

  // Merged PR in another scopeKey must NOT suppress
  assert.equal(
    hasMergedLinkedPrState(issue, {
      scopeKey,
      allRepoItems: [
        issue,
        {
          scope_key: otherScopeKey,
          repo: 'acme/other',
          kind: 'pr',
          number: 201,
          state: 'closed',
          is_merged: true,
          body: 'Closes #12',
        },
      ],
    }),
    false
  );

  // Title fallback (#12) link detection
  const resTitle = evaluateHumanGateSuppression({
    item: issue,
    scopeKey,
    allRepoItems: [
      issue,
      {
        scope_key: scopeKey,
        repo: 'acme/app',
        kind: 'pr',
        number: 105,
        state: 'closed',
        is_merged: true,
        body: 'Refactored module',
        title: 'feat: polish (#12)',
      },
    ],
  });
  assert.deepEqual(resTitle, { suppressed: true, reason: 'linked_prs_merged' });
});

test('AC-1 & AC-2: pushControlEscalationsForRepo suppresses stage:human-gate for approved/merged tasks without blocking stage:done or stage:blocked', async () => {
  const env = makeTempEnv();
  try {
    const db = new DispatchDb(env.dbPath);
    const { cfg, sub } = setupControlRepo(env, 'acme/app');
    const scopeKey = 'github.com|default|acme/app';
    const { posted, fetchFn } = createSlackMockFetch();

    // 1. Open issue #10 in stage:human-gate with valid comment marker <!-- gtd:approved {"by":"reviewer"} -->
    db.upsertRepoItem({
      scopeKey,
      repo: 'acme/app',
      number: 10,
      kind: 'issue',
      title: 'Approved issue waiting merge',
      body: 'Spec-Rev: r1',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate', 'P1'],
      updated_at_iso: '2026-12-28T01:00:00Z',
    });
    db.upsertRepoEvents(scopeKey, 10, [
      {
        event_uid: 'c-10-1',
        event_type: 'comment',
        author_login: 'reviewer',
        body: 'Looks solid.\n<!-- gtd:approved {"by":"reviewer"} -->',
        created_at_ms: 1000,
      },
    ]);

    // 2. PR #20 with is_merged: true still carrying stage:human-gate
    db.upsertRepoItem({
      scopeKey,
      repo: 'acme/app',
      number: 20,
      kind: 'pr',
      title: 'Merged PR with stale label',
      body: 'Independent PR',
      state: 'open',
      is_merged: true,
      stage: 'stage:human-gate',
      labels: ['stage:human-gate', 'P2'],
      updated_at_iso: '2026-12-28T01:00:00Z',
    });

    // 3. Open issue #30 in stage:human-gate whose linked PR #31 is merged (0 open unmerged linked PRs)
    db.upsertRepoItem({
      scopeKey,
      repo: 'acme/app',
      number: 30,
      kind: 'issue',
      title: 'Issue whose PR already merged',
      body: 'Spec-Rev: r1',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate', 'P2'],
      updated_at_iso: '2026-12-28T01:00:00Z',
    });
    db.upsertRepoItem({
      scopeKey,
      repo: 'acme/app',
      number: 31,
      kind: 'pr',
      title: 'feat: implement (#30)',
      body: 'Closes #30',
      state: 'closed',
      is_merged: true,
      stage: '',
      labels: [],
      updated_at_iso: '2026-12-28T01:00:00Z',
    });

    const esc1 = await pushControlEscalationsForRepo(db, cfg, cfg.repos[0], {
      nowMs: 10_000,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(esc1.length, 0);
    assert.equal(posted.length, 0);

    // Epoch is advanced and active while remaining in stage:human-gate
    for (const num of [10, 20, 30]) {
      const ep = db.getLabelEpoch(sub.id, scopeKey, num, 'escalation:stage:human-gate');
      assert.equal(Boolean(ep.is_active), true, `#${num} human-gate epoch should be active`);
      assert.equal(ep.epoch, 1, `#${num} human-gate epoch should be 1`);
    }

    // Repeated poll stays quiet
    const escRepeat = await pushControlEscalationsForRepo(db, cfg, cfg.repos[0], {
      nowMs: 20_000,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(escRepeat.length, 0);
    assert.equal(posted.length, 0);

    // #10 moves to stage:done (closed), #30 moves to stage:blocked (open) -> both reset human-gate epoch & push normally
    db.upsertRepoItem({
      ...db.getRepoItem(scopeKey, 10),
      state: 'closed',
      stage: 'stage:done',
      labels: ['stage:done', 'P1'],
      updated_at_iso: '2026-12-28T01:05:00Z',
    });
    db.upsertRepoItem({
      ...db.getRepoItem(scopeKey, 30),
      state: 'open',
      stage: 'stage:blocked',
      labels: ['stage:blocked', 'P2'],
      updated_at_iso: '2026-12-28T01:05:00Z',
    });

    const escAfter = await pushControlEscalationsForRepo(db, cfg, cfg.repos[0], {
      nowMs: 30_000,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    const pushedNumbers = escAfter.map((r) => `${r.number}:${r.stage}:${r.status}`).sort();
    assert.deepEqual(pushedNumbers, ['10:stage:done:sent', '30:stage:blocked:sent']);
    assert.equal(
      Boolean(db.getLabelEpoch(sub.id, scopeKey, 10, 'escalation:stage:human-gate').is_active),
      false
    );
    assert.equal(
      Boolean(db.getLabelEpoch(sub.id, scopeKey, 30, 'escalation:stage:human-gate').is_active),
      false
    );
  } finally {
    env.cleanup();
  }
});

test('AC-3: pushControlEscalationsForRepo pushes stage:human-gate immediately for prose/code-quoted/revoked markers or mixed open+merged linked PRs', async () => {
  const env = makeTempEnv('gtd-hg-nonsuppress-');
  try {
    const db = new DispatchDb(env.dbPath);
    const { cfg } = setupControlRepo(env, 'acme/app');
    const scopeKey = 'github.com|default|acme/app';
    const { posted, fetchFn } = createSlackMockFetch();

    // 1. Prose words + backticked + fenced + revoked marker
    db.upsertRepoItem({
      scopeKey,
      repo: 'acme/app',
      number: 40,
      kind: 'issue',
      title: 'Needs real approval',
      body: '已批准 / approved / LGTM\nInline `<!-- gtd:approved -->`\n```\n<!-- gtd:approved -->\n```',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate', 'P1'],
      updated_at_iso: '2026-12-28T02:00:00Z',
    });
    db.upsertRepoEvents(scopeKey, 40, [
      {
        event_uid: 'c-40-1',
        event_type: 'comment',
        author_login: 'reviewer',
        body: '<!-- gtd:approved {"by":"reviewer"} -->',
        created_at_ms: 1000,
      },
      {
        event_uid: 'c-40-2',
        event_type: 'comment',
        author_login: 'reviewer',
        body: 'Actually hold on\n<!-- gtd:approved {"status":"revoked"} -->',
        created_at_ms: 2000,
      },
    ]);

    // 2. Issue #50 has 1 merged PR #51 AND 1 open unmerged PR #52
    db.upsertRepoItem({
      scopeKey,
      repo: 'acme/app',
      number: 50,
      kind: 'issue',
      title: 'Multi-PR issue still pending #52',
      body: 'Spec-Rev: r1',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate', 'P1'],
      updated_at_iso: '2026-12-28T02:00:00Z',
    });
    db.upsertRepoItem({
      scopeKey,
      repo: 'acme/app',
      number: 51,
      kind: 'pr',
      title: 'Part 1 (#50)',
      body: 'Closes #50',
      state: 'closed',
      is_merged: true,
      stage: '',
      labels: [],
      updated_at_iso: '2026-12-28T02:00:00Z',
    });
    db.upsertRepoItem({
      scopeKey,
      repo: 'acme/app',
      number: 52,
      kind: 'pr',
      title: 'Part 2 (#50)',
      body: 'Closes #50',
      state: 'open',
      is_merged: false,
      stage: '',
      labels: [],
      updated_at_iso: '2026-12-28T02:00:00Z',
    });

    const esc = await pushControlEscalationsForRepo(db, cfg, cfg.repos[0], {
      nowMs: 10_000,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.deepEqual(
      esc.map((r) => `${r.number}:${r.stage}:${r.status}`).sort(),
      ['40:stage:human-gate:sent', '50:stage:human-gate:sent']
    );
    assert.equal(posted.length, 2);
    assert.match(posted[0].text, /\[需要人工审批\]/);
    assert.match(posted[1].text, /\[需要人工审批\]/);
  } finally {
    env.cleanup();
  }
});

test('AC-4: Control and Judge playbook templates forbid re-attaching stage:human-gate on approved/merged tasks', () => {
  const files = buildFactoryScaffoldFiles('acme/hg-demo', {
    authLogin: 'octo',
    cliCommand: 'node /opt/gtd/bin/dispatch.mjs',
  });
  const controlMd = files.find((f) => f.relPath === 'factory/playbooks/control.md')?.content || '';
  const judgeMd = files.find((f) => f.relPath === 'factory/playbooks/judge.md')?.content || '';

  assert.equal(controlMd, renderControlPlaybook('acme/hg-demo', 'node /opt/gtd/bin/dispatch.mjs'));
  assert.equal(judgeMd, renderJudgePlaybook('acme/hg-demo'));

  assert.match(
    controlMd,
    /凡人工已明确批准.*严禁再挂 `stage:human-gate`.*`stage:judge` \/ `stage:merge-queue`/s
  );
  assert.match(controlMd, /`<!-- gtd:approved -->`.*反引号外误用/s);
  assert.match(
    judgeMd,
    /全部通过.*凡人工已明确批准或关联 PR 已合并的事项严禁再挂 `stage:human-gate`.*`<!-- gtd:approved \.\.\. -->`.*反引号外误用/s
  );

  // Order assertions inside Control & Judge
  const ctrlHumanGateIdx = controlMd.indexOf('- `stage:human-gate`');
  const ctrlMergeQueueIdx = controlMd.indexOf('- `stage:merge-queue`');
  assert.ok(ctrlHumanGateIdx > 0 && ctrlMergeQueueIdx > ctrlHumanGateIdx);

  const judgePassIdx = judgeMd.indexOf('- **全部通过**');
  const judgeDefectIdx = judgeMd.indexOf('- **存在缺陷');
  assert.ok(judgePassIdx > 0 && judgeDefectIdx > judgePassIdx);

  for (const md of [controlMd, judgeMd]) {
    assert.equal(md.includes('\u00b7'), false);
  }
});

test('Slice 1: Control triage hard threshold and Judge factory:judge verdict marker contract', async () => {
  const controlMd = renderControlPlaybook('acme/slice1-demo', 'node /opt/gtd/bin/dispatch.mjs');
  const otherControlMd = renderControlPlaybook('octo/other-demo', 'node /opt/gtd/bin/dispatch.mjs');
  const judgeMd = renderJudgePlaybook('acme/slice1-demo');
  const rootDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const rulesContent = fs.readFileSync(path.join(rootDir, 'rules', 'AGENTS.md'), 'utf8');
  const channelSkill = fs.readFileSync(path.join(rootDir, 'skills', 'dispatch-channel', 'SKILL.md'), 'utf8');
  const scaffoldSrc = fs.readFileSync(path.join(rootDir, 'src', 'shared', 'factory-scaffold.mjs'), 'utf8');

  // Positive assertions: Control triage hard threshold + factory/ isolation + scoped --repo in sync command
  assert.match(
    controlMd,
    /2-3`?\s*次读文件.*2`?\s*个模块.*多文件、竞态或权限.*stage:plan.*Planner/s
  );
  assert.match(
    controlMd,
    /严禁.*业务 PR 混入未跟踪 `factory\/`.*dispatch\.mjs factory sync-playbooks --apply --repo acme\/slice1-demo.*control\.md.*judge\.md/s
  );
  assert.match(
    otherControlMd,
    /dispatch\.mjs factory sync-playbooks --apply --repo octo\/other-demo/
  );
  assert.match(
    rulesContent,
    /2-3`?\s*file reads.*2 or more modules.*multi-file.*race conditions.*permissions.*stage:plan.*Planner/s
  );
  assert.match(rulesContent, /Never modify or commit untracked `factory\/`/);
  assert.match(channelSkill, /2-3`?\s*file reads.*2 or more modules.*stage:plan.*Planner/s);

  // Boundary assertions: reject strict > 2 modules so reading 1 file in each of 2 modules triggers escalation
  assert.doesNotMatch(
    rulesContent,
    />\s*2`?\s*modules/,
    'rules/AGENTS.md must escalate at 2 or more modules, not strictly > 2 modules'
  );
  assert.doesNotMatch(
    channelSkill,
    />\s*2`?\s*modules/,
    'skills/dispatch-channel/SKILL.md must escalate at 2 or more modules, not strictly > 2 modules'
  );
  const twoModuleReadCase = { fileReads: 2, modules: 2 };
  assert.equal(twoModuleReadCase.modules >= 2, true, '2 reads across 2 modules must satisfy 2 or more modules');
  assert.equal(twoModuleReadCase.modules > 2, false, 'strict > 2 would miss 2-module read-only troubleshooting');

  // Verify the rendered sync command executes in dry-run preview without touching disk
  const syncCmdMatch = controlMd.match(/`dispatch\.mjs (factory sync-playbooks [^`]+)`/);
  assert.ok(syncCmdMatch, 'Control playbook must render runnable factory sync-playbooks command');
  const syncArgs = syncCmdMatch[1].split(/\s+/).filter(Boolean);
  assert.deepEqual(syncArgs, ['factory', 'sync-playbooks', '--apply', '--repo', 'acme/slice1-demo']);

  const env = makeTempEnv('gtd-slice1-sync-');
  const workDir = path.join(env.dir, 'repo');
  const dataDir = path.join(env.dir, 'data');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const cfgPath = path.join(dataDir, 'config.json');
  const cfg = createDefaultConfig();
  cfg.repos = [
    {
      repo: 'acme/slice1-demo',
      localPath: workDir,
      enabled: true,
    },
  ];
  saveConfig(cfg, cfgPath);
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dataDir;
  try {
    const previewRes = await runCli([...syncArgs, '--dry-run'], { cwd: workDir, configPath: cfgPath });
    assert.equal(previewRes.data.ok, true);
    assert.equal(previewRes.data.repo, 'acme/slice1-demo');
    assert.equal(previewRes.data.dryRun, true);
    assert.equal(previewRes.data.applied, false);
    const relPaths = previewRes.data.files.map((f) => f.relPath);
    assert.equal(relPaths.includes('factory/playbooks/control.md'), true);
    assert.equal(relPaths.includes('factory/playbooks/judge.md'), true);
    assert.equal(fs.existsSync(path.join(workDir, 'factory', 'playbooks', 'control.md')), false);
    assert.equal(fs.existsSync(path.join(workDir, 'factory', 'playbooks', 'judge.md')), false);
  } finally {
    closeSharedDb();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    env.cleanup();
  }

  // Positive assertions: Judge factory:judge verdict marker contract & backtick rule
  assert.match(
    judgeMd,
    /<!-- factory:judge \{"verdict":"pass","issue":<N>,"commit":"<40-char-sha>","specRev":"rN","unit":"Judge"\} -->/
  );
  assert.match(
    judgeMd,
    /<!-- factory:judge \{"verdict":"rework","issue":<N>,"commit":"<40-char-sha>","specRev":"rN","unit":"Judge"\} -->/
  );
  assert.match(
    judgeMd,
    /<!-- factory:judge \{"verdict":"pass"\|"rework","issue":<N>,"commit":"<40-char-sha>","specRev":"rN","unit":"Judge"\} -->/
  );
  assert.match(
    judgeMd,
    /写入真实 PR Review 正文.*反引号或代码块内.*merge-queue.*仅认此结构化标记.*无猜测兼容旁路/s
  );

  // Slice 3 released `merge-queue run` in Control playbook and rules/AGENTS.md; Judge & channel skill remain focused, and zero U+00B7
  for (const text of [controlMd, rulesContent]) {
    assert.equal(text.includes('merge-queue run'), true, 'Slice 3 must document merge-queue run in Control playbook and rules');
  }
  for (const text of [judgeMd, channelSkill]) {
    assert.equal(text.includes('merge-queue run'), false, 'Judge playbook and channel skill should not reference merge-queue run');
  }
  for (const text of [controlMd, judgeMd, rulesContent, channelSkill]) {
    assert.equal(text.includes('\u00b7'), false, 'Must not contain U+00B7');
  }

  // Order & line-budget boundary assertions
  const thresholdIdx = controlMd.indexOf('## 准入与拆单阈值');
  const rollingIdx = controlMd.indexOf('Rolling-Wave 按波次放行');
  const triageIdx = controlMd.indexOf('分诊升级硬阈值与 `factory/` 隔离');
  const depIdx = controlMd.indexOf('## 依赖与阻塞单一语义');
  assert.ok(
    thresholdIdx >= 0 && rollingIdx > thresholdIdx && triageIdx > rollingIdx && depIdx > triageIdx,
    'Control triage threshold must be appended inside threshold section after Rolling-Wave'
  );

  const judgePassIdx = judgeMd.indexOf('- **全部通过**');
  const judgeDefectIdx = judgeMd.indexOf('- **存在缺陷');
  const judgeContractIdx = judgeMd.indexOf('- **结构化裁决标记契约（`factory:judge`）**');
  const judgeReworkLimitIdx = judgeMd.indexOf('4. **`maxRework` 熔断提示**');
  assert.ok(
    judgePassIdx > 0 &&
      judgeDefectIdx > judgePassIdx &&
      judgeContractIdx > judgeDefectIdx &&
      judgeReworkLimitIdx > judgeContractIdx,
    'Judge factory:judge contract must stay inside step 3 after pass/defect clauses and before maxRework'
  );

  const scaffoldLines = scaffoldSrc.replace(/\r?\n$/, '').split(/\r?\n/).length;
  assert.ok(scaffoldLines <= 800, `factory-scaffold.mjs (${scaffoldLines} lines) must stay <= 800 lines`);
});

const mockExecFn = async () => ({
  stdout: JSON.stringify({ conversationId: 'conv-ctrl' }),
  stderr: '',
});

test('AC-1/2/3 boundary: evaluateAndDispatchRepo reads >200 events and >300 repo items without truncation', async () => {
  const scopeKey = 'github.com|default|acme/app';

  // Case 1a & 1b: Body approved; 200th vs 201st comment revokes -> both must push 1 card
  for (const totalComments of [200, 201]) {
    const env = makeTempEnv(`gtd-hg-ev-revoke-${totalComments}-`);
    try {
      const db = new DispatchDb(env.dbPath);
      const { cfg } = setupControlRepo(env, 'acme/app');
      const { posted, fetchFn } = createSlackMockFetch();
      db.upsertRepoItem({
        scopeKey,
        repo: 'acme/app',
        number: 1,
        kind: 'issue',
        title: `Revoked at #${totalComments}`,
        body: '<!-- gtd:approved {"by":"lead"} -->',
        state: 'open',
        stage: 'stage:human-gate',
        priority: 'P0',
        priority_rank: 0,
        labels: ['stage:human-gate', 'P0'],
        updated_at_iso: '2026-12-28T04:00:00Z',
        updated_at_ms: 4_000_000,
      });
      const events = [];
      for (let i = 1; i <= totalComments; i += 1) {
        events.push({
          event_uid: `c-${i}`,
          event_type: 'comment',
          author_login: 'reviewer',
          body: i === totalComments ? '<!-- gtd:approved {"status":"revoked"} -->' : `Chatter ${i}`,
          created_at_ms: 1000 + i,
        });
      }
      db.upsertRepoEvents(scopeKey, 1, events);

      const res = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
        nowMs: 50_000,
        execFn: mockExecFn,
        fetchFn,
        secretsPath: env.secretsPath,
      });
      const humanGatePushes = res.escalations.filter(
        (e) => e.number === 1 && e.stage === 'stage:human-gate' && e.status === 'sent'
      );
      assert.equal(humanGatePushes.length, 1, `Expected 1 push when comment #${totalComments} revokes`);
      assert.equal(posted.length, 1);
      assert.match(posted[0].text, /\[需要人工审批\]/);
    } finally {
      env.cleanup();
    }
  }

  // Case 2a & 2b: 200th vs 201st comment first approves -> both must push 0 cards
  for (const totalComments of [200, 201]) {
    const env = makeTempEnv(`gtd-hg-ev-approve-${totalComments}-`);
    try {
      const db = new DispatchDb(env.dbPath);
      const { cfg } = setupControlRepo(env, 'acme/app');
      const { posted, fetchFn } = createSlackMockFetch();
      db.upsertRepoItem({
        scopeKey,
        repo: 'acme/app',
        number: 1,
        kind: 'issue',
        title: `Approved at #${totalComments}`,
        body: 'Spec-Rev: r1',
        state: 'open',
        stage: 'stage:human-gate',
        priority: 'P0',
        priority_rank: 0,
        labels: ['stage:human-gate', 'P0'],
        updated_at_iso: '2026-12-28T04:00:00Z',
        updated_at_ms: 4_000_000,
      });
      const events = [];
      for (let i = 1; i <= totalComments; i += 1) {
        events.push({
          event_uid: `c-${i}`,
          event_type: 'comment',
          author_login: 'reviewer',
          body: i === totalComments ? '<!-- gtd:approved {"by":"lead"} -->' : `Chatter ${i}`,
          created_at_ms: 1000 + i,
        });
      }
      db.upsertRepoEvents(scopeKey, 1, events);

      const res = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
        nowMs: 50_000,
        execFn: mockExecFn,
        fetchFn,
        secretsPath: env.secretsPath,
      });
      assert.equal(res.escalations.length, 0, `Expected 0 pushes when comment #${totalComments} approves`);
      assert.equal(posted.length, 0);
    } finally {
      env.cleanup();
    }
  }

  // Case 3a & 3b: Merged PR + open linked PR at position 300 vs 301 -> both must push 1 card
  for (const totalItems of [300, 301]) {
    const env = makeTempEnv(`gtd-hg-pr-open-${totalItems}-`);
    try {
      const db = new DispatchDb(env.dbPath);
      const { cfg } = setupControlRepo(env, 'acme/app');
      const { posted, fetchFn } = createSlackMockFetch();
      // Issue #1 is always ranked 1st (P0, newest)
      db.upsertRepoItem({
        scopeKey,
        repo: 'acme/app',
        number: 1,
        kind: 'issue',
        title: 'Target issue with merged + open PR',
        body: 'Spec-Rev: r1',
        state: 'open',
        stage: 'stage:human-gate',
        priority: 'P0',
        priority_rank: 0,
        labels: ['stage:human-gate', 'P0'],
        updated_at_iso: '2026-12-28T05:00:00Z',
        updated_at_ms: 5_000_000,
      });
      // Merged linked PR at rank 2
      db.upsertRepoItem({
        scopeKey,
        repo: 'acme/app',
        number: 2,
        kind: 'pr',
        title: 'Part 1 (#1)',
        body: 'Closes #1',
        state: 'closed',
        is_merged: true,
        priority: 'P1',
        priority_rank: 1,
        labels: ['P1'],
        updated_at_iso: '2026-12-28T04:59:00Z',
        updated_at_ms: 4_999_000,
      });
      // Filler closed items from 3 .. totalItems - 1
      for (let i = 3; i < totalItems; i += 1) {
        db.upsertRepoItem({
          scopeKey,
          repo: 'acme/app',
          number: i,
          kind: 'pr',
          title: `Unrelated PR #${i}`,
          body: 'Unrelated',
          state: 'closed',
          is_merged: false,
          priority: 'P2',
          priority_rank: 2,
          labels: ['P2'],
          updated_at_iso: '2026-12-28T03:00:00Z',
          updated_at_ms: 3_000_000 - i,
        });
      }
      // Open linked PR at exact rank = totalItems
      db.upsertRepoItem({
        scopeKey,
        repo: 'acme/app',
        number: totalItems,
        kind: 'pr',
        title: 'Part 2 (#1)',
        body: 'Closes #1',
        state: 'open',
        is_merged: false,
        priority: 'P3',
        priority_rank: 3,
        labels: ['P3'],
        updated_at_iso: '2026-12-28T01:00:00Z',
        updated_at_ms: 1_000_000,
      });

      const res = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
        nowMs: 50_000,
        execFn: mockExecFn,
        fetchFn,
        secretsPath: env.secretsPath,
      });
      const humanGatePushes = res.escalations.filter(
        (e) => e.number === 1 && e.stage === 'stage:human-gate' && e.status === 'sent'
      );
      assert.equal(
        humanGatePushes.length,
        1,
        `Expected 1 push when open linked PR is at position ${totalItems}`
      );
      assert.equal(posted.length, 1);
    } finally {
      env.cleanup();
    }
  }

  // Case 4a & 4b: Sole merged linked PR at position 300 vs 301 -> both must push 0 cards
  for (const totalItems of [300, 301]) {
    const env = makeTempEnv(`gtd-hg-pr-merged-${totalItems}-`);
    try {
      const db = new DispatchDb(env.dbPath);
      const { cfg } = setupControlRepo(env, 'acme/app');
      const { posted, fetchFn } = createSlackMockFetch();
      db.upsertRepoItem({
        scopeKey,
        repo: 'acme/app',
        number: 1,
        kind: 'issue',
        title: 'Target issue with sole merged PR at tail',
        body: 'Spec-Rev: r1',
        state: 'open',
        stage: 'stage:human-gate',
        priority: 'P0',
        priority_rank: 0,
        labels: ['stage:human-gate', 'P0'],
        updated_at_iso: '2026-12-28T05:00:00Z',
        updated_at_ms: 5_000_000,
      });
      for (let i = 2; i < totalItems; i += 1) {
        db.upsertRepoItem({
          scopeKey,
          repo: 'acme/app',
          number: i,
          kind: 'pr',
          title: `Unrelated PR #${i}`,
          body: 'Unrelated',
          state: 'closed',
          is_merged: false,
          priority: 'P2',
          priority_rank: 2,
          labels: ['P2'],
          updated_at_iso: '2026-12-28T03:00:00Z',
          updated_at_ms: 3_000_000 - i,
        });
      }
      db.upsertRepoItem({
        scopeKey,
        repo: 'acme/app',
        number: totalItems,
        kind: 'pr',
        title: 'Sole merged PR (#1)',
        body: 'Closes #1',
        state: 'closed',
        is_merged: true,
        priority: 'P3',
        priority_rank: 3,
        labels: ['P3'],
        updated_at_iso: '2026-12-28T01:00:00Z',
        updated_at_ms: 1_000_000,
      });

      const res = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
        nowMs: 50_000,
        execFn: mockExecFn,
        fetchFn,
        secretsPath: env.secretsPath,
      });
      assert.equal(
        res.escalations.length,
        0,
        `Expected 0 pushes when sole merged PR is at position ${totalItems}`
      );
      assert.equal(posted.length, 0);
    } finally {
      env.cleanup();
    }
  }
});

test('AC-3 dynamic re-evaluation: unsuppressing via revocation or new open PR pushes once, steady polls stay quiet, and done/blocked keep working', async () => {
  const env = makeTempEnv('gtd-hg-unsuppress-');
  try {
    const db = new DispatchDb(env.dbPath);
    const { cfg } = setupControlRepo(env, 'acme/app');
    const scopeKey = 'github.com|default|acme/app';
    const { posted, fetchFn } = createSlackMockFetch();

    // Issue #60: initially suppressed by body approval
    db.upsertRepoItem({
      scopeKey,
      repo: 'acme/app',
      number: 60,
      kind: 'issue',
      title: 'Body-approved issue later revoked',
      body: '<!-- gtd:approved {"by":"lead"} -->',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate', 'P1'],
      updated_at_iso: '2026-12-28T01:00:00Z',
      updated_at_ms: 1_000_000,
    });

    // Issue #70: initially suppressed by sole merged linked PR #71
    db.upsertRepoItem({
      scopeKey,
      repo: 'acme/app',
      number: 70,
      kind: 'issue',
      title: 'Merged-PR issue later gets new open PR',
      body: 'Spec-Rev: r1',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate', 'P1'],
      updated_at_iso: '2026-12-28T01:00:00Z',
      updated_at_ms: 1_000_000,
    });
    db.upsertRepoItem({
      scopeKey,
      repo: 'acme/app',
      number: 71,
      kind: 'pr',
      title: 'Merged PR (#70)',
      body: 'Closes #70',
      state: 'closed',
      is_merged: true,
      labels: [],
      updated_at_iso: '2026-12-28T01:00:00Z',
      updated_at_ms: 1_000_000,
    });

    // Round 1: both suppressed -> 0 pushes
    const r1 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: 10_000,
      execFn: mockExecFn,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(r1.escalations.length, 0);
    assert.equal(posted.length, 0);

    // Append revocation comment to #60 (keeping stage:human-gate) and open PR #72 for #70 (without changing #70 updated_at)
    db.upsertRepoEvents(scopeKey, 60, [
      {
        event_uid: 'c-60-revoke',
        event_type: 'comment',
        author_login: 'lead',
        body: 'Needs another look\n<!-- gtd:approved {"status":"revoked"} -->',
        created_at_ms: 20_000,
      },
    ]);
    db.upsertRepoItem({
      ...db.getRepoItem(scopeKey, 60),
      updated_at_iso: '2026-12-28T01:02:00Z',
      updated_at_ms: 1_020_000,
    });
    db.upsertRepoItem({
      scopeKey,
      repo: 'acme/app',
      number: 72,
      kind: 'pr',
      title: 'Follow-up open PR (#70)',
      body: 'Fixes #70',
      state: 'open',
      is_merged: false,
      labels: [],
      updated_at_iso: '2026-12-28T01:02:00Z',
      updated_at_ms: 1_020_000,
    });

    // Round 2: both unsuppressed -> 1 card each
    const r2 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: 30_000,
      execFn: mockExecFn,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.deepEqual(
      r2.escalations.map((e) => `${e.number}:${e.stage}:${e.status}`).sort(),
      ['60:stage:human-gate:sent', '70:stage:human-gate:sent']
    );
    assert.equal(posted.length, 2);

    // Round 3: steady poll (still stage:human-gate, even with new chatter) -> 0 additional cards
    db.upsertRepoItem({
      ...db.getRepoItem(scopeKey, 60),
      updated_at_iso: '2026-12-28T01:03:00Z',
      updated_at_ms: 1_030_000,
    });
    const r3 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: 40_000,
      execFn: mockExecFn,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(r3.escalations.length, 0);
    assert.equal(posted.length, 2);

    // Round 4: #60 -> stage:done (closed), #70 -> stage:blocked (open) -> both notify normally
    db.upsertRepoItem({
      ...db.getRepoItem(scopeKey, 60),
      state: 'closed',
      stage: 'stage:done',
      labels: ['stage:done', 'P1'],
      updated_at_iso: '2026-12-28T01:05:00Z',
      updated_at_ms: 1_050_000,
    });
    db.upsertRepoItem({
      ...db.getRepoItem(scopeKey, 70),
      state: 'open',
      stage: 'stage:blocked',
      labels: ['stage:blocked', 'P1'],
      updated_at_iso: '2026-12-28T01:05:00Z',
      updated_at_ms: 1_050_000,
    });
    const r4 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: 50_000,
      execFn: mockExecFn,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.deepEqual(
      r4.escalations.map((e) => `${e.number}:${e.stage}:${e.status}`).sort(),
      ['60:stage:done:sent', '70:stage:blocked:sent']
    );
  } finally {
    env.cleanup();
  }
});

test('AC-3 code boundaries & event validity: indented code, blockquoted tilde fences, unclosed fences, and DISMISSED reviews do not suppress', async () => {
  // Unit assertions for strict code-region stripping and event filtering
  assert.equal(
    hasApprovedHumanGateMarker({ body: 'Example:\n\n    <!-- gtd:approved -->' }, []),
    false
  );
  assert.equal(
    hasApprovedHumanGateMarker({ body: '    <!-- gtd:approved {"by":"lead"} -->' }, []),
    false
  );
  assert.equal(
    hasApprovedHumanGateMarker({ body: '\t<!-- gtd:approved -->' }, []),
    false
  );
  assert.equal(
    hasApprovedHumanGateMarker(
      { body: '> ~~~\n> <!-- gtd:approved {"by":"lead"} -->\n> ~~~' },
      []
    ),
    false
  );
  assert.equal(
    hasApprovedHumanGateMarker({ body: '```md\n<!-- gtd:approved -->' }, []),
    false
  );
  assert.equal(
    hasApprovedHumanGateMarker({ body: '> ~~~\n> <!-- gtd:approved -->' }, []),
    false
  );
  // Real approval inside list continuation still works
  assert.equal(
    hasApprovedHumanGateMarker({ body: '- Approved:\n  <!-- gtd:approved -->' }, []),
    true
  );
  // DISMISSED and PENDING reviews must be ignored; APPROVED/COMMENTED reviews work
  assert.equal(
    hasApprovedHumanGateMarker(
      { body: 'Spec-Rev: r1' },
      [{ event_type: 'review', review_state: 'DISMISSED', body: '<!-- gtd:approved -->' }]
    ),
    false
  );
  assert.equal(
    hasApprovedHumanGateMarker(
      { body: 'Spec-Rev: r1' },
      [{ event_type: 'review', review_state: 'PENDING', body: '<!-- gtd:approved -->' }]
    ),
    false
  );
  assert.equal(
    hasApprovedHumanGateMarker(
      { body: 'Spec-Rev: r1' },
      [{ event_type: 'review', review_state: 'APPROVED', body: '<!-- gtd:approved -->' }]
    ),
    true
  );

  // Full evaluateAndDispatchRepo integration for all 4 cases
  const env = makeTempEnv('gtd-hg-md-events-');
  try {
    const db = new DispatchDb(env.dbPath);
    const { cfg } = setupControlRepo(env, 'acme/app');
    const scopeKey = 'github.com|default|acme/app';
    const { posted, fetchFn } = createSlackMockFetch();

    // 1. 4-space indented code block
    db.upsertRepoItem({
      scopeKey,
      repo: 'acme/app',
      number: 81,
      kind: 'issue',
      title: 'Indented code example',
      body: 'Usage:\n\n    <!-- gtd:approved {"by":"example"} -->',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate', 'P1'],
      updated_at_iso: '2026-12-28T03:00:00Z',
    });

    // 2. Blockquoted tilde fence
    db.upsertRepoItem({
      scopeKey,
      repo: 'acme/app',
      number: 82,
      kind: 'issue',
      title: 'Blockquoted tilde fence',
      body: '> ~~~md\n> <!-- gtd:approved -->\n> ~~~',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate', 'P1'],
      updated_at_iso: '2026-12-28T03:00:00Z',
    });

    // 3. Unclosed fence extending to EOF
    db.upsertRepoItem({
      scopeKey,
      repo: 'acme/app',
      number: 83,
      kind: 'issue',
      title: 'Unclosed fence to EOF',
      body: '```md\nconst x = 1;\n<!-- gtd:approved -->',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate', 'P1'],
      updated_at_iso: '2026-12-28T03:00:00Z',
    });

    // 4. DISMISSED review carrying marker
    db.upsertRepoItem({
      scopeKey,
      repo: 'acme/app',
      number: 84,
      kind: 'pr',
      title: 'PR with dismissed review',
      body: 'Fixes #80',
      state: 'open',
      is_merged: false,
      stage: 'stage:human-gate',
      labels: ['stage:human-gate', 'P1'],
      updated_at_iso: '2026-12-28T03:00:00Z',
    });
    db.upsertRepoEvents(scopeKey, 84, [
      {
        event_uid: 'review:84-1',
        event_type: 'review',
        review_state: 'DISMISSED',
        author_login: 'reviewer',
        body: '<!-- gtd:approved {"by":"reviewer"} -->',
        created_at_ms: 1000,
      },
    ]);

    const res = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: 60_000,
      execFn: mockExecFn,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.deepEqual(
      res.escalations.map((e) => `${e.number}:${e.stage}:${e.status}`).sort(),
      [
        '81:stage:human-gate:sent',
        '82:stage:human-gate:sent',
        '83:stage:human-gate:sent',
        '84:stage:human-gate:sent',
      ]
    );
    assert.equal(posted.length, 4);
  } finally {
    env.cleanup();
  }
});

test('AC-1 & AC-3 list-container fences: first-line fences in lists/blockquotes do not leak markers while post-fence and list-continuation approvals work', async () => {
  const ulFenceMd = '- ```html\n  <!-- gtd:approved -->\n  ```';
  const olFenceMd = '1. ~~~html\n   <!-- gtd:approved -->\n   ~~~';
  const bqOlFenceMd = '> 1. ~~~html\n>    <!-- gtd:approved -->\n>    ~~~';
  const afterClosedListFenceMd =
    '- ```html\n  example text\n  ```\n\n<!-- gtd:approved -->';
  const listFenceRevokeDemoMd =
    '- ```html\n  <!-- gtd:approved {"status":"revoked"} -->\n  ```';

  // Unit assertions
  assert.equal(hasApprovedHumanGateMarker({ body: ulFenceMd }, []), false);
  assert.equal(hasApprovedHumanGateMarker({ body: olFenceMd }, []), false);
  assert.equal(hasApprovedHumanGateMarker({ body: 'Spec-Rev: r1' }, [{ body: bqOlFenceMd }]), false);
  assert.equal(hasApprovedHumanGateMarker({ body: afterClosedListFenceMd }, []), true);
  assert.equal(
    hasApprovedHumanGateMarker({ body: '<!-- gtd:approved -->' }, [{ body: listFenceRevokeDemoMd }]),
    true
  );
  // Nested containers, 5-space list indented code, and inline-backtick isolation across items
  assert.equal(hasApprovedHumanGateMarker({ body: '-     <!-- gtd:approved -->' }, []), false);
  assert.equal(
    hasApprovedHumanGateMarker({ body: '- > ```\n  > <!-- gtd:approved -->\n  > ```' }, []),
    false
  );
  assert.equal(
    hasApprovedHumanGateMarker({ body: '- item `unclosed\n- <!-- gtd:approved --> `ok`' }, []),
    true
  );
  assert.equal(
    hasApprovedHumanGateMarker({ body: '1. Approved:\n   <!-- gtd:approved -->' }, []),
    true
  );

  // Full evaluateAndDispatchRepo integration for all 5 cases
  const env = makeTempEnv('gtd-hg-list-fence-');
  try {
    const db = new DispatchDb(env.dbPath);
    const { cfg } = setupControlRepo(env, 'acme/app');
    const scopeKey = 'github.com|default|acme/app';
    const { posted, fetchFn } = createSlackMockFetch();

    // Case 1: Unordered list first-line backtick fence -> expect 1 card
    db.upsertRepoItem({
      scopeKey,
      repo: 'acme/app',
      number: 91,
      kind: 'issue',
      title: 'UL fence example',
      body: ulFenceMd,
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate', 'P1'],
      updated_at_iso: '2026-12-28T04:00:00Z',
    });

    // Case 2: Ordered list first-line tilde fence -> expect 1 card
    db.upsertRepoItem({
      scopeKey,
      repo: 'acme/app',
      number: 92,
      kind: 'issue',
      title: 'OL tilde fence example',
      body: olFenceMd,
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate', 'P1'],
      updated_at_iso: '2026-12-28T04:00:00Z',
    });

    // Case 3: Blockquote wrapping ordered list tilde fence in comment -> expect 1 card
    db.upsertRepoItem({
      scopeKey,
      repo: 'acme/app',
      number: 93,
      kind: 'issue',
      title: 'Blockquoted OL tilde fence in comment',
      body: 'Spec-Rev: r1',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate', 'P1'],
      updated_at_iso: '2026-12-28T04:00:00Z',
    });
    db.upsertRepoEvents(scopeKey, 93, [
      {
        event_uid: 'c-93-1',
        event_type: 'comment',
        author_login: 'reviewer',
        body: bqOlFenceMd,
        created_at_ms: 1000,
      },
    ]);

    // Case 4: Real approval after closed list fence -> expect 0 cards
    db.upsertRepoItem({
      scopeKey,
      repo: 'acme/app',
      number: 94,
      kind: 'issue',
      title: 'Real approval after closed list fence',
      body: afterClosedListFenceMd,
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate', 'P1'],
      updated_at_iso: '2026-12-28T04:00:00Z',
    });

    // Case 5: Body approved, comment demonstrates revocation inside list fence -> expect 0 cards
    db.upsertRepoItem({
      scopeKey,
      repo: 'acme/app',
      number: 95,
      kind: 'issue',
      title: 'Body approved with revocation demo in list fence',
      body: '<!-- gtd:approved {"by":"lead"} -->',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate', 'P1'],
      updated_at_iso: '2026-12-28T04:00:00Z',
    });
    db.upsertRepoEvents(scopeKey, 95, [
      {
        event_uid: 'c-95-1',
        event_type: 'comment',
        author_login: 'lead',
        body: listFenceRevokeDemoMd,
        created_at_ms: 1000,
      },
    ]);

    const res = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: 70_000,
      execFn: mockExecFn,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.deepEqual(
      res.escalations.map((e) => `${e.number}:${e.stage}:${e.status}`).sort(),
      [
        '91:stage:human-gate:sent',
        '92:stage:human-gate:sent',
        '93:stage:human-gate:sent',
      ]
    );
    assert.equal(posted.length, 3);
  } finally {
    env.cleanup();
  }
});

test('AC-1 & AC-3 consecutive ordered-list fences: 7 list combos x 2 fence chars x 3 scenarios + paragraph guard + multi-round dedup', async () => {
  const buildListCase = ({
    prefixLines = [],
    itemPrefix = '',
    linePrefix = '',
    indent = '   ',
    fenceChar = '~',
    fenceBody = '<!-- gtd:approved -->',
    trailing = '',
  }) => {
    const fence = fenceChar.repeat(3);
    const lines = [
      ...prefixLines,
      `${linePrefix}${itemPrefix}${fence}html`,
      `${linePrefix}${indent}${fenceBody}`,
      `${linePrefix}${indent}${fence}`,
    ];
    if (trailing) {
      lines.push(trailing);
    }
    return lines.join('\n');
  };

  const listVariants = [
    {
      name: 'ol-dot-1-2',
      prefixLines: ['1. first'],
      itemPrefix: '2. ',
      linePrefix: '',
      indent: '   ',
    },
    {
      name: 'ol-paren-1-2',
      prefixLines: ['1) first'],
      itemPrefix: '2) ',
      linePrefix: '',
      indent: '   ',
    },
    {
      name: 'ol-dot-1-2-3',
      prefixLines: ['1. first', '2. second'],
      itemPrefix: '3. ',
      linePrefix: '',
      indent: '   ',
    },
    {
      name: 'bq-ol-dot-1-2',
      prefixLines: ['> 1. first'],
      itemPrefix: '2. ',
      linePrefix: '> ',
      indent: '   ',
    },
    {
      name: 'ol-blank-1-2',
      prefixLines: ['1. first', ''],
      itemPrefix: '2. ',
      linePrefix: '',
      indent: '   ',
    },
    {
      name: 'ul-dash',
      prefixLines: ['- first'],
      itemPrefix: '- ',
      linePrefix: '',
      indent: '  ',
    },
    {
      name: 'ol-repeat-1-1',
      prefixLines: ['1. first'],
      itemPrefix: '1. ',
      linePrefix: '',
      indent: '   ',
    },
  ];

  // Unit matrix: 7 list combos x 2 fence chars x 3 scenarios = 42 assertions
  for (const variant of listVariants) {
    for (const fenceChar of ['`', '~']) {
      const exampleOnly = buildListCase({
        ...variant,
        fenceChar,
        fenceBody: '<!-- gtd:approved -->',
      });
      assert.equal(
        hasApprovedHumanGateMarker({ body: '' }, [{ body: exampleOnly }]),
        false,
        `expected example-only to NOT suppress (${variant.name}, ${fenceChar})`
      );

      const fencedRevoke = buildListCase({
        ...variant,
        fenceChar,
        fenceBody: '<!-- gtd:approved {"status":"revoked"} -->',
      });
      assert.equal(
        hasApprovedHumanGateMarker({ body: '<!-- gtd:approved -->' }, [{ body: fencedRevoke }]),
        true,
        `expected fenced revocation demo to keep body approval (${variant.name}, ${fenceChar})`
      );

      const afterClosedFence = buildListCase({
        ...variant,
        fenceChar,
        fenceBody: 'example',
        trailing: '\n<!-- gtd:approved -->',
      });
      assert.equal(
        hasApprovedHumanGateMarker({ body: '' }, [{ body: afterClosedFence }]),
        true,
        `expected real approval after closed fence to suppress (${variant.name}, ${fenceChar})`
      );
    }
  }

  // Ordinary paragraph cannot be interrupted by non-1 ordered marker; lazy continuation & empty 2. still work
  assert.equal(
    hasApprovedHumanGateMarker(
      { body: 'ordinary paragraph\n2. ~~~html\n   <!-- gtd:approved -->\n   ~~~' },
      []
    ),
    true
  );
  assert.equal(
    hasApprovedHumanGateMarker(
      { body: '> ordinary quote\n> 2. ~~~html\n>    <!-- gtd:approved -->\n>    ~~~' },
      []
    ),
    true
  );
  assert.equal(
    hasApprovedHumanGateMarker(
      { body: '1. first\n   2. ~~~html\n      <!-- gtd:approved -->\n      ~~~' },
      []
    ),
    true
  );
  assert.equal(
    hasApprovedHumanGateMarker(
      { body: '1. first\nlazy line\n2. ~~~html\n   <!-- gtd:approved -->\n   ~~~' },
      []
    ),
    false
  );
  assert.equal(
    hasApprovedHumanGateMarker(
      { body: '1. first\n2.\n   ~~~html\n   <!-- gtd:approved -->\n   ~~~' },
      []
    ),
    false
  );
  assert.equal(
    hasApprovedHumanGateMarker({ body: '1. first\n2. <!-- gtd:approved -->' }, []),
    true
  );

  // Full evaluateAndDispatchRepo integration across all 42 matrix cases + steady-poll dedup
  const env = makeTempEnv('gtd-hg-ol-matrix-');
  try {
    const db = new DispatchDb(env.dbPath);
    const { cfg } = setupControlRepo(env, 'acme/app');
    const scopeKey = 'github.com|default|acme/app';
    const { posted, fetchFn } = createSlackMockFetch();

    let nextIssueNum = 100;
    const expectedSent = [];
    let sampleExampleNum = 0;
    let sampleFencedRevokeNum = 0;

    for (const variant of listVariants) {
      for (const fenceChar of ['`', '~']) {
        // Scenario 1: example only -> expect 1 card
        const n1 = nextIssueNum++;
        if (!sampleExampleNum) sampleExampleNum = n1;
        db.upsertRepoItem({
          scopeKey,
          repo: 'acme/app',
          number: n1,
          kind: 'issue',
          title: `${variant.name}-${fenceChar}-example`,
          body: '',
          state: 'open',
          stage: 'stage:human-gate',
          labels: ['stage:human-gate', 'P1'],
          updated_at_iso: '2026-12-28T05:00:00Z',
          updated_at_ms: 5_000_000 + n1,
        });
        db.upsertRepoEvents(scopeKey, n1, [
          {
            event_uid: `c-${n1}-1`,
            event_type: 'comment',
            author_login: 'reviewer',
            body: buildListCase({ ...variant, fenceChar, fenceBody: '<!-- gtd:approved -->' }),
            created_at_ms: 1000,
          },
        ]);
        expectedSent.push(`${n1}:stage:human-gate:sent`);

        // Scenario 2: body approved + fenced revocation demo -> expect 0 cards
        const n2 = nextIssueNum++;
        if (!sampleFencedRevokeNum) sampleFencedRevokeNum = n2;
        db.upsertRepoItem({
          scopeKey,
          repo: 'acme/app',
          number: n2,
          kind: 'issue',
          title: `${variant.name}-${fenceChar}-fenced-revoke`,
          body: '<!-- gtd:approved {"by":"lead"} -->',
          state: 'open',
          stage: 'stage:human-gate',
          labels: ['stage:human-gate', 'P1'],
          updated_at_iso: '2026-12-28T05:00:00Z',
          updated_at_ms: 5_000_000 + n2,
        });
        db.upsertRepoEvents(scopeKey, n2, [
          {
            event_uid: `c-${n2}-1`,
            event_type: 'comment',
            author_login: 'reviewer',
            body: buildListCase({
              ...variant,
              fenceChar,
              fenceBody: '<!-- gtd:approved {"status":"revoked"} -->',
            }),
            created_at_ms: 1000,
          },
        ]);

        // Scenario 3: closed fence + real approval -> expect 0 cards
        const n3 = nextIssueNum++;
        db.upsertRepoItem({
          scopeKey,
          repo: 'acme/app',
          number: n3,
          kind: 'issue',
          title: `${variant.name}-${fenceChar}-after-fence`,
          body: '',
          state: 'open',
          stage: 'stage:human-gate',
          labels: ['stage:human-gate', 'P1'],
          updated_at_iso: '2026-12-28T05:00:00Z',
          updated_at_ms: 5_000_000 + n3,
        });
        db.upsertRepoEvents(scopeKey, n3, [
          {
            event_uid: `c-${n3}-1`,
            event_type: 'comment',
            author_login: 'reviewer',
            body: buildListCase({
              ...variant,
              fenceChar,
              fenceBody: 'example',
              trailing: '\n<!-- gtd:approved -->',
            }),
            created_at_ms: 1000,
          },
        ]);
      }
    }

    // Round 1: exactly the 14 example-only items push 1 card each; 28 approved items stay silent
    const r1 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: 80_000,
      execFn: mockExecFn,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.deepEqual(
      r1.escalations.map((e) => `${e.number}:${e.stage}:${e.status}`).sort(),
      expectedSent.sort()
    );
    assert.equal(posted.length, 14);

    // Round 2: steady poll with updated_at change must NOT resend any of the 14 or push any of the 28
    db.upsertRepoItem({
      ...db.getRepoItem(scopeKey, sampleExampleNum),
      updated_at_iso: '2026-12-28T05:01:00Z',
      updated_at_ms: 5_100_000,
    });
    db.upsertRepoItem({
      ...db.getRepoItem(scopeKey, sampleFencedRevokeNum),
      updated_at_iso: '2026-12-28T05:01:00Z',
      updated_at_ms: 5_100_001,
    });
    const r2 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: 90_000,
      execFn: mockExecFn,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(r2.escalations.length, 0);
    assert.equal(posted.length, 14);

    // Round 3: append a real non-fenced revocation to sampleFencedRevokeNum -> pushes once, then dedupes
    db.upsertRepoEvents(scopeKey, sampleFencedRevokeNum, [
      {
        event_uid: `c-${sampleFencedRevokeNum}-2`,
        event_type: 'comment',
        author_login: 'lead',
        body: '<!-- gtd:approved {"status":"revoked"} -->',
        created_at_ms: 2000,
      },
    ]);
    const r3 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: 100_000,
      execFn: mockExecFn,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.deepEqual(
      r3.escalations.map((e) => `${e.number}:${e.stage}:${e.status}`),
      [`${sampleFencedRevokeNum}:stage:human-gate:sent`]
    );
    assert.equal(posted.length, 15);

    const r4 = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      nowMs: 110_000,
      execFn: mockExecFn,
      fetchFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(r4.escalations.length, 0);
    assert.equal(posted.length, 15);
  } finally {
    env.cleanup();
  }
});
