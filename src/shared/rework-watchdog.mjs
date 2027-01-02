import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { requireScopeParts } from './db/coordination.mjs';
import { redactSensitiveText } from './github-projects-helpers.mjs';
import { resolveScopeComponents } from './scope-key.mjs';

export const WATCHDOG_RETRY_EPOCH_KEY = 'stage_rule_watchdog_retries';
export const WATCHDOG_STALE_RETRY_EPOCH_KEY = 'stage_rule_watchdog_stale_retries';
export const DEFAULT_LEASE_MAX_RETRIES = 2;
export const DEFAULT_MAX_TOTAL_WATCHDOG_RETRIES = 6;

const CONFIG_WARN_THROTTLE_MS = 60_000;
const CONFIG_WARN_MAX_KEYS = 200;
const DEFAULT_WATCHDOG_BUDGET_LOCK_TTL_MS = 300_000;
const ORIGIN_RULE_KEY_PREFIX = 'stage_rule_watchdog_origin:';
const COMPLETED_DISPATCH_STATUSES = new Set([
  'sent', 'notified', 'pending_pane', 'pane_claimed', 'queued', 'started', 'unconfirmed', 'queued_busy', 'unconfigured',
]);
const REOPENABLE_DISPATCH_STATUSES = new Set(['failed', 'queued_busy', 'unconfigured', 'claim_backoff']);
const configReadWarnLastAt = new Map();
let savepointSeq = 0;

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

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
  for (const candidate of [explicitMaxRetries, cfg?.leases?.maxRetries, cfg?.leaseMaxRetries, repoConfig?.leases?.maxRetries]) {
    if (candidate !== undefined && candidate !== null && candidate !== '') {
      const n = Number(candidate);
      if (Number.isFinite(n)) return Math.max(0, Math.floor(n));
    }
  }
  const n = Number(readRepoFactoryConfig(repoConfig)?.leases?.maxRetries);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : DEFAULT_LEASE_MAX_RETRIES;
}

/**
 * Resolve cross-visit cumulative watchdog retry cap (`maxTotalWatchdogRetries`, default 6).
 * Strictly requires non-negative integer; invalid or negative values fall back to default (never clamped to 0).
 */
export function resolveMaxTotalWatchdogRetries(cfg, repoConfig, explicitMax) {
  for (const candidate of [explicitMax, cfg?.leases?.maxTotalWatchdogRetries, cfg?.maxTotalWatchdogRetries, repoConfig?.leases?.maxTotalWatchdogRetries]) {
    if (isValidNonNegativeInteger(candidate)) return candidate;
  }
  const parsed = readRepoFactoryConfig(repoConfig);
  return isValidNonNegativeInteger(parsed?.leases?.maxTotalWatchdogRetries)
    ? parsed.leases.maxTotalWatchdogRetries
    : DEFAULT_MAX_TOTAL_WATCHDOG_RETRIES;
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
 * Read total cumulative watchdog retry count (epoch-coupled + cross-round settled stale retries).
 */
export function getTotalWatchdogRetryCount(db, subscriptionId, scope, number) {
  const staleRow = db.getLabelEpoch(subscriptionId, scope, number, WATCHDOG_STALE_RETRY_EPOCH_KEY);
  const stale = Number(staleRow?.epoch || 0);
  return getWatchdogRetryCount(db, subscriptionId, scope, number) + (Number.isFinite(stale) && stale > 0 ? stale : 0);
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
    db.setLabelEpoch(subscriptionId, scope, number, 'stage_rule', { isActive: true, epoch: nEpoch }, nowMs);
    db.setLabelEpoch(subscriptionId, scope, number, 'stage_rule_enter', { isActive: true, epoch: nEpoch }, nowMs);
    db.setLabelEpoch(subscriptionId, scope, number, WATCHDOG_RETRY_EPOCH_KEY, { isActive: true, epoch: totalWatchdogRetries }, nowMs);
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
      cleanKey, scopeParts.scopeKey, scopeParts.gitHost, scopeParts.accountId, scopeParts.repo,
      Number(number), String(subscriptionId || '').trim(), String(entry?.unit || '').trim(),
      String(entry?.slot || 'default').trim() || 'default', String(entry?.nonce || '').trim(),
      String(entry?.reason || 'lease_expired').trim(), String(entry?.action || 'retry').trim(),
      Number(entry?.retryAttempt || 0), String(entry?.conversationId || '').trim(),
      String(entry?.detail || '').trim(), superseded ? 1 : 0, nowMs, nowMs
    );
}

