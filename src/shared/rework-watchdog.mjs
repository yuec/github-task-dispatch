import fs from 'node:fs';
import path from 'node:path';
import { requireScopeParts } from './db/coordination.mjs';
import { redactSensitiveText } from './github-projects-helpers.mjs';
import { resolveScopeComponents } from './scope-key.mjs';

export const WATCHDOG_RETRY_EPOCH_KEY = 'stage_rule_watchdog_retries';
export const DEFAULT_LEASE_MAX_RETRIES = 2;
export const DEFAULT_MAX_TOTAL_WATCHDOG_RETRIES = 6;

const CONFIG_WARN_THROTTLE_MS = 60_000;
const CONFIG_WARN_MAX_KEYS = 200;
const configReadWarnLastAt = new Map();
let savepointSeq = 0;

function sanitizeConfigErrorDetail(err, resolvedRoot, localFile, factoryRel) {
  let raw = String(err?.message || err || 'unknown error').replace(/\s+/g, ' ').trim();
  if (localFile) raw = raw.replaceAll(localFile, factoryRel);
  if (resolvedRoot) raw = raw.replaceAll(resolvedRoot, '<repo>');
  raw = redactSensitiveText(raw);
  if (raw.length > 160) raw = `${raw.slice(0, 157)}...`;
  const code = String(err?.code || '').trim();
  return code && !raw.includes(code) ? `${code}: ${raw}` : raw;
}

function warnConfigReadFailure(repoConfig, localFile, factoryRel, detail) {
  const now = Date.now();
  const key = `${localFile}::${detail}`;
  const prev = configReadWarnLastAt.get(key);
  if (prev !== undefined && now >= prev && now - prev < CONFIG_WARN_THROTTLE_MS) {
    return;
  }
  if (configReadWarnLastAt.size >= CONFIG_WARN_MAX_KEYS) {
    const oldestKey = configReadWarnLastAt.keys().next().value;
    if (oldestKey !== undefined) configReadWarnLastAt.delete(oldestKey);
  }
  configReadWarnLastAt.set(key, now);
  const repoLabel = repoConfig?.repo ? `${repoConfig.repo} ` : '';
  console.warn(
    `[rework-watchdog] failed to read ${repoLabel}${factoryRel} (${detail}); using default lease retry limits`
  );
}

function readRepoFactoryConfig(repoConfig) {
  const localPath = String(repoConfig?.localPath || '').trim();
  if (!localPath) return null;
  const factoryRel =
    String(repoConfig?.factoryConfigPath || 'factory/config.json').trim() ||
    'factory/config.json';
  const resolvedRoot = path.resolve(localPath);
  const localFile = path.join(resolvedRoot, factoryRel);
  if (!fs.existsSync(localFile)) return null;
  try {
    return JSON.parse(fs.readFileSync(localFile, 'utf8'));
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    const detail = sanitizeConfigErrorDetail(err, resolvedRoot, localFile, factoryRel);
    warnConfigReadFailure(repoConfig, localFile, factoryRel, detail);
    return null;
  }
}

