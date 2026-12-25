import { optionalScopeKey, parseJsonSafe, requireScopeParts } from './coordination.mjs';

// ---------- Task <-> Channel Thread Anchors ----------
export function upsertTaskChannelThread(conn, opts = {}, nowMs = Date.now()) {
  const {
    number,
    subscriptionId,
    provider,
    channelId,
    threadId,
    decisionBaselineAt = undefined,
  } = opts || {};
  const num = Number(number);
  const cleanSub = String(subscriptionId || '').trim();
  const cleanProvider = String(provider || '').trim();
  const cleanChannel = String(channelId || '').trim();
  const cleanThread = String(threadId || '').trim();
  if (
    (!(opts?.scopeKey ?? opts?.scope_key) && !opts?.repo) ||
    !Number.isFinite(num) ||
    num <= 0 ||
    !cleanSub ||
    !cleanProvider ||
    !cleanChannel ||
    !cleanThread
  ) {
    throw new Error(
      'upsertTaskChannelThread requires scopeKey, positive number, subscriptionId, provider, channelId, and threadId'
    );
  }
  const scope = requireScopeParts(opts, 'upsertTaskChannelThread');

  const ts = Number(nowMs) || Date.now();
  const hasExplicitBaseline = decisionBaselineAt !== undefined && decisionBaselineAt !== null;
  const parsedBaseline = Number(decisionBaselineAt);
  const nextBaseline = hasExplicitBaseline && Number.isFinite(parsedBaseline) && parsedBaseline > 0 ? parsedBaseline : 0;
  conn
    .prepare(
      `INSERT INTO task_channel_threads (
         scope_key, git_host, account_id, repo, number, subscription_id, provider, channel_id, thread_id,
         progress_message_id, progress_state_hash, decision_baseline_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', ?, ?, ?)
       ON CONFLICT(scope_key, number, subscription_id) DO UPDATE SET
         git_host = excluded.git_host,
         account_id = excluded.account_id,
         repo = excluded.repo,
         provider = excluded.provider,
         channel_id = excluded.channel_id,
         thread_id = excluded.thread_id,
         progress_message_id = CASE
           WHEN task_channel_threads.channel_id = excluded.channel_id
             AND task_channel_threads.thread_id = excluded.thread_id
           THEN task_channel_threads.progress_message_id
           ELSE ''
         END,
         progress_state_hash = CASE
           WHEN task_channel_threads.channel_id = excluded.channel_id
             AND task_channel_threads.thread_id = excluded.thread_id
           THEN task_channel_threads.progress_state_hash
           ELSE ''
         END,
         decision_baseline_at = CASE
           WHEN ? = 1 THEN CASE
             WHEN task_channel_threads.channel_id = excluded.channel_id
               AND task_channel_threads.thread_id = excluded.thread_id
               AND COALESCE(task_channel_threads.decision_baseline_at, 0) > excluded.decision_baseline_at
             THEN COALESCE(task_channel_threads.decision_baseline_at, 0)
             ELSE excluded.decision_baseline_at
           END
           WHEN task_channel_threads.channel_id = excluded.channel_id
             AND task_channel_threads.thread_id = excluded.thread_id
           THEN COALESCE(task_channel_threads.decision_baseline_at, 0)
           ELSE 0
         END,
         updated_at = excluded.updated_at`
    )
    .run(
      scope.scopeKey,
      scope.gitHost,
      scope.accountId,
      scope.repo,
      num,
      cleanSub,
      cleanProvider,
      cleanChannel,
      cleanThread,
      nextBaseline,
      ts,
      ts,
      hasExplicitBaseline ? 1 : 0
    );

  return getTaskChannelThread(conn, {
    scopeKey: scope.scopeKey,
    number: num,
    subscriptionId: cleanSub,
  });
}

