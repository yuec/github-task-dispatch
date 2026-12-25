import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeRepoSlug, parseScopeKey } from '../scope-key.mjs';
import { isProcessAlive, readSidecarLockMetadata } from '../hosts/sidecar-launcher.mjs';
import {
  REPO_KV_KEYS,
  assertWalCheckpointClean,
  buildV8MigrationContext,
  writePrivateBackup,
} from './migration-v8-context.mjs';
import { readUserVersion } from './schema.mjs';

export const PRUNE_REPO_TABLES = Object.freeze([
  'repos_sync_state',
  'repo_items',
  'repo_events',
  'subscription_items',
  'label_epochs',
  'worker_occupancy',
  'dispatch_log',
  'task_channel_threads',
  'channel_escalation_log',
  'lease_watchdog_log',
  'github_project_mirrors',
  'issue_dependencies',
  'active_panes',
]);

export const PRUNE_CHANNEL_TABLES = Object.freeze([
  'channel_cursors',
  'channel_inbox',
  'channel_messages',
]);

export const ACTIVE_CHANNEL_INBOX_STATUSES = Object.freeze([
  'pending',
  'waiting_target',
  'claimed',
  'failed',
  'blocked_hop_limit',
]);

const ACTIVE_INBOX_STATUS_SET = new Set(ACTIVE_CHANNEL_INBOX_STATUSES);

const OBJECT_DIRECT_KV_KEYS = new Set([
  'repo_local_paths',
  'repo_dependency_warnings',
  'github_project_sync_state',
]);

const OBJECT_WITH_VAL_SCOPE_KV_KEYS = new Set([
  'factory_config_sync',
  'github_identity_mismatches',
]);

const ALERT_DEDUP_KV_KEYS = new Set([
  'dag_alert_dedup',
  'pr_misplaced_work_alert_dedup',
]);

function listExistingTables(conn) {
  return new Set(
    conn
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((r) => String(r?.name || ''))
      .filter(Boolean)
  );
}

function listTableColumns(conn, tableName) {
  return new Set(conn.prepare(`PRAGMA table_info(${tableName})`).all().map((c) => String(c.name)));
}

function buildManagedSets({ configPath = '', cfg = null } = {}) {
  if (!cfg) {
    if (!configPath || !fs.existsSync(configPath)) {
      throw new Error(`Configuration file not found: ${configPath || '(empty)'}`);
    }
  }
  const ctx = buildV8MigrationContext({
    configPath: cfg ? '' : configPath,
    cfg: cfg || null,
  });
  const upgraded = ctx.upgradedConfig || { repos: [], subscriptions: [] };
  const managedScopeKeys = new Set();
  const managedRepoSlugs = new Set();
  for (const r of upgraded.repos || []) {
    if (r?.scopeKey) managedScopeKeys.add(r.scopeKey);
    if (r?.repo) managedRepoSlugs.add(r.repo.toLowerCase());
  }
  const managedSubIds = new Set();
  for (const s of upgraded.subscriptions || []) {
    const sid = String(s?.id || '').trim();
    if (sid) managedSubIds.add(sid);
  }
  return { managedScopeKeys, managedRepoSlugs, managedSubIds };
}

function isManagedRepoOrScope(rawValue, schemaVersion, managed, { strictScopeKeyOnV8 = false } = {}) {
  const raw = String(rawValue ?? '').trim();
  if (!raw) return false;
  const parsedScope = parseScopeKey(raw);
  if (parsedScope) {
    if (schemaVersion >= 8 || strictScopeKeyOnV8) {
      return managed.managedScopeKeys.has(parsedScope.scopeKey);
    }
    return (
      managed.managedScopeKeys.has(parsedScope.scopeKey) ||
      managed.managedRepoSlugs.has(parsedScope.repo)
    );
  }
  if (strictScopeKeyOnV8 && schemaVersion >= 8) {
    return false;
  }
  const normSlug = normalizeRepoSlug(raw);
  if (!normSlug) return false;
  return managed.managedRepoSlugs.has(normSlug.toLowerCase());
}