function isValidNonNegativeInteger(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * Resolve per-visit consecutive watchdog retry cap (`maxRetries`, default 2).
 */
export function resolveLeaseMaxRetries(cfg, repoConfig, explicitMaxRetries) {
  for (const candidate of [
    explicitMaxRetries,
    cfg?.leases?.maxRetries,
    cfg?.leaseMaxRetries,
    repoConfig?.leases?.maxRetries,
  ]) {
    if (candidate !== undefined && candidate !== null && candidate !== '') {
      const n = Number(candidate);
      if (Number.isFinite(n)) return Math.max(0, Math.floor(n));
    }
  }
  const parsed = readRepoFactoryConfig(repoConfig);
  const n = Number(parsed?.leases?.maxRetries);
  if (Number.isFinite(n)) return Math.max(0, Math.floor(n));
  return DEFAULT_LEASE_MAX_RETRIES;
}

/**
 * Resolve cross-visit cumulative watchdog retry cap (`maxTotalWatchdogRetries`, default 6).
 * Strictly requires non-negative integer; invalid or negative values fall back to default (never clamped to 0).
 */
export function resolveMaxTotalWatchdogRetries(cfg, repoConfig, explicitMax) {
  for (const candidate of [
    explicitMax,
    cfg?.leases?.maxTotalWatchdogRetries,
    cfg?.maxTotalWatchdogRetries,
    repoConfig?.leases?.maxTotalWatchdogRetries,
  ]) {
    if (isValidNonNegativeInteger(candidate)) {
      return candidate;
    }
  }
  const parsed = readRepoFactoryConfig(repoConfig);
  if (isValidNonNegativeInteger(parsed?.leases?.maxTotalWatchdogRetries)) {
    return parsed.leases.maxTotalWatchdogRetries;
  }
  return DEFAULT_MAX_TOTAL_WATCHDOG_RETRIES;
}

/**
 * Build unique dedup key for a lease watchdog event.
 */
export function buildWatchdogDedupKey({ scopeKey = '', repo = '', number, subscriptionId, unit, nonce }) {
  const cleanUnit = String(unit || 'unknown').trim() || 'unknown';
  const cleanNonce = String(nonce || 'no-nonce').trim() || 'no-nonce';
  const keyScope = scopeKey || resolveScopeComponents({ repo })?.scopeKey || repo;
  return `watchdog:${keyScope}#${number}:${subscriptionId}:${cleanUnit}:${cleanNonce}`;
}

/**
 * Resolve stable lease nonce with commentId/timestamp fallback.
 */
export function resolveLeaseNonce(lease) {
  return String(
    lease?.nonce || lease?.commentId || lease?.expiresAt || lease?.acquiredAt || 'no-nonce'
  ).trim();
}

/**
 * Read cumulative watchdog retry count from `label_epochs` (`stage_rule_watchdog_retries`).
 */
export function getWatchdogRetryCount(db, subscriptionId, scope, number) {
  const row = db.getLabelEpoch(subscriptionId, scope, number, WATCHDOG_RETRY_EPOCH_KEY);
  const n = Number(row?.epoch || 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Compute effective rework count after subtracting baseline and decoupled watchdog retries.
 */
export function computeEffectiveReworkCount({ nextEpoch, baseEpoch, watchdogRetries }) {
  const safeWatchdog = Math.max(0, Number(watchdogRetries || 0));
  const effectiveRunEpoch = Math.max(
    1,
    Number(nextEpoch || 0) - Number(baseEpoch || 0) - safeWatchdog
  );
  const reworkCount = Math.max(0, effectiveRunEpoch - 1);
  return { effectiveRunEpoch, reworkCount };
}

/**
 * Atomically persist `stage_rule`, `stage_rule_enter`, and `stage_rule_watchdog_retries`
 * inside a SQLite SAVEPOINT (or sequential setLabelEpoch fallback for mock DBs).
 */
export function recordWatchdogRetryEpochs(
  db,
  { subscriptionId, scope, number, prevEpoch, nextEpoch, nowMs = Date.now() }
) {
  const pEpoch = Number(prevEpoch || 0);
  const nEpoch = Number(nextEpoch || 0);
  const delta = pEpoch === 0 ? Math.max(1, nEpoch) : Math.max(1, nEpoch - pEpoch);

  const writeEpochs = () => {
    const prevWatchdog = getWatchdogRetryCount(db, subscriptionId, scope, number);
    const totalWatchdogRetries = prevWatchdog + delta;
    db.setLabelEpoch(
      subscriptionId,
      scope,
      number,
      'stage_rule',
      { isActive: true, epoch: nEpoch },
      nowMs
    );
    db.setLabelEpoch(
      subscriptionId,
      scope,
      number,
      'stage_rule_enter',
      { isActive: true, epoch: nEpoch },
      nowMs
    );
    db.setLabelEpoch(
      subscriptionId,
      scope,
      number,
      WATCHDOG_RETRY_EPOCH_KEY,
      { isActive: true, epoch: totalWatchdogRetries },
      nowMs
    );
    return totalWatchdogRetries;
  };

  if (typeof db?.conn?.exec === 'function' && typeof db?.conn?.prepare === 'function') {
    const spName = `sp_watchdog_retry_${++savepointSeq}`;
    db.conn.exec(`SAVEPOINT ${spName}`);
    try {
      const total = writeEpochs();
      db.conn.exec(`RELEASE SAVEPOINT ${spName}`);
      return total;
    } catch (err) {
      try {
        db.conn.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
      } finally {
        db.conn.exec(`RELEASE SAVEPOINT ${spName}`);
      }
      throw err;
    }
  }

  return writeEpochs();
}

function insertWatchdogLogInTx(conn, scopeParts, subscriptionId, number, entry, superseded, nowMs) {
  const cleanKey = String(entry?.dedupKey || '').trim();
  if (!cleanKey) return;
  conn
    .prepare(
      `INSERT INTO lease_watchdog_log (
         dedup_key, scope_key, git_host, account_id, repo, number, subscription_id, unit, slot, nonce,
         reason, action, retry_attempt, conversation_id, detail, superseded, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      cleanKey,
      scopeParts.scopeKey,
      scopeParts.gitHost,
      scopeParts.accountId,
      scopeParts.repo,
      Number(number),
      String(subscriptionId || '').trim(),
      String(entry?.unit || '').trim(),
      String(entry?.slot || 'default').trim() || 'default',
      String(entry?.nonce || '').trim(),
      String(entry?.reason || 'lease_expired').trim(),
      String(entry?.action || 'retry').trim(),
      Number(entry?.retryAttempt || 0),
      String(entry?.conversationId || '').trim(),
      String(entry?.detail || '').trim(),
      superseded ? 1 : 0,
      nowMs,
      nowMs
    );
}

/**
 * Atomically guard against duplicate/late/stale watchdog recovery and commit both
 * epoch counters and `lease_watchdog_log` in one SQLite transaction.
 */
export function classifyWatchdogDispatchOutcome(db, evKey, res) {
  const postLog =
    res.status === 'already_processed' && typeof db.getDispatchByEventKey === 'function'
      ? db.getDispatchByEventKey(evKey)
      : null;
  const inFlightClaimed =
    res.status === 'already_processed' &&
    (postLog
      ? postLog.status === 'claimed'
      : /\(claimed\)|claim race lost/i.test(String(res.reason || '')));
  const completedRecovery =
    res.status === 'already_processed' &&
    !inFlightClaimed &&
    (!postLog ||
      [
        'sent',
        'notified',
        'pending_pane',
        'pane_claimed',
        'queued',
        'started',
        'unconfirmed',
        'queued_busy',
        'unconfigured',
      ].includes(String(postLog.status || '')));
  const handled =
    res.dispatched === true ||
    Boolean(res.deliveryId) ||
    res.status === 'sent' ||
    res.status === 'notified' ||
    res.status === 'pending_pane' ||
    res.status === 'queued_busy' ||
    res.status === 'unconfigured' ||
    res.status === 'unconfirmed' ||
    completedRecovery ||
    (res.status === 'failed' && Number(res.nextRetryAt || 0) > 0);
  return { postLog, inFlightClaimed, handled };
}

export function buildWatchdogRecoverySummary({ reason, lease, conv, unit, slot, nonce, attempt, maxRetries }) {
  const detail =
    reason === 'session_dead'
      ? `会话疑似异常退出 (conversation=${conv?.id || ''}, runState=${conv?.runState || ''})`
      : `租约已过期 (expiresAt=${lease?.expiresAt || ''})`;
  return `上次租约超时/中断，先检查遗留 worktree 与未提交改动 (${detail}, unit=${unit}, slot=${slot}, nonce=${nonce}, retry=${attempt}/${maxRetries})`;
}

export function commitWatchdogRetryOutcome(
  db,
  {
    subscriptionId,
    scope,
    number,
    prevEpoch,
    nextEpoch,
    prevActive = true,
    expectedBaseEpoch = 0,
    expectedBaseAt = 0,
    watchdogEntry,
    nowMs = Date.now(),
  }
) {
  const num = Number(number);
  const ts = Number(nowMs) || Date.now();
  const cleanKey = String(watchdogEntry?.dedupKey || '').trim();

  const isStaleStageState = () => {
    const curStageRule = db.getLabelEpoch(subscriptionId, scope, num, 'stage_rule');
    const curEpoch = Number(curStageRule?.epoch || 0);
    const curActive = Boolean(curStageRule?.is_active);
    const curBaseRow = db.getLabelEpoch(subscriptionId, scope, num, 'stage_rule_rework_base');
    const curBaseEpoch = Number(curBaseRow?.epoch || 0);
    const curBaseAt = Number(curBaseRow?.last_transition_at || 0);
    const stageExited = Boolean(prevActive) && !curActive;
    const epochMoved = curEpoch !== Number(prevEpoch || 0);
    const baseChanged =
      curBaseEpoch !== Number(expectedBaseEpoch || 0) ||
      curBaseAt !== Number(expectedBaseAt || 0);
    return stageExited || epochMoved || baseChanged;
  };

  if (typeof db?.conn?.exec === 'function' && typeof db?.conn?.prepare === 'function') {
    const scopeParts = requireScopeParts(
      watchdogEntry?.scopeKey ? watchdogEntry : scope,
      'commitWatchdogRetryOutcome'
    );
    const useTx = !db.conn.isTransaction;
    const spName = useTx ? '' : `sp_watchdog_commit_${++savepointSeq}`;
    if (useTx) db.conn.exec('BEGIN IMMEDIATE');
    else db.conn.exec(`SAVEPOINT ${spName}`);

    const commitTx = () => {
      if (useTx) db.conn.exec('COMMIT');
      else db.conn.exec(`RELEASE SAVEPOINT ${spName}`);
    };

    try {
      if (cleanKey) {
        const existing = db.conn
          .prepare('SELECT dedup_key FROM lease_watchdog_log WHERE dedup_key = ?')
          .get(cleanKey);
        if (existing) {
          commitTx();
          return {
            committed: false,
            superseded: false,
            alreadyHandled: true,
            totalWatchdogRetries: getWatchdogRetryCount(db, subscriptionId, scope, num),
          };
        }
      }

      if (isStaleStageState()) {
        insertWatchdogLogInTx(db.conn, scopeParts, subscriptionId, num, watchdogEntry, true, ts);
        commitTx();
        return {
          committed: false,
          superseded: true,
          alreadyHandled: false,
          totalWatchdogRetries: getWatchdogRetryCount(db, subscriptionId, scope, num),
        };
      }

      const totalWatchdogRetries = recordWatchdogRetryEpochs(db, {
        subscriptionId,
        scope,
        number: num,
        prevEpoch,
        nextEpoch,
        nowMs: ts,
      });
      insertWatchdogLogInTx(db.conn, scopeParts, subscriptionId, num, watchdogEntry, false, ts);
      commitTx();
      return {
        committed: true,
        superseded: false,
        alreadyHandled: false,
        totalWatchdogRetries,
      };
    } catch (err) {
      if (useTx) {
        db.conn.exec('ROLLBACK');
      } else {
        try {
          db.conn.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
        } finally {
          db.conn.exec(`RELEASE SAVEPOINT ${spName}`);
        }
      }
      throw err;
    }
  }

  if (cleanKey && db.hasLeaseWatchdogHandled?.(cleanKey)) {
    return {
      committed: false,
      superseded: false,
      alreadyHandled: true,
      totalWatchdogRetries: getWatchdogRetryCount(db, subscriptionId, scope, num),
    };
  }
  if (isStaleStageState()) {
    return {
      committed: false,
      superseded: true,
      alreadyHandled: false,
      totalWatchdogRetries: getWatchdogRetryCount(db, subscriptionId, scope, num),
    };
  }
  const totalWatchdogRetries = recordWatchdogRetryEpochs(db, {
    subscriptionId,
    scope,
    number: num,
    prevEpoch,
    nextEpoch,
    nowMs: ts,
  });
  db.recordLeaseWatchdog?.(watchdogEntry, ts);
  return {
    committed: true,
    superseded: false,
    alreadyHandled: false,
    totalWatchdogRetries,
  };
}