export function advanceTaskChannelDecisionBaseline(conn, opts = {}) {
  const { number, subscriptionId = '', baselineAt = Date.now() } = opts || {};
  const num = Number(number);
  const cleanSub = String(subscriptionId || '').trim();
  const nextBaseline = Number(baselineAt) || 0;
  if ((!(opts?.scopeKey ?? opts?.scope_key) && !opts?.repo) || !Number.isFinite(num) || num <= 0 || nextBaseline <= 0) {
    return 0;
  }
  const scope = requireScopeParts(opts, 'advanceTaskChannelDecisionBaseline');
  const where = ['scope_key = ?', 'number = ?'];
  const params = [nextBaseline, nextBaseline, scope.scopeKey, num];
  if (cleanSub) {
    where.push('subscription_id = ?');
    params.push(cleanSub);
  }
  const res = conn
    .prepare(
      `UPDATE task_channel_threads
       SET decision_baseline_at = CASE
         WHEN COALESCE(decision_baseline_at, 0) >= ? THEN COALESCE(decision_baseline_at, 0)
         ELSE ?
       END
       WHERE ${where.join(' AND ')}`
    )
    .run(...params);
  return Number(res?.changes || 0);
}

export function updateTaskChannelThreadProgress(conn, opts = {}, nowMs = Date.now()) {
  const { number, subscriptionId, progressMessageId = '', progressStateHash = '' } = opts || {};
  const num = Number(number);
  const cleanSub = String(subscriptionId || '').trim();
  if ((!(opts?.scopeKey ?? opts?.scope_key) && !opts?.repo) || !Number.isFinite(num) || num <= 0 || !cleanSub) {
    return null;
  }
  const scope = requireScopeParts(opts, 'updateTaskChannelThreadProgress');
  const ts = Number(nowMs) || Date.now();
  conn
    .prepare(
      `UPDATE task_channel_threads
       SET progress_message_id = ?, progress_state_hash = ?, updated_at = ?
       WHERE scope_key = ? AND number = ? AND subscription_id = ?`
    )
    .run(
      String(progressMessageId || '').trim(),
      String(progressStateHash || '').trim(),
      ts,
      scope.scopeKey,
      num,
      cleanSub
    );
  return getTaskChannelThread(conn, { scopeKey: scope.scopeKey, number: num, subscriptionId: cleanSub });
}

export function clearTaskChannelThreadProgress(conn, opts = {}, nowMs = Date.now()) {
  return updateTaskChannelThreadProgress(
    conn,
    { ...opts, progressMessageId: '', progressStateHash: '' },
    nowMs
  );
}

export function deleteTaskChannelThread(conn, opts = {}) {
  const { number, subscriptionId } = opts || {};
  const num = Number(number);
  const cleanSub = String(subscriptionId || '').trim();
  if ((!(opts?.scopeKey ?? opts?.scope_key) && !opts?.repo) || !Number.isFinite(num) || num <= 0 || !cleanSub) {
    return 0;
  }
  const scope = requireScopeParts(opts, 'deleteTaskChannelThread');
  const res = conn
    .prepare('DELETE FROM task_channel_threads WHERE scope_key = ? AND number = ? AND subscription_id = ?')
    .run(scope.scopeKey, num, cleanSub);
  return Number(res?.changes || 0);
}

export function getTaskChannelThread(conn, opts = {}) {
  const { number, subscriptionId = '', provider = '', channelId = '' } = opts || {};
  const num = Number(number);
  if ((!(opts?.scopeKey ?? opts?.scope_key) && !opts?.repo) || !Number.isFinite(num) || num <= 0) return null;
  const scope = requireScopeParts(opts, 'getTaskChannelThread');

  const where = ['scope_key = ?', 'number = ?'];
  const params = [scope.scopeKey, num];
  const cleanSub = String(subscriptionId || '').trim();
  const cleanProvider = String(provider || '').trim();
  const cleanChannel = String(channelId || '').trim();
  if (cleanSub) {
    where.push('subscription_id = ?');
    params.push(cleanSub);
  }
  if (cleanProvider) {
    where.push('provider = ?');
    params.push(cleanProvider);
  }
  if (cleanChannel) {
    where.push('channel_id = ?');
    params.push(cleanChannel);
  }

  const row = conn
    .prepare(
      `SELECT * FROM task_channel_threads WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT 1`
    )
    .get(...params);
  return row || null;
}

