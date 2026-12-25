import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { LATEST_SCHEMA_VERSION, SCHEMA_MIGRATIONS } from '../src/shared/db/migrations.mjs';
import { V8_STAGED_SUFFIX } from '../src/shared/db/migration-v8.mjs';
import { isProcessAlive, readSidecarLockMetadata } from '../src/shared/hosts/sidecar-launcher.mjs';

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');
const MIN_SQLITE_BYTES = 100;

function createPreflightError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function lstatNoSymlink(filePath, label, hostId) {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink()) {
      throw createPreflightError(
        'DB_CORRUPT_OR_UNREADABLE',
        `DB_CORRUPT_OR_UNREADABLE (${hostId}): Refusing symlinked ${label} at "${filePath}". Replace the symlink with a regular file or restore from backup.`
      );
    }
    return st;
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    if (err?.code === 'DB_CORRUPT_OR_UNREADABLE') throw err;
    throw createPreflightError(
      'DB_CORRUPT_OR_UNREADABLE',
      `DB_CORRUPT_OR_UNREADABLE (${hostId}): Unable to inspect ${label} at "${filePath}": ${err?.message || err}`
    );
  }
}

function assertSqliteMagicHeader(dbPath, hostId) {
  const fd = fs.openSync(dbPath, 'r');
  try {
    const buf = Buffer.alloc(SQLITE_MAGIC.length);
    const bytesRead = fs.readSync(fd, buf, 0, SQLITE_MAGIC.length, 0);
    if (bytesRead < SQLITE_MAGIC.length || !buf.equals(SQLITE_MAGIC)) {
      throw createPreflightError(
        'DB_CORRUPT_OR_UNREADABLE',
        `DB_CORRUPT_OR_UNREADABLE (${hostId}): "${dbPath}" is missing a valid SQLite format 3 header magic.`
      );
    }
  } finally {
    fs.closeSync(fd);
  }
}

function wrapSqliteReadError(err, { hostId, dbPath, walSize }) {
  const rawMsg = `${err?.errstr || ''} ${err?.message || err || ''}`.trim();
  const isSqliteFailure =
    Number.isInteger(err?.errcode) ||
    /SQLITE_CORRUPT|SQLITE_NOTADB|SQLITE_CANTOPEN|SQLITE_READONLY|SQLITE_BUSY|database is locked|readonly/i.test(
      rawMsg
    );
  if (!isSqliteFailure) {
    return err;
  }
  const guidance =
    walSize > 0
      ? 'Ensure the data directory is writable or checkpoint/close active writers before retrying.'
      : 'Check file permissions or restore dispatch.db from a verified backup.';
  return createPreflightError(
    'DB_CORRUPT_OR_UNREADABLE',
    `DB_CORRUPT_OR_UNREADABLE (${hostId}): Failed read-only preflight open on "${dbPath}" (${rawMsg}). ${guidance}`
  );
}

/**
 * Run zero-side-effect read-only preflight checks for a single host data directory
 * before pausing, stopping, or overwriting any installed bundle.
 */
