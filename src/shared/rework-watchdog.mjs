import fs from 'node:fs';
import path from 'node:path';
import { resolveScopeComponents } from './scope-key.mjs';

export const WATCHDOG_RETRY_EPOCH_KEY = 'stage_rule_watchdog_retries';
export const DEFAULT_LEASE_MAX_RETRIES = 2;
export const DEFAULT_MAX_TOTAL_WATCHDOG_RETRIES = 6;

let savepointSeq = 0;

function readRepoFactoryConfig(repoConfig) {
  const localPath = String(repoConfig?.localPath || '').trim();
  if (!localPath) return null;
  const factoryRel =
    String(repoConfig?.factoryConfigPath || 'factory/config.json').trim() ||
    'factory/config.json';
  const localFile = path.join(path.resolve(localPath), factoryRel);
  if (!fs.existsSync(localFile)) return null;
  try {
    return JSON.parse(fs.readFileSync(localFile, 'utf8'));
  } catch {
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
  if (parsed?.leases?.maxRetries !== undefined && parsed?.leases?.maxRetries !== null && parsed?.leases?.maxRetries !== '') {
    const n = Number(parsed.leases.maxRetries);
    if (Number.isFinite(n)) return Math.max(0, Math.floor(n));
  }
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
