import { optionalScopeKey, parseJsonSafe, requireScopeParts } from './coordination.mjs';
import { buildPaneDispatchTargetWhere } from './pane-dispatch.mjs';

// ---------- Subscription-Isolated State ----------
export function getSubscriptionItem(conn, subscriptionId, scopeInput, number) {
  const scope = requireScopeParts(scopeInput, 'getSubscriptionItem');
  const row = conn
    .prepare(
      'SELECT * FROM subscription_items WHERE subscription_id = ? AND scope_key = ? AND number = ?'
    )
    .get(subscriptionId, scope.scopeKey, Number(number));
  if (!row) {
    return {
      subscription_id: subscriptionId,
      scope_key: scope.scopeKey,
      git_host: scope.gitHost,
      account_id: scope.accountId,
      repo: scope.repo,
      number: Number(number),
      unread_count: 0,
      pending_dispatch: 0,
      last_dispatch_action: '',
      last_read_at: 0,
      last_dispatched_at: 0,
      muted: 0,
      pinned: 0,
      updated_at: 0,
    };
  }
  return row;
}

export function upsertSubscriptionItem(conn, subscriptionId, scopeInput, number, patch = {}, nowMs = Date.now()) {
  const scope = requireScopeParts(scopeInput, 'upsertSubscriptionItem');
  const prev = getSubscriptionItem(conn, subscriptionId, scope, number);
  const next = {
    subscription_id: subscriptionId,
    scope_key: scope.scopeKey,
    git_host: scope.gitHost,
    account_id: scope.accountId,
    repo: scope.repo,
    number: Number(number),
    unread_count:
      patch.unread_count !== undefined
        ? Number(patch.unread_count)
        : patch.increment_unread
          ? Number(prev.unread_count || 0) + Number(patch.increment_unread)
          : Number(prev.unread_count || 0),
    pending_dispatch:
      patch.pending_dispatch !== undefined
        ? Number(Boolean(patch.pending_dispatch))
        : Number(prev.pending_dispatch || 0),
    last_dispatch_action:
      patch.last_dispatch_action !== undefined
        ? String(patch.last_dispatch_action)
        : String(prev.last_dispatch_action || ''),
    last_read_at:
      patch.last_read_at !== undefined ? Number(patch.last_read_at) : Number(prev.last_read_at || 0),
    last_dispatched_at:
      patch.last_dispatched_at !== undefined
        ? Number(patch.last_dispatched_at)
        : Number(prev.last_dispatched_at || 0),
    muted: patch.muted !== undefined ? Number(Boolean(patch.muted)) : Number(prev.muted || 0),
    pinned: patch.pinned !== undefined ? Number(Boolean(patch.pinned)) : Number(prev.pinned || 0),
    updated_at: nowMs,
  };

  conn
    .prepare(
      `INSERT INTO subscription_items (
         subscription_id, scope_key, git_host, account_id, repo, number, unread_count, pending_dispatch,
         last_dispatch_action, last_read_at, last_dispatched_at, muted, pinned, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(subscription_id, scope_key, number) DO UPDATE SET
         git_host = excluded.git_host,
         account_id = excluded.account_id,
         repo = excluded.repo,
         unread_count = excluded.unread_count,
         pending_dispatch = excluded.pending_dispatch,
         last_dispatch_action = excluded.last_dispatch_action,
         last_read_at = excluded.last_read_at,
         last_dispatched_at = excluded.last_dispatched_at,
         muted = excluded.muted,
         pinned = excluded.pinned,
         updated_at = excluded.updated_at`
    )
    .run(
      next.subscription_id,
      next.scope_key,
      next.git_host,
      next.account_id,
      next.repo,
      next.number,
      next.unread_count,
      next.pending_dispatch,
      next.last_dispatch_action,
      next.last_read_at,
      next.last_dispatched_at,
      next.muted,
      next.pinned,
      next.updated_at
    );

  return next;
}

export function clearUnreadForItem(conn, scopeInput, number, nowMs = Date.now()) {
  const scope = requireScopeParts(scopeInput, 'clearUnreadForItem');
  conn
    .prepare(
      `UPDATE subscription_items SET unread_count = 0, pending_dispatch = 0, last_read_at = ?, updated_at = ?
       WHERE scope_key = ? AND number = ?`
    )
    .run(nowMs, nowMs, scope.scopeKey, Number(number));
}