function getLabelEpochRowInConn(conn, subscriptionId, scopeKey, number, ruleKey) {
  return conn.prepare(
    'SELECT * FROM label_epochs WHERE subscription_id = ? AND scope_key = ? AND number = ? AND rule_key = ?'
  ).get(subscriptionId, scopeKey, Number(number), ruleKey) || null;
}

function deleteLabelEpochInConn(conn, subscriptionId, scopeKey, number, ruleKey) {
  if (!ruleKey) return;
  conn.prepare(
    'DELETE FROM label_epochs WHERE subscription_id = ? AND scope_key = ? AND number = ? AND rule_key = ?'
  ).run(subscriptionId, scopeKey, Number(number), ruleKey);
}

function hasWatchdogLogInConn(conn, dedupKey) {
  return Boolean(conn.prepare('SELECT dedup_key FROM lease_watchdog_log WHERE dedup_key = ?').get(dedupKey));
}

function deleteWatchdogOriginInConn(conn, subscriptionId, scopeKey, number, originRuleKey) {
  if (!originRuleKey) return;
  for (const key of [originRuleKey, `${originRuleKey}:base`, `${originRuleKey}:wd`]) {
    deleteLabelEpochInConn(conn, subscriptionId, scopeKey, number, key);
  }
}

function hasWatchdogLogForNonceInConn(conn, scopeKey, number, subscriptionId, slot, nonce) {
  return Boolean(
    conn
      .prepare('SELECT 1 AS found FROM lease_watchdog_log WHERE scope_key = ? AND number = ? AND subscription_id = ? AND slot = ? AND nonce = ? LIMIT 1')
      .get(scopeKey, Number(number), subscriptionId, slot, nonce)
  );
}

function runConnTx(conn, spPrefix, fn) {
  const useTx = !conn.isTransaction;
  const spName = useTx ? '' : `${spPrefix}_${++savepointSeq}`;
  if (useTx) conn.exec('BEGIN IMMEDIATE');
  else conn.exec(`SAVEPOINT ${spName}`);
  const commit = () => {
    if (useTx) conn.exec('COMMIT');
    else conn.exec(`RELEASE SAVEPOINT ${spName}`);
  };
  const rollback = () => {
    if (useTx) {
      conn.exec('ROLLBACK');
    } else {
      try {
        conn.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
      } finally {
        conn.exec(`RELEASE SAVEPOINT ${spName}`);
      }
    }
  };
  return fn({ commit, rollback });
}

export function buildWatchdogBudgetLockKey({ scopeKey = '', repo = '', number, subscriptionId }) {
  const keyScope = scopeKey || resolveScopeComponents({ repo })?.scopeKey || repo;
  return `watchdog-budget:${String(subscriptionId || '').trim()}:${keyScope}#${Number(number)}`;
}

export function acquireWatchdogBudgetLock(db, opts, nowMs = Date.now()) {
  if (typeof db?.tryAcquireLock !== 'function' || typeof db?.releaseLock !== 'function') {
    return { acquired: true, lockKey: '', ownerId: '', release: () => {} };
  }
  const lockKey = buildWatchdogBudgetLockKey(opts);
  const ownerId = `${process.pid}:${String(opts?.nonce || 'no-nonce')}:${crypto.randomUUID().slice(0, 8)}`;
  const pidAliveFn = typeof opts?.isPidAliveFn === 'function' ? opts.isPidAliveFn : isPidAlive;
  let acquired = false;
  if (typeof db?.conn?.exec === 'function' && typeof db?.conn?.prepare === 'function') {
    acquired = runConnTx(db.conn, 'sp_wd_lock', ({ commit, rollback }) => {
      try {
        const existing = db.conn
          .prepare('SELECT owner_id, expires_at FROM distributed_locks WHERE lock_key = ?')
          .get(lockKey);
        if (existing && existing.owner_id !== ownerId) {
          const match = /^(\d+):/.exec(String(existing.owner_id || ''));
          const ownerAlive = match ? pidAliveFn(Number(match[1])) : false;
          // Live process holders remain protected even past TTL; dead PIDs are reclaimed immediately.
          if (ownerAlive || (!match && Number(existing.expires_at) > nowMs)) {
            rollback();
            return false;
          }
        }
        db.conn
          .prepare(
            `INSERT INTO distributed_locks (lock_key, owner_id, expires_at, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(lock_key) DO UPDATE SET
               owner_id = excluded.owner_id,
               expires_at = excluded.expires_at,
               updated_at = excluded.updated_at`
          )
          .run(lockKey, ownerId, nowMs + DEFAULT_WATCHDOG_BUDGET_LOCK_TTL_MS, nowMs);
        commit();
        return true;
      } catch (err) {
        rollback();
        throw err;
      }
    });
  } else {
    acquired = db.tryAcquireLock(lockKey, ownerId, DEFAULT_WATCHDOG_BUDGET_LOCK_TTL_MS, nowMs);
    if (!acquired && typeof db.releaseDeadOwnerLock === 'function') {
      if (db.releaseDeadOwnerLock(lockKey, pidAliveFn)) {
        acquired = db.tryAcquireLock(lockKey, ownerId, DEFAULT_WATCHDOG_BUDGET_LOCK_TTL_MS, nowMs);
      }
    }
  }
  if (!acquired) {
    return { acquired: false, lockKey, ownerId: '', release: () => {} };
  }
  let released = false;
  return {
    acquired: true,
    lockKey,
    ownerId,
    release: () => {
      if (released) return;
      released = true;
      db.releaseLock(lockKey, ownerId);
    },
  };
}

