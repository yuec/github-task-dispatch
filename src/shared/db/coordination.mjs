import { assertValidScopeKey, normalizeRepoSlug, normalizeScopeGitHost } from '../scope-key.mjs';

export const PANE_OWNER_TTL_MS = 90_000;

export function requireScopeParts(input, label = 'DB operation') {
  if (typeof input === 'string') {
    const p = assertValidScopeKey(input);
    return { scopeKey: p.scopeKey, gitHost: p.gitHost, accountId: p.accountId, repo: p.repo };
  }
  if (input && typeof input === 'object') {
    const rawKey = input.scopeKey ?? input.scope_key;
    const p = assertValidScopeKey(rawKey);
    const rawDisplay = input.repo ? normalizeRepoSlug(input.repo) : '';
    const displayRepo = rawDisplay || p.repo;
    if (displayRepo.toLowerCase() !== p.repo) {
      throw new Error(`${label}: repo "${displayRepo}" conflicts with scopeKey "${p.scopeKey}"`);
    }
    const rawHost = input.gitHost || input.git_host;
    if (rawHost) {
      const host = normalizeScopeGitHost(rawHost, { allowEmpty: false });
      if (!host || host !== p.gitHost) {
        throw new Error(`${label}: gitHost "${rawHost}" conflicts with scopeKey "${p.scopeKey}"`);
      }
    }
    return { scopeKey: p.scopeKey, gitHost: p.gitHost, accountId: p.accountId, repo: displayRepo };
  }
  throw new Error(`${label}: scopeKey is required`);
}

export function optionalScopeKey(opts = {}, label = 'DB query') {
  if (typeof opts === 'string') {
    return opts ? assertValidScopeKey(opts).scopeKey : '';
  }
  const rawKey = opts?.scopeKey ?? opts?.scope_key;
  if (rawKey !== undefined && rawKey !== null && rawKey !== '') {
    const p = assertValidScopeKey(rawKey);
    if (opts?.repo) {
      const slug = normalizeRepoSlug(opts.repo);
      if (!slug || slug.toLowerCase() !== p.repo) {
        throw new Error(`${label}: repo "${opts.repo}" conflicts with scopeKey "${p.scopeKey}"`);
      }
    }
    return p.scopeKey;
  }
  if (opts?.repo !== undefined && opts?.repo !== null && opts?.repo !== '') {
    throw new Error(`${label}: bare "repo" filter is unsupported in Schema v8; pass "scopeKey"`);
  }
  return '';
}