// ---------- Label Epochs ----------
export function getLabelEpoch(conn, subscriptionId, scopeInput, number, ruleKey = 'stage_rule') {
  const scope = requireScopeParts(scopeInput, 'getLabelEpoch');
  return (
    conn
      .prepare(
        `SELECT * FROM label_epochs WHERE subscription_id = ? AND scope_key = ? AND number = ? AND rule_key = ?`
      )
      .get(subscriptionId, scope.scopeKey, Number(number), ruleKey) || {
      subscription_id: subscriptionId,
      scope_key: scope.scopeKey,
      git_host: scope.gitHost,
      account_id: scope.accountId,
      repo: scope.repo,
      number: Number(number),
      rule_key: ruleKey,
      is_active: 0,
      epoch: 0,
      last_transition_at: 0,
    }
  );
}

export function setLabelEpoch(conn, subscriptionId, scopeInput, number, ruleKey, { isActive, epoch }, nowMs = Date.now()) {
  const scope = requireScopeParts(scopeInput, 'setLabelEpoch');
  conn
    .prepare(
      `INSERT INTO label_epochs (
         subscription_id, scope_key, git_host, account_id, repo, number, rule_key, is_active, epoch, last_transition_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(subscription_id, scope_key, number, rule_key) DO UPDATE SET
         git_host = excluded.git_host,
         account_id = excluded.account_id,
         repo = excluded.repo,
         is_active = excluded.is_active,
         epoch = excluded.epoch,
         last_transition_at = excluded.last_transition_at`
    )
    .run(
      subscriptionId,
      scope.scopeKey,
      scope.gitHost,
      scope.accountId,
      scope.repo,
      Number(number),
      ruleKey,
      isActive ? 1 : 0,
      Number(epoch),
      nowMs
    );
}

export function listLabelEpochsForItem(
  conn,
  scopeInput,
  number,
  { subscriptionIds = null, ruleKeys = [] } = {}
) {
  const num = Number(number);
  if (!scopeInput || !Number.isFinite(num) || num <= 0) return [];
  const scope = requireScopeParts(scopeInput, 'listLabelEpochsForItem');

  const where = ['scope_key = ?', 'number = ?'];
  const params = [scope.scopeKey, num];

  if (Array.isArray(subscriptionIds)) {
    const cleanSubs = subscriptionIds.map((s) => String(s || '').trim()).filter(Boolean);
    if (cleanSubs.length === 0) return [];
    where.push(`subscription_id IN (${cleanSubs.map(() => '?').join(', ')})`);
    params.push(...cleanSubs);
  }

  const cleanRuleKeys = Array.isArray(ruleKeys)
    ? ruleKeys.map((k) => String(k || '').trim()).filter(Boolean)
    : [];
  if (cleanRuleKeys.length > 0) {
    where.push(`rule_key IN (${cleanRuleKeys.map(() => '?').join(', ')})`);
    params.push(...cleanRuleKeys);
  }

  return conn
    .prepare(
      `SELECT subscription_id, scope_key, git_host, account_id, repo, number, rule_key, is_active, epoch, last_transition_at
       FROM label_epochs
       WHERE ${where.join(' AND ')}
       ORDER BY last_transition_at DESC, epoch DESC`
    )
    .all(...params);
}

export function listLabelEpochSubscriptions(conn, scopeInput, number) {
  const num = Number(number);
  if (!scopeInput || !Number.isFinite(num) || num <= 0) return [];
  const scope = requireScopeParts(scopeInput, 'listLabelEpochSubscriptions');
  return conn
    .prepare('SELECT DISTINCT subscription_id FROM label_epochs WHERE scope_key = ? AND number = ?')
    .all(scope.scopeKey, num)
    .map((r) => String(r?.subscription_id || '').trim())
    .filter(Boolean);
}