export function buildWatchdogOriginRuleKey(slot, nonce) {
  const cleanSlot = String(slot || 'default').trim() || 'default';
  const cleanNonce = String(nonce || 'no-nonce').trim() || 'no-nonce';
  return `${ORIGIN_RULE_KEY_PREFIX}${cleanSlot}:${cleanNonce}`;
}

export function recordWatchdogDispatchOrigin(
  db,
  { subscriptionId, scope, number, originRuleKey, prevEpoch, prevActive, prevWatchdog, expectedBaseEpoch, expectedBaseAt }
) {
  if (!originRuleKey || typeof db?.setLabelEpoch !== 'function') return;
  const ts = Number(expectedBaseAt || 0);
  db.setLabelEpoch(subscriptionId, scope, number, originRuleKey, { isActive: Boolean(prevActive), epoch: Number(prevEpoch || 0) }, ts);
  if (expectedBaseEpoch !== undefined && expectedBaseEpoch !== null) {
    db.setLabelEpoch(subscriptionId, scope, number, `${originRuleKey}:base`, { isActive: true, epoch: Number(expectedBaseEpoch) }, ts);
  }
  if (prevWatchdog !== undefined && prevWatchdog !== null) {
    db.setLabelEpoch(subscriptionId, scope, number, `${originRuleKey}:wd`, { isActive: true, epoch: Number(prevWatchdog) }, ts);
  }
}

export function clearWatchdogDispatchOrigin(db, { subscriptionId, scope, number, originRuleKey }) {
  if (!originRuleKey) return;
  if (typeof db?.conn?.prepare === 'function') {
    const scopeParts = requireScopeParts(scope, 'clearWatchdogDispatchOrigin');
    deleteWatchdogOriginInConn(db.conn, subscriptionId, scopeParts.scopeKey, number, originRuleKey);
    return;
  }
  if (typeof db?.setLabelEpoch === 'function') {
    for (const key of [originRuleKey, `${originRuleKey}:base`, `${originRuleKey}:wd`]) {
      db.setLabelEpoch(subscriptionId, scope, number, key, { isActive: false, epoch: 0 }, 0);
    }
  }
}

function readOriginEpochRow(db, subscriptionId, scope, scopeKey, number, ruleKey) {
  if (!ruleKey) return null;
  if (typeof db?.conn?.prepare === 'function') {
    return getLabelEpochRowInConn(db.conn, subscriptionId, scopeKey, number, ruleKey);
  }
  if (typeof db?.getLabelEpoch === 'function') {
    const row = db.getLabelEpoch(subscriptionId, scope, number, ruleKey);
    if (row && (Number(row.epoch || 0) > 0 || row.is_active || Number(row.last_transition_at || 0) > 0)) {
      return row;
    }
  }
  return null;
}

