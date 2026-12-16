import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { normalizeConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { evaluateAndDispatchRepo } from '../src/shared/orchestrator.mjs';

function createTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-db-test-'));
  const dbPath = path.join(dir, 'dispatch.db');
  const db = new DispatchDb(dbPath);
  return {
    db,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('2-layer SQLite shares Layer 1 facts while 100% isolating Layer 2 across 4 roles', async () => {
  const { db, cleanup } = createTempDb();
  try {
    const repo = 'acme/factory-app';
    const now = Date.now();

    // Insert 1 shared Layer 1 issue & 1 event
    db.upsertRepoItem(
      {
        repo,
        number: 42,
        kind: 'issue',
        title: 'Implement OAuth token rotation',
        body: 'Acceptance criteria: ...',
        state: 'open',
        labels: ['stage:work', 'P0', 'track:full'],
        stage: 'stage:work',
        priority: 'P0',
        priority_rank: 0,
        track: 'track:full',
        updated_at_ms: now,
      },
      now
    );

    db.upsertRepoEvents(repo, 42, [
      {
        event_uid: 'comment:1001',
        event_type: 'comment',
        author_login: 'github-actions[bot]',
        is_bot: true,
        body: '<!-- wake:worker:auto -->\n<!-- wake:control:audit -->\nReady for execution',
        created_at_iso: new Date(now).toISOString(),
        created_at_ms: now,
      },
    ]);

    // Configure 4 distinct role subscriptions on the exact same repo
    const cfg = normalizeConfig({
      dispatchEnabled: true,
      repos: [{ repo, alias: 'factory-app', enabled: true, allowSelfWakeMarkers: true }],
      subscriptions: [
        {
          id: 'sub:control',
          repo,
          name: 'Control',
          unit: 'Control',
          role: 'control',
          routeMode: 'per-role',
          conversationId: 'conv-control',
          rules: {
            itemKinds: ['issue'],
            anyLabels: ['stage:spec', 'stage:blocked'],
            wakeAgentIds: ['control'],
          },
        },
        {
          id: 'sub:planner',
          repo,
          name: 'Planner',
          unit: 'Planner',
          role: 'planner',
          routeMode: 'per-role',
          conversationId: 'conv-planner',
          rules: { itemKinds: ['issue'], allLabels: ['stage:plan'], wakeAgentIds: ['planner'] },
        },
        {
          id: 'sub:sensor',
          repo,
          name: 'Sensor',
          unit: 'Sensor',
          role: 'sensor',
          routeMode: 'notify-only',
          rules: { itemKinds: ['issue'], allLabels: ['stage:sensor'], wakeAgentIds: ['sensor'] },
        },
        {
          id: 'sub:worker',
          repo,
          name: 'Worker Pool',
          unit: 'Worker',
          role: 'worker',
          routeMode: 'pool',
          rules: { itemKinds: ['issue'], allLabels: ['stage:work'], wakeAgentIds: ['worker'] },
          poolMembers: [
            { memberId: 'worker-a', unit: 'Worker-A', conversationId: 'conv-worker-a' },
          ],
        },
      ],
    });

    const sentCalls = [];
    const execFn = async (bin, args) => {
      sentCalls.push({ bin, args });
      return { stdout: 'ok', stderr: '' };
    };

    const res = await evaluateAndDispatchRepo(db, cfg, cfg.repos[0], {
      authLogin: 'yuec',
      nowMs: now,
      execFn,
    });

    // Verify Layer 1 contains only ONE row for (acme/factory-app, 42)
    assert.equal(db.listRepoItems({ repo }).length, 1);

    // Control matched wake:control:audit -> conv-control
    // Worker matched stage:work -> conv-worker-a (and wake:worker:auto hits cooldown cleanly)
    const sentLogs = db.listDispatchLogs({ repo, number: 42 }).filter((l) => l.status === 'sent');
    const targetConvs = new Set(sentLogs.map((l) => l.target_conversation_id));
    assert.equal(targetConvs.has('conv-control'), true);
    assert.equal(targetConvs.has('conv-worker-a'), true);

    // Layer 2 subscription_items are isolated: marking Control read does NOT affect Worker unread
    db.upsertSubscriptionItem('sub:control', repo, 42, { unread_count: 0, last_read_at: now + 10 }, now + 10);
    const ctrlSubState = db.getSubscriptionItem('sub:control', repo, 42);
    const workerSubState = db.getSubscriptionItem('sub:worker', repo, 42);
    const plannerSubState = db.getSubscriptionItem('sub:planner', repo, 42);

    assert.equal(ctrlSubState.unread_count, 0);
    assert.equal(workerSubState.unread_count, 1);
    assert.equal(plannerSubState.unread_count, 0);
    assert.equal(plannerSubState.last_dispatched_at, 0);
    assert.ok(res.dispatched.length >= 2);
  } finally {
    cleanup();
  }
});