export function listLabelEpochScopeKeysForRepo(conn, repo, number = null) {
  const slug = String(repo || '').trim();
  if (!slug) return [];
  const hasNum = number !== undefined && number !== null && Number.isFinite(Number(number));
  const rows = hasNum
    ? conn
        .prepare('SELECT DISTINCT scope_key FROM label_epochs WHERE LOWER(repo) = LOWER(?) AND number = ?')
        .all(slug, Number(number))
    : conn
        .prepare('SELECT DISTINCT scope_key FROM label_epochs WHERE LOWER(repo) = LOWER(?)')
        .all(slug);
  return rows.map((r) => String(r?.scope_key || '').trim()).filter(Boolean);
}

// ---------- Worker Occupancy ----------
export function reapExpiredOccupancy(conn, nowMs = Date.now()) {
  const res = conn
    .prepare(`DELETE FROM worker_occupancy WHERE status = 'released' OR expires_at <= ?`)
    .run(nowMs);
  return Number(res?.changes || 0);
}

export function listActiveOccupancy(conn, opts = {}) {
  const { memberId = '', subscriptionId = '', number = null, nowMs = Date.now() } = opts || {};
  const scopeKey = optionalScopeKey(opts, 'listActiveOccupancy');
  const where = [`status = 'busy'`, `expires_at > ?`];
  const params = [nowMs];
  if (memberId) {
    where.push('member_id = ?');
    params.push(memberId);
  }
  if (subscriptionId) {
    where.push('subscription_id = ?');
    params.push(subscriptionId);
  }
  if (scopeKey) {
    where.push('scope_key = ?');
    params.push(scopeKey);
  }
  if (number !== null && number !== undefined) {
    where.push('number = ?');
    params.push(Number(number));
  }
  return conn
    .prepare(`SELECT * FROM worker_occupancy WHERE ${where.join(' AND ')} ORDER BY acquired_at ASC`)
    .all(...params);
}

export function countActiveOccupancyForMember(conn, memberId, nowMs = Date.now(), { subscriptionId = '' } = {}) {
  if (subscriptionId) {
    const row = conn
      .prepare(
        `SELECT COUNT(*) AS cnt FROM worker_occupancy WHERE subscription_id = ? AND member_id = ? AND status = 'busy' AND expires_at > ?`
      )
      .get(subscriptionId, memberId, nowMs);
    return Number(row?.cnt || 0);
  }
  const row = conn
    .prepare(`SELECT COUNT(*) AS cnt FROM worker_occupancy WHERE member_id = ? AND status = 'busy' AND expires_at > ?`)
    .get(memberId, nowMs);
  return Number(row?.cnt || 0);
}

export function countActiveOccupancyForSubscription(conn, subscriptionId, nowMs = Date.now()) {
  const row = conn
    .prepare(
      `SELECT COUNT(*) AS cnt FROM worker_occupancy WHERE subscription_id = ? AND status = 'busy' AND expires_at > ?`
    )
    .get(subscriptionId, nowMs);
  return Number(row?.cnt || 0);
}