export function resolveWatchdogOriginSnapshot(
  db,
  { subscriptionId, scope, number, originRuleKey, postLog = null }
) {
  const scopeKey = typeof db?.conn?.prepare === 'function'
    ? requireScopeParts(scope, 'resolveWatchdogOriginSnapshot').scopeKey
    : '';
  const originRow = readOriginEpochRow(db, subscriptionId, scope, scopeKey, number, originRuleKey);
  const originBaseRow = originRow
    ? readOriginEpochRow(db, subscriptionId, scope, scopeKey, number, `${originRuleKey}:base`)
    : null;
  const originWdRow = originRow
    ? readOriginEpochRow(db, subscriptionId, scope, scopeKey, number, `${originRuleKey}:wd`)
    : null;
  const dispatchTimestampMs = Number(postLog?.updated_at || postLog?.created_at || 0);
  if (originRow) {
    return {
      hasOriginRow: true,
      prevEpoch: Number(originRow.epoch || 0),
      prevActive: Boolean(originRow.is_active),
      prevWatchdog: originWdRow ? Number(originWdRow.epoch || 0) : undefined,
      expectedBaseEpoch: originBaseRow ? Number(originBaseRow.epoch || 0) : undefined,
      expectedBaseAt: Number(originRow.last_transition_at || 0),
      dispatchTimestampMs,
    };
  }
  const curStageRule = db.getLabelEpoch(subscriptionId, scope, number, 'stage_rule');
  const curBaseRow = db.getLabelEpoch(subscriptionId, scope, number, 'stage_rule_rework_base');
  return {
    hasOriginRow: false,
    prevEpoch: Number(curStageRule?.epoch || 0),
    prevActive: Boolean(curStageRule?.is_active),
    prevWatchdog: getWatchdogRetryCount(db, subscriptionId, scope, number),
    expectedBaseEpoch: Number(curBaseRow?.epoch || 0),
    expectedBaseAt: Number(curBaseRow?.last_transition_at || 0),
    dispatchTimestampMs,
  };
}

export function prepareWatchdogAttempt(
  db,
  { subscriptionId, scope, number, slot, nonce, evKey }
) {
  const existingDispatch =
    typeof db?.getDispatchByEventKey === 'function' ? db.getDispatchByEventKey(evKey) : null;
  const isRecoveryPending = Boolean(
    existingDispatch && !REOPENABLE_DISPATCH_STATUSES.has(String(existingDispatch.status || ''))
  );
  const originRuleKey = buildWatchdogOriginRuleKey(slot, nonce);
  if (isRecoveryPending) {
    const snap = resolveWatchdogOriginSnapshot(db, {
      subscriptionId,
      scope,
      number,
      originRuleKey,
      postLog: existingDispatch,
    });
    return {
      isRecoveryPending: true,
      existingDispatch,
      originRuleKey,
      ...snap,
      recoveryResult: {
        dispatched: false,
        status: 'already_processed',
        previousStatus: existingDispatch.status,
        detail: existingDispatch.detail || '',
        deliveryId: existingDispatch.delivery_id || '',
        conversationId: existingDispatch.target_conversation_id || '',
        eventKey: evKey,
      },
    };
  }
  const prevEpochRow = db.getLabelEpoch(subscriptionId, scope, number, 'stage_rule');
  const reworkBaseRow = db.getLabelEpoch(subscriptionId, scope, number, 'stage_rule_rework_base');
  return {
    isRecoveryPending: false,
    hasOriginRow: true,
    existingDispatch,
    originRuleKey,
    prevEpoch: Number(prevEpochRow?.epoch || 0),
    prevActive: Boolean(prevEpochRow?.is_active),
    prevWatchdog: getWatchdogRetryCount(db, subscriptionId, scope, number),
    expectedBaseEpoch: Number(reworkBaseRow?.epoch || 0),
    expectedBaseAt: Number(reworkBaseRow?.last_transition_at || 0),
    dispatchTimestampMs: 0,
    recoveryResult: null,
  };
}

/**
 * Atomically guard against duplicate/late/stale watchdog recovery and commit both
 * epoch counters and `lease_watchdog_log` in one SQLite transaction.
 */
export function classifyWatchdogDispatchOutcome(db, evKey, res) {
  const isAlreadyProcessed = res?.status === 'already_processed';
  const postLog =
    isAlreadyProcessed && typeof db?.getDispatchByEventKey === 'function'
      ? db.getDispatchByEventKey(evKey)
      : null;
  const structuredStatus = String(postLog?.status || res?.previousStatus || '').trim();
  const inFlightClaimed = isAlreadyProcessed && structuredStatus === 'claimed';
  const completedRecovery =
    isAlreadyProcessed &&
    !inFlightClaimed &&
    COMPLETED_DISPATCH_STATUSES.has(structuredStatus);
  const handled =
    res?.dispatched === true ||
    Boolean(res?.deliveryId) ||
    res?.status === 'sent' ||
    res?.status === 'notified' ||
    res?.status === 'pending_pane' ||
    res?.status === 'queued_busy' ||
    res?.status === 'unconfigured' ||
    res?.status === 'unconfirmed' ||
    completedRecovery ||
    (res?.status === 'failed' && Number(res?.nextRetryAt || 0) > 0);
  return { postLog, inFlightClaimed, handled };
}

