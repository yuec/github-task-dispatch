export const PANE_OWNER_TTL_MS = 90_000;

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
export function registerActivePaneOwner(conn, repo, paneId, { conversationId = '', nowMs = Date.now() } = {}) {
  if (!repo || !paneId) return;
  const cur = getKv(conn, 'active_pane_owners', {});
  const clean = {};
  for (const [k, v] of Object.entries(cur || {})) {
    if (v && Number(v.updatedAt || 0) + PANE_OWNER_TTL_MS > nowMs) {
      clean[k] = v;
    }
  }
  clean[`${repo}:${paneId}`] = { repo, paneId, conversationId, updatedAt: nowMs };
  setKv(conn, 'active_pane_owners', clean, nowMs);
}

export function hasLiveActivePaneOwner(conn, repo, nowMs = Date.now()) {
  const cur = getKv(conn, 'active_pane_owners', {});
  for (const v of Object.values(cur || {})) {
    if (v && v.repo === repo && Number(v.updatedAt || 0) + PANE_OWNER_TTL_MS > nowMs) {
      return true;
    }
  }
  return false;
}
