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
import { createDefaultConfig, upsertChannelAccount } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import {
  buildFactoryScaffoldFiles,
  renderControlPlaybook,
  renderJudgePlaybook,
} from '../src/shared/factory-init.mjs';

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