export function buildWatchdogRecoverySummary({ reason, lease, conv, unit, slot, nonce, attempt, maxRetries }) {
  const detail =
    reason === 'session_dead'
      ? `会话疑似异常退出 (conversation=${conv?.id || ''}, runState=${conv?.runState || ''})`
      : `租约已过期 (expiresAt=${lease?.expiresAt || ''})`;
  return `上次租约超时/中断，先检查遗留 worktree 与未提交改动 (${detail}, unit=${unit}, slot=${slot}, nonce=${nonce}, retry=${attempt}/${maxRetries})`;
}

export function buildWatchdogExhaustedAlert({
  sub, item, repo, unit, slot, nonce, reason, visitExhausted, totalExhausted,
  priorRetries, maxRetries, totalWatchdogRetries, maxTotalWatchdogRetries,
}) {
  const reasonLabel = reason === 'session_dead' ? '会话疑似异常退出' : '租约过期未释放';
  const limitParts = [];
  if (visitExhausted) limitParts.push('单轮重派上限');
  if (totalExhausted) limitParts.push('跨轮累计重派上限');
  const limitDesc = limitParts.join('与') || '看门狗重派上限';
  const branchHint = sub?.role === 'sensor'
    ? `sensor/issue-${item.number}`
    : `work/issue-${item.number}${slot !== 'default' ? `-${slot}` : ''}`;
  const kindLabel = item.kind === 'pr' ? 'PR' : 'Issue';
  const alertTitle = `[租约看门狗熔断] ${repo} #${item.number}`;
  const alertLines = [
    `[租约看门狗熔断告警] ${kindLabel} ${repo} #${item.number}`,
    `标题: ${item.title || `#${item.number}`}`,
    `角色/槽位: ${unit} (slot=${slot}, nonce=${nonce})`,
    `原因: ${reasonLabel}，触发${limitDesc}（visit=${priorRetries}/${maxRetries}, total=${totalWatchdogRetries}/${maxTotalWatchdogRetries}），已停止自动重派。`,
    `建议: 推荐先检查遗留 worktree / 分支（${branchHint}）后释放槽位重新派发；也可暂缓由人工接管排查或重置至 stage:plan 重新评估。`,
  ];
  if (item.html_url) alertLines.push(`链接: ${item.html_url}`);
  return { reasonLabel, limitDesc, branchHint, alertTitle, alertText: alertLines.join('\n') };
}

export function buildWatchdogInFlightEntry(
  db,
  { sub, itemScope, repo, number, slot, reason, evKey, maxRetries, maxTotalWatchdogRetries }
) {
  const inFlightLog = typeof db?.getDispatchByEventKey === 'function' ? db.getDispatchByEventKey(evKey) : null;
  if (inFlightLog?.status !== 'claimed') return null;
  const priorRetries = db.countActiveLeaseWatchdogRetries({
    scopeKey: itemScope.scopeKey, number, subscriptionId: sub.id, slot,
  });
  const totalWatchdogRetries = getTotalWatchdogRetryCount(db, sub.id, itemScope, number);
  return {
    subscriptionId: sub.id, scopeKey: itemScope.scopeKey, repo, number,
    watchdogReason: reason, watchdogAction: 'already_processed', retryAttempt: priorRetries + 1,
    maxRetries, totalWatchdogRetries, maxTotalWatchdogRetries,
    dispatched: false, status: 'already_processed', reason: 'event already processed (claimed)', eventKey: evKey,
  };
}