export function getTaskByChannelThread(conn, { subscriptionId, provider = '', channelId, threadId } = {}) {
  const cleanSub = String(subscriptionId || '').trim();
  const cleanProvider = String(provider || '').trim();
  const cleanChannel = String(channelId || '').trim();
  const cleanThread = String(threadId || '').trim();
  if (!cleanSub || !cleanChannel || !cleanThread) return null;

  const where = ['subscription_id = ?', 'channel_id = ?', 'thread_id = ?'];
  const params = [cleanSub, cleanChannel, cleanThread];
  if (cleanProvider) {
    where.push('provider = ?');
    params.push(cleanProvider);
  }

  const row = conn
    .prepare(
      `SELECT * FROM task_channel_threads WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT 1`
    )
    .get(...params);
  return row || null;
}

export function listTaskChannelThreads(conn, opts = {}) {
  const { subscriptionId = '', limit = 100 } = opts || {};
  const scopeKey = optionalScopeKey(opts, 'listTaskChannelThreads');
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
  const maxLimit = Math.max(1, Math.min(500, Number(limit) || 100));
  params.push(maxLimit);
  return conn
    .prepare(
      `SELECT * FROM task_channel_threads ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY updated_at DESC LIMIT ?`
    )
    .all(...params);
}

export function listTasksAnchoredToThread(
  conn,
  { subscriptionId, provider = '', channelId, threadId } = {}
) {
  const cleanSub = String(subscriptionId || '').trim();
  const cleanProvider = String(provider || '').trim();
  const cleanChannel = String(channelId || '').trim();
  const cleanThread = String(threadId || '').trim();
  if (!cleanSub || !cleanChannel || !cleanThread) return [];

  const where = ['subscription_id = ?', 'channel_id = ?', 'thread_id = ?'];
  const params = [cleanSub, cleanChannel, cleanThread];
  if (cleanProvider) {
    where.push('provider = ?');
    params.push(cleanProvider);
  }

  return conn
    .prepare(
      `SELECT * FROM task_channel_threads WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, number ASC`
    )
    .all(...params);
}

export function hasControlBotParticipatedInThread(
  conn,
  subscriptionId,
  provider,
  channelId,
  threadId,
  { accountId = '', botId = '' } = {}
) {
  const cleanSub = String(subscriptionId || '').trim();
  const cleanProv = String(provider || '').trim();
  const cleanChannel = String(channelId || '').trim();
  const cleanThread = String(threadId || '').trim();
  if (!cleanSub || !cleanChannel || !cleanThread) return false;

  const anchor = getTaskByChannelThread(conn, {
    subscriptionId: cleanSub,
    provider: cleanProv,
    channelId: cleanChannel,
    threadId: cleanThread,
  });
  if (anchor) return true;

  const cleanAcctId = String(accountId || '').trim();
  const cleanBotId = String(botId || '').trim();
  const where = ['subscription_id = ?', 'channel_id = ?', '(thread_id = ? OR message_id = ?)'];
  const params = [cleanSub, cleanChannel, cleanThread, cleanThread];
  if (cleanProv) {
    where.push('provider = ?');
    params.push(cleanProv);
  }

  const rows = conn
    .prepare(
      `SELECT direction, sender_id, bot_id, raw_json
       FROM channel_messages
       WHERE ${where.join(' AND ')}`
    )
    .all(...params);

  for (const row of rows) {
    if (row.direction === 'outbound') return true;
    if (cleanAcctId && String(row.sender_id || '').trim() === cleanAcctId) return true;
    if (cleanBotId && String(row.bot_id || '').trim() === cleanBotId) return true;
    const raw = parseJsonSafe(row.raw_json, {}) || {};
    if (raw.source === 'agent_sent' || raw.source === 'escalation_push') {
      return true;
    }
  }
  return false;
}

