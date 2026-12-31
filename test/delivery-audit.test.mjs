import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DispatchDb,
  summarizeUnconfirmedDeliveries,
} from '../src/shared/db.mjs';
import { AUDIT_RULE_REASON_WHITELIST } from '../src/shared/db/delivery-audit.mjs';
import { readUnconfirmedDeliveriesSummary } from '../src/shared/operations/status.mjs';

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
