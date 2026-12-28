import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DispatchDb } from '../src/shared/db.mjs';
import {
  DEFAULT_MAX_REWORK,
  detectMisplacedPrWorkSignals,
  evaluateEventTriggers,
  evaluateLabelTransition,
  matchesLabelCompoundRule,
  resetReworkCounter,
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
    assert.equal(t1.eventKey, 'rule:sub:worker:github.com|default|acme/repo#77:e1');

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
    assert.equal(t4.eventKey, 'rule:sub:worker:github.com|default|acme/repo#77:e2');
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

test('maxRework defaults to 3 for worker/judge/sensor, trips on e5, and stays active without re-triggering', () => {
  assert.equal(DEFAULT_MAX_REWORK, 3);
  for (const [role, stage] of [
    ['worker', 'stage:work'],
    ['judge', 'stage:judge'],
    ['sensor', 'stage:sensor'],
  ]) {
    const { db, cleanup } = createTempDb();
    try {
      const sub = {
        id: `sub:acme__repo:${role}`,
        unit: role.toUpperCase(),
        role,
        routeMode: 'ephemeral',
        model: 'inherit',
        rules: {
          itemKinds: ['issue'],
          allLabels: [stage],
          anyLabels: [],
          excludeLabels: ['stage:blocked'],
        },
      };
      const baseItem = { repo: 'acme/repo', number: 88, kind: 'issue', state: 'open' };

      // e1 (initial) + e2, e3, e4 (3 reworks) all trigger cleanly
      for (let epoch = 1; epoch <= 4; epoch++) {
        const enter = evaluateLabelTransition(db, sub, { ...baseItem, labels: [stage] }, epoch * 1000);
        assert.equal(enter.triggered, true, `${role} e${epoch} should trigger`);
        assert.equal(enter.circuitBroken, false);
        assert.equal(enter.epoch, epoch);
        assert.equal(enter.reworkCount, epoch - 1);
        assert.equal(enter.reason, epoch === 1 ? 'stage_enter' : 'stage_reentry');

        const exit = evaluateLabelTransition(db, sub, { ...baseItem, labels: ['stage:other'] }, epoch * 1000 + 500);
        assert.equal(exit.exited, true);
      }

      // e5 (4th rework -> reworkCount = 4 > 3) trips circuit breaker fail-closed
      const broken = evaluateLabelTransition(db, sub, { ...baseItem, labels: [stage] }, 5000);
      assert.equal(broken.triggered, false);
      assert.equal(broken.circuitBroken, true);
      assert.equal(broken.epoch, 5);
      assert.equal(broken.reworkCount, 4);
      assert.equal(broken.maxRework, 3);
      assert.equal(broken.reason, 'rework_limit_exceeded');
      assert.equal(broken.eventKey, `rule:${sub.id}:github.com|default|acme/repo#88:e5`);

      // label_epochs is marked active=1 and dispatch_log records circuit_broken
      const epochRow = db.getLabelEpoch(sub.id, 'github.com|default|acme/repo', 88, 'stage_rule');
      assert.equal(epochRow.is_active, 1);
      assert.equal(epochRow.epoch, 5);
      const logRow = db.getDispatchByEventKey(broken.eventKey);
      assert.ok(logRow);
      assert.equal(logRow.status, 'circuit_broken');
      assert.equal(logRow.rule_reason, 'rework_limit_exceeded');

      // Subsequent poll tick while still matching does NOT re-trigger circuitBroken
      const steady = evaluateLabelTransition(db, sub, { ...baseItem, labels: [stage] }, 6000);
      assert.equal(steady.triggered, false);
      assert.equal(steady.circuitBroken, false);
      assert.equal(steady.reason, 'still_active');
    } finally {
      cleanup();
    }
  }
});

test('control role is exempt from maxRework and custom rules.maxRework overrides threshold', () => {
  const { db, cleanup } = createTempDb();
  try {
    const controlSub = {
      id: 'sub:acme__repo:control',
      unit: 'Control',
      role: 'control',
      rules: {
        itemKinds: ['issue'],
        allLabels: [],
        anyLabels: ['stage:blocked'],
        excludeLabels: ['叫停'],
        maxRework: 1, // even if set on control, control remains exempt
      },
    };
    const item = { repo: 'acme/repo', number: 91, kind: 'issue', state: 'open' };
    for (let epoch = 1; epoch <= 7; epoch++) {
      const enter = evaluateLabelTransition(db, controlSub, { ...item, labels: ['stage:blocked'] }, epoch * 1000);
      assert.equal(enter.triggered, true, `control e${epoch} must not circuit-break`);
      assert.equal(enter.circuitBroken, false);
      const exit = evaluateLabelTransition(db, controlSub, { ...item, labels: ['stage:work'] }, epoch * 1000 + 500);
      assert.equal(exit.exited, true);
    }

    // Custom maxRework = 2 allows e1, e2, e3 and breaks on e4
    const customWorker = {
      id: 'sub:acme__repo:worker-custom',
      unit: 'Worker',
      role: 'worker',
      rules: {
        itemKinds: ['issue'],
        allLabels: ['stage:work'],
        anyLabels: [],
        excludeLabels: ['stage:blocked'],
        maxRework: 2,
      },
    };
    for (let epoch = 1; epoch <= 3; epoch++) {
      const enter = evaluateLabelTransition(db, customWorker, { ...item, labels: ['stage:work'] }, epoch * 1000);
      assert.equal(enter.triggered, true);
      evaluateLabelTransition(db, customWorker, { ...item, labels: ['stage:judge'] }, epoch * 1000 + 500);
    }
    const broken = evaluateLabelTransition(db, customWorker, { ...item, labels: ['stage:work'] }, 4000);
    assert.equal(broken.triggered, false);
    assert.equal(broken.circuitBroken, true);
    assert.equal(broken.epoch, 4);
    assert.equal(broken.reworkCount, 3);
    assert.equal(broken.maxRework, 2);

    // Explicit reset allows fresh e5 dispatch (monotonic eventKey, reworkCount=0)
    resetReworkCounter(db, { subscriptionId: customWorker.id, scopeKey: 'github.com|default|acme/repo', repo: 'acme/repo', number: 91, nowMs: 4500 });
    const resumed = evaluateLabelTransition(db, customWorker, { ...item, labels: ['stage:work'] }, 5000);
    assert.equal(resumed.triggered, true);
    assert.equal(resumed.circuitBroken, false);
    assert.equal(resumed.epoch, 5);
    assert.equal(resumed.reworkCount, 0);
    assert.equal(resumed.eventKey, `rule:${customWorker.id}:github.com|default|acme/repo#91:e5`);
  } finally {
    cleanup();
  }
});

test('detectMisplacedPrWorkSignals catches stage:work and wake:worker/wake:coder on open PRs while respecting custom pr itemKinds', () => {
  const defaultSubs = [
    {
      id: 'sub:acme__repo:worker-pool',
      role: 'worker',
      enabled: true,
      rules: {
        itemKinds: ['issue'],
        allLabels: ['stage:work'],
        wakeAgentIds: ['worker'],
      },
    },
    {
      id: 'sub:acme__repo:judge',
      role: 'judge',
      enabled: true,
      rules: {
        itemKinds: ['issue', 'pr'],
        allLabels: ['stage:judge'],
        wakeAgentIds: ['judge'],
      },
    },
    {
      id: 'sub:acme__repo:reviewer',
      role: 'judge',
      enabled: true,
      rules: {
        itemKinds: ['pr'],
        matchAllOpen: true,
        allLabels: [],
        anyLabels: [],
        wakeAgentIds: ['reviewer', 'judge'],
      },
    },
  ];

  // 1. Open PR with stage:work + wake:worker -> detected even though Reviewer matches PRs
  const prWork = {
    repo: 'acme/repo',
    number: 145,
    kind: 'pr',
    state: 'open',
    labels: ['stage:work', 'rc:code'],
  };
  const prEvents = [
    {
      event_uid: 'rev-1',
      body: '<!-- wake:worker:rework from=Judge -->\n请修复测试',
    },
    {
      event_uid: 'c-coder',
      body: '<!-- wake:coder:retry from=Reviewer -->\n请补齐边界',
    },
  ];
  const res = detectMisplacedPrWorkSignals(prWork, prEvents, defaultSubs);
  assert.ok(res);
  assert.equal(res.hasStageWorkLabel, true);
  assert.equal(res.misplacedWakeMarkers.length, 2);
  assert.deepEqual(
    res.misplacedWakeMarkers.map((m) => `${m.eventUid}:${m.agentId}`),
    ['c-coder:coder', 'rev-1:worker']
  );

  // 2. Closed PR -> null (no alert)
  assert.equal(
    detectMisplacedPrWorkSignals({ ...prWork, state: 'closed' }, prEvents, defaultSubs),
    null
  );

  // 3. Issue (not PR) -> null (valid single-entity target)
  assert.equal(
    detectMisplacedPrWorkSignals({ ...prWork, kind: 'issue' }, prEvents, defaultSubs),
    null
  );

  // 4. Consumed wake marker & self-authored from=Worker are ignored
  const resConsumed = detectMisplacedPrWorkSignals(
    { ...prWork, labels: [] },
    [
      { event_uid: 'rev-1', body: '<!-- wake:worker:rework from=Judge -->' },
      { event_uid: 'self-1', body: '<!-- wake:worker:self from=Worker-A -->\n【Worker-A】自检' },
    ],
    defaultSubs,
    { isWakeConsumed: (ev) => ev.event_uid === 'rev-1' }
  );
  assert.equal(resConsumed, null);

  // 5. Custom worker subscription explicitly configured with itemKinds: ['issue', 'pr'] -> no false alarm
  const customPrWorkerSubs = [
    {
      id: 'sub:acme__repo:worker-pool',
      role: 'worker',
      enabled: true,
      rules: {
        itemKinds: ['issue', 'pr'],
        allLabels: ['stage:work'],
        wakeAgentIds: ['worker', 'coder'],
      },
    },
  ];
  assert.equal(detectMisplacedPrWorkSignals(prWork, prEvents, customPrWorkerSubs), null);
});

test('evaluateEventTriggers suppresses stale wake_marker via wakeMinCreatedAtMs while preserving @mention and newer wakes', () => {
  const item = { repo: 'acme/repo', number: 291, kind: 'issue', state: 'open', labels: ['stage:judge'] };
  const subWorker = {
    id: 'sub:worker',
    unit: 'Worker',
    rules: {
      itemKinds: ['issue'],
      excludeLabels: ['stage:blocked'],
      wakeAgentIds: ['worker'],
      watchMentions: ['worker-bot'],
      allowSelfWakeMarkers: true,
    },
  };
  const subControl = {
    id: 'sub:control',
    unit: 'Control',
    rules: {
      itemKinds: ['issue'],
      excludeLabels: ['叫停'],
      wakeAgentIds: ['control'],
      allowSelfWakeMarkers: true,
    },
  };

  const transitionSecMs = 1_798_427_219_000;
  const events = [
    {
      event_uid: 'ev-before',
      author_login: 'judge-user',
      body: '<!-- wake:worker:rework from=Judge -->\nplease fix',
      created_at_ms: transitionSecMs - 1000,
    },
    {
      event_uid: 'ev-same-sec',
      author_login: 'judge-user',
      body: '<!-- wake:worker:same-sec from=Judge -->\n@worker-bot check',
      created_at_ms: transitionSecMs,
    },
    {
      event_uid: 'ev-followup',
      author_login: 'control-user',
      body: '<!-- wake:worker:followup from=Control -->\nnew instruction',
      created_at_ms: transitionSecMs + 1000,
    },
    {
      event_uid: 'ev-ctrl',
      author_login: 'worker-user',
      body: '<!-- wake:control:clarify from=Worker-B -->\nneed confirmation',
      created_at_ms: transitionSecMs,
    },
  ];

  // wakeMinCreatedAtMs suppresses <= boundary wake_markers (including exact same-second boundary),
  // preserves @mention on the same-second event, and allows strictly newer wake_marker.
  const workerTriggers = evaluateEventTriggers(subWorker, item, events, {
    wakeMinCreatedAtMs: transitionSecMs,
  });
  assert.deepEqual(
    workerTriggers.map((t) => `${t.kind}:${t.eventUid}:${t.delivery || t.mentionHandle}`),
    ['mention:ev-same-sec:worker-bot', 'wake_marker:ev-followup:followup']
  );

  // Cross-stage Control wake with wakeMinCreatedAtMs=0 still fires normally
  const controlTriggers = evaluateEventTriggers(subControl, { ...item, labels: ['stage:work'] }, events, {
    wakeMinCreatedAtMs: 0,
  });
  assert.deepEqual(
    controlTriggers.map((t) => `${t.kind}:${t.eventUid}:${t.delivery}`),
    ['wake_marker:ev-ctrl:clarify']
  );
});

test('evaluateLabelTransition preserves stage_rule_enter across stage_exit and resets it on resetReworkCounter', () => {
  const { db, cleanup } = createTempDb();
  try {
    const scopeKey = 'github.com|default|acme/repo';
    const sub = {
      id: 'sub:control',
      repo: 'acme/repo',
      unit: 'Control',
      role: 'control',
      rules: { itemKinds: ['issue'], allLabels: ['stage:spec'], excludeLabels: ['叫停'] },
    };

    const tEnter = 1_798_427_000_000;
    const enterRes = evaluateLabelTransition(
      db,
      sub,
      { scope_key: scopeKey, repo: 'acme/repo', number: 291, kind: 'issue', state: 'open', labels: ['stage:spec'] },
      tEnter
    );
    assert.equal(enterRes.triggered, true);
    assert.equal(db.getLabelEpoch(sub.id, scopeKey, 291, 'stage_rule').last_transition_at, tEnter);
    assert.equal(db.getLabelEpoch(sub.id, scopeKey, 291, 'stage_rule_enter').last_transition_at, tEnter);

    // Exiting stage:spec updates stage_rule (is_active=0, last_transition_at=tExit) WITHOUT overwriting stage_rule_enter
    const tExit = tEnter + 20_000;
    const exitRes = evaluateLabelTransition(
      db,
      sub,
      { scope_key: scopeKey, repo: 'acme/repo', number: 291, kind: 'issue', state: 'open', labels: ['stage:work'] },
      tExit
    );
    assert.equal(exitRes.exited, true);
    const stageRuleAfterExit = db.getLabelEpoch(sub.id, scopeKey, 291, 'stage_rule');
    const stageEnterAfterExit = db.getLabelEpoch(sub.id, scopeKey, 291, 'stage_rule_enter');
    assert.equal(stageRuleAfterExit.is_active, 0);
    assert.equal(stageRuleAfterExit.last_transition_at, tExit);
    assert.equal(stageEnterAfterExit.is_active, 1);
    assert.equal(stageEnterAfterExit.last_transition_at, tEnter);

    // Resetting rework counter resets stage_rule_enter alongside stage_rule
    const tReset = tExit + 5_000;
    resetReworkCounter(db, { subscriptionId: sub.id, scopeKey, repo: 'acme/repo', number: 291, nowMs: tReset });
    assert.equal(db.getLabelEpoch(sub.id, scopeKey, 291, 'stage_rule_enter').is_active, 0);
    assert.equal(db.getLabelEpoch(sub.id, scopeKey, 291, 'stage_rule_enter').last_transition_at, tReset);
  } finally {
    cleanup();
  }
});