export function parseJsonSafe(str, fallback = null) {
  if (!str) return fallback;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

// ---------- KV Store ----------
export function getKv(conn, key, fallback = null) {
  const row = conn.prepare('SELECT value_json FROM kv_store WHERE key = ?').get(key);
  if (!row) return fallback;
  return parseJsonSafe(row.value_json, fallback);
}

export function setKv(conn, key, value, nowMs = Date.now()) {
  conn
    .prepare(
      `INSERT INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
    )
    .run(key, JSON.stringify(value ?? null), nowMs);
}

// ---------- Distributed Locks ----------
export function tryAcquireLock(conn, lockKey, ownerId, ttlMs = 15_000, nowMs = Date.now()) {
  const key = String(lockKey || '').trim();
  const owner = String(ownerId || '').trim();
  if (!key || !owner) return false;
  const ttl = Math.max(1000, Number(ttlMs) || 15_000);
  const expiresAt = nowMs + ttl;

  conn.exec('BEGIN IMMEDIATE');
  try {
    const existing = conn
      .prepare('SELECT owner_id, expires_at FROM distributed_locks WHERE lock_key = ?')
      .get(key);
    if (existing && Number(existing.expires_at) > nowMs && existing.owner_id !== owner) {
      conn.exec('ROLLBACK');
      return false;
    }
    conn
      .prepare(
        `INSERT INTO distributed_locks (lock_key, owner_id, expires_at, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(lock_key) DO UPDATE SET
           owner_id = excluded.owner_id,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at`
      )
      .run(key, owner, expiresAt, nowMs);
    conn.exec('COMMIT');
    return true;
  } catch (err) {
    try {
      conn.exec('ROLLBACK');
    } catch {
      // ignore rollback error
    }
    throw err;
  }
}

export function releaseLock(conn, lockKey, ownerId) {
  const key = String(lockKey || '').trim();
  const owner = String(ownerId || '').trim();
  if (!key || !owner) return;
  conn
    .prepare('DELETE FROM distributed_locks WHERE lock_key = ? AND owner_id = ?')
    .run(key, owner);
}

/**
 * Release a distributed lock only when its ownerId carries a `<pid>:` prefix whose process has exited.
 */
export function releaseDeadOwnerLock(conn, lockKey, isPidAliveFn) {
  const key = String(lockKey || '').trim();
  if (!key || typeof isPidAliveFn !== 'function') return false;

  conn.exec('BEGIN IMMEDIATE');
  try {
    const existing = conn
      .prepare('SELECT owner_id FROM distributed_locks WHERE lock_key = ?')
      .get(key);
    const match = /^(\d+):/.exec(String(existing?.owner_id || ''));
    if (!match || isPidAliveFn(Number(match[1]))) {
      conn.exec('ROLLBACK');
      return false;
    }
    const res = conn
      .prepare('DELETE FROM distributed_locks WHERE lock_key = ? AND owner_id = ?')
      .run(key, existing.owner_id);
    conn.exec('COMMIT');
    return res.changes > 0;
  } catch (err) {
    try {
      conn.exec('ROLLBACK');
    } catch {
      // ignore rollback error
    }
    throw err;
  }
}

// ---------- Active Pane Ownership ----------
export function registerActivePaneOwner(
  conn,
  scopeInput,
  paneId,
  { nodeId = '', hostId = '', conversationId = '', ttlMs = PANE_OWNER_TTL_MS, nowMs = Date.now() } = {}
) {
  const cleanPaneId = String(paneId || '').trim();
  if (!scopeInput || !cleanPaneId) return;
  const scope = requireScopeParts(scopeInput, 'registerActivePaneOwner');
  const cleanNodeId = String(nodeId || '').trim();
  const cleanHostId = String(hostId || '').trim();
  const cleanConvId = String(conversationId || '').trim();
  const cleanTtl = Math.max(1000, Number(ttlMs) || PANE_OWNER_TTL_MS);
  const ts = Number(nowMs) || Date.now();

  const manageTx = !conn.isTransaction;
  if (manageTx) conn.exec('BEGIN IMMEDIATE');
  try {
    conn.prepare('DELETE FROM active_panes WHERE updated_at + ttl_ms <= ?').run(ts);
    conn
      .prepare(
        `INSERT INTO active_panes (
           scope_key, node_id, host_id, pane_id, conversation_id, updated_at, ttl_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_key, node_id, host_id, pane_id) DO UPDATE SET
           conversation_id = excluded.conversation_id,
           updated_at = excluded.updated_at,
           ttl_ms = excluded.ttl_ms`
      )
      .run(scope.scopeKey, cleanNodeId, cleanHostId, cleanPaneId, cleanConvId, ts, cleanTtl);
    if (manageTx) conn.exec('COMMIT');
  } catch (err) {
    if (manageTx) {
      try {
        conn.exec('ROLLBACK');
      } catch (rbErr) {
        err.rollbackError = rbErr?.message || String(rbErr);
      }
    }
    throw err;
  }
}

export function hasLiveActivePaneOwner(
  conn,
  scopeInput,
  nowMs = Date.now(),
  { nodeId = '', hostId = '' } = {}
) {
  if (!scopeInput) return false;
  const scope = requireScopeParts(scopeInput, 'hasLiveActivePaneOwner');
  const ts = Number(nowMs) || Date.now();
  const cleanNodeId = String(nodeId || '').trim();
  const cleanHostId = String(hostId || '').trim();
  const where = ['scope_key = ?', 'updated_at + ttl_ms > ?'];
  const params = [scope.scopeKey, ts];
  if (cleanNodeId) {
    where.push('node_id = ?');
    params.push(cleanNodeId);
  }
  if (cleanHostId) {
    where.push("(host_id = ? OR host_id = '')");
    params.push(cleanHostId);
  }
  const row = conn
    .prepare(`SELECT 1 AS found FROM active_panes WHERE ${where.join(' AND ')} LIMIT 1`)
    .get(...params);
  return Boolean(row?.found);
}

export function listLiveActivePanes(
  conn,
  { scopeKey = '', nodeId = '', hostId = '', nowMs = Date.now() } = {}
) {
  const cleanScope = optionalScopeKey({ scopeKey }, 'listLiveActivePanes');
  const cleanNodeId = String(nodeId || '').trim();
  const cleanHostId = String(hostId || '').trim();
  const ts = Number(nowMs) || Date.now();
  const where = ['updated_at + ttl_ms > ?'];
  const params = [ts];
  if (cleanScope) {
    where.push('scope_key = ?');
    params.push(cleanScope);
  }
  if (cleanNodeId) {
    where.push('node_id = ?');
    params.push(cleanNodeId);
  }
  if (cleanHostId) {
    where.push('host_id = ?');
    params.push(cleanHostId);
  }
  return conn
    .prepare(
      `SELECT scope_key, node_id, host_id, pane_id, conversation_id, updated_at, ttl_ms
       FROM active_panes
       WHERE ${where.join(' AND ')}
       ORDER BY updated_at DESC`
    )
    .all(...params);
}
