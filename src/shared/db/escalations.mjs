import { optionalScopeKey, requireScopeParts } from './coordination.mjs';

// ---------- Channel Escalation Log ----------
export function claimEscalationPush(conn, opts = {}) {
  const {
    dedupKey,
    subscriptionId,
    number,
    stage,
    eventMarker = '',
    channelId = '',
    threadId = '',
    retryCooldownMs = 60_000,
    staleClaimMs = 120_000,
    nowMs = Date.now(),
  } = opts || {};
  const cleanKey = String(dedupKey || '').trim();
  const cleanSub = String(subscriptionId || '').trim();
  const num = Number(number);
  const cleanStage = String(stage || '').trim();
  if (!cleanKey || !cleanSub || (!(opts?.scopeKey ?? opts?.scope_key) && !opts?.repo) || !Number.isFinite(num) || num <= 0 || !cleanStage) {
    throw new Error('claimEscalationPush requires dedupKey, subscriptionId, scopeKey, positive number, and stage');
  }
  const scope = requireScopeParts(opts, 'claimEscalationPush');

  const ts = Number(nowMs) || Date.now();
  const cooldownMs = Math.max(0, Number(retryCooldownMs ?? 60_000));
  const staleMs = Math.max(0, Number(staleClaimMs ?? 120_000));

  conn.exec('BEGIN IMMEDIATE');
  try {
    const existing = conn
      .prepare('SELECT status, updated_at FROM channel_escalation_log WHERE dedup_key = ?')
      .get(cleanKey);

    if (existing) {
      if (existing.status === 'sent') {
        conn.exec('COMMIT');
        return false;
      }
      const ageMs = ts - Number(existing.updated_at || 0);
      if (existing.status === 'claimed' && ageMs < staleMs) {
        conn.exec('COMMIT');
        return false;
      }
      if (existing.status === 'failed' && ageMs < cooldownMs) {
        conn.exec('COMMIT');
        return false;
      }
    }

    conn
      .prepare(
        `INSERT INTO channel_escalation_log (
           dedup_key, subscription_id, scope_key, git_host, account_id, repo, number, stage, event_marker,
           channel_id, thread_id, message_id, status, detail, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 'claimed', '', ?, ?)
         ON CONFLICT(dedup_key) DO UPDATE SET
           subscription_id = excluded.subscription_id,
           scope_key = excluded.scope_key,
           git_host = excluded.git_host,
           account_id = excluded.account_id,
           repo = excluded.repo,
           number = excluded.number,
           stage = excluded.stage,
           event_marker = excluded.event_marker,
           channel_id = CASE WHEN excluded.channel_id <> '' THEN excluded.channel_id ELSE channel_escalation_log.channel_id END,
           thread_id = CASE WHEN excluded.thread_id <> '' THEN excluded.thread_id ELSE channel_escalation_log.thread_id END,
           status = 'claimed',
           detail = '',
           updated_at = excluded.updated_at`
      )
      .run(
        cleanKey,
        cleanSub,
        scope.scopeKey,
        scope.gitHost,
        scope.accountId,
        scope.repo,
        num,
        cleanStage,
        String(eventMarker || ''),
        String(channelId || ''),
        String(threadId || ''),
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

export function updateEscalationPushStatus(
  conn,
  dedupKey,
  status,
  { channelId, threadId, messageId, detail } = {},
  nowMs = Date.now()
) {
  const cleanKey = String(dedupKey || '').trim();
  if (!cleanKey) return 0;
  const sets = ['status = ?', 'updated_at = ?'];
  const params = [String(status || '').trim(), Number(nowMs) || Date.now()];
  if (channelId !== undefined) {
    sets.push('channel_id = ?');
    params.push(String(channelId));
  }
  if (threadId !== undefined) {
    sets.push('thread_id = ?');
    params.push(String(threadId));
  }
  if (messageId !== undefined) {
    sets.push('message_id = ?');
    params.push(String(messageId));
  }
  if (detail !== undefined) {
    sets.push('detail = ?');
    params.push(String(detail));
  }
  params.push(cleanKey);
  const res = conn
    .prepare(`UPDATE channel_escalation_log SET ${sets.join(', ')} WHERE dedup_key = ?`)
    .run(...params);
  return Number(res?.changes || 0);
}

export function getEscalationPushByKey(conn, dedupKey) {
  const cleanKey = String(dedupKey || '').trim();
  if (!cleanKey) return null;
  return (
    conn.prepare('SELECT * FROM channel_escalation_log WHERE dedup_key = ?').get(cleanKey) || null
  );
}

export function listEscalationPushes(conn, opts = {}) {
  const { subscriptionId = '', number = null, limit = 50 } = opts || {};
  const scopeKey = optionalScopeKey(opts, 'listEscalationPushes');
  const where = [];
  const params = [];
  const cleanSub = String(subscriptionId || '').trim();
  if (cleanSub) {
    where.push('subscription_id = ?');
    params.push(cleanSub);
  }
  if (scopeKey) {
    where.push('scope_key = ?');
    params.push(scopeKey);
  }
  if (number !== null && number !== undefined) {
    where.push('number = ?');
    params.push(Number(number));
  }
  const maxLimit = Math.max(1, Math.min(500, Number(limit) || 50));
  params.push(maxLimit);
  return conn
    .prepare(
      `SELECT * FROM channel_escalation_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY updated_at DESC LIMIT ?`
    )
    .all(...params);
}
