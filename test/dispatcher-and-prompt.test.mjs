import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { normalizeConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import {
  buildModelTryChain,
  executeDispatchTarget,
  parseNewConversationId,
} from '../src/shared/dispatcher.mjs';
import { extractItemSignals } from '../src/shared/factory-protocol.mjs';
import { processDueRetries } from '../src/shared/orchestrator.mjs';
import { buildDispatchPrompt } from '../src/shared/prompt-builder.mjs';

function createTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-disp-test-'));
  const db = new DispatchDb(path.join(dir, 'dispatch.db'));
  return {
    db,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('fallbackModels cascades automatically on 429 quota error and logs attempts', async () => {
  const { db, cleanup } = createTempDb();
  try {
    const cfg = normalizeConfig({ dispatchEnabled: true });
    const sub = {
      id: 'sub:worker',
      repo: 'acme/app',
      unit: 'Worker-A',
      role: 'worker',
      routeMode: 'pool',
      model: 'pro',
      fallbackModels: ['flash', 'flash_lite'],
      playbookPath: 'factory/playbooks/worker.md',
      cooldownSec: 0,
    };
    const item = {
      repo: 'acme/app',
      number: 99,
      kind: 'issue',
      title: 'Quota resilience check',
      state: 'open',
      html_url: 'https://github.com/acme/app/issues/99',
      labels: ['stage:work', 'P0'],
    };

    const triedModels = [];
    const execFn = async (_bin, args) => {
      const mFlag = args.find((a) => a.startsWith('--model=')) || 'inherit';
      triedModels.push(mFlag);
      if (mFlag === '--model=pro') {
        const err = new Error('429 RESOURCE_EXHAUSTED: model capacity exceeded');
        err.stderr = '429 RESOURCE_EXHAUSTED';
        throw err;
      }
      return { stdout: 'delivered ok', stderr: '' };
    };

    const res = await executeDispatchTarget(db, cfg, {
      subscription: sub,
      target: {
        status: 'ready',
        slot: 'default',
        routeMode: 'pool',
        unit: 'Worker-A',
        memberId: 'worker-a',
        conversationId: 'conv-wa',
        model: 'pro',
        fallbackModels: ['flash', 'flash_lite'],
      },
      item,
      eventKey: 'rule:sub:worker:acme/app#99:e1',
      execFn,
    });

    assert.equal(res.dispatched, true);
    assert.equal(res.status, 'sent');
    assert.equal(res.modelUsed, 'flash');
    assert.deepEqual(triedModels, ['--model=pro', '--model=flash']);

    const logged = db.getDispatchByEventKey('rule:sub:worker:acme/app#99:e1');
    assert.equal(logged.model_requested, 'pro');
    assert.equal(logged.model_used, 'flash');
    assert.equal(logged.fallback_attempts.length, 2);
    assert.equal(logged.fallback_attempts[0].ok, false);
    assert.equal(logged.fallback_attempts[1].ok, true);
  } finally {
    cleanup();
  }
});

test('transient failure schedules exponential backoff retry and processDueRetries recovers', async () => {
  const { db, cleanup } = createTempDb();
  try {
    const sub = {
      id: 'sub:judge',
      repo: 'acme/app',
      name: 'Judge',
      unit: 'Judge',
      role: 'judge',
      enabled: true,
      routeMode: 'per-role',
      conversationId: 'conv-judge',
      model: 'pro',
      fallbackModels: [],
      cooldownSec: 0,
      rules: {
        itemKinds: ['issue'],
        allLabels: ['stage:judge'],
        respectLeases: false,
      },
    };
    const cfg = normalizeConfig({
      dispatchEnabled: true,
      repos: [{ repo: 'acme/app', enabled: true }],
      subscriptions: [sub],
    });
    const t0 = 1_700_000_000_000;
    const item = db.upsertRepoItem(
      {
        repo: 'acme/app',
        number: 105,
        kind: 'issue',
        title: 'Retry recovery test',
        state: 'open',
        labels: ['stage:judge'],
        stage: 'stage:judge',
        updated_at_ms: t0,
      },
      t0
    );

    const failExec = async () => {
      throw new Error('ECONNREFUSED temporary ipc socket error');
    };
    const r1 = await executeDispatchTarget(db, cfg, {
      subscription: sub,
      target: {
        status: 'ready',
        slot: 'default',
        routeMode: 'per-role',
        unit: 'Judge',
        memberId: sub.id,
        conversationId: 'conv-judge',
        model: 'pro',
      },
      item,
      eventKey: 'rule:sub:judge:acme/app#105:e1',
      nowMs: t0,
      execFn: failExec,
    });
    assert.equal(r1.status, 'failed');
    assert.equal(r1.scheduled, true);
    assert.equal(r1.retryCount, 1);

    // Before backoff elapsed -> nothing retried
    const before = await processDueRetries(db, cfg, { nowMs: t0 + 5_000 });
    assert.equal(before.length, 0);

    // After 15s backoff elapsed -> retried cleanly!
    const okExec = async () => ({ stdout: 'sent retry', stderr: '' });
    const after = await processDueRetries(db, cfg, { nowMs: t0 + 16_000, execFn: okExec });
    assert.equal(after.length, 1);
    assert.equal(after[0].status, 'sent');
  } finally {
    cleanup();
  }
});

test('ephemeral route creates new conversation via agentapi new-conversation and records conversationId', async () => {
  const { db, cleanup } = createTempDb();
  try {
    const cfg = normalizeConfig({ dispatchEnabled: true });
    const sub = {
      id: 'sub:ephem',
      repo: 'acme/app',
      unit: 'Planner',
      role: 'planner',
      routeMode: 'ephemeral',
      model: 'inherit',
      fallbackModels: [],
      cooldownSec: 0,
    };
    const item = {
      repo: 'acme/app',
      number: 33,
      kind: 'issue',
      title: 'Split auth refactor',
      state: 'open',
      html_url: 'https://github.com/acme/app/issues/33',
      labels: ['stage:plan'],
    };

    let capturedCmd = [];
    const execFn = async (_bin, args) => {
      capturedCmd = args;
      return { stdout: JSON.stringify({ conversationId: '11111111-2222-3333-4444-555555555555' }), stderr: '' };
    };

    const res = await executeDispatchTarget(db, cfg, {
      subscription: sub,
      target: {
        status: 'ready',
        slot: 'default',
        routeMode: 'ephemeral',
        unit: 'Planner',
        memberId: 'ephemeral:sub:ephem',
        isEphemeral: true,
        model: 'inherit',
      },
      item,
      eventKey: 'ephem:1',
      execFn,
    });

    assert.equal(capturedCmd[0], 'new-conversation');
    const sepIdx = capturedCmd.indexOf('--');
    assert.ok(sepIdx >= 1, 'Expected -- end-of-flags separator before prompt');
    assert.equal(sepIdx, capturedCmd.length - 2);
    assert.equal(capturedCmd[sepIdx + 1].startsWith('---\n'), true);
    assert.equal(res.status, 'sent');
    assert.equal(res.conversationId, '11111111-2222-3333-4444-555555555555');
    assert.equal(
      parseNewConversationId('Created conversation 11111111-2222-3333-4444-555555555555'),
      '11111111-2222-3333-4444-555555555555'
    );
  } finally {
    cleanup();
  }
});

test('executeDispatchTarget passes repoPath and projectId to antigravityAdapter and opencodeAdapter in ephemeral mode', async () => {
  const { db, cleanup } = createTempDb();
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-dispatch-repo-'));
  const prevHost = process.env.GTD_HOST_ID;
  const prevOcUrl = process.env.OPENCODE_SERVER_URL;
  const prevOcBin = process.env.GITHUB_TASK_DISPATCH_OPENCODE_BIN;
  try {
    const cfg = normalizeConfig({
      dispatchEnabled: true,
      notifyDesktop: false,
      repos: [{ repo: 'acme/app', localPath: repoDir, hostProjectId: 'proj-acme-116', enabled: true }],
    });
    const sub = {
      id: 'sub:ephem-contract',
      repo: 'acme/app',
      unit: 'Worker-A',
      role: 'worker',
      routeMode: 'ephemeral',
      model: 'inherit',
      fallbackModels: [],
      cooldownSec: 0,
    };
    const item = {
      repo: 'acme/app',
      number: 116,
      kind: 'issue',
      title: 'Standardize createSession contract',
      state: 'open',
      html_url: 'https://github.com/acme/app/issues/116',
      labels: ['stage:work'],
    };

    // 1. Antigravity ephemeral dispatch forwards repoPath -> cwd and hostProjectId -> ANTIGRAVITY_PROJECT_ID
    delete process.env.GTD_HOST_ID;
    const agyCalls = [];
    const agyRes = await executeDispatchTarget(db, cfg, {
      subscription: sub,
      target: {
        status: 'ready',
        slot: 'default',
        routeMode: 'ephemeral',
        unit: 'Worker-A',
        memberId: 'ephemeral:sub:ephem-contract',
        isEphemeral: true,
        model: 'inherit',
      },
      item,
      eventKey: 'ephem:contract:agy',
      execFn: async (bin, args, opts) => {
        agyCalls.push({ bin, args, opts });
        return { stdout: JSON.stringify({ conversationId: 'conv-agy-116' }), stderr: '' };
      },
    });
    assert.equal(agyRes.status, 'sent');
    assert.equal(agyCalls.length, 1);
    assert.equal(agyCalls[0].opts.cwd, repoDir);
    assert.equal(agyCalls[0].opts.env.ANTIGRAVITY_PROJECT_ID, 'proj-acme-116');

    // 2. OpenCode ephemeral dispatch forwards repoPath -> sessionPayload.location.directory
    process.env.GTD_HOST_ID = 'opencode';
    process.env.OPENCODE_SERVER_URL = 'http://127.0.0.1:4096';
    process.env.GITHUB_TASK_DISPATCH_OPENCODE_BIN = '/bin/opencode-cli';
    const ocCalls = [];
    const ocRes = await executeDispatchTarget(db, cfg, {
      subscription: sub,
      target: {
        status: 'ready',
        slot: 'default',
        routeMode: 'ephemeral',
        unit: 'Worker-A',
        memberId: 'ephemeral:sub:ephem-contract',
        isEphemeral: true,
        model: 'inherit',
      },
      item,
      eventKey: 'ephem:contract:oc',
      execFn: async (bin, args) => {
        ocCalls.push({ bin, args });
        if (args.includes('/api/session')) {
          return { stdout: JSON.stringify({ data: { id: 'ses_oc_contract_116' } }), stderr: '' };
        }
        return { stdout: JSON.stringify({ data: { id: 'msg_116' } }), stderr: '' };
      },
    });
    assert.equal(ocRes.status, 'sent');
    assert.equal(ocCalls.length, 2);
    const createDataIdx = ocCalls[0].args.indexOf('--data');
    assert.ok(createDataIdx >= 0);
    const createPayload = JSON.parse(ocCalls[0].args[createDataIdx + 1]);
    assert.deepEqual(createPayload.location, { directory: repoDir });
  } finally {
    if (prevHost === undefined) delete process.env.GTD_HOST_ID;
    else process.env.GTD_HOST_ID = prevHost;
    if (prevOcUrl === undefined) delete process.env.OPENCODE_SERVER_URL;
    else process.env.OPENCODE_SERVER_URL = prevOcUrl;
    if (prevOcBin === undefined) delete process.env.GITHUB_TASK_DISPATCH_OPENCODE_BIN;
    else process.env.GITHUB_TASK_DISPATCH_OPENCODE_BIN = prevOcBin;
    fs.rmSync(repoDir, { recursive: true, force: true });
    cleanup();
  }
});

test('antigravityAdapter terminates flags with -- before YAML frontmatter prompts in createSession and sendMessage', async () => {
  const { antigravityAdapter } = await import('../src/shared/hosts/adapters/antigravity-adapter.mjs');
  const calls = [];
  const execFn = async (_bin, args) => {
    calls.push(args);
    return { stdout: JSON.stringify({ conversationId: 'conv-frontmatter-1' }), stderr: '' };
  };
  const prompt = '---\ngtd: task | to: Worker-A\n---\nHandle #99';
  await antigravityAdapter.createSession({ prompt, model: 'pro', title: 'Issue 99', execFn });
  await antigravityAdapter.sendMessage({ conversationId: 'conv-1', prompt, model: 'pro', execFn });
  assert.deepEqual(calls[0], ['new-conversation', '--model=pro', '--title=Issue 99', '--', prompt]);
  assert.deepEqual(calls[1], ['send-message', '--as-user', '--model=pro', '--', 'conv-1', prompt]);
});

test('prompt builder injects playbookPath, branch hint, human-override alert, and trailing ref without U+00B7', () => {
  const item = {
    repo: 'acme/app',
    number: 88,
    kind: 'issue',
    title: 'Fix ledger rounding',
    html_url: 'https://github.com/acme/app/issues/88',
    labels: ['stage:work', 'P0', 'track:full', 'mode:best-of-2'],
  };
  const events = [
    {
      event_uid: 'c1',
      author_login: 'yuec',
      created_at_iso: '2026-12-16T10:00:00Z',
      body: '<!-- factory:human-override -->\n必须保持两阶段幂等，不允许修改 0000-0043 迁移。',
    },
  ];
  const signals = extractItemSignals(item, events);
  const prompt = buildDispatchPrompt({
    subscription: {
      id: 'sub:worker',
      unit: 'Worker',
      role: 'worker',
      playbookPath: 'factory/playbooks/worker.md',
    },
    item,
    signals,
    slot: 'candidate-b',
    unit: 'Worker-B',
    triggerReason: 'stage_enter',
    eventKey: 'rule:sub:worker:acme/app#88:e1:candidate-b',
  });

  assert.match(prompt, /^---\ngtd: task \| to: Worker-B\nsub: sub:worker\nrepo: acme\/app \| num: 88 \| kind: issue \| stage: stage:work \| priority: P0 \| track: track:full \| slot: candidate-b\nbranch: work\/issue-88-candidate-b \(isolated worktree\)\nlease: node factory\/runner\/lease\.mjs acquire --issue 88 --unit Worker-B --slot candidate-b\nplaybook: factory\/playbooks\/worker\.md\nevent: rule:sub:worker:acme\/app#88:e1:candidate-b\n---/);
  assert.ok(prompt.includes('HUMAN OVERRIDE ALERT'));
  assert.ok(prompt.includes('必须保持两阶段幂等'));
  assert.ok(prompt.includes('Fix ledger rounding'));
  assert.equal(prompt.includes('Instructions:'), false);
  assert.equal(prompt.includes('URL:'), false);
  assert.equal(prompt.includes('Trigger Summary:'), false);
  assert.equal(prompt.includes('ref: '), false);
  assert.equal(prompt.includes('\u00b7'), false);
  assert.deepEqual(buildModelTryChain('pro', ['flash', 'pro', 'inherit', 'flash_lite']), [
    'pro',
    'flash',
    'flash_lite',
  ]);
});

test('dispatcher persists unconfirmed without fallbackModels or retry when adapter throws ambiguous error or returns status=unconfirmed', async () => {
  const { db, cleanup } = createTempDb();
  try {
    const cfg = normalizeConfig({ dispatchEnabled: true, notifyDesktop: false });
    const sub = {
      id: 'sub:worker',
      repo: 'acme/app',
      unit: 'Worker-A',
      role: 'worker',
      routeMode: 'pool',
      model: 'pro',
      fallbackModels: ['flash', 'flash_lite'],
      playbookPath: 'factory/playbooks/worker.md',
      cooldownSec: 0,
    };
    const item = {
      repo: 'acme/app',
      number: 164,
      kind: 'issue',
      title: 'Ambiguous delivery guard',
      state: 'open',
      html_url: 'https://github.com/acme/app/issues/164',
      labels: ['stage:work'],
    };

    // Case 1: Adapter/execFn throws an error with ambiguous=true (even with 429 in message + fallbackModels present)
    let ambAttempts = 0;
    const ambRes = await executeDispatchTarget(db, cfg, {
      subscription: sub,
      target: {
        status: 'ready',
        slot: 'default',
        routeMode: 'pool',
        unit: 'Worker-A',
        memberId: 'worker-a',
        conversationId: 'conv-wa',
        model: 'pro',
        fallbackModels: ['flash', 'flash_lite'],
      },
      item,
      eventKey: 'rule:sub:worker:acme/app#164:ambiguous',
      execFn: async () => {
        ambAttempts++;
        throw Object.assign(new Error('429 RESOURCE_EXHAUSTED after stream started'), {
          ambiguous: true,
        });
      },
    });

    assert.equal(ambAttempts, 1);
    assert.equal(ambRes.dispatched, false);
    assert.equal(ambRes.status, 'unconfirmed');
    assert.equal(ambRes.retryCount, 0);
    assert.equal(ambRes.nextRetryAt, 0);
    assert.match(ambRes.detail, /检查原对话/);
    assert.equal(ambRes.fallbackAttempts.length, 1);

    const loggedAmb = db.getDispatchByEventKey('rule:sub:worker:acme/app#164:ambiguous');
    assert.equal(loggedAmb.status, 'unconfirmed');
    assert.equal(loggedAmb.next_retry_at, 0);
    assert.equal(db.listPendingRetries().length, 0);
    assert.equal(db.listActiveOccupancy().length, 0);

    // Force retry of unconfirmed event must return already_processed without re-invoking execFn
    const forceAmb = await executeDispatchTarget(db, cfg, {
      subscription: sub,
      target: {
        status: 'ready',
        slot: 'default',
        routeMode: 'pool',
        unit: 'Worker-A',
        memberId: 'worker-a',
        conversationId: 'conv-wa',
        model: 'pro',
        fallbackModels: ['flash', 'flash_lite'],
      },
      item,
      eventKey: 'rule:sub:worker:acme/app#164:ambiguous',
      force: true,
      execFn: async () => {
        throw new Error('Must not resend ambiguous unconfirmed event');
      },
    });
    assert.equal(forceAmb.dispatched, false);
    assert.equal(forceAmb.status, 'already_processed');
    assert.equal(forceAmb.previousStatus, 'unconfirmed');

    // Case 2: Adapter/execFn throws an error with status='unconfirmed' without deliveryId
    const retRes = await executeDispatchTarget(db, cfg, {
      subscription: sub,
      target: {
        status: 'ready',
        slot: 'default',
        routeMode: 'pool',
        unit: 'Worker-A',
        memberId: 'worker-a',
        conversationId: 'conv-wa',
        model: 'pro',
        fallbackModels: ['flash', 'flash_lite'],
      },
      item,
      eventKey: 'rule:sub:worker:acme/app#164:returned',
      execFn: async () => {
        throw Object.assign(new Error('stream interrupted before ack'), {
          status: 'unconfirmed',
        });
      },
    });
    assert.equal(retRes.dispatched, false);
    assert.equal(retRes.status, 'unconfirmed');
    assert.equal(db.getDispatchByEventKey('rule:sub:worker:acme/app#164:returned').status, 'unconfirmed');
    assert.equal(db.listPendingRetries().length, 0);
    assert.equal(db.listActiveOccupancy().length, 0);

    // Case 3: Adapter directly returns status='unconfirmed' (without throwing and without deliveryId)
    const prevHost = process.env.GTD_HOST_ID;
    const prevOcUrl = process.env.OPENCODE_SERVER_URL;
    const prevOcBin = process.env.GITHUB_TASK_DISPATCH_OPENCODE_BIN;
    process.env.GTD_HOST_ID = 'opencode';
    process.env.OPENCODE_SERVER_URL = 'http://127.0.0.1:4096';
    process.env.GITHUB_TASK_DISPATCH_OPENCODE_BIN = '/bin/opencode-cli';
    let directReturnPromptCalls = 0;
    try {
      const directRes = await executeDispatchTarget(db, cfg, {
        subscription: sub,
        target: {
          status: 'ready',
          slot: 'default',
          routeMode: 'pool',
          unit: 'Worker-A',
          memberId: 'worker-a',
          conversationId: 'ses_direct_unconfirmed_1',
          model: 'openai/p1',
          fallbackModels: ['openai/p2'],
        },
        item,
        eventKey: 'rule:sub:worker:acme/app#164:direct-return',
        execFn: async (_bin, args) => {
          if (args.some((a) => String(a).endsWith('/prompt'))) {
            directReturnPromptCalls++;
            throw Object.assign(new Error('HTTP 500 Internal Server Error: backend unavailable'), {
              stderr: 'HTTP 500 Internal Server Error: backend unavailable',
            });
          }
          return { stdout: JSON.stringify({ data: { ok: true } }), stderr: '' };
        },
      });
      assert.equal(directReturnPromptCalls, 1);
      assert.equal(directRes.dispatched, false);
      assert.equal(directRes.status, 'unconfirmed');
      assert.equal(db.getDispatchByEventKey('rule:sub:worker:acme/app#164:direct-return').status, 'unconfirmed');
      assert.equal(db.listPendingRetries().length, 0);
      assert.equal(db.listActiveOccupancy().length, 0);
    } finally {
      if (prevHost === undefined) delete process.env.GTD_HOST_ID;
      else process.env.GTD_HOST_ID = prevHost;
      if (prevOcUrl === undefined) delete process.env.OPENCODE_SERVER_URL;
      else process.env.OPENCODE_SERVER_URL = prevOcUrl;
      if (prevOcBin === undefined) delete process.env.GITHUB_TASK_DISPATCH_OPENCODE_BIN;
      else process.env.GITHUB_TASK_DISPATCH_OPENCODE_BIN = prevOcBin;
    }
  } finally {
    cleanup();
  }
});