export function buildWatchdogHandoffRelease({ reason, res, target, lease, number, slot, nonce, nowMs }) {
  const leaseUnit = String(lease?.unit || '').trim();
  const dispatchedUnit = String(res?.unit || target?.unit || '').trim();
  const handedOff =
    reason === 'session_dead' &&
    (res.dispatched === true || res.status === 'sent' || res.status === 'notified' || res.status === 'pending_pane') &&
    Boolean(leaseUnit) && Boolean(dispatchedUnit) &&
    leaseUnit.toLowerCase() !== dispatchedUnit.toLowerCase();
  if (!handedOff) return null;
  const payload = { issue: Number(number), slot, unit: leaseUnit, nonce, status: 'released' };
  const body = `<!-- factory:lease ${JSON.stringify(payload)} -->\n【${leaseUnit}】释放租约 (slot=${slot})：watchdog session_dead handoff to ${dispatchedUnit}`;
  const buildEvent = (cr, repo) => ({
    event_uid: cr?.id ? `comment:${cr.id}` : `watchdog-release:${repo}#${number}:${slot}:${nonce}:${nowMs}`,
    event_type: 'comment',
    author_login: cr?.user?.login || 'watchdog',
    body,
    created_at_iso: cr?.created_at || new Date(nowMs).toISOString(),
    created_at_ms: Math.max(nowMs, Date.parse(cr?.created_at || '') || 0),
  });
  return { leaseUnit, body, buildEvent };
}

function classifyWatchdogOriginState(
  db,
  {
    subscriptionId, scope, number, hasOriginRow = true, prevEpoch, prevActive = true,
    prevWatchdog, expectedBaseEpoch, expectedBaseAt, dispatchTimestampMs = 0,
  }
) {
  const num = Number(number);
  const curStageRule = db.getLabelEpoch(subscriptionId, scope, num, 'stage_rule');
  const curEpoch = Number(curStageRule?.epoch || 0);
  const curActive = Boolean(curStageRule?.is_active);
  const curEnterRow = db.getLabelEpoch(subscriptionId, scope, num, 'stage_rule_enter');
  const curBaseRow = db.getLabelEpoch(subscriptionId, scope, num, 'stage_rule_rework_base');
  const curBaseEpoch = Number(curBaseRow?.epoch || 0);
  const curBaseAt = Number(curBaseRow?.last_transition_at || 0);
  const curWatchdog = getWatchdogRetryCount(db, subscriptionId, scope, num);
  const dispatchTs = Number(dispatchTimestampMs || 0);
  const baseEpochChanged =
    expectedBaseEpoch !== undefined && expectedBaseEpoch !== null && curBaseEpoch !== Number(expectedBaseEpoch);
  const baseAtChanged =
    expectedBaseAt !== undefined && expectedBaseAt !== null && curBaseAt !== Number(expectedBaseAt);
  const wasReset = baseEpochChanged || baseAtChanged || (dispatchTs > 0 && curBaseAt > dispatchTs);
  const stageExited = Boolean(prevActive) && !curActive;
  const pEpoch = Number(prevEpoch || 0);
  const originWd = prevWatchdog !== undefined && prevWatchdog !== null
    ? Number(prevWatchdog)
    : (curEpoch === pEpoch ? curWatchdog : 0);
  // Same-visit watchdog retries advance stage_rule.epoch and stage_rule_watchdog_retries in lockstep.
  const visitEpochMoved = (curEpoch - curWatchdog) !== (pEpoch - originWd);
  const legacyMoved =
    !hasOriginRow &&
    dispatchTs > 0 &&
    (Number(curStageRule?.last_transition_at || 0) > dispatchTs ||
      Number(curEnterRow?.last_transition_at || 0) > dispatchTs);
  const visitChanged = stageExited || visitEpochMoved || legacyMoved;
  return { wasReset, visitChanged, stale: wasReset || visitChanged, curEpoch };
}

export function hasWatchdogHandled(db, { dedupKey, scopeKey, number, subscriptionId, slot = 'default', nonce = '' }) {
  if (db.hasLeaseWatchdogHandled?.(dedupKey)) return true;
  if (nonce && typeof db?.conn?.prepare === 'function') {
    const cleanSlot = String(slot || 'default').trim() || 'default';
    return hasWatchdogLogForNonceInConn(db.conn, scopeKey, number, subscriptionId, cleanSlot, nonce);
  }
  return false;
}

