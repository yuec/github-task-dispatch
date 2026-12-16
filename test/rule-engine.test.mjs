import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DispatchDb } from '../src/shared/db.mjs';
import {
  evaluateEventTriggers,
  evaluateLabelTransition,
  matchesLabelCompoundRule,
  sortCandidatesByPriority,
} from '../src/shared/rule-engine.mjs';

function createTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-rule-test-'));
  const db = new DispatchDb(path.join(dir, 'dispatch.db'));
  return {
    db,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('compound rule matches allLabels AND anyLabels AND excludeLabels NOT', () => {
  const rules = {
    itemKinds: ['issue'],
    allLabels: ['stage:work', 'track:full'],
    anyLabels: ['P0', 'P1'],
    excludeLabels: ['stage:blocked', '叫停'],
  };

  assert.equal(
    matchesLabelCompoundRule(
      { kind: 'issue', state: 'open', labels: ['stage:work', 'track:full', 'P0'] },
      rules
    ),
    true
  );

  // Missing one of allLabels
  assert.equal(
    matchesLabelCompoundRule(
      { kind: 'issue', state: 'open', labels: ['stage:work', 'P0'] },
      rules
    ),
    false
  );

  // Excluded by stage:blocked or 叫停
  assert.equal(
    matchesLabelCompoundRule(
      { kind: 'issue', state: 'open', labels: ['stage:work', 'track:full', 'P0', 'stage:blocked'] },
      rules
    ),
    false
  );
  assert.equal(
    matchesLabelCompoundRule(
      { kind: 'issue', state: 'open', labels: ['stage:work', 'track:full', 'P1', '叫停'] },
      rules
    ),
    false
  );

  // Closed issue never matches
  assert.equal(
    matchesLabelCompoundRule(
      { kind: 'issue', state: 'closed', labels: ['stage:work', 'track:full', 'P0'] },
      rules
    ),
    false
  );
});

test('label epoch tracks re-entry when Judge rejects stage:judge -> stage:work', () => {
  const { db, cleanup } = createTempDb();
  try {
    const sub = {
      id: 'sub:worker',
      rules: {
        itemKinds: ['issue'],
        allLabels: ['stage:work'],
        anyLabels: [],
        excludeLabels: ['stage:blocked'],
      },
    };
    const baseItem = { repo: 'acme/repo', number: 77, kind: 'issue', state: 'open' };

    // 1. Initial entry into stage:work -> epoch 1
    const t1 = evaluateLabelTransition(db, sub, { ...baseItem, labels: ['stage:work'] }, 1000);
    assert.equal(t1.triggered, true);
    assert.equal(t1.epoch, 1);
    assert.equal(t1.reason, 'stage_enter');
    assert.equal(t1.eventKey, 'rule:sub:worker:acme/repo#77:e1');

    // 2. Still in stage:work -> no duplicate trigger
    const t2 = evaluateLabelTransition(db, sub, { ...baseItem, labels: ['stage:work'] }, 2000);
    assert.equal(t2.triggered, false);
    assert.equal(t2.reason, 'still_active');

    // 3. Moves to stage:judge -> exited
    const t3 = evaluateLabelTransition(db, sub, { ...baseItem, labels: ['stage:judge'] }, 3000);
    assert.equal(t3.triggered, false);
    assert.equal(t3.exited, true);

    // 4. Judge rejects back to stage:work -> RE-ENTRY epoch 2 triggers cleanly!
    const t4 = evaluateLabelTransition(db, sub, { ...baseItem, labels: ['stage:work', 'rc:split'] }, 4000);
    assert.equal(t4.triggered, true);
    assert.equal(t4.epoch, 2);
    assert.equal(t4.reason, 'stage_reentry');
    assert.equal(t4.eventKey, 'rule:sub:worker:acme/repo#77:e2');
  } finally {
    cleanup();
  }
});

test('single-account allowSelfWakeMarkers permits cross-role wakes while blocking own-unit self-loops', () => {
  const item = { repo: 'acme/repo', number: 12, kind: 'issue', state: 'open', labels: ['stage:work'] };
  const subWorker = {
    id: 'sub:worker',
    unit: 'Worker',
    rules: {
      itemKinds: ['issue'],
      excludeLabels: [],
      wakeAgentIds: ['worker'],
      allowSelfWakeMarkers: true,
    },
  };

  const events = [
    // Authored by same account (yuec), acting as Judge -> SHOULD trigger Worker!
    {
      event_uid: 'c1',
      author_login: 'yuec',
      body: '<!-- wake:worker:reject-1 -->\n【Judge】打回返工，请补齐单测',
      created_at_ms: 1000,
    },
    // Authored by same account (yuec), acting as Worker itself -> MUST NOT trigger Worker self-loop!
    {
      event_uid: 'c2',
      author_login: 'yuec',
      body: '<!-- wake:worker:self-test from=Worker -->\n【Worker】提交分支',
      created_at_ms: 2000,
    },
    // Same unit speaker prefix without explicit from= attribute -> ALSO blocked
    {
      event_uid: 'c3',
      author_login: 'yuec',
      body: '<!-- wake:worker:echo -->\n【Worker-A】完成编码',
      created_at_ms: 3000,
    },
  ];

  const triggers = evaluateEventTriggers(subWorker, item, events, { selfLogin: 'yuec' });
  assert.equal(triggers.length, 1);
  assert.equal(triggers[0].eventUid, 'c1');
  assert.equal(triggers[0].delivery, 'reject-1');

  // If allowSelfWakeMarkers is disabled (multi-account strict mode), self-authored c1 is ignored
  const strictTriggers = evaluateEventTriggers(
    { ...subWorker, rules: { ...subWorker.rules, allowSelfWakeMarkers: false } },
    item,
    events,
    { selfLogin: 'yuec' }
  );
  assert.equal(strictTriggers.length, 0);
});

test('sortCandidatesByPriority sorts P0 > P1 > P2 > P3 > unranked, then older updated_at', () => {
  const sorted = sortCandidatesByPriority([
    { item: { number: 1, priority_rank: 2, updated_at_ms: 100 } },
    { item: { number: 2, priority_rank: 99, updated_at_ms: 50 } },
    { item: { number: 3, priority_rank: 0, updated_at_ms: 500 } },
    { item: { number: 4, priority_rank: 0, updated_at_ms: 200 } },
    { item: { number: 5, priority_rank: 1, updated_at_ms: 10 } },
  ]);
  assert.deepEqual(
    sorted.map((c) => c.item.number),
    [4, 3, 5, 1, 2]
  );
});

test('matchAllOpen matches label-less open items by itemKinds while respecting excludeLabels and preserving default false', () => {
  // Default (matchAllOpen false/omitted) returns false when no labels configured
  assert.equal(
    matchesLabelCompoundRule(
      { kind: 'issue', state: 'open', labels: [] },
      { itemKinds: ['issue'], allLabels: [], anyLabels: [], excludeLabels: [] }
    ),
    false
  );

  const coderRule = {
    itemKinds: ['issue'],
    matchAllOpen: true,
    allLabels: [],
    anyLabels: [],
    excludeLabels: ['blocked', 'wontfix', '叫停'],
  };
  assert.equal(matchesLabelCompoundRule({ kind: 'issue', state: 'open', labels: [] }, coderRule), true);
  assert.equal(matchesLabelCompoundRule({ kind: 'pr', state: 'open', labels: [] }, coderRule), false);
  assert.equal(matchesLabelCompoundRule({ kind: 'issue', state: 'closed', labels: [] }, coderRule), false);
  assert.equal(
    matchesLabelCompoundRule({ kind: 'issue', state: 'open', labels: ['blocked'] }, coderRule),
    false
  );

  const reviewerRule = {
    itemKinds: ['pr'],
    matchAllOpen: true,
    allLabels: [],
    anyLabels: [],
    excludeLabels: ['wip'],
  };
  assert.equal(matchesLabelCompoundRule({ kind: 'pr', state: 'open', labels: [] }, reviewerRule), true);
  assert.equal(matchesLabelCompoundRule({ kind: 'issue', state: 'open', labels: [] }, reviewerRule), false);
  assert.equal(matchesLabelCompoundRule({ kind: 'pr', state: 'open', labels: ['wip'] }, reviewerRule), false);
});