function normalizeOrphanRepoLabel(rawValue, schemaVersion) {
  const raw = String(rawValue ?? '').trim();
  if (!raw) return '(empty)';
  if (schemaVersion >= 8) {
    const parsed = parseScopeKey(raw);
    if (parsed) return parsed.scopeKey;
  }
  const normSlug = normalizeRepoSlug(raw);
  return normSlug ? normSlug.toLowerCase() : raw;
}

const CYCLE_SCOPED_RE = /^cycle:([^|#]+\|[^|#]+\|[^:|#]+\/[^:|#]+):/;
const CYCLE_SLUG_RE = /^cycle:([^:|#]+\/[^:|#]+):/;
const CYCLE_FALLBACK_RE = /^cycle:([^:#]+):/;
const ITEM_ALERT_PREFIX_RE = /^(?:inflight|pr_misplaced_work|pr_misplaced_stage|pr_misplaced_wake):/;
const ITEM_ALERT_TARGET_RE =
  /^(?:inflight|pr_misplaced_work|pr_misplaced_stage|pr_misplaced_wake):([^#]+?)(?:#.*)?$/;

function isFlatAlertDedupKey(key) {
  const k = String(key || '');
  return k.startsWith('cycle:') || ITEM_ALERT_PREFIX_RE.test(k);
}

function extractAlertDedupTarget(key, val) {
  const k = String(key || '');
  const cycleScoped = k.match(CYCLE_SCOPED_RE);
  if (cycleScoped) return cycleScoped[1];
  const cycleSlug = k.match(CYCLE_SLUG_RE);
  if (cycleSlug) return cycleSlug[1];
  const cycleFallback = k.match(CYCLE_FALLBACK_RE);
  if (cycleFallback) return cycleFallback[1];
  const itemMatch = k.match(ITEM_ALERT_TARGET_RE);
  if (itemMatch) return itemMatch[1];
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    if (val.scopeKey || val.repo) return val.scopeKey || val.repo;
    return k;
  }
  return val?.scopeKey || val?.repo || '';
}

function inspectKvEntry(key, rawJson, schemaVersion, managed, orphanReposSet, orphanSubsSet) {
  const cur = JSON.parse(rawJson || 'null');
  if (!cur || typeof cur !== 'object') {
    return { orphanCount: 0, nextValue: cur };
  }

  if (key === 'pending_thread_anchors') {
    if (!Array.isArray(cur)) return { orphanCount: 0, nextValue: cur };
    const next = [];
    let orphanCount = 0;
    for (const item of cur) {
      if (!item || typeof item !== 'object') {
        next.push(item);
        continue;
      }
      const sid = String(item.subscriptionId || '').trim();
      if (sid) {
        if (!managed.managedSubIds.has(sid)) {
          orphanCount += 1;
          orphanSubsSet.add(sid);
          continue;
        }
        next.push(item);
        continue;
      }
      const target = item.scopeKey || item.repo || '';
      if (!isManagedRepoOrScope(target, schemaVersion, managed, { strictScopeKeyOnV8: true })) {
        orphanCount += 1;
        orphanReposSet.add(normalizeOrphanRepoLabel(target, schemaVersion));
        continue;
      }
      next.push(item);
    }
    return { orphanCount, nextValue: next };
  }

  if (Array.isArray(cur)) return { orphanCount: 0, nextValue: cur };

  const next = {};
  let orphanCount = 0;
  for (const [entryKey, entryVal] of Object.entries(cur)) {
    let isOrphan = false;
    let labelTarget = entryKey;

    if (OBJECT_DIRECT_KV_KEYS.has(key)) {
      labelTarget = entryKey;
      isOrphan = !isManagedRepoOrScope(entryKey, schemaVersion, managed, {
        strictScopeKeyOnV8: true,
      });
    } else if (OBJECT_WITH_VAL_SCOPE_KV_KEYS.has(key)) {
      labelTarget = entryVal?.scopeKey || entryVal?.repo || entryKey;
      isOrphan = !isManagedRepoOrScope(labelTarget, schemaVersion, managed, {
        strictScopeKeyOnV8: true,
      });
    } else if (key === 'active_pane_owners') {
      if (entryVal && typeof entryVal === 'object' && (entryVal.scopeKey || entryVal.repo)) {
        labelTarget = entryVal.scopeKey || entryVal.repo;
        isOrphan = !isManagedRepoOrScope(labelTarget, schemaVersion, managed, {
          strictScopeKeyOnV8: true,
        });
      } else if (schemaVersion >= 8) {
        const matchedScope = [...managed.managedScopeKeys].find(
          (sk) => entryKey === sk || entryKey.startsWith(`${sk}:`)
        );
        isOrphan = !matchedScope;
        if (isOrphan) {
          const directParsed = parseScopeKey(entryKey);
          if (directParsed) {
            labelTarget = directParsed.scopeKey;
          } else {
            const lastColon = entryKey.lastIndexOf(':');
            const candidate = lastColon > 0 ? entryKey.slice(0, lastColon) : '';
            const candidateParsed = candidate ? parseScopeKey(candidate) : null;
            labelTarget = candidateParsed ? candidateParsed.scopeKey : entryKey;
          }
        } else {
          labelTarget = entryKey;
        }
      } else {
        labelTarget = entryKey.split(':')[0];
        isOrphan = !isManagedRepoOrScope(labelTarget, schemaVersion, managed);
      }
    } else if (key === 'conversation_repo_bindings') {
      if (entryVal && typeof entryVal === 'object') {
        labelTarget = entryVal.scopeKey || entryVal.repo || '';
        isOrphan = !isManagedRepoOrScope(labelTarget, schemaVersion, managed, {
          strictScopeKeyOnV8: true,
        });
      }
    } else if (ALERT_DEDUP_KV_KEYS.has(key)) {
      if (isFlatAlertDedupKey(entryKey)) {
        labelTarget = extractAlertDedupTarget(entryKey, entryVal);
        isOrphan =
          !labelTarget ||
          !isManagedRepoOrScope(labelTarget, schemaVersion, managed, {
            strictScopeKeyOnV8: true,
          });
      } else if (entryVal && typeof entryVal === 'object' && !Array.isArray(entryVal)) {
        labelTarget =
          (typeof entryVal.scopeKey === 'string' && entryVal.scopeKey) ||
          (typeof entryVal.repo === 'string' && entryVal.repo) ||
          entryKey;
        const outerManaged = isManagedRepoOrScope(labelTarget, schemaVersion, managed, {
          strictScopeKeyOnV8: true,
        });
        if (!outerManaged) {
          isOrphan = true;
        } else {
          const innerNext = {};
          for (const [innerKey, innerVal] of Object.entries(entryVal)) {
            let innerIsOrphan = false;
            let innerTarget = '';
            if (isFlatAlertDedupKey(innerKey)) {
              innerTarget = extractAlertDedupTarget(innerKey, innerVal);
              innerIsOrphan =
                !innerTarget ||
                !isManagedRepoOrScope(innerTarget, schemaVersion, managed, {
                  strictScopeKeyOnV8: true,
                });
            } else if (innerVal && typeof innerVal === 'object' && !Array.isArray(innerVal)) {
              innerTarget =
                (typeof innerVal.scopeKey === 'string' && innerVal.scopeKey) ||
                (typeof innerVal.repo === 'string' && innerVal.repo) ||
                '';
              if (innerTarget) {
                innerIsOrphan = !isManagedRepoOrScope(innerTarget, schemaVersion, managed, {
                  strictScopeKeyOnV8: true,
                });
              }
            }
            if (innerIsOrphan) {
              orphanCount += 1;
              orphanReposSet.add(normalizeOrphanRepoLabel(innerTarget || innerKey, schemaVersion));
              continue;
            }
            innerNext[innerKey] = innerVal;
          }
          next[entryKey] = innerNext;
          continue;
        }
      } else {
        labelTarget = entryKey;
        isOrphan = !isManagedRepoOrScope(labelTarget, schemaVersion, managed, {
          strictScopeKeyOnV8: true,
        });
      }
    }

    if (isOrphan) {
      orphanCount += 1;
      orphanReposSet.add(normalizeOrphanRepoLabel(labelTarget, schemaVersion));
      continue;
    }
    next[entryKey] = entryVal;
  }

  return { orphanCount, nextValue: next };
}

function scanDatabaseOrphans(conn, managed) {
  const schemaVersion = readUserVersion(conn);
  if (!Number.isInteger(schemaVersion) || schemaVersion < 7) {
    throw new Error(
      `Unsupported database schema version ${schemaVersion}; db prune-orphans supports Schema v7 and v8+`
    );
  }

  const existingTables = listExistingTables(conn);
  const repoKeyCol = schemaVersion >= 8 ? 'scope_key' : 'repo';

  const orphanReposSet = new Set();
  const orphanSubsSet = new Set();
  const pendingInboxStatuses = {};
  let pendingInboxRows = 0;

  const repoTablePlans = [];
  const channelTablePlans = [];
  const kvPlans = [];
  const lockKeysToDelete = [];
  const tables = {};

  for (const tableName of PRUNE_REPO_TABLES) {
    if (!existingTables.has(tableName)) {
      tables[tableName] = { orphanRows: 0, deleted: 0 };
      continue;
    }
    const cols = listTableColumns(conn, tableName);
    const keyCol = cols.has(repoKeyCol) ? repoKeyCol : 'repo';
    const distinctRows = conn.prepare(`SELECT DISTINCT ${keyCol} AS key_val FROM ${tableName}`).all();
    const countStmt = conn.prepare(`SELECT COUNT(*) AS cnt FROM ${tableName} WHERE ${keyCol} IS ?`);
    const rawKeys = [];
    let orphanRows = 0;

    for (const row of distinctRows) {
      const rawVal = row.key_val;
      if (
        !isManagedRepoOrScope(rawVal, schemaVersion, managed, {
          strictScopeKeyOnV8: keyCol === 'scope_key',
        })
      ) {
        const cnt = Number(countStmt.get(rawVal)?.cnt || 0);
        if (cnt > 0) {
          rawKeys.push(rawVal);
          orphanRows += cnt;
          orphanReposSet.add(normalizeOrphanRepoLabel(rawVal, schemaVersion));
        }
      }
    }

    tables[tableName] = { orphanRows, deleted: 0 };
    if (rawKeys.length > 0) {
      repoTablePlans.push({ tableName, keyCol, rawKeys });
    }
  }

  for (const tableName of PRUNE_CHANNEL_TABLES) {
    if (!existingTables.has(tableName)) {
      tables[tableName] = { orphanRows: 0, deleted: 0 };
      continue;
    }
    const distinctRows = conn
      .prepare(`SELECT DISTINCT subscription_id AS sid_val FROM ${tableName}`)
      .all();
    const countStmt = conn.prepare(
      `SELECT COUNT(*) AS cnt FROM ${tableName} WHERE subscription_id IS ?`
    );
    const rawSubIds = [];
    let orphanRows = 0;

    for (const row of distinctRows) {
      const rawSid = row.sid_val;
      const cleanSid = String(rawSid ?? '').trim();
      if (!cleanSid || !managed.managedSubIds.has(cleanSid)) {
        const cnt = Number(countStmt.get(rawSid)?.cnt || 0);
        if (cnt > 0) {
          rawSubIds.push(rawSid);
          orphanRows += cnt;
          orphanSubsSet.add(cleanSid || '(empty)');
        }
      }
    }

    if (tableName === 'channel_inbox' && rawSubIds.length > 0) {
      const statusStmt = conn.prepare(
        `SELECT status, COUNT(*) AS cnt FROM channel_inbox WHERE subscription_id IS ? GROUP BY status`
      );
      for (const rawSid of rawSubIds) {
        for (const stRow of statusStmt.all(rawSid)) {
          const status = String(stRow?.status || '');
          const cnt = Number(stRow?.cnt || 0);
          if (ACTIVE_INBOX_STATUS_SET.has(status) && cnt > 0) {
            pendingInboxRows += cnt;
            pendingInboxStatuses[status] = (pendingInboxStatuses[status] || 0) + cnt;
          }
        }
      }
    }

    tables[tableName] = { orphanRows, deleted: 0 };
    if (rawSubIds.length > 0) {
      channelTablePlans.push({ tableName, rawSubIds });
    }
  }

  let kvOrphanRows = 0;
  if (existingTables.has('kv_store')) {
    const placeholders = REPO_KV_KEYS.map(() => '?').join(', ');
    const kvRows = conn
      .prepare(`SELECT key, value_json FROM kv_store WHERE key IN (${placeholders})`)
      .all(...REPO_KV_KEYS);
    for (const row of kvRows) {
      const key = String(row.key || '');
      const res = inspectKvEntry(
        key,
        row.value_json,
        schemaVersion,
        managed,
        orphanReposSet,
        orphanSubsSet
      );
      if (res.orphanCount > 0) {
        kvOrphanRows += res.orphanCount;
        kvPlans.push({ key, nextJson: JSON.stringify(res.nextValue), count: res.orphanCount });
      }
    }
  }
  tables.kv_store = { orphanRows: kvOrphanRows, deleted: 0 };

  let lockOrphanRows = 0;
  if (existingTables.has('distributed_locks')) {
    const lockRows = conn
      .prepare(
        "SELECT lock_key FROM distributed_locks WHERE lock_key LIKE 'sync:%' OR lock_key LIKE 'tick:%'"
      )
      .all();
    for (const row of lockRows) {
      const lockKey = String(row.lock_key || '');
      const target = lockKey.slice(5);
      if (
        !isManagedRepoOrScope(target, schemaVersion, managed, {
          strictScopeKeyOnV8: true,
        })
      ) {
        lockOrphanRows += 1;
        lockKeysToDelete.push(lockKey);
        orphanReposSet.add(normalizeOrphanRepoLabel(target, schemaVersion));
      }
    }
  }
  tables.distributed_locks = { orphanRows: lockOrphanRows, deleted: 0 };

  const totalOrphanRows = Object.values(tables).reduce((sum, t) => sum + t.orphanRows, 0);

  return {
    schemaVersion,
    orphanRepos: [...orphanReposSet].sort(),
    orphanSubscriptions: [...orphanSubsSet].sort(),
    pendingInboxRows,
    pendingInboxStatuses,
    totalOrphanRows,
    tables,
    plans: {
      repoTablePlans,
      channelTablePlans,
      kvPlans,
      lockKeysToDelete,
    },
  };
}

function buildPendingInboxGuardError(scan) {
  const breakdown = Object.entries(scan.pendingInboxStatuses)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([status, cnt]) => `${status}=${cnt}`)
    .join(', ');
  return new Error(
    `Refusing to prune ${scan.pendingInboxRows} active/pending channel_inbox orphan row(s) (${breakdown}). Inspect with --dry-run or pass --allow-pending-inbox to confirm deletion.`
  );
}

function pickUniqueBackupPath(dir, baseName) {
  const first = path.join(dir, baseName);
  if (!fs.existsSync(first)) return first;
  for (let i = 1; i <= 1000; i += 1) {
    const candidate = path.join(dir, `${baseName}.${i}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`Unable to allocate unique backup path in ${dir} for ${baseName}`);
}

/**
 * Check whether an active Sidecar lock exists in `dataDir` (live PID in `sidecar.lock`).
 */
export function assertNoActiveSidecarLock(dataDir, { isPidAlive = isProcessAlive } = {}) {
  if (!dataDir) return;
  const lockPath = path.join(path.resolve(dataDir), 'sidecar.lock');
  if (!fs.existsSync(lockPath)) return;
  const meta = readSidecarLockMetadata(lockPath);
  if (meta?.pid && isPidAlive(meta.pid)) {
    throw new Error(
      `Refusing to prune database while Sidecar is active (PID ${meta.pid}, lock: ${lockPath}). Stop the Sidecar before running --apply.`
    );
  }
}

/**
 * Inspect (default dry-run) or atomically prune orphan repository, subscription,
 * and KV rows from a Schema v7 or v8+ database without triggering `DispatchDb` auto-migration.
 */
export function pruneOrphans({
  dataDir = '',
  dbPath = '',
  configPath = '',
  cfg = null,
  apply = false,
  allowPendingInbox = false,
  backupDir = '',
  nowMs = Date.now(),
  isPidAlive = isProcessAlive,
} = {}) {
  const resolvedDataDir = dataDir ? path.resolve(dataDir) : dbPath ? path.dirname(path.resolve(dbPath)) : '';
  const resolvedDbPath = dbPath
    ? path.resolve(dbPath)
    : resolvedDataDir
      ? path.join(resolvedDataDir, 'dispatch.db')
      : '';
  const resolvedConfigPath = configPath
    ? path.resolve(configPath)
    : resolvedDataDir
      ? path.join(resolvedDataDir, 'config.json')
      : '';

  if (!resolvedDbPath || !fs.existsSync(resolvedDbPath)) {
    throw new Error(`Database file not found: ${resolvedDbPath || '(empty)'}`);
  }

  const managed = buildManagedSets({ configPath: resolvedConfigPath, cfg });

  let initialScan;
  const roConn = new DatabaseSync(resolvedDbPath, { readOnly: true });
  try {
    initialScan = scanDatabaseOrphans(roConn, managed);
  } finally {
    roConn.close();
  }

  const buildDeletedMap = (tablesObj) => {
    const out = {};
    for (const [name, info] of Object.entries(tablesObj)) {
      out[name] = info.deleted;
    }
    return out;
  };

  if (!apply) {
    return {
      ok: true,
      dataDir: resolvedDataDir,
      dbPath: resolvedDbPath,
      configPath: resolvedConfigPath,
      schemaVersion: initialScan.schemaVersion,
      dryRun: true,
      applied: false,
      orphanRepos: initialScan.orphanRepos,
      orphanSubscriptions: initialScan.orphanSubscriptions,
      pendingInboxRows: initialScan.pendingInboxRows,
      pendingInboxStatuses: initialScan.pendingInboxStatuses,
      totalOrphanRows: initialScan.totalOrphanRows,
      tables: initialScan.tables,
    };
  }

  assertNoActiveSidecarLock(resolvedDataDir, { isPidAlive });

  if (initialScan.pendingInboxRows > 0 && !allowPendingInbox) {
    throw buildPendingInboxGuardError(initialScan);
  }

  if (initialScan.totalOrphanRows === 0) {
    return {
      ok: true,
      dataDir: resolvedDataDir,
      dbPath: resolvedDbPath,
      configPath: resolvedConfigPath,
      schemaVersion: initialScan.schemaVersion,
      dryRun: false,
      applied: false,
      orphanRepos: [],
      orphanSubscriptions: [],
      pendingInboxRows: 0,
      pendingInboxStatuses: {},
      totalOrphanRows: 0,
      totalDeleted: 0,
      backupPath: null,
      configBackupPath: null,
      integrityCheck: 'ok',
      deleted: buildDeletedMap(initialScan.tables),
      tables: initialScan.tables,
    };
  }

  const ts = Number(nowMs) || Date.now();
  const resolvedBackupDir = backupDir
    ? path.resolve(backupDir)
    : path.dirname(resolvedDbPath);
  fs.mkdirSync(resolvedBackupDir, { recursive: true, mode: 0o700 });

  const rwConn = new DatabaseSync(resolvedDbPath);
  try {
    rwConn.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    assertWalCheckpointClean(rwConn, resolvedDbPath, { operation: 'db prune-orphans' });

    const backupPath = pickUniqueBackupPath(resolvedBackupDir, `dispatch.db.prune-bak.${ts}`);
    writePrivateBackup(resolvedDbPath, backupPath);

    let configBackupPath = null;
    if (resolvedConfigPath && fs.existsSync(resolvedConfigPath)) {
      configBackupPath = pickUniqueBackupPath(resolvedBackupDir, `config.json.prune-bak.${ts}`);
      writePrivateBackup(resolvedConfigPath, configBackupPath);
    }

    let finalScan = null;
    let totalDeleted = 0;
    let inTx = false;
    try {
      rwConn.exec('BEGIN IMMEDIATE');
      inTx = true;

      finalScan = scanDatabaseOrphans(rwConn, managed);
      if (finalScan.totalOrphanRows === 0) {
        rwConn.exec('ROLLBACK');
        inTx = false;
        fs.rmSync(backupPath, { force: true });
        if (configBackupPath) {
          fs.rmSync(configBackupPath, { force: true });
        }
        return {
          ok: true,
          dataDir: resolvedDataDir,
          dbPath: resolvedDbPath,
          configPath: resolvedConfigPath,
          schemaVersion: finalScan.schemaVersion,
          dryRun: false,
          applied: false,
          orphanRepos: [],
          orphanSubscriptions: [],
          pendingInboxRows: 0,
          pendingInboxStatuses: {},
          totalOrphanRows: 0,
          totalDeleted: 0,
          backupPath: null,
          configBackupPath: null,
          integrityCheck: 'ok',
          deleted: buildDeletedMap(finalScan.tables),
          tables: finalScan.tables,
        };
      }
      if (finalScan.pendingInboxRows > 0 && !allowPendingInbox) {
        throw buildPendingInboxGuardError(finalScan);
      }

      for (const plan of finalScan.plans.repoTablePlans) {
        const delStmt = rwConn.prepare(
          `DELETE FROM ${plan.tableName} WHERE ${plan.keyCol} IS ?`
        );
        let deleted = 0;
        for (const rawKey of plan.rawKeys) {
          const res = delStmt.run(rawKey);
          deleted += Number(res?.changes || 0);
        }
        finalScan.tables[plan.tableName].deleted = deleted;
        totalDeleted += deleted;
      }

      for (const plan of finalScan.plans.channelTablePlans) {
        const delStmt = rwConn.prepare(
          `DELETE FROM ${plan.tableName} WHERE subscription_id IS ?`
        );
        let deleted = 0;
        for (const rawSid of plan.rawSubIds) {
          const res = delStmt.run(rawSid);
          deleted += Number(res?.changes || 0);
        }
        finalScan.tables[plan.tableName].deleted = deleted;
        totalDeleted += deleted;
      }

      if (finalScan.plans.kvPlans.length > 0) {
        const updStmt = rwConn.prepare(
          'UPDATE kv_store SET value_json = ?, updated_at = ? WHERE key = ?'
        );
        let kvDeleted = 0;
        for (const kvPlan of finalScan.plans.kvPlans) {
          updStmt.run(kvPlan.nextJson, ts, kvPlan.key);
          kvDeleted += kvPlan.count;
        }
        finalScan.tables.kv_store.deleted = kvDeleted;
        totalDeleted += kvDeleted;
      }

      if (finalScan.plans.lockKeysToDelete.length > 0) {
        const delLockStmt = rwConn.prepare('DELETE FROM distributed_locks WHERE lock_key = ?');
        let lockDeleted = 0;
        for (const lockKey of finalScan.plans.lockKeysToDelete) {
          const res = delLockStmt.run(lockKey);
          lockDeleted += Number(res?.changes || 0);
        }
        finalScan.tables.distributed_locks.deleted = lockDeleted;
        totalDeleted += lockDeleted;
      }

      const checkRows = rwConn.prepare('PRAGMA integrity_check').all();
      if (
        checkRows.length !== 1 ||
        String(checkRows[0]?.integrity_check || '').toLowerCase() !== 'ok'
      ) {
        throw new Error(
          `PRAGMA integrity_check failed after db prune-orphans: ${JSON.stringify(checkRows)}`
        );
      }

      rwConn.exec('COMMIT');
      inTx = false;
    } catch (err) {
      if (inTx) {
        try {
          rwConn.exec('ROLLBACK');
        } catch (rollbackErr) {
          err.rollbackError = rollbackErr?.message || String(rollbackErr);
        }
      }
      throw err;
    }

    return {
      ok: true,
      dataDir: resolvedDataDir,
      dbPath: resolvedDbPath,
      configPath: resolvedConfigPath,
      schemaVersion: finalScan.schemaVersion,
      dryRun: false,
      applied: true,
      orphanRepos: finalScan.orphanRepos,
      orphanSubscriptions: finalScan.orphanSubscriptions,
      pendingInboxRows: finalScan.pendingInboxRows,
      pendingInboxStatuses: finalScan.pendingInboxStatuses,
      totalOrphanRows: finalScan.totalOrphanRows,
      totalDeleted,
      backupPath,
      configBackupPath,
      integrityCheck: 'ok',
      deleted: buildDeletedMap(finalScan.tables),
      tables: finalScan.tables,
    };
  } finally {
    rwConn.close();
  }
}