export function preflightSingleHostInstall({ hostId = 'unknown', dataDir = '' } = {}) {
  const cleanDataDir = String(dataDir || '').trim();
  if (!cleanDataDir) {
    return { ok: true, hostId, status: 'no_data_dir' };
  }

  const resolvedDataDir = path.resolve(cleanDataDir);
  const dbPath = path.join(resolvedDataDir, 'dispatch.db');
  const walPath = `${dbPath}-wal`;
  const shmPath = `${dbPath}-shm`;
  const configPath = path.join(resolvedDataDir, 'config.json');
  const stagedConfigPath = `${configPath}${V8_STAGED_SUFFIX}`;
  const lockPath = path.join(resolvedDataDir, 'sidecar.lock');

  const dbStat = lstatNoSymlink(dbPath, 'dispatch.db', hostId);
  const walStat = lstatNoSymlink(walPath, 'dispatch.db-wal', hostId);
  const shmStat = lstatNoSymlink(shmPath, 'dispatch.db-shm', hostId);
  lstatNoSymlink(configPath, 'config.json', hostId);
  lstatNoSymlink(stagedConfigPath, `config.json${V8_STAGED_SUFFIX}`, hostId);
  const lockStat = lstatNoSymlink(lockPath, 'sidecar.lock', hostId);

  if (lockStat) {
    if (!lockStat.isFile()) {
      throw createPreflightError(
        'DB_CORRUPT_OR_UNREADABLE',
        `DB_CORRUPT_OR_UNREADABLE (${hostId}): "${lockPath}" is not a regular file.`
      );
    }
    const lockMeta = readSidecarLockMetadata(lockPath);
    if (lockMeta?.pid && isProcessAlive(lockMeta.pid) && lockMeta?.mode === 'standalone-control') {
      throw createPreflightError(
        'STANDALONE_CONTROL_ACTIVE',
        `STANDALONE_CONTROL_ACTIVE (${hostId}): Live standalone-control daemon (pid=${lockMeta.pid}) owns "${resolvedDataDir}". Stop it before upgrading: node bin/dispatch.mjs control daemon stop --data-dir "${resolvedDataDir}"`
      );
    }
  }

  if (!dbStat) {
    return { ok: true, hostId, status: 'missing_db' };
  }
  if (!dbStat.isFile()) {
    throw createPreflightError(
      'DB_CORRUPT_OR_UNREADABLE',
      `DB_CORRUPT_OR_UNREADABLE (${hostId}): "${dbPath}" is not a regular file.`
    );
  }
  if (walStat && !walStat.isFile()) {
    throw createPreflightError(
      'DB_CORRUPT_OR_UNREADABLE',
      `DB_CORRUPT_OR_UNREADABLE (${hostId}): "${walPath}" is not a regular file.`
    );
  }
  if (shmStat && !shmStat.isFile()) {
    throw createPreflightError(
      'DB_CORRUPT_OR_UNREADABLE',
      `DB_CORRUPT_OR_UNREADABLE (${hostId}): "${shmPath}" is not a regular file.`
    );
  }

  const walSize = walStat ? walStat.size : 0;
  if (dbStat.size === 0) {
    if (walSize === 0) {
      return { ok: true, hostId, status: 'empty_0_byte' };
    }
    throw createPreflightError(
      'DB_CORRUPT_OR_UNREADABLE',
      `DB_CORRUPT_OR_UNREADABLE (${hostId}): 0-byte "${dbPath}" is paired with non-empty WAL (${walSize} bytes).`
    );
  }

  if (dbStat.size < MIN_SQLITE_BYTES) {
    throw createPreflightError(
      'DB_CORRUPT_OR_UNREADABLE',
      `DB_CORRUPT_OR_UNREADABLE (${hostId}): "${dbPath}" is truncated (${dbStat.size} bytes < ${MIN_SQLITE_BYTES} bytes).`
    );
  }

  assertSqliteMagicHeader(dbPath, hostId);

  let conn = null;
  try {
    if (walSize === 0) {
      const dbUrl = pathToFileURL(path.resolve(dbPath));
      dbUrl.search = 'mode=ro&immutable=1';
      conn = new DatabaseSync(dbUrl.href, { readOnly: true });
    } else {
      conn = new DatabaseSync(path.resolve(dbPath), { readOnly: true });
    }

    const versionRow = conn.prepare('PRAGMA user_version').get();
    const userVersion = Number(versionRow?.user_version ?? 0);
    conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table' LIMIT 1").get();

    if (userVersion > LATEST_SCHEMA_VERSION) {
      const diff = userVersion - LATEST_SCHEMA_VERSION;
      throw createPreflightError(
        'SCHEMA_DOWNGRADE_BLOCKED',
        `SCHEMA_DOWNGRADE_BLOCKED (${hostId}): "${resolvedDataDir}" has database schema v${userVersion}, which is +${diff} ahead of supported schema v${LATEST_SCHEMA_VERSION}. Back up "${dbPath}" or upgrade to a newer plugin release instead of downgrading.`
      );
    }

    const pendingMigrations = SCHEMA_MIGRATIONS.filter((m) => m.version > userVersion).sort(
      (a, b) => a.version - b.version
    );
    for (const migration of pendingMigrations) {
      if (typeof migration.preflight === 'function') {
        migration.preflight(conn, { configPath, dbPath, dataDir: resolvedDataDir });
      }
    }

    return { ok: true, hostId, status: 'verified', userVersion };
  } catch (err) {
    if (err?.code === 'SCHEMA_DOWNGRADE_BLOCKED' || err?.code === 'DB_CORRUPT_OR_UNREADABLE') {
      throw err;
    }
    throw wrapSqliteReadError(err, { hostId, dbPath, walSize });
  } finally {
    if (conn) {
      try {
        conn.close();
      } catch {
        // ignore close error on already-failed read-only handle
      }
    }
  }
}

/**
 * Run all-or-nothing preflight across every matched host before touching any host.
 */
export function runAllInstallPreflights(targets = []) {
  const results = [];
  for (const target of targets) {
    results.push(
      preflightSingleHostInstall({
        hostId: target.hostId,
        dataDir: target.dataDir,
      })
    );
  }
  return results;
}
