// ---------- Lease Watchdog Log ----------
export function hasLeaseWatchdogHandled(conn, dedupKey) {
  const cleanKey = String(dedupKey || '').trim();
  if (!cleanKey) return false;
  const row = conn
    .prepare('SELECT 1 AS found FROM lease_watchdog_log WHERE dedup_key = ?')
    .get(cleanKey);
  return Boolean(row?.found);
}

export function countActiveLeaseWatchdogRetries(conn, { repo, number, subscriptionId, slot = 'default' } = {}) {
  const cleanRepo = String(repo || '').trim();
  const num = Number(number);
  const cleanSub = String(subscriptionId || '').trim();
  const cleanSlot = String(slot || 'default').trim() || 'default';
  if (!cleanRepo || !Number.isFinite(num) || num <= 0 || !cleanSub) return 0;
  const row = conn
    .prepare(
      `SELECT COUNT(*) AS cnt FROM lease_watchdog_log
       WHERE repo = ? AND number = ? AND subscription_id = ? AND slot = ?
         AND action = 'retry' AND superseded = 0`
    )
    .get(cleanRepo, num, cleanSub, cleanSlot);
  return Number(row?.cnt || 0);
}

export function hasActiveLeaseWatchdogEscalation(conn, { repo, number, subscriptionId, slot = 'default' } = {}) {
  const cleanRepo = String(repo || '').trim();
  const num = Number(number);
  const cleanSub = String(subscriptionId || '').trim();
  const cleanSlot = String(slot || 'default').trim() || 'default';
  if (!cleanRepo || !Number.isFinite(num) || num <= 0 || !cleanSub) return false;
  const row = conn
    .prepare(
      `SELECT 1 AS found FROM lease_watchdog_log
       WHERE repo = ? AND number = ? AND subscription_id = ? AND slot = ?
         AND action = 'escalated' AND superseded = 0
       LIMIT 1`
    )
    .get(cleanRepo, num, cleanSub, cleanSlot);
  return Boolean(row?.found);
}

export function recordLeaseWatchdog(
  conn,
  {
    dedupKey,
    repo,
    number,
    subscriptionId,
    unit = '',
    slot = 'default',
    nonce = '',
    reason = 'lease_expired',
    action = 'retry',
    retryAttempt = 0,
    conversationId = '',
    detail = '',
  } = {},
  nowMs = Date.now()
) {
  const cleanKey = String(dedupKey || '').trim();
  const cleanRepo = String(repo || '').trim();
  const num = Number(number);
  const cleanSub = String(subscriptionId || '').trim();
  if (!cleanKey || !cleanRepo || !Number.isFinite(num) || num <= 0 || !cleanSub) {
    return false;
  }
  const ts = Number(nowMs) || Date.now();
  conn.exec('BEGIN IMMEDIATE');
  try {
    const existing = conn
      .prepare('SELECT dedup_key FROM lease_watchdog_log WHERE dedup_key = ?')
      .get(cleanKey);
    if (existing) {
      conn.exec('COMMIT');
      return false;
    }
    conn
      .prepare(
        `INSERT INTO lease_watchdog_log (
           dedup_key, repo, number, subscription_id, unit, slot, nonce,
           reason, action, retry_attempt, conversation_id, detail, superseded, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
      )
      .run(
        cleanKey,
        cleanRepo,
        num,
        cleanSub,
        String(unit || '').trim(),
        String(slot || 'default').trim() || 'default',
        String(nonce || '').trim(),
        String(reason || 'lease_expired').trim(),
        String(action || 'retry').trim(),
        Number(retryAttempt || 0),
        String(conversationId || '').trim(),
        String(detail || '').trim(),
        ts,
        ts
      );
    conn.exec('COMMIT');
    return true;
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
}

export function supersedeLeaseWatchdog(conn, { repo, number, subscriptionId = '', slot = '' } = {}, nowMs = Date.now()) {
  const cleanRepo = String(repo || '').trim();
  const num = Number(number);
  if (!cleanRepo || !Number.isFinite(num) || num <= 0) return 0;
  const where = ['repo = ?', 'number = ?', 'superseded = 0'];
  const params = [Number(nowMs) || Date.now(), cleanRepo, num];
  if (subscriptionId) {
    where.push('subscription_id = ?');
    params.push(String(subscriptionId).trim());
  }
  if (slot) {
    where.push('slot = ?');
    params.push(String(slot).trim());
  }
  const res = conn
    .prepare(`UPDATE lease_watchdog_log SET superseded = 1, updated_at = ? WHERE ${where.join(' AND ')}`)
    .run(...params);
  return Number(res?.changes || 0);
}

export function listLeaseWatchdogLogs(conn, { repo = '', number = null, subscriptionId = '', limit = 50 } = {}) {
  const where = [];
  const params = [];
  if (repo) {
    where.push('repo = ?');
    params.push(String(repo).trim());
  }
  if (number !== null && number !== undefined) {
    where.push('number = ?');
    params.push(Number(number));
  }
  if (subscriptionId) {
    where.push('subscription_id = ?');
    params.push(String(subscriptionId).trim());
  }
  const maxLimit = Math.max(1, Math.min(500, Number(limit) || 50));
  params.push(maxLimit);
  return conn
    .prepare(
      `SELECT * FROM lease_watchdog_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY updated_at DESC, created_at DESC LIMIT ?`
    )
    .all(...params);
}
