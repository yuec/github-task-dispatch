import { optionalScopeKey } from './coordination.mjs';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export const AUDIT_RULE_REASON_WHITELIST = Object.freeze([
  'stage_enter',
  'stage_reentry',
  'lease_expired_retry',
  'session_dead',
  'mention',
  'human_reply',
  'other',
]);

/**
 * Normalize raw `dispatch_log.rule_reason` to a strict whitelist so handles,
 * keywords, or raw `matched_reason` text never leak into status telemetry.
 */
export function normalizeAuditRuleReason(rawReason) {
  const val = String(rawReason || '').trim().toLowerCase();
  if (!val) return 'other';
  if (val === 'stage_enter') return 'stage_enter';
  if (val === 'stage_reentry') return 'stage_reentry';
  if (val === 'lease_expired_retry') return 'lease_expired_retry';
  if (val === 'session_dead' || val === 'session_dead_retry') return 'session_dead';
  if (val === 'human_reply' || /^channel:[^:]+:human_reply$/.test(val)) return 'human_reply';
  if (
    val === 'mention' ||
    val.startsWith('mention:') ||
    val.startsWith('mention:@') ||
    /^channel:[^:]+:mention(?:[:@]|$)/.test(val)
  ) {
    return 'mention';
  }
  return 'other';
}

export function createEmptyUnconfirmedDeliveriesSummary() {
  return {
    total: 0,
    last24h: 0,
    byHost: {},
    byUnit: {},
    byRuleReason: {},
    ageBuckets: {
      lt1h: 0,
      h1To24: 0,
      gt24h: 0,
    },
    oldestAt: 0,
    latestAt: 0,
  };
}

function incrementCount(map, key) {
  map[key] = (map[key] || 0) + 1;
}

function toSortedPlainObject(map) {
  const out = {};
  for (const key of Object.keys(map).sort()) {
    out[key] = map[key];
  }
  return out;
}

/**
 * Compute a read-only, sanitized breakdown of `dispatch_log` rows in
 * `'unconfirmed'` status, optionally scoped to a single `scopeKey`.
 */
export function summarizeUnconfirmedDeliveries(conn, opts = {}) {
  const scopeKey = optionalScopeKey(opts, 'summarizeUnconfirmedDeliveries');
  const rawNowMs = opts && typeof opts === 'object' ? opts.nowMs : undefined;
  const refNowMs =
    rawNowMs !== undefined && rawNowMs !== null && Number.isFinite(Number(rawNowMs))
      ? Number(rawNowMs)
      : Date.now();

  const baseSql = `
    SELECT
      COALESCE(NULLIF(TRIM(claimed_host_id), ''), NULLIF(TRIM(target_host_id), ''), 'local') AS host_id,
      unit,
      rule_reason,
      created_at
    FROM dispatch_log
    WHERE status = 'unconfirmed'
  `;
  const rows = scopeKey
    ? conn.prepare(`${baseSql} AND scope_key = ?`).all(scopeKey)
    : conn.prepare(baseSql).all();

  if (!rows.length) {
    return createEmptyUnconfirmedDeliveriesSummary();
  }

  const byHost = Object.create(null);
  const byUnit = Object.create(null);
  const byRuleReason = Object.create(null);
  let total = 0;
  let last24h = 0;
  let lt1h = 0;
  let h1To24 = 0;
  let gt24h = 0;
  let oldestAt = 0;
  let latestAt = 0;

  for (const row of rows) {
    const hostKey = String(row.host_id || '').trim() || 'local';
    const unitKey = String(row.unit || '').trim() || 'unknown';
    const reasonKey = normalizeAuditRuleReason(row.rule_reason);
    const createdAt = Number(row.created_at || 0);

    incrementCount(byHost, hostKey);
    incrementCount(byUnit, unitKey);
    incrementCount(byRuleReason, reasonKey);

    if (total === 0) {
      oldestAt = createdAt;
      latestAt = createdAt;
    } else {
      if (createdAt < oldestAt) oldestAt = createdAt;
      if (createdAt > latestAt) latestAt = createdAt;
    }
    total += 1;

    const ageMs = refNowMs - createdAt;
    if (ageMs < HOUR_MS) {
      lt1h += 1;
      last24h += 1;
    } else if (ageMs <= DAY_MS) {
      h1To24 += 1;
      last24h += 1;
    } else {
      gt24h += 1;
    }
  }

  return {
    total,
    last24h,
    byHost: toSortedPlainObject(byHost),
    byUnit: toSortedPlainObject(byUnit),
    byRuleReason: toSortedPlainObject(byRuleReason),
    ageBuckets: {
      lt1h,
      h1To24,
      gt24h,
    },
    oldestAt,
    latestAt,
  };
}