export function reconcilePendingWatchdogDispatches(
  db,
  { subscriptionId, scope, number, slot = 'default', currentEvKey = '', nowMs = Date.now() }
) {
  if (typeof db?.conn?.prepare !== 'function') return { inFlightSameSlot: 0, inFlightTotal: 0 };
  const scopeParts = requireScopeParts(scope, 'reconcilePendingWatchdogDispatches');
  const num = Number(number);
  const cleanSlot = String(slot || 'default').trim() || 'default';
  const rows = db.conn
    .prepare(
      `SELECT * FROM dispatch_log WHERE subscription_id = ? AND scope_key = ? AND number = ?
         AND event_key LIKE 'watchdog:%:retry' AND rule_reason IN ('session_dead_retry', 'lease_expired_retry') ORDER BY id ASC`
    )
    .all(subscriptionId, scopeParts.scopeKey, num);
  let inFlightSameSlot = 0;
  let inFlightTotal = 0;
  for (const row of rows) {
    if (row.event_key === currentEvKey) continue;
    const rowSlot = String(row.slot || 'default').trim() || 'default';
    const prefix = `watchdog:${subscriptionId}:${scopeParts.scopeKey}#${num}:${rowSlot}:`;
    if (!String(row.event_key || '').startsWith(prefix) || !String(row.event_key || '').endsWith(':retry')) continue;
    const rowNonce = String(row.event_key).slice(prefix.length, -':retry'.length);
    if (!rowNonce || hasWatchdogLogForNonceInConn(db.conn, scopeParts.scopeKey, num, subscriptionId, rowSlot, rowNonce)) continue;
    const originRuleKey = buildWatchdogOriginRuleKey(rowSlot, rowNonce);
    const snap = resolveWatchdogOriginSnapshot(db, { subscriptionId, scope: scopeParts, number: num, originRuleKey, postLog: row });
    const rowStatus = String(row.status || '').trim();
    if (rowStatus === 'claimed') {
      const originState = classifyWatchdogOriginState(db, { subscriptionId, scope: scopeParts, number: num, ...snap });
      if (originState.wasReset) continue;
      inFlightTotal += 1;
      if (!originState.visitChanged && rowSlot === cleanSlot) inFlightSameSlot += 1;
      continue;
    }
    const isCompleted = COMPLETED_DISPATCH_STATUSES.has(rowStatus) || (rowStatus === 'failed' && Number(row.next_retry_at || 0) > 0);
    if (!isCompleted) continue;
    const rowUnit = String(row.unit || '').trim() || 'unknown';
    const priorForSlot = db.countActiveLeaseWatchdogRetries({ scopeKey: scopeParts.scopeKey, number: num, subscriptionId, slot: rowSlot });
    commitWatchdogRetryOutcome(db, {
      subscriptionId, scope: scopeParts, number: num,
      hasOriginRow: snap.hasOriginRow, prevEpoch: snap.prevEpoch, nextEpoch: Math.max(1, snap.prevEpoch) + 1,
      prevActive: snap.prevActive, prevWatchdog: snap.prevWatchdog,
      expectedBaseEpoch: snap.expectedBaseEpoch, expectedBaseAt: snap.expectedBaseAt, dispatchTimestampMs: snap.dispatchTimestampMs,
      originRuleKey,
      watchdogEntry: {
        dedupKey: buildWatchdogDedupKey({ scopeKey: scopeParts.scopeKey, repo: scopeParts.repo, number: num, subscriptionId, unit: rowUnit, nonce: rowNonce }),
        scopeKey: scopeParts.scopeKey, gitHost: scopeParts.gitHost, accountId: scopeParts.accountId, repo: scopeParts.repo,
        number: num, subscriptionId, unit: rowUnit, slot: rowSlot, nonce: rowNonce,
        reason: row.rule_reason === 'session_dead_retry' ? 'session_dead' : 'lease_expired',
        action: 'retry', retryAttempt: priorForSlot + 1,
        conversationId: row.target_conversation_id || '', detail: row.prompt_preview || '',
      },
      nowMs,
    });
  }
  return { inFlightSameSlot, inFlightTotal };
}

export function resolveWatchdogBudgetState(
  db,
  { subscriptionId, scope, number, slot, nonce, dedupKey, evKey, maxRetries, maxTotalWatchdogRetries, nowMs }
) {
  const scopeKey = scope.scopeKey;
  if (hasWatchdogHandled(db, { dedupKey, scopeKey, number, subscriptionId, slot, nonce })) {
    return { alreadyHandled: true };
  }
  const { inFlightSameSlot, inFlightTotal } = reconcilePendingWatchdogDispatches(db, {
    subscriptionId, scope, number, slot, currentEvKey: evKey, nowMs,
  });
  if (hasWatchdogHandled(db, { dedupKey, scopeKey, number, subscriptionId, slot, nonce })) {
    return { alreadyHandled: true };
  }
  const priorRetries = db.countActiveLeaseWatchdogRetries({ scopeKey, number, subscriptionId, slot }) + inFlightSameSlot;
  const totalWatchdogRetries = getTotalWatchdogRetryCount(db, subscriptionId, scope, number) + inFlightTotal;
  return {
    alreadyHandled: false,
    priorRetries,
    totalWatchdogRetries,
    visitExhausted: priorRetries >= maxRetries,
    totalExhausted: totalWatchdogRetries >= maxTotalWatchdogRetries,
    attemptCtx: prepareWatchdogAttempt(db, { subscriptionId, scope, number, slot, nonce, evKey }),
  };
}