export function acquireOccupancy(conn, opts = {}) {
  const {
    memberId,
    subscriptionId,
    number,
    slot = 'default',
    conversationId = '',
    deliveryId = '',
    unit = '',
    targetNodeId = '',
    targetHostId = '',
    ttlMs = 45 * 60_000,
    nowMs = Date.now(),
  } = opts;
  const scope = requireScopeParts(opts, 'acquireOccupancy');
  const cleanTargetNodeId = String(targetNodeId || '').trim();
  const cleanTargetHostId = String(targetHostId || '').trim();
  const expiresAt = nowMs + Math.max(60_000, Number(ttlMs));
  conn.exec('BEGIN IMMEDIATE');
  try {
    conn
      .prepare(
        `DELETE FROM worker_occupancy
         WHERE subscription_id = ? AND scope_key = ? AND number = ? AND slot = ? AND member_id != ?`
      )
      .run(subscriptionId, scope.scopeKey, Number(number), slot, memberId);
    conn
      .prepare(
        `INSERT INTO worker_occupancy (
           member_id, subscription_id, scope_key, git_host, account_id, repo, number, slot,
           conversation_id, delivery_id, unit, target_node_id, target_host_id, acquired_at, expires_at, status
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'busy')
         ON CONFLICT(member_id, scope_key, number, slot) DO UPDATE SET
           subscription_id = excluded.subscription_id,
           git_host = excluded.git_host,
           account_id = excluded.account_id,
           repo = excluded.repo,
           conversation_id = excluded.conversation_id,
           delivery_id = excluded.delivery_id,
           unit = excluded.unit,
           target_node_id = excluded.target_node_id,
           target_host_id = excluded.target_host_id,
           acquired_at = excluded.acquired_at,
           expires_at = excluded.expires_at,
           status = 'busy'`
      )
      .run(
        memberId,
        subscriptionId,
        scope.scopeKey,
        scope.gitHost,
        scope.accountId,
        scope.repo,
        Number(number),
        slot,
        conversationId,
        deliveryId,
        unit,
        cleanTargetNodeId,
        cleanTargetHostId,
        nowMs,
        expiresAt
      );
    conn.exec('COMMIT');
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
}

export function releaseOccupancy(conn, opts = {}) {
  const { memberId = '', subscriptionId = '', number = null, slot = '' } = opts || {};
  const scopeKey = optionalScopeKey(opts, 'releaseOccupancy');
  const where = [];
  const params = [];
  if (memberId) {
    where.push('member_id = ?');
    params.push(memberId);
  }
  if (subscriptionId) {
    where.push('subscription_id = ?');
    params.push(subscriptionId);
  }
  if (scopeKey) {
    where.push('scope_key = ?');
    params.push(scopeKey);
  }
  if (number !== null && number !== undefined) {
    where.push('number = ?');
    params.push(Number(number));
  }
  if (slot) {
    where.push('slot = ?');
    params.push(slot);
  }
  if (where.length === 0) return 0;
  const res = conn.prepare(`DELETE FROM worker_occupancy WHERE ${where.join(' AND ')}`).run(...params);
  return Number(res?.changes || 0);
}

// ---------- Dispatch Log & Atomic Claims ----------
export function claimDispatchEvent(conn, opts = {}) {
  const {
    eventKey,
    subscriptionId,
    number,
    unit = '',
    slot = 'default',
    routeMode = '',
    targetNodeId = '',
    targetHostId = '',
    ruleReason = '',
    modelRequested = '',
    promptPreview = '',
    nowMs = Date.now(),
  } = opts;
  const scope = requireScopeParts(opts, 'claimDispatchEvent');
  const cleanTargetNodeId = String(targetNodeId || '').trim();
  const cleanTargetHostId = String(targetHostId || '').trim();
  conn.exec('BEGIN IMMEDIATE');
  try {
    const existing = conn
      .prepare('SELECT id, status FROM dispatch_log WHERE event_key = ?')
      .get(eventKey);
    if (existing) {
      conn.exec('COMMIT');
      return false;
    }
    conn
      .prepare(
        `INSERT INTO dispatch_log (
           event_key, subscription_id, scope_key, git_host, account_id, repo, number, unit, slot, route_mode,
           target_node_id, target_host_id, model_requested, rule_reason, status, prompt_preview, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'claimed', ?, ?, ?)`
      )
      .run(
        eventKey,
        subscriptionId,
        scope.scopeKey,
        scope.gitHost,
        scope.accountId,
        scope.repo,
        Number(number),
        unit,
        slot,
        routeMode,
        cleanTargetNodeId,
        cleanTargetHostId,
        modelRequested,
        ruleReason,
        promptPreview,
        nowMs,
        nowMs
      );
    conn.exec('COMMIT');
    return true;
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
}

export function getDispatchByEventKey(conn, eventKey) {
  const row = conn.prepare('SELECT * FROM dispatch_log WHERE event_key = ?').get(eventKey);
  if (!row) return null;
  return {
    ...row,
    fallback_attempts: parseJsonSafe(row.fallback_attempts_json, []),
  };
}

export function updateDispatchStatus(
  conn,
  eventKey,
  status,
  {
    detail,
    targetConversationId,
    deliveryId,
    modelUsed,
    fallbackAttempts,
    retryCount,
    nextRetryAt,
    promptPreview,
    unit,
    slot,
    routeMode,
    targetNodeId,
    targetHostId,
    claimedNodeId,
    claimedHostId,
  } = {},
  nowMs = Date.now()
) {
  const sets = ['status = ?', 'updated_at = ?'];
  const params = [status, nowMs];
  if (detail !== undefined) {
    sets.push('detail = ?');
    params.push(String(detail));
  }
  if (targetConversationId !== undefined) {
    sets.push('target_conversation_id = ?');
    params.push(String(targetConversationId));
  }
  if (deliveryId !== undefined) {
    sets.push('delivery_id = ?');
    params.push(String(deliveryId));
  }
  if (modelUsed !== undefined) {
    sets.push('model_used = ?');
    params.push(String(modelUsed));
  }
  if (fallbackAttempts !== undefined) {
    sets.push('fallback_attempts_json = ?');
    params.push(JSON.stringify(fallbackAttempts));
  }
  if (retryCount !== undefined) {
    sets.push('retry_count = ?');
    params.push(Number(retryCount));
  }
  if (nextRetryAt !== undefined) {
    sets.push('next_retry_at = ?');
    params.push(Number(nextRetryAt));
  }
  if (promptPreview !== undefined) {
    sets.push('prompt_preview = ?');
    params.push(String(promptPreview));
  }
  if (unit !== undefined) {
    sets.push('unit = ?');
    params.push(String(unit));
  }
  if (slot !== undefined) {
    sets.push('slot = ?');
    params.push(String(slot));
  }
  if (routeMode !== undefined) {
    sets.push('route_mode = ?');
    params.push(String(routeMode));
  }
  if (targetNodeId !== undefined) {
    sets.push('target_node_id = ?');
    params.push(String(targetNodeId));
  }
  if (targetHostId !== undefined) {
    sets.push('target_host_id = ?');
    params.push(String(targetHostId));
  }
  if (claimedNodeId !== undefined) {
    sets.push('claimed_node_id = ?');
    params.push(String(claimedNodeId));
  }
  if (claimedHostId !== undefined) {
    sets.push('claimed_host_id = ?');
    params.push(String(claimedHostId));
  }
  params.push(eventKey);
  conn.prepare(`UPDATE dispatch_log SET ${sets.join(', ')} WHERE event_key = ?`).run(...params);
}

export function releaseClaimedDispatches(conn, eventKeys = [], nowMs = Date.now()) {
  const cleanKeys = Array.from(
    new Set(
      (Array.isArray(eventKeys) ? eventKeys : [eventKeys])
        .map((k) => String(k || '').trim())
        .filter(Boolean)
    )
  );
  if (cleanKeys.length === 0) return 0;
  const stmt = conn.prepare(
    `UPDATE dispatch_log
     SET status = 'failed', next_retry_at = 0, detail = 'released_on_shutdown', updated_at = ?
     WHERE event_key = ? AND status = 'claimed'`
  );
  let released = 0;
  conn.exec('BEGIN IMMEDIATE');
  try {
    for (const key of cleanKeys) {
      const res = stmt.run(Number(nowMs), key);
      released += Number(res?.changes || 0);
    }
    conn.exec('COMMIT');
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
  return released;
}

export function getLastDispatchedAtForSubscription(conn, subscriptionId, scopeInput, number) {
  const scope = requireScopeParts(scopeInput, 'getLastDispatchedAtForSubscription');
  const row = conn
    .prepare(
      `SELECT MAX(updated_at) AS last_at FROM dispatch_log
       WHERE subscription_id = ? AND scope_key = ? AND number = ? AND status IN ('sent', 'notified', 'pending_pane', 'pane_claimed', 'queued', 'started', 'unconfirmed')`
    )
    .get(subscriptionId, scope.scopeKey, Number(number));
  return Number(row?.last_at || 0);
}

export function getLastSentDispatchAtForMember(
  conn,
  { subscriptionId, conversationId = '', unit = '' } = {}
) {
  const cleanSub = String(subscriptionId || '').trim();
  const cleanConv = String(conversationId || '').trim();
  const unitName = String(unit || '').trim();
  if (!cleanSub) return 0;
  const row = cleanConv
    ? conn
        .prepare(
          `SELECT MAX(updated_at) AS last_at
           FROM dispatch_log
           WHERE subscription_id = ?
             AND (target_conversation_id = ? OR (? != '' AND LOWER(unit) = LOWER(?)))
             AND status = 'sent'`
        )
        .get(cleanSub, cleanConv, unitName, unitName)
    : conn
        .prepare(
          `SELECT MAX(updated_at) AS last_at
           FROM dispatch_log
           WHERE subscription_id = ? AND ? != '' AND LOWER(unit) = LOWER(?) AND status = 'sent'`
        )
        .get(cleanSub, unitName, unitName);
  return Number(row?.last_at || 0);
}

export function listPendingRetries(conn, nowMs = Date.now(), limit = 20) {
  return conn
    .prepare(
      `SELECT * FROM dispatch_log
       WHERE status = 'failed'
         AND next_retry_at > 0
         AND next_retry_at <= ?
         AND event_key NOT LIKE 'ch:%'
         AND number > 0
       ORDER BY next_retry_at ASC LIMIT ?`
    )
    .all(nowMs, limit)
    .map((r) => ({
      ...r,
      fallback_attempts: parseJsonSafe(r.fallback_attempts_json, []),
    }));
}

export function listPendingDeliveries(conn) {
  return conn.prepare(`
    SELECT delivery_id AS deliveryId,
           target_conversation_id AS conversationId,
           status,
           target_node_id AS targetNodeId,
           target_host_id AS targetHostId,
           claimed_node_id AS claimedNodeId,
           claimed_host_id AS claimedHostId,
           MIN(updated_at) AS updatedAt
    FROM dispatch_log WHERE status IN ('queued', 'started') AND delivery_id <> ''
    GROUP BY delivery_id, target_conversation_id, status, target_node_id, target_host_id, claimed_node_id, claimed_host_id
  `).all();
}

// One submission can represent several coalesced Slack messages. A delayed
// receipt must never overwrite a terminal status or a dismissed inbox row.
export function settleDelivery(conn, deliveryId, status, detail, nowMs = Date.now()) {
  if (!deliveryId || !['started', 'sent', 'failed', 'unconfirmed'].includes(status)) return;
  conn.exec('BEGIN IMMEDIATE');
  try {
    const rows = conn.prepare(`
      UPDATE dispatch_log SET status = ?, detail = ?, updated_at = ?
      WHERE delivery_id = ? AND status IN ('queued', 'started') AND status <> ?
      RETURNING event_key
    `).all(status, detail, nowMs, deliveryId, status);
    const update = conn.prepare(`
      UPDATE channel_inbox SET status = ?, last_error = ?, updated_at = ?
      WHERE event_key = ? AND status IN ('queued', 'started')
    `);
    const error = status === 'failed' || status === 'unconfirmed' ? detail : '';
    for (const row of rows) update.run(status, error, nowMs, row.event_key);
    if (status === 'failed' && rows.length) {
      // Never release a newer assignment of the same slot.
      conn.prepare('DELETE FROM worker_occupancy WHERE delivery_id = ?').run(deliveryId);
    }
    conn.exec('COMMIT');
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
}

export function listQueuedBusyDispatches(conn, subscriptionId = '', limit = 50, scopeKey = '') {
  const where = [`status = 'queued_busy'`];
  const params = [];
  if (subscriptionId) {
    where.push('subscription_id = ?');
    params.push(subscriptionId);
  }
  if (scopeKey) {
    where.push('scope_key = ?');
    params.push(scopeKey);
  }
  params.push(limit);
  return conn
    .prepare(`SELECT * FROM dispatch_log WHERE ${where.join(' AND ')} ORDER BY created_at ASC LIMIT ?`)
    .all(...params)
    .map((r) => ({
      ...r,
      fallback_attempts: parseJsonSafe(r.fallback_attempts_json, []),
    }));
}

export function hasProcessedDispatchForPrefix(conn, baseEventKey) {
  const key = String(baseEventKey || '');
  if (!key) return false;
  const row = conn
    .prepare(
      `SELECT 1 AS found FROM dispatch_log
       WHERE (event_key = ? OR substr(event_key, 1, length(?) + 1) = ? || ':')
         AND status != 'queued_busy'
       LIMIT 1`
    )
    .get(key, key, key);
  return Boolean(row?.found);
}

export function countPendingPaneDispatches(conn, opts = {}) {
  const target = buildPaneDispatchTargetWhere(opts, {
    defaultMatchAll: true,
    label: 'countPendingPaneDispatches',
  });
  const where = [`status IN ('pending_pane', 'pane_claimed')`, ...target.where];
  const row = conn
    .prepare(`SELECT COUNT(*) AS cnt FROM dispatch_log WHERE ${where.join(' AND ')}`)
    .get(...target.params);
  return Number(row?.cnt || 0);
}

export function countUnconfirmedDeliveries(conn, opts = {}) {
  const scopeKey = optionalScopeKey(opts, 'countUnconfirmedDeliveries');
  const row = scopeKey
    ? conn
        .prepare(`SELECT COUNT(*) AS cnt FROM dispatch_log WHERE status = 'unconfirmed' AND scope_key = ?`)
        .get(scopeKey)
    : conn
        .prepare(`SELECT COUNT(*) AS cnt FROM dispatch_log WHERE status = 'unconfirmed'`)
        .get();
  return Number(row?.cnt || 0);
}

export function listDispatchLogs(conn, opts = {}) {
  const { subscriptionId = '', number = null, eventKeyPrefix = '', limit = 80 } = opts || {};
  const scopeKey = optionalScopeKey(opts, 'listDispatchLogs');
  const where = [];
  const params = [];
  if (subscriptionId) {
    where.push('subscription_id = ?');
    params.push(subscriptionId);
  }
  if (scopeKey) {
    where.push('scope_key = ?');
    params.push(scopeKey);
  }
  if (number !== null && number !== undefined) {
    where.push('number = ?');
    params.push(Number(number));
  }
  if (eventKeyPrefix) {
    where.push("(event_key = ? OR substr(event_key, 1, length(?) + 1) = ? || ':')");
    params.push(eventKeyPrefix, eventKeyPrefix, eventKeyPrefix);
  }
  const sql = `SELECT * FROM dispatch_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY updated_at DESC, id DESC LIMIT ?`;
  params.push(limit);
  return conn
    .prepare(sql)
    .all(...params)
    .map((r) => ({
      ...r,
      fallback_attempts: parseJsonSafe(r.fallback_attempts_json, []),
    }));
}

export function listEphemeralDispatchSessions(conn, opts = {}) {
  const { limit = 500 } = opts || {};
  const scopeKey = optionalScopeKey(opts, 'listEphemeralDispatchSessions');
  const max = Math.max(1, Math.min(2000, Number(limit) || 500));
  const nonEphemeralRows = conn
    .prepare(
      `SELECT DISTINCT TRIM(target_conversation_id) AS conversation_id
       FROM dispatch_log
       WHERE COALESCE(route_mode, '') != 'ephemeral' AND TRIM(target_conversation_id) != ''`
    )
    .all();
  const nonEphemeralIds = new Set(
    nonEphemeralRows.map((r) => String(r?.conversation_id || '').trim()).filter(Boolean)
  );

  const where = ["route_mode = 'ephemeral'", "TRIM(target_conversation_id) != ''"];
  const params = [];
  if (scopeKey) {
    where.push('scope_key = ?');
    params.push(scopeKey);
  }
  const rows = conn
    .prepare(
      `SELECT * FROM dispatch_log
       WHERE ${where.join(' AND ')}
       ORDER BY updated_at DESC, id DESC`
    )
    .all(...params);

  const seen = new Set();
  const out = [];
  for (const row of rows) {
    const convId = String(row?.target_conversation_id || '').trim();
    if (!convId || seen.has(convId) || nonEphemeralIds.has(convId)) continue;
    seen.add(convId);
    out.push({
      conversationId: convId,
      scopeKey: String(row.scope_key || ''),
      gitHost: String(row.git_host || ''),
      accountId: String(row.account_id || ''),
      repo: String(row.repo || ''),
      subscriptionId: String(row.subscription_id || ''),
      unit: String(row.unit || ''),
      slot: String(row.slot || 'default'),
      number: Number(row.number || 0),
      dispatchStatus: String(row.status || ''),
      updatedAt: Number(row.updated_at || 0),
    });
    if (out.length >= max) break;
  }
  return out;
}
