import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDefaultConfig } from '../src/shared/config.mjs';
import {
  DispatchDb,
  summarizeUnconfirmedDeliveries,
} from '../src/shared/db.mjs';
import { AUDIT_RULE_REASON_WHITELIST } from '../src/shared/db/delivery-audit.mjs';
import {
  opStatus,
  readUnconfirmedDeliveries,
  readUnconfirmedDeliveriesSummary,
} from '../src/shared/operations/status.mjs';
import { buildIsolatedEnv, createMockHostAdapter } from './helpers/env-isolation.mjs';

const SCOPE_A = 'github.com|ghacct:acct-a|owner/repo-a';
const SCOPE_B = 'github.com|ghacct:acct-b|owner/repo-b';

const FORBIDDEN_FIELDS = [
  'repo',
  'scope_key',
  'detail',
  'prompt_preview',
  'target_conversation_id',
  'conversation_id',
  'delivery_id',
  'event_key',
];

function createTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-delivery-audit-'));
  const db = new DispatchDb(path.join(dir, 'dispatch.db'));
  return {
    db,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function seedDispatch(
  db,
  {
    eventKey,
    scopeKey = SCOPE_A,
    repo = 'owner/repo-a',
    number = 1,
    unit = 'Worker-A',
    ruleReason = 'stage_enter',
    status = 'unconfirmed',
    targetHostId = '',
    claimedHostId = '',
    detail = 'sensitive detail payload',
    promptPreview = 'sensitive prompt preview',
    targetConversationId = 'conv-secret-123',
    deliveryId = 'deliv-secret-456',
    createdAt,
    updatedAt = createdAt,
  }
) {
  db.claimDispatchEvent({
    eventKey,
    subscriptionId: `sub:${repo.replace('/', '__')}:worker`,
    scopeKey,
    repo,
    number,
    unit,
    targetHostId,
    ruleReason,
    promptPreview,
    nowMs: createdAt,
  });
  db.updateDispatchStatus(
    eventKey,
    status,
    {
      detail,
      targetConversationId,
      deliveryId,
      promptPreview,
      claimedHostId,
    },
    updatedAt
  );
}

test('summarizeUnconfirmedDeliveries returns zeroed structure when no unconfirmed rows exist', () => {
  const { db, cleanup } = createTempDb();
  try {
    const nowMs = 1_760_000_000_000;
    seedDispatch(db, {
      eventKey: 'evt-sent-only',
      status: 'sent',
      createdAt: nowMs - 10_000,
    });
    seedDispatch(db, {
      eventKey: 'evt-failed-only',
      status: 'failed',
      createdAt: nowMs - 20_000,
    });

    const emptyGlobal = db.summarizeUnconfirmedDeliveries({ nowMs });
    assert.deepEqual(emptyGlobal, {
      total: 0,
      last24h: 0,
      byHost: {},
      byUnit: {},
      byRuleReason: {},
      ageBuckets: { lt1h: 0, h1To24: 0, gt24h: 0 },
      oldestAt: 0,
      latestAt: 0,
    });
    assert.equal(db.countUnconfirmedDeliveries(), 0);

    const emptyScoped = summarizeUnconfirmedDeliveries(db.conn, { scopeKey: SCOPE_A, nowMs });
    assert.deepEqual(emptyScoped, emptyGlobal);
  } finally {
    cleanup();
  }
});

test('summarizeUnconfirmedDeliveries aggregates host fallback, unit, rule_reason whitelist, created_at age buckets, and strips sensitive fields', () => {
  const { db, cleanup } = createTempDb();
  try {
    const nowMs = 1_760_100_000_000;
    const HOUR_MS = 3_600_000;
    const DAY_MS = 86_400_000;

    // 1) lt1h: claimedHostId overrides targetHostId, mention:@handle normalized to 'mention'
    seedDispatch(db, {
      eventKey: 'evt-a1-secret-key',
      scopeKey: SCOPE_A,
      repo: 'owner/repo-a',
      number: 101,
      unit: 'Worker-A',
      ruleReason: 'mention:@alice_secret_handle',
      targetHostId: 'antigravity',
      claimedHostId: 'codex',
      detail: 'secret-detail-alpha',
      promptPreview: 'secret-prompt-alpha',
      targetConversationId: 'conv-secret-alpha',
      deliveryId: 'deliv-secret-alpha',
      createdAt: nowMs - (HOUR_MS - 1),
      updatedAt: nowMs - 10,
    });

    // 2) exact 1h -> h1To24, targetHostId fallback when claimedHostId is empty, channel matched_reason keyword stripped
    seedDispatch(db, {
      eventKey: 'evt-a2-secret-key',
      scopeKey: SCOPE_A,
      repo: 'owner/repo-a',
      number: 102,
      unit: 'Control',
      ruleReason: 'channel:slack:keyword:top_secret_phrase',
      targetHostId: 'antigravity',
      claimedHostId: '',
      detail: 'secret-detail-beta',
      promptPreview: 'secret-prompt-beta',
      targetConversationId: 'conv-secret-beta',
      deliveryId: 'deliv-secret-beta',
      createdAt: nowMs - HOUR_MS,
      updatedAt: nowMs - 5,
    });

    // 3) exact 24h -> h1To24, both host ids empty -> 'local', session_dead_retry -> 'session_dead'
    seedDispatch(db, {
      eventKey: 'evt-a3-secret-key',
      scopeKey: SCOPE_A,
      repo: 'owner/repo-a',
      number: 103,
      unit: 'Judge',
      ruleReason: 'session_dead_retry',
      targetHostId: '',
      claimedHostId: '',
      createdAt: nowMs - DAY_MS,
      updatedAt: nowMs - 2,
    });

    // 4) > 24h -> gt24h, even though updatedAt is recent (proves created_at baseline!)
    seedDispatch(db, {
      eventKey: 'evt-a4-secret-key',
      scopeKey: SCOPE_A,
      repo: 'owner/repo-a',
      number: 104,
      unit: 'Worker-A',
      ruleReason: 'stage_reentry',
      targetHostId: 'deepseek-harness',
      claimedHostId: '',
      createdAt: nowMs - (DAY_MS + 1),
      updatedAt: nowMs - 1,
    });

    // 5) channel mention & human_reply & custom matched_reason
    seedDispatch(db, {
      eventKey: 'evt-a5-secret-key',
      scopeKey: SCOPE_A,
      repo: 'owner/repo-a',
      number: 105,
      unit: '',
      ruleReason: 'channel:slack:mention:<@U_PRIVATE_BOT>',
      createdAt: nowMs - 500,
    });
    seedDispatch(db, {
      eventKey: 'evt-a6-secret-key',
      scopeKey: SCOPE_A,
      repo: 'owner/repo-a',
      number: 106,
      unit: 'Control',
      ruleReason: 'human_reply',
      createdAt: nowMs - 120_000,
    });

    // 6) Second repo (SCOPE_B) row that must NOT leak into SCOPE_A summary
    seedDispatch(db, {
      eventKey: 'evt-b1-secret-key',
      scopeKey: SCOPE_B,
      repo: 'owner/repo-b',
      number: 201,
      unit: 'Worker-B',
      ruleReason: 'lease_expired_retry',
      targetHostId: 'codex',
      createdAt: nowMs - 10_000,
    });

    // 7) Non-unconfirmed row in SCOPE_A must be ignored
    seedDispatch(db, {
      eventKey: 'evt-a-sent',
      scopeKey: SCOPE_A,
      repo: 'owner/repo-a',
      number: 107,
      unit: 'Worker-A',
      ruleReason: 'stage_enter',
      status: 'sent',
      createdAt: nowMs - 10_000,
    });

    const summaryA = db.summarizeUnconfirmedDeliveries({ scopeKey: SCOPE_A, nowMs });
    assert.deepEqual(Object.keys(summaryA).sort(), [
      'ageBuckets',
      'byHost',
      'byRuleReason',
      'byUnit',
      'last24h',
      'latestAt',
      'oldestAt',
      'total',
    ]);
    assert.equal(summaryA.total, 6);
    assert.equal(summaryA.total, db.countUnconfirmedDeliveries({ scopeKey: SCOPE_A }));
    assert.equal(summaryA.last24h, 5);
    assert.deepEqual(summaryA.ageBuckets, {
      lt1h: 3,
      h1To24: 2,
      gt24h: 1,
    });
    assert.equal(
      summaryA.ageBuckets.lt1h + summaryA.ageBuckets.h1To24 + summaryA.ageBuckets.gt24h,
      summaryA.total
    );
    assert.equal(summaryA.oldestAt, nowMs - (DAY_MS + 1));
    assert.equal(summaryA.latestAt, nowMs - 500);
    assert.deepEqual(summaryA.byHost, {
      antigravity: 1,
      codex: 1,
      'deepseek-harness': 1,
      local: 3,
    });
    assert.deepEqual(summaryA.byUnit, {
      Control: 2,
      Judge: 1,
      'Worker-A': 2,
      unknown: 1,
    });
    assert.deepEqual(summaryA.byRuleReason, {
      human_reply: 1,
      mention: 2,
      other: 1,
      session_dead: 1,
      stage_reentry: 1,
    });
    for (const reasonKey of Object.keys(summaryA.byRuleReason)) {
      assert.equal(AUDIT_RULE_REASON_WHITELIST.includes(reasonKey), true);
    }

    // Negative / sanitization checks on scoped summary
    const serializedA = JSON.stringify(summaryA);
    for (const forbidden of FORBIDDEN_FIELDS) {
      assert.equal(Object.prototype.hasOwnProperty.call(summaryA, forbidden), false);
      assert.equal(serializedA.includes(forbidden), false, `must not leak key ${forbidden}`);
    }
    for (const secretText of [
      'alice_secret_handle',
      'top_secret_phrase',
      'U_PRIVATE_BOT',
      'secret-detail-alpha',
      'secret-prompt-alpha',
      'conv-secret-alpha',
      'deliv-secret-alpha',
      'evt-a1-secret-key',
      'owner/repo-a',
      'owner/repo-b',
      'Worker-B',
      SCOPE_A,
      SCOPE_B,
    ]) {
      assert.equal(serializedA.includes(secretText), false, `must not leak "${secretText}"`);
    }

    // Global summary includes both SCOPE_A (6) and SCOPE_B (1)
    const summaryGlobal = db.summarizeUnconfirmedDeliveries({ nowMs });
    assert.equal(summaryGlobal.total, 7);
    assert.equal(summaryGlobal.total, db.countUnconfirmedDeliveries());
    assert.equal(summaryGlobal.last24h, 6);
    assert.equal(summaryGlobal.byHost.codex, 2);
    assert.equal(summaryGlobal.byUnit['Worker-B'], 1);
    assert.equal(summaryGlobal.byRuleReason.lease_expired_retry, 1);

    // Schema v8 bare repo filter must still be rejected
    assert.throws(
      () => db.summarizeUnconfirmedDeliveries({ repo: 'owner/repo-a', nowMs }),
      /bare "repo" filter is unsupported/i
    );
  } finally {
    cleanup();
  }
});

test('readUnconfirmedDeliveriesSummary safely handles throwing/missing db without calling conn.prepare', () => {
  const throwingConnDb = {
    conn: {
      prepare() {
        throw new Error('direct conn.prepare must not be called');
      },
    },
  };
  assert.deepEqual(readUnconfirmedDeliveriesSummary(throwingConnDb, SCOPE_A), {
    total: 0,
    last24h: 0,
    byHost: {},
    byUnit: {},
    byRuleReason: {},
    ageBuckets: { lt1h: 0, h1To24: 0, gt24h: 0 },
    oldestAt: 0,
    latestAt: 0,
  });
  assert.deepEqual(readUnconfirmedDeliveriesSummary(null), {
    total: 0,
    last24h: 0,
    byHost: {},
    byUnit: {},
    byRuleReason: {},
    ageBuckets: { lt1h: 0, h1To24: 0, gt24h: 0 },
    oldestAt: 0,
    latestAt: 0,
  });
});

test('summarizeUnconfirmedDeliveries preserves __proto__ and prototype-named keys across JSON roundtrip', () => {
  const { db, cleanup } = createTempDb();
  try {
    const nowMs = 1_760_200_000_000;
    for (let i = 0; i < 6; i += 1) {
      seedDispatch(db, {
        eventKey: `evt-proto-norm-${i}`,
        scopeKey: SCOPE_A,
        repo: 'owner/repo-a',
        number: i + 1,
        unit: 'Worker-A',
        claimedHostId: 'codex',
        createdAt: nowMs - 1_000 - i,
      });
    }
    seedDispatch(db, {
      eventKey: 'evt-proto-special',
      scopeKey: SCOPE_A,
      repo: 'owner/repo-a',
      number: 99,
      unit: '__proto__',
      claimedHostId: '__proto__',
      createdAt: nowMs - 500,
    });

    const summary = db.summarizeUnconfirmedDeliveries({ scopeKey: SCOPE_A, nowMs });
    assert.equal(summary.total, 7);
    assert.equal(Object.prototype.hasOwnProperty.call(summary.byHost, '__proto__'), true);
    assert.equal(Object.prototype.hasOwnProperty.call(summary.byUnit, '__proto__'), true);
    assert.equal(Object.getOwnPropertyDescriptor(summary.byHost, '__proto__')?.value, 1);
    assert.equal(Object.getOwnPropertyDescriptor(summary.byUnit, '__proto__')?.value, 1);

    const roundtrip = JSON.parse(JSON.stringify(summary));
    const hostSum = Object.values(roundtrip.byHost).reduce((acc, n) => acc + n, 0);
    const unitSum = Object.values(roundtrip.byUnit).reduce((acc, n) => acc + n, 0);
    assert.equal(roundtrip.total, 7);
    assert.equal(hostSum, 7);
    assert.equal(unitSum, 7);
    assert.equal(Object.prototype.hasOwnProperty.call(roundtrip.byHost, '__proto__'), true);
    assert.equal(Object.prototype.hasOwnProperty.call(roundtrip.byUnit, '__proto__'), true);
    assert.equal(Object.getOwnPropertyDescriptor(roundtrip.byHost, '__proto__')?.value, 1);
    assert.equal(Object.getOwnPropertyDescriptor(roundtrip.byUnit, '__proto__')?.value, 1);
  } finally {
    cleanup();
  }
});

test('readUnconfirmedDeliveriesSummary and opStatus fail closed with sanitized error when summarizeUnconfirmedDeliveries throws', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-audit-err-'));
  const secretsPath = path.join(dir, 'secrets.json');
  fs.writeFileSync(secretsPath, '{}\n', 'utf8');
  const db = new DispatchDb(path.join(dir, 'dispatch.db'));
  try {
    const nowMs = 1_760_300_000_000;
    for (let i = 0; i < 6; i += 1) {
      seedDispatch(db, {
        eventKey: `evt-err-seed-${i}`,
        scopeKey: SCOPE_A,
        repo: 'owner/repo-a',
        number: i + 1,
        createdAt: nowMs - 1_000,
      });
    }
    assert.equal(readUnconfirmedDeliveries(db, SCOPE_A), 6);

    const errorCases = [
      {
        label: 'structured JSON error',
        message: JSON.stringify({
          detail: 'marker-detail',
          prompt_preview: 'marker-prompt',
          event_key: 'marker-event',
        }),
        code: 'SQLITE_CORRUPT',
        expectedMessage: 'Failed to read unconfirmedDeliveriesSummary (SQLITE_CORRUPT)',
        expectedCode: 'SQLITE_CORRUPT',
        forbidden: ['marker-detail', 'marker-prompt', 'marker-event', 'detail', 'prompt_preview', 'event_key'],
      },
      {
        label: 'multi-word detail error',
        message: 'detail=test message marker-end',
        code: 'SQLITE_CORRUPT',
        expectedMessage: 'Failed to read unconfirmedDeliveriesSummary (SQLITE_CORRUPT)',
        expectedCode: 'SQLITE_CORRUPT',
        forbidden: ['detail', 'test message marker-end', 'marker-end'],
      },
      {
        label: 'legacy mixed secrets error',
        message:
          "SQLITE_CORRUPT: query failed on /Users/alice/private/dispatch.db token=xoxb-mock-12345 detail=secret-detail-xyz repo=owner/repo-b scope=github.com|ghacct:acct-b|owner/repo-b 'secret-sql-val'",
        code: 'SQLITE_CORRUPT',
        expectedMessage: 'Failed to read unconfirmedDeliveriesSummary (SQLITE_CORRUPT)',
        expectedCode: 'SQLITE_CORRUPT',
        forbidden: [
          '/Users/alice/private/dispatch.db',
          'xoxb-mock-12345',
          'secret-detail-xyz',
          'owner/repo-b',
          'ghacct:acct-b',
          'secret-sql-val',
        ],
      },
      {
        label: 'unknown non-allowlisted error code',
        message: 'secret payload marker-unknown',
        code: 'CUSTOM_UNSAFE_CODE_MARKER',
        expectedMessage: 'Failed to read unconfirmedDeliveriesSummary',
        expectedCode: undefined,
        forbidden: ['CUSTOM_UNSAFE_CODE_MARKER', 'secret payload', 'marker-unknown'],
      },
    ];

    const cfg = createDefaultConfig();
    cfg.repos = [
      { id: `repo:${SCOPE_A}`, scopeKey: SCOPE_A, gitHost: 'github.com', githubAccountId: 'ghacct:acct-a', repo: 'owner/repo-a', enabled: true },
    ];
    const execOk = async () => ({ stdout: 'alice\n', stderr: '' });

    for (const testCase of errorCases) {
      db.summarizeUnconfirmedDeliveries = () => {
        const err = new Error(testCase.message);
        err.code = testCase.code;
        throw err;
      };

      const checkError = (err) => {
        assert.equal(err.message, testCase.expectedMessage, `${testCase.label}: fixed message mismatch`);
        assert.equal(err.code, testCase.expectedCode, `${testCase.label}: code mismatch`);
        for (const secret of testCase.forbidden) {
          assert.equal(err.message.includes(secret), false, `${testCase.label}: must not leak ${secret}`);
        }
        return true;
      };

      assert.throws(() => readUnconfirmedDeliveriesSummary(db, SCOPE_A, nowMs), checkError);
      assert.throws(() => readUnconfirmedDeliveriesSummary(db, '', nowMs), checkError);
      await assert.rejects(
        () =>
          opStatus(db, cfg, {
            scopeKey: SCOPE_A,
            secretsPath,
            execFn: execOk,
            hostAdapter: createMockHostAdapter({ execFn: execOk }),
            env: buildIsolatedEnv(),
          }),
        checkError
      );
      await assert.rejects(
        () =>
          opStatus(db, cfg, {
            secretsPath,
            execFn: execOk,
            hostAdapter: createMockHostAdapter({ execFn: execOk }),
            env: buildIsolatedEnv(),
          }),
        checkError
      );
    }
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readUnconfirmedDeliveriesSummary rejects invalid non-empty filters instead of widening to global', () => {
  const { db, cleanup } = createTempDb();
  try {
    const nowMs = 1_760_400_000_000;
    for (let i = 0; i < 8; i += 1) {
      seedDispatch(db, {
        eventKey: `evt-filter-${i}`,
        scopeKey: SCOPE_A,
        repo: 'owner/repo-a',
        number: i + 1,
        createdAt: nowMs - 1_000,
      });
    }

    assert.equal(readUnconfirmedDeliveriesSummary(db, '', nowMs).total, 8);
    assert.equal(readUnconfirmedDeliveriesSummary(db, SCOPE_A, nowMs).total, 8);

    for (const invalidFilter of ['not-a-repo', '   ', 'bad|scope', 'owner/repo/extra', 123]) {
      assert.throws(
        () => readUnconfirmedDeliveriesSummary(db, invalidFilter, nowMs),
        /Invalid unconfirmedDeliveriesSummary scope filter/i
      );
    }
  } finally {
    cleanup();
  }
});

test('opStatus keeps unconfirmedDeliveries and unconfirmedDeliveriesSummary.total consistent across concurrent writes in global and scoped views', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-audit-concurrent-'));
  const secretsPath = path.join(dir, 'secrets.json');
  fs.writeFileSync(secretsPath, '{}\n', 'utf8');
  const dbPath = path.join(dir, 'dispatch.db');
  const db1 = new DispatchDb(dbPath);
  const db2 = new DispatchDb(dbPath);
  try {
    const scopeA = 'github.com|default|owner/repo-a';
    const scopeB = 'github.com|default|owner/repo-b';
    const nowMs = Date.now();

    for (let i = 0; i < 5; i += 1) {
      seedDispatch(db1, {
        eventKey: `evt-conc-a-${i}`,
        scopeKey: scopeA,
        repo: 'owner/repo-a',
        number: i + 1,
        createdAt: nowMs - 10_000,
      });
    }
    seedDispatch(db1, {
      eventKey: 'evt-conc-b-1',
      scopeKey: scopeB,
      repo: 'owner/repo-b',
      number: 1,
      createdAt: nowMs - 10_000,
    });

    const cfg = createDefaultConfig();
    cfg.repos = [
      { id: 'repo:owner/repo-a', scopeKey: scopeA, repo: 'owner/repo-a', enabled: true },
      { id: 'repo:owner/repo-b', scopeKey: scopeB, repo: 'owner/repo-b', enabled: true },
    ];
    const execOk = async () => ({ stdout: 'alice\n', stderr: '' });
    const mockHostAdapter = createMockHostAdapter({ execFn: execOk });

    // 1) Global opStatus with interleaved db2 commit during read
    const origSummarize = db1.summarizeUnconfirmedDeliveries.bind(db1);
    let globalWriteTriggered = false;
    db1.summarizeUnconfirmedDeliveries = (opts) => {
      const result = origSummarize(opts);
      if (!globalWriteTriggered) {
        globalWriteTriggered = true;
        seedDispatch(db2, {
          eventKey: 'evt-conc-a-interleaved-global',
          scopeKey: scopeA,
          repo: 'owner/repo-a',
          number: 901,
          createdAt: nowMs - 100,
        });
      }
      return result;
    };

    const globalStatus = await opStatus(db1, cfg, {
      secretsPath,
      execFn: execOk,
      hostAdapter: mockHostAdapter,
      env: buildIsolatedEnv(),
    });
    assert.equal(globalWriteTriggered, true);
    assert.equal(globalStatus.unconfirmedDeliveries, 6);
    assert.equal(globalStatus.unconfirmedDeliveriesSummary.total, 6);
    assert.equal(globalStatus.unconfirmedDeliveries, globalStatus.unconfirmedDeliveriesSummary.total);

    // 2) Scoped opStatus with interleaved db2 commit during read
    let scopedWriteTriggered = false;
    db1.summarizeUnconfirmedDeliveries = (opts) => {
      const result = origSummarize(opts);
      if (!scopedWriteTriggered) {
        scopedWriteTriggered = true;
        seedDispatch(db2, {
          eventKey: 'evt-conc-a-interleaved-scoped',
          scopeKey: scopeA,
          repo: 'owner/repo-a',
          number: 902,
          createdAt: nowMs - 50,
        });
      }
      return result;
    };

    const scopedStatus = await opStatus(db1, cfg, {
      repo: 'owner/repo-a',
      secretsPath,
      execFn: execOk,
      hostAdapter: mockHostAdapter,
      env: buildIsolatedEnv(),
    });
    assert.equal(scopedWriteTriggered, true);
    assert.equal(scopedStatus.unconfirmedDeliveries, 6);
    assert.equal(scopedStatus.unconfirmedDeliveriesSummary.total, 6);
    assert.equal(scopedStatus.unconfirmedDeliveries, scopedStatus.unconfirmedDeliveriesSummary.total);

    // Original count helper semantics remain intact and see all 8 global / 7 scoped rows after commits
    assert.equal(readUnconfirmedDeliveries(db1), 8);
    assert.equal(readUnconfirmedDeliveries(db1, scopeA), 7);
  } finally {
    db2.close();
    db1.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