export function commitWatchdogRetryOutcome(
  db,
  {
    subscriptionId, scope, number, hasOriginRow = true, prevEpoch, nextEpoch, prevActive = true,
    prevWatchdog = undefined, expectedBaseEpoch = undefined, expectedBaseAt = undefined,
    dispatchTimestampMs = 0, originRuleKey = '', watchdogEntry, nowMs = Date.now(),
  }
) {
  const num = Number(number);
  const ts = Number(nowMs) || Date.now();
  const cleanKey = String(watchdogEntry?.dedupKey || '').trim();
  const hasConn = typeof db?.conn?.exec === 'function' && typeof db?.conn?.prepare === 'function';
  const scopeParts = hasConn
    ? requireScopeParts(watchdogEntry?.scopeKey ? watchdogEntry : scope, 'commitWatchdogRetryOutcome')
    : null;
  const runOutcome = (clearFn, hasLogFn, writeLogFn) => {
    if (hasLogFn()) {
      clearFn();
      return { committed: false, superseded: false, alreadyHandled: true, totalWatchdogRetries: getTotalWatchdogRetryCount(db, subscriptionId, scope, num) };
    }
    const originState = classifyWatchdogOriginState(db, {
      subscriptionId, scope, number: num, hasOriginRow, prevEpoch, prevActive, prevWatchdog,
      expectedBaseEpoch, expectedBaseAt, dispatchTimestampMs,
    });
    if (originState.stale) {
      if (!originState.wasReset) {
        const curStale = Math.max(0, Number(db.getLabelEpoch(subscriptionId, scope, num, WATCHDOG_STALE_RETRY_EPOCH_KEY)?.epoch || 0));
        db.setLabelEpoch?.(
          subscriptionId, scope, num, WATCHDOG_STALE_RETRY_EPOCH_KEY,
          { isActive: true, epoch: curStale + 1 }, ts
        );
      }
      writeLogFn(true);
      clearFn();
      return { committed: false, superseded: true, alreadyHandled: false, totalWatchdogRetries: getTotalWatchdogRetryCount(db, subscriptionId, scope, num) };
    }
    const pEpoch = Number(prevEpoch || 0);
    const curEpoch = originState.curEpoch;
    const effectiveNextEpoch =
      pEpoch === 0 && curEpoch === 0 ? Math.max(1, Number(nextEpoch || 0)) : Math.max(Number(nextEpoch || 0), curEpoch + 1);
    recordWatchdogRetryEpochs(db, {
      subscriptionId, scope, number: num, prevEpoch: curEpoch, nextEpoch: effectiveNextEpoch, nowMs: ts,
    });
    writeLogFn(false);
    clearFn();
    return { committed: true, superseded: false, alreadyHandled: false, totalWatchdogRetries: getTotalWatchdogRetryCount(db, subscriptionId, scope, num) };
  };
  if (scopeParts) {
    return runConnTx(db.conn, 'sp_watchdog_commit', ({ commit, rollback }) => {
      try {
        const out = runOutcome(
          () => deleteWatchdogOriginInConn(db.conn, subscriptionId, scopeParts.scopeKey, num, originRuleKey),
          () => (cleanKey && hasWatchdogLogInConn(db.conn, cleanKey)) || (Boolean(watchdogEntry?.nonce) && hasWatchdogLogForNonceInConn(
            db.conn, scopeParts.scopeKey, num, subscriptionId, watchdogEntry.slot || 'default', watchdogEntry.nonce
          )),
          (superseded) => insertWatchdogLogInTx(db.conn, scopeParts, subscriptionId, num, watchdogEntry, superseded, ts)
        );
        commit();
        return out;
      } catch (err) {
        rollback();
        throw err;
      }
    });
  }
  return runOutcome(
    () => clearWatchdogDispatchOrigin(db, { subscriptionId, scope, number: num, originRuleKey }),
    () => Boolean(cleanKey && db.hasLeaseWatchdogHandled?.(cleanKey)),
    (superseded) => { if (!superseded) db.recordLeaseWatchdog?.(watchdogEntry, ts); }
  );
}