export function getLatestHumanReplyAtForThread(
  conn,
  { subscriptionId, provider = '', channelId, threadId, targetIssueNumber = null } = {}
) {
  const cleanSub = String(subscriptionId || '').trim();
  const cleanProv = String(provider || '').trim();
  const cleanChannel = String(channelId || '').trim();
  const cleanThread = String(threadId || '').trim();
  if (!cleanSub || !cleanChannel || !cleanThread) return 0;

  const parsedTarget = Number(targetIssueNumber);
  const targetNum = Number.isFinite(parsedTarget) && parsedTarget > 0 ? Math.trunc(parsedTarget) : 0;

  const where = [
    'subscription_id = ?',
    'channel_id = ?',
    '(thread_id = ? OR message_id = ?)',
    'is_bot = 0',
    "direction = 'inbound'",
    "(bot_id = '' OR bot_id IS NULL)",
  ];
  const params = [cleanSub, cleanChannel, cleanThread, cleanThread];
  if (cleanProv) {
    where.push('provider = ?');
    params.push(cleanProv);
  }

  const rows = conn
    .prepare(
      `SELECT created_at_ms, raw_json
       FROM channel_messages
       WHERE ${where.join(' AND ')}
       ORDER BY created_at_ms DESC, message_id DESC
       LIMIT 100`
    )
    .all(...params);

  for (const row of rows) {
    const raw = parseJsonSafe(row.raw_json, {}) || {};
    if (
      raw.source !== 'ui_sent' &&
      (raw.source === 'agent_sent' ||
        raw.source === 'escalation_push' ||
        raw.source === 'assistant_relay' ||
        raw.subtype === 'bot_message')
    ) {
      continue;
    }
    if (targetNum > 0) {
      const rawTarget = Number(raw.targetIssueNumber);
      const msgTargetNum =
        Number.isFinite(rawTarget) && rawTarget > 0 ? Math.trunc(rawTarget) : 0;
      if (msgTargetNum > 0 && msgTargetNum !== targetNum) {
        continue;
      }
    }
    const ts = Number(row.created_at_ms || 0);
    if (Number.isFinite(ts) && ts > 0) {
      return ts;
    }
  }
  return 0;
}

export function getLatestExplicitDecisionAtForThread(
  conn,
  {
    subscriptionId, provider = '', channelId, threadId,
    targetIssueNumber = 0, afterMs = 0, allowQuickRepliesAfterMs = 0, stage = 'stage:human-gate',
  } = {}
) {
  const cleanSub = String(subscriptionId || '').trim();
  const cleanProv = String(provider || '').trim();
  const cleanChannel = String(channelId || '').trim();
  const cleanThread = String(threadId || '').trim();
  if (!cleanSub || !cleanChannel || !cleanThread) return 0;

  const targetStage = String(stage || 'stage:human-gate').trim() || 'stage:human-gate';
  const parsedTarget = Number(targetIssueNumber);
  const targetNum = Number.isFinite(parsedTarget) && parsedTarget > 0 ? Math.trunc(parsedTarget) : 0;
  const minTs = Number(afterMs) || 0;
  const qrBaselineMs = Number(allowQuickRepliesAfterMs) || 0;

  const where = [
    'subscription_id = ?',
    'channel_id = ?',
    '(thread_id = ? OR message_id = ?)',
    "direction = 'outbound'",
  ];
  const params = [cleanSub, cleanChannel, cleanThread, cleanThread];
  if (cleanProv) {
    where.push('provider = ?');
    params.push(cleanProv);
  }
  if (minTs > 0) {
    where.push('created_at_ms > ?');
    params.push(minTs);
  }

  const rows = conn
    .prepare(
      `SELECT created_at_ms, raw_json
       FROM channel_messages
       WHERE ${where.join(' AND ')}
       ORDER BY created_at_ms DESC, message_id DESC
       LIMIT 100`
    )
    .all(...params);

  for (const row of rows) {
    const raw = parseJsonSafe(row.raw_json, {}) || {};
    const msgStage = String(raw.stage || '').trim();
    const isEscalationForStage = raw.source === 'escalation_push' && msgStage === targetStage;
    const isExplicitDecisionFlag = Boolean(raw.decisionRequest) && (!msgStage || msgStage === targetStage);
    const ts = Number(row.created_at_ms || 0);
    const hasStructuredOptions =
      Array.isArray(raw.quickReplies) &&
      raw.quickReplies.length > 0 &&
      (msgStage === targetStage || (!msgStage && qrBaselineMs > 0 && ts > qrBaselineMs));

    if (!isEscalationForStage && !isExplicitDecisionFlag && !hasStructuredOptions) {
      continue;
    }
    if (targetNum > 0) {
      const rawTarget = Number(raw.targetIssueNumber || raw.issueNumber);
      const msgTargetNum =
        Number.isFinite(rawTarget) && rawTarget > 0 ? Math.trunc(rawTarget) : 0;
      if (msgTargetNum > 0 && msgTargetNum !== targetNum) {
        continue;
      }
    }
    if (Number.isFinite(ts) && ts > 0) {
      return ts;
    }
  }
  return 0;
}
