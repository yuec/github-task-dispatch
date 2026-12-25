import fs from 'node:fs';
import { normalizeRepoSlug } from '../scope-key.mjs';
import { ensureColumn, initV8Schema, readUserVersion } from './schema.mjs';
import {
  REPO_KV_KEYS,
  V8_STAGED_SUFFIX,
  assertNoV8CrashState,
  assertWalCheckpointClean,
  buildV8MigrationContext,
  getStagedConfigPath,
  runWithConfigLockIfPresent,
  writePrivateBackup,
} from './migration-v8-context.mjs';
import {
  rewriteDispatchEventKey,
  rewriteEscalationDedupKey,
  rewriteWatchdogDedupKey,
  upgradeKvStoreEntries,
} from './migration-v8-kv.mjs';

export { V8_STAGED_SUFFIX, getStagedConfigPath, assertNoV8CrashState, buildV8MigrationContext };

const REBUILT_TABLES = Object.freeze([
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
]);

function tableExists(conn, tableName) {
  return Boolean(
    conn.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(tableName)
  );
}

function listTableColumns(conn, tableName) {
  return new Set(conn.prepare(`PRAGMA table_info(${tableName})`).all().map((c) => c.name));
}

function countTableRows(conn, tableName) {
  return Number(conn.prepare(`SELECT COUNT(*) AS cnt FROM ${tableName}`).get()?.cnt || 0);
}

function hasAnyExistingData(conn) {
  for (const tbl of [...REBUILT_TABLES, 'channel_cursors', 'channel_inbox']) {
    if (tableExists(conn, tbl) && countTableRows(conn, tbl) > 0) return true;
  }
  if (tableExists(conn, 'kv_store')) {
    const placeholders = REPO_KV_KEYS.map(() => '?').join(', ');
    const row = conn
      .prepare(`SELECT COUNT(*) AS cnt FROM kv_store WHERE key IN (${placeholders})`)
      .get(...REPO_KV_KEYS);
    if (Number(row?.cnt || 0) > 0) return true;
  }
  return false;
}

function rebuildTableWithScope({ conn, name, newCreateSql, newIndexesSql = [], ctx, mapRow, hasSubCol = false, selectCols }) {
  const tmpName = `${name}__v8_new`;
  conn.exec(`DROP TABLE IF EXISTS ${tmpName}`);
  conn.exec(newCreateSql.replace(new RegExp(`\\b${name}\\b`), tmpName));

  const oldCols = listTableColumns(conn, name);
  const availCols = selectCols.filter((c) => oldCols.has(c));
  const oldRows = conn.prepare(`SELECT ${availCols.join(', ')} FROM ${name}`).all();

  let insertCols = null;
  let insertStmt = null;
  for (const row of oldRows) {
    const scope = ctx.resolveRepoScope(row.repo, {
      tableName: name,
      subscriptionId: hasSubCol ? row.subscription_id : '',
    });
    const out = mapRow(row, scope, oldCols);
    if (!insertStmt) {
      insertCols = Object.keys(out);
      insertStmt = conn.prepare(
        `INSERT INTO ${tmpName} (${insertCols.join(', ')}) VALUES (${insertCols.map(() => '?').join(', ')})`
      );
    }
    insertStmt.run(...insertCols.map((c) => out[c]));
  }

  const beforeCount = oldRows.length;
  const afterCount = countTableRows(conn, tmpName);
  if (beforeCount !== afterCount) {
    throw new Error(`Migration row count mismatch on "${name}": before=${beforeCount}, after=${afterCount}`);
  }

  conn.exec(`DROP TABLE ${name}`);
  conn.exec(`ALTER TABLE ${tmpName} RENAME TO ${name}`);
  for (const idxSql of newIndexesSql) {
    conn.exec(idxSql);
  }
}

function backfillChannelTableScope(conn, tableName, ctx) {
  ensureColumn(conn, tableName, 'scope_key', "TEXT NOT NULL DEFAULT ''");
  const rows = conn.prepare(`SELECT DISTINCT subscription_id FROM ${tableName}`).all();
  const updateStmt = conn.prepare(`UPDATE ${tableName} SET scope_key = ? WHERE subscription_id IS ?`);
  const countStmt = conn.prepare(`SELECT COUNT(*) AS cnt FROM ${tableName} WHERE subscription_id IS ?`);
  for (const row of rows) {
    const sid = String(row.subscription_id ?? '').trim();
    const scope = ctx.resolveSubscriptionOnly(sid);
    if (!scope) {
      const cnt = Number(countStmt.get(row.subscription_id)?.cnt || 0);
      throw new Error(
        `Orphan rows in "${tableName}": subscription_id="${sid || '(empty)'}" has no matching subscription/repo scope (${cnt} row(s)). Run "dispatch.mjs db prune-orphans --dry-run" to inspect orphan rows.`
      );
    }
    updateStmt.run(scope.scopeKey, row.subscription_id);
  }
}

export function migrateToSchemaV8(conn, options = {}) {
  const ctx = options.scopeContext || buildV8MigrationContext(options);
  if (!ctx.hasExplicitContext && hasAnyExistingData(conn)) {
    throw new Error(
      'Fail-closed Schema v8 migration aborted: non-empty legacy database requires explicit configPath, cfg, or scopeMapping context'
    );
  }

  const nowMs = Number(options.nowMs) || Date.now();

  rebuildTableWithScope({
    conn,
    name: 'repos_sync_state',
    ctx,
    selectCols: ['repo', 'etag', 'last_poll_at', 'last_error', 'last_error_transient', 'last_auth_login', 'updated_at'],
    newCreateSql: `CREATE TABLE repos_sync_state (
      scope_key TEXT PRIMARY KEY, git_host TEXT NOT NULL DEFAULT 'github.com',
      account_id TEXT NOT NULL DEFAULT 'default', repo TEXT NOT NULL, etag TEXT DEFAULT '',
      last_poll_at INTEGER DEFAULT 0, last_error TEXT DEFAULT '', last_error_transient INTEGER DEFAULT 0,
      last_auth_login TEXT DEFAULT '', updated_at INTEGER DEFAULT 0
    )`,
    mapRow: (row, s) => ({
      scope_key: s.scopeKey, git_host: s.gitHost, account_id: s.accountId, repo: s.repo,
      etag: row.etag ?? '', last_poll_at: row.last_poll_at ?? 0, last_error: row.last_error ?? '',
      last_error_transient: row.last_error_transient ?? 0, last_auth_login: row.last_auth_login ?? '',
      updated_at: row.updated_at ?? 0,
    }),
  });

  rebuildTableWithScope({
    conn,
    name: 'repo_items',
    ctx,
    selectCols: [
      'repo', 'number', 'kind', 'title', 'body', 'state', 'is_draft', 'is_merged', 'author_login',
      'html_url', 'labels_json', 'assignees_json', 'reviewers_json', 'stage', 'priority',
      'priority_rank', 'track', 'is_best_of_2', 'has_winner', 'has_human_override',
      'active_leases_json', 'events_etag', 'events_synced_at', 'updated_at_iso', 'updated_at_ms', 'synced_at',
    ],
    newCreateSql: `CREATE TABLE repo_items (
      scope_key TEXT NOT NULL, git_host TEXT NOT NULL DEFAULT 'github.com', account_id TEXT NOT NULL DEFAULT 'default',
      repo TEXT NOT NULL, number INTEGER NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT DEFAULT '',
      state TEXT DEFAULT 'open', is_draft INTEGER DEFAULT 0, is_merged INTEGER DEFAULT 0, author_login TEXT DEFAULT '',
      html_url TEXT DEFAULT '', labels_json TEXT DEFAULT '[]', assignees_json TEXT DEFAULT '[]', reviewers_json TEXT DEFAULT '[]',
      stage TEXT DEFAULT '', priority TEXT DEFAULT '', priority_rank INTEGER DEFAULT 99, track TEXT DEFAULT '',
      is_best_of_2 INTEGER DEFAULT 0, has_winner INTEGER DEFAULT 0, has_human_override INTEGER DEFAULT 0,
      active_leases_json TEXT DEFAULT '{}', events_etag TEXT DEFAULT '', events_synced_at INTEGER DEFAULT 0,
      updated_at_iso TEXT DEFAULT '', updated_at_ms INTEGER DEFAULT 0, synced_at INTEGER DEFAULT 0,
      PRIMARY KEY (scope_key, number)
    )`,
    newIndexesSql: [
      'CREATE INDEX IF NOT EXISTS idx_repo_items_stage ON repo_items (scope_key, state, stage, priority_rank, updated_at_ms)',
    ],
    mapRow: (row, s) => ({
      scope_key: s.scopeKey, git_host: s.gitHost, account_id: s.accountId, repo: s.repo,
      number: row.number, kind: row.kind, title: row.title, body: row.body ?? '', state: row.state ?? 'open',
      is_draft: row.is_draft ?? 0, is_merged: row.is_merged ?? 0, author_login: row.author_login ?? '',
      html_url: row.html_url ?? '', labels_json: row.labels_json ?? '[]', assignees_json: row.assignees_json ?? '[]',
      reviewers_json: row.reviewers_json ?? '[]', stage: row.stage ?? '', priority: row.priority ?? '',
      priority_rank: row.priority_rank ?? 99, track: row.track ?? '', is_best_of_2: row.is_best_of_2 ?? 0,
      has_winner: row.has_winner ?? 0, has_human_override: row.has_human_override ?? 0,
      active_leases_json: row.active_leases_json ?? '{}', events_etag: row.events_etag ?? '',
      events_synced_at: row.events_synced_at ?? 0, updated_at_iso: row.updated_at_iso ?? '',
      updated_at_ms: row.updated_at_ms ?? 0, synced_at: row.synced_at ?? 0,
    }),
  });

  rebuildTableWithScope({
    conn,
    name: 'repo_events',
    ctx,
    selectCols: [
      'repo', 'number', 'event_uid', 'event_type', 'author_login', 'is_bot',
      'review_state', 'body', 'metadata_json', 'created_at_iso', 'created_at_ms',
    ],
    newCreateSql: `CREATE TABLE repo_events (
      scope_key TEXT NOT NULL, git_host TEXT NOT NULL DEFAULT 'github.com', account_id TEXT NOT NULL DEFAULT 'default',
      repo TEXT NOT NULL, number INTEGER NOT NULL, event_uid TEXT NOT NULL, event_type TEXT NOT NULL,
      author_login TEXT DEFAULT '', is_bot INTEGER DEFAULT 0, review_state TEXT DEFAULT '', body TEXT DEFAULT '',
      metadata_json TEXT DEFAULT '{}', created_at_iso TEXT DEFAULT '', created_at_ms INTEGER DEFAULT 0,
      PRIMARY KEY (scope_key, number, event_uid)
    )`,
    newIndexesSql: [
      'CREATE INDEX IF NOT EXISTS idx_repo_events_item ON repo_events (scope_key, number, created_at_ms)',
    ],
    mapRow: (row, s) => ({
      scope_key: s.scopeKey, git_host: s.gitHost, account_id: s.accountId, repo: s.repo,
      number: row.number, event_uid: row.event_uid, event_type: row.event_type,
      author_login: row.author_login ?? '', is_bot: row.is_bot ?? 0, review_state: row.review_state ?? '',
      body: row.body ?? '', metadata_json: row.metadata_json ?? '{}',
      created_at_iso: row.created_at_iso ?? '', created_at_ms: row.created_at_ms ?? 0,
    }),
  });

  rebuildTableWithScope({
    conn,
    name: 'subscription_items',
    ctx,
    hasSubCol: true,
    selectCols: [
      'subscription_id', 'repo', 'number', 'unread_count', 'pending_dispatch',
      'last_dispatch_action', 'last_read_at', 'last_dispatched_at', 'muted', 'pinned', 'updated_at',
    ],
    newCreateSql: `CREATE TABLE subscription_items (
      subscription_id TEXT NOT NULL, scope_key TEXT NOT NULL, git_host TEXT NOT NULL DEFAULT 'github.com',
      account_id TEXT NOT NULL DEFAULT 'default', repo TEXT NOT NULL, number INTEGER NOT NULL,
      unread_count INTEGER DEFAULT 0, pending_dispatch INTEGER DEFAULT 0, last_dispatch_action TEXT DEFAULT '',
      last_read_at INTEGER DEFAULT 0, last_dispatched_at INTEGER DEFAULT 0, muted INTEGER DEFAULT 0,
      pinned INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0,
      PRIMARY KEY (subscription_id, scope_key, number)
    )`,
    mapRow: (row, s) => ({
      subscription_id: row.subscription_id, scope_key: s.scopeKey, git_host: s.gitHost,
      account_id: s.accountId, repo: s.repo, number: row.number, unread_count: row.unread_count ?? 0,
      pending_dispatch: row.pending_dispatch ?? 0, last_dispatch_action: row.last_dispatch_action ?? '',
      last_read_at: row.last_read_at ?? 0, last_dispatched_at: row.last_dispatched_at ?? 0,
      muted: row.muted ?? 0, pinned: row.pinned ?? 0, updated_at: row.updated_at ?? 0,
    }),
  });

  rebuildTableWithScope({
    conn,
    name: 'label_epochs',
    ctx,
    hasSubCol: true,
    selectCols: ['subscription_id', 'repo', 'number', 'rule_key', 'is_active', 'epoch', 'last_transition_at'],
    newCreateSql: `CREATE TABLE label_epochs (
      subscription_id TEXT NOT NULL, scope_key TEXT NOT NULL, git_host TEXT NOT NULL DEFAULT 'github.com',
      account_id TEXT NOT NULL DEFAULT 'default', repo TEXT NOT NULL, number INTEGER NOT NULL,
      rule_key TEXT NOT NULL, is_active INTEGER DEFAULT 0, epoch INTEGER DEFAULT 0, last_transition_at INTEGER DEFAULT 0,
      PRIMARY KEY (subscription_id, scope_key, number, rule_key)
    )`,
    mapRow: (row, s) => ({
      subscription_id: row.subscription_id, scope_key: s.scopeKey, git_host: s.gitHost,
      account_id: s.accountId, repo: s.repo, number: row.number, rule_key: row.rule_key,
      is_active: row.is_active ?? 0, epoch: row.epoch ?? 0, last_transition_at: row.last_transition_at ?? 0,
    }),
  });

  rebuildTableWithScope({
    conn,
    name: 'worker_occupancy',
    ctx,
    hasSubCol: true,
    selectCols: [
      'member_id', 'subscription_id', 'repo', 'number', 'slot', 'conversation_id',
      'delivery_id', 'unit', 'acquired_at', 'expires_at', 'status',
    ],
    newCreateSql: `CREATE TABLE worker_occupancy (
      member_id TEXT NOT NULL, subscription_id TEXT NOT NULL, scope_key TEXT NOT NULL,
      git_host TEXT NOT NULL DEFAULT 'github.com', account_id TEXT NOT NULL DEFAULT 'default',
      repo TEXT NOT NULL, number INTEGER NOT NULL, slot TEXT NOT NULL, conversation_id TEXT DEFAULT '',
      delivery_id TEXT DEFAULT '', unit TEXT DEFAULT '', acquired_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      status TEXT DEFAULT 'busy', PRIMARY KEY (member_id, scope_key, number, slot)
    )`,
    newIndexesSql: [
      'CREATE INDEX IF NOT EXISTS idx_worker_occupancy_member ON worker_occupancy (member_id, status, expires_at)',
    ],
    mapRow: (row, s) => ({
      member_id: row.member_id, subscription_id: row.subscription_id, scope_key: s.scopeKey,
      git_host: s.gitHost, account_id: s.accountId, repo: s.repo, number: row.number,
      slot: row.slot, conversation_id: row.conversation_id ?? '', delivery_id: row.delivery_id ?? '',
      unit: row.unit ?? '', acquired_at: row.acquired_at, expires_at: row.expires_at, status: row.status ?? 'busy',
    }),
  });

  rebuildTableWithScope({
    conn,
    name: 'dispatch_log',
    ctx,
    hasSubCol: true,
    selectCols: [
      'id', 'event_key', 'subscription_id', 'repo', 'number', 'unit', 'slot', 'route_mode',
      'target_conversation_id', 'delivery_id', 'model_requested', 'model_used',
      'fallback_attempts_json', 'rule_reason', 'status', 'detail', 'prompt_preview',
      'retry_count', 'next_retry_at', 'created_at', 'updated_at',
    ],
    newCreateSql: `CREATE TABLE dispatch_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT UNIQUE NOT NULL, subscription_id TEXT NOT NULL,
      scope_key TEXT NOT NULL, git_host TEXT NOT NULL DEFAULT 'github.com', account_id TEXT NOT NULL DEFAULT 'default',
      repo TEXT NOT NULL, number INTEGER NOT NULL, unit TEXT DEFAULT '', slot TEXT DEFAULT 'default',
      route_mode TEXT DEFAULT '', target_conversation_id TEXT DEFAULT '', delivery_id TEXT DEFAULT '',
      model_requested TEXT DEFAULT '', model_used TEXT DEFAULT '', fallback_attempts_json TEXT DEFAULT '[]',
      rule_reason TEXT DEFAULT '', status TEXT NOT NULL, detail TEXT DEFAULT '', prompt_preview TEXT DEFAULT '',
      retry_count INTEGER DEFAULT 0, next_retry_at INTEGER DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    )`,
    newIndexesSql: [
      'CREATE INDEX IF NOT EXISTS idx_dispatch_log_sub ON dispatch_log (subscription_id, scope_key, number, updated_at)',
      'CREATE INDEX IF NOT EXISTS idx_dispatch_log_retry ON dispatch_log (status, next_retry_at)',
      'CREATE INDEX IF NOT EXISTS idx_dispatch_log_scope_status ON dispatch_log (scope_key, status, created_at)',
      "CREATE INDEX IF NOT EXISTS idx_dispatch_receipts ON dispatch_log (delivery_id) WHERE status IN ('queued', 'started')",
    ],
    mapRow: (row, s) => ({
      id: row.id,
      event_key: rewriteDispatchEventKey(row.event_key, s.repo, s.scopeKey),
      subscription_id: row.subscription_id,
      scope_key: s.scopeKey, git_host: s.gitHost, account_id: s.accountId, repo: s.repo,
      number: row.number, unit: row.unit ?? '', slot: row.slot ?? 'default',
      route_mode: row.route_mode ?? '', target_conversation_id: row.target_conversation_id ?? '',
      delivery_id: row.delivery_id ?? '', model_requested: row.model_requested ?? '',
      model_used: row.model_used ?? '', fallback_attempts_json: row.fallback_attempts_json ?? '[]',
      rule_reason: row.rule_reason ?? '', status: row.status, detail: row.detail ?? '',
      prompt_preview: row.prompt_preview ?? '', retry_count: row.retry_count ?? 0,
      next_retry_at: row.next_retry_at ?? 0, created_at: row.created_at, updated_at: row.updated_at,
    }),
  });

  rebuildTableWithScope({
    conn,
    name: 'task_channel_threads',
    ctx,
    hasSubCol: true,
    selectCols: [
      'repo', 'number', 'subscription_id', 'provider', 'channel_id', 'thread_id',
      'progress_message_id', 'progress_state_hash', 'decision_baseline_at', 'created_at', 'updated_at',
    ],
    newCreateSql: `CREATE TABLE task_channel_threads (
      scope_key TEXT NOT NULL, git_host TEXT NOT NULL DEFAULT 'github.com', account_id TEXT NOT NULL DEFAULT 'default',
      repo TEXT NOT NULL, number INTEGER NOT NULL, subscription_id TEXT NOT NULL, provider TEXT NOT NULL,
      channel_id TEXT NOT NULL, thread_id TEXT NOT NULL, progress_message_id TEXT DEFAULT '',
      progress_state_hash TEXT DEFAULT '', decision_baseline_at INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (scope_key, number, subscription_id)
    )`,
    newIndexesSql: [
      'CREATE INDEX IF NOT EXISTS idx_task_channel_threads_reverse ON task_channel_threads (subscription_id, provider, channel_id, thread_id)',
      'CREATE INDEX IF NOT EXISTS idx_task_channel_threads_lookup ON task_channel_threads (scope_key, number)',
    ],
    mapRow: (row, s) => ({
      scope_key: s.scopeKey, git_host: s.gitHost, account_id: s.accountId, repo: s.repo,
      number: row.number, subscription_id: row.subscription_id, provider: row.provider,
      channel_id: row.channel_id, thread_id: row.thread_id,
      progress_message_id: row.progress_message_id ?? '', progress_state_hash: row.progress_state_hash ?? '',
      decision_baseline_at: row.decision_baseline_at ?? 0, created_at: row.created_at, updated_at: row.updated_at,
    }),
  });

  rebuildTableWithScope({
    conn,
    name: 'channel_escalation_log',
    ctx,
    hasSubCol: true,
    selectCols: [
      'dedup_key', 'subscription_id', 'repo', 'number', 'stage', 'event_marker',
      'channel_id', 'thread_id', 'message_id', 'status', 'detail', 'created_at', 'updated_at',
    ],
    newCreateSql: `CREATE TABLE channel_escalation_log (
      dedup_key TEXT PRIMARY KEY, subscription_id TEXT NOT NULL, scope_key TEXT NOT NULL,
      git_host TEXT NOT NULL DEFAULT 'github.com', account_id TEXT NOT NULL DEFAULT 'default',
      repo TEXT NOT NULL, number INTEGER NOT NULL, stage TEXT NOT NULL, event_marker TEXT DEFAULT '',
      channel_id TEXT DEFAULT '', thread_id TEXT DEFAULT '', message_id TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'claimed', detail TEXT DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    )`,
    newIndexesSql: [
      'CREATE INDEX IF NOT EXISTS idx_escalation_log_sub ON channel_escalation_log (subscription_id, scope_key, number, updated_at)',
    ],
    mapRow: (row, s) => ({
      dedup_key: rewriteEscalationDedupKey(row.dedup_key, s.repo, s.scopeKey, ctx),
      subscription_id: row.subscription_id, scope_key: s.scopeKey, git_host: s.gitHost,
      account_id: s.accountId, repo: s.repo, number: row.number, stage: row.stage,
      event_marker: row.event_marker ?? '', channel_id: row.channel_id ?? '',
      thread_id: row.thread_id ?? '', message_id: row.message_id ?? '',
      status: row.status ?? 'claimed', detail: row.detail ?? '',
      created_at: row.created_at, updated_at: row.updated_at,
    }),
  });

  rebuildTableWithScope({
    conn,
    name: 'lease_watchdog_log',
    ctx,
    hasSubCol: true,
    selectCols: [
      'dedup_key', 'repo', 'number', 'subscription_id', 'unit', 'slot', 'nonce',
      'reason', 'action', 'retry_attempt', 'conversation_id', 'detail', 'superseded', 'created_at', 'updated_at',
    ],
    newCreateSql: `CREATE TABLE lease_watchdog_log (
      dedup_key TEXT PRIMARY KEY, scope_key TEXT NOT NULL, git_host TEXT NOT NULL DEFAULT 'github.com',
      account_id TEXT NOT NULL DEFAULT 'default', repo TEXT NOT NULL, number INTEGER NOT NULL,
      subscription_id TEXT NOT NULL, unit TEXT NOT NULL, slot TEXT DEFAULT 'default',
      nonce TEXT NOT NULL, reason TEXT NOT NULL, action TEXT NOT NULL, retry_attempt INTEGER DEFAULT 0,
      conversation_id TEXT DEFAULT '', detail TEXT DEFAULT '', superseded INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    )`,
    newIndexesSql: [
      'CREATE INDEX IF NOT EXISTS idx_lease_watchdog_item ON lease_watchdog_log (scope_key, number, subscription_id, slot, superseded, created_at)',
    ],
    mapRow: (row, s) => ({
      dedup_key: rewriteWatchdogDedupKey(row.dedup_key, s.repo, s.scopeKey),
      scope_key: s.scopeKey, git_host: s.gitHost, account_id: s.accountId, repo: s.repo,
      number: row.number, subscription_id: row.subscription_id, unit: row.unit,
      slot: row.slot ?? 'default', nonce: row.nonce, reason: row.reason, action: row.action,
      retry_attempt: row.retry_attempt ?? 0, conversation_id: row.conversation_id ?? '',
      detail: row.detail ?? '', superseded: row.superseded ?? 0,
      created_at: row.created_at, updated_at: row.updated_at,
    }),
  });

  rebuildTableWithScope({
    conn,
    name: 'github_project_mirrors',
    ctx,
    selectCols: [
      'repo', 'number', 'project_id', 'project_item_id', 'mirror_hash', 'stage',
      'priority', 'state', 'status_value', 'priority_value', 'last_synced_at', 'updated_at',
    ],
    newCreateSql: `CREATE TABLE github_project_mirrors (
      scope_key TEXT NOT NULL, git_host TEXT NOT NULL DEFAULT 'github.com', account_id TEXT NOT NULL DEFAULT 'default',
      repo TEXT NOT NULL, number INTEGER NOT NULL, project_id TEXT DEFAULT '', project_item_id TEXT DEFAULT '',
      mirror_hash TEXT DEFAULT '', stage TEXT DEFAULT '', priority TEXT DEFAULT '', state TEXT DEFAULT '',
      status_value TEXT DEFAULT '', priority_value TEXT DEFAULT '', last_synced_at INTEGER DEFAULT 0,
      updated_at INTEGER DEFAULT 0, PRIMARY KEY (scope_key, number)
    )`,
    newIndexesSql: [
      'CREATE INDEX IF NOT EXISTS idx_github_project_mirrors_repo ON github_project_mirrors (scope_key, project_id, updated_at)',
    ],
    mapRow: (row, s) => ({
      scope_key: s.scopeKey, git_host: s.gitHost, account_id: s.accountId, repo: s.repo,
      number: row.number, project_id: row.project_id ?? '', project_item_id: row.project_item_id ?? '',
      mirror_hash: row.mirror_hash ?? '', stage: row.stage ?? '', priority: row.priority ?? '',
      state: row.state ?? '', status_value: row.status_value ?? '', priority_value: row.priority_value ?? '',
      last_synced_at: row.last_synced_at ?? 0, updated_at: row.updated_at ?? 0,
    }),
  });

  rebuildTableWithScope({
    conn,
    name: 'issue_dependencies',
    ctx,
    selectCols: [
      'repo', 'issue_number', 'blocked_by_repo', 'blocked_by_number', 'blocked_by_state',
      'blocked_by_stage', 'blocked_by_title', 'blocked_by_html_url', 'synced_at',
    ],
    newCreateSql: `CREATE TABLE issue_dependencies (
      scope_key TEXT NOT NULL, git_host TEXT NOT NULL DEFAULT 'github.com', account_id TEXT NOT NULL DEFAULT 'default',
      repo TEXT NOT NULL, issue_number INTEGER NOT NULL, blocked_by_scope_key TEXT NOT NULL,
      blocked_by_repo TEXT NOT NULL, blocked_by_number INTEGER NOT NULL, blocked_by_state TEXT DEFAULT 'open',
      blocked_by_stage TEXT DEFAULT '', blocked_by_title TEXT DEFAULT '', blocked_by_html_url TEXT DEFAULT '',
      synced_at INTEGER DEFAULT 0,
      PRIMARY KEY (scope_key, issue_number, blocked_by_scope_key, blocked_by_number)
    )`,
    newIndexesSql: [
      'CREATE INDEX IF NOT EXISTS idx_issue_dependencies_lookup ON issue_dependencies (scope_key, issue_number)',
      'CREATE INDEX IF NOT EXISTS idx_issue_dependencies_blocker ON issue_dependencies (blocked_by_scope_key, blocked_by_number)',
    ],
    mapRow: (row, s) => ({
      scope_key: s.scopeKey, git_host: s.gitHost, account_id: s.accountId, repo: s.repo,
      issue_number: row.issue_number,
      blocked_by_scope_key: ctx.resolveBlockerScope(row.blocked_by_repo),
      blocked_by_repo: normalizeRepoSlug(row.blocked_by_repo) || row.blocked_by_repo,
      blocked_by_number: row.blocked_by_number,
      blocked_by_state: row.blocked_by_state ?? 'open',
      blocked_by_stage: row.blocked_by_stage ?? '',
      blocked_by_title: row.blocked_by_title ?? '',
      blocked_by_html_url: row.blocked_by_html_url ?? '',
      synced_at: row.synced_at ?? 0,
    }),
  });

  backfillChannelTableScope(conn, 'channel_cursors', ctx);
  backfillChannelTableScope(conn, 'channel_inbox', ctx);
  conn.exec('CREATE INDEX IF NOT EXISTS idx_channel_inbox_scope ON channel_inbox (scope_key, status, updated_at)');

  upgradeKvStoreEntries(conn, ctx, nowMs);

  const checkRows = conn.prepare('PRAGMA integrity_check').all();
  if (checkRows.length !== 1 || String(checkRows[0]?.integrity_check || '').toLowerCase() !== 'ok') {
    throw new Error(`PRAGMA integrity_check failed after Schema v8 migration: ${JSON.stringify(checkRows)}`);
  }
}

function isFreshEmptyDatabase(conn) {
  if (readUserVersion(conn) !== 0) return false;
  const userTables = conn
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all();
  return userTables.length === 0;
}

function enableWalModeSafe(conn, dbPath) {
  if (!dbPath || dbPath === ':memory:') return;
  const deadline = Date.now() + 5000;
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  while (true) {
    try {
      conn.exec('PRAGMA journal_mode = WAL;');
      return;
    } catch (err) {
      const busy =
        (Number.isInteger(err?.errcode) && (err.errcode & 0xff) === 5) ||
        /SQLITE_BUSY|database is locked/i.test(`${err?.message || ''} ${err?.errstr || ''}`);
      if (!busy || Date.now() >= deadline) throw err;
      Atomics.wait(sleepBuf, 0, 0, 20);
    }
  }
}

function runFreshInitializationTx(conn, options, runMigrationsFn) {
  let inTx = false;
  try {
    conn.exec('BEGIN IMMEDIATE');
    inTx = true;
    if (!isFreshEmptyDatabase(conn)) {
      conn.exec('ROLLBACK');
      inTx = false;
      return { freshV8: false };
    }
    initV8Schema(conn);
    conn.exec('PRAGMA user_version = 8');
    runMigrationsFn(conn, { ...options, inTransaction: true });
    conn.exec('COMMIT');
    inTx = false;
    return { freshV8: true };
  } catch (err) {
    if (inTx) {
      try {
        conn.exec('ROLLBACK');
      } catch (rbErr) {
        err.rollbackError = rbErr?.message || String(rbErr);
      }
      inTx = false;
    }
    throw err;
  }
}

export function ensureV8NoPendingErrors(conn) {
  return Boolean(conn);
}

/**
 * Pure read-only preflight check for pending Schema v8 migrations.
 * Validates config/crash state, repo/subscription/blocker scopes, and kv_store
 * entries without acquiring write locks, creating backups, or mutating SQLite.
 */
export function preflightSchemaV8(conn, options = {}) {
  const configPath = String(options.configPath || '').trim();
  assertNoV8CrashState({ configPath, dbAlreadyV8: false });

  if (!hasAnyExistingData(conn)) {
    return { ok: true, empty: true };
  }

  const hasConfigFile = Boolean(configPath && fs.existsSync(configPath));
  const scopeContext = buildV8MigrationContext({
    configPath: hasConfigFile ? configPath : '',
    cfg: options.cfg || null,
    scopeMapping: options.scopeMapping || null,
  });

  if (!scopeContext.hasExplicitContext) {
    throw new Error(
      'Fail-closed Schema v8 preflight aborted: non-empty legacy database requires explicit configPath, cfg, or scopeMapping context'
    );
  }

  const subTables = new Set([
    'subscription_items',
    'label_epochs',
    'worker_occupancy',
    'dispatch_log',
    'task_channel_threads',
    'channel_escalation_log',
    'lease_watchdog_log',
  ]);

  for (const tbl of REBUILT_TABLES) {
    if (!tableExists(conn, tbl)) continue;
    if (tbl === 'issue_dependencies') {
      const rows = conn.prepare('SELECT DISTINCT repo, blocked_by_repo FROM issue_dependencies').all();
      for (const row of rows) {
        scopeContext.resolveRepoScope(row.repo, { tableName: tbl });
        scopeContext.resolveBlockerScope(row.blocked_by_repo);
      }
      continue;
    }
    if (subTables.has(tbl)) {
      const rows = conn.prepare(`SELECT DISTINCT repo, subscription_id FROM ${tbl}`).all();
      for (const row of rows) {
        const scope = scopeContext.resolveRepoScope(row.repo, {
          tableName: tbl,
          subscriptionId: row.subscription_id,
        });
        if (tbl === 'channel_escalation_log') {
          const dedupRows = conn
            .prepare('SELECT DISTINCT dedup_key FROM channel_escalation_log WHERE repo IS ? AND subscription_id IS ?')
            .all(row.repo, row.subscription_id);
          for (const d of dedupRows) {
            rewriteEscalationDedupKey(d.dedup_key, scope.repo, scope.scopeKey, scopeContext);
          }
        }
      }
      continue;
    }
    const rows = conn.prepare(`SELECT DISTINCT repo FROM ${tbl}`).all();
    for (const row of rows) {
      scopeContext.resolveRepoScope(row.repo, { tableName: tbl });
    }
  }

  for (const tbl of ['channel_cursors', 'channel_inbox']) {
    if (!tableExists(conn, tbl)) continue;
    const rows = conn.prepare(`SELECT DISTINCT subscription_id FROM ${tbl}`).all();
    const countStmt = conn.prepare(`SELECT COUNT(*) AS cnt FROM ${tbl} WHERE subscription_id IS ?`);
    for (const row of rows) {
      const sid = String(row.subscription_id ?? '').trim();
      if (!scopeContext.resolveSubscriptionOnly(sid)) {
        const cnt = Number(countStmt.get(row.subscription_id)?.cnt || 0);
        throw new Error(
          `Orphan rows in "${tbl}": subscription_id="${sid || '(empty)'}" has no matching subscription/repo scope (${cnt} row(s)). Run "dispatch.mjs db prune-orphans --dry-run" to inspect orphan rows.`
        );
      }
    }
  }

  if (tableExists(conn, 'kv_store')) {
    const roKvConn = {
      prepare(sql) {
        if (/^\s*INSERT\b/i.test(sql)) {
          return { run: () => ({ changes: 0 }) };
        }
        return conn.prepare(sql);
      },
    };
    upgradeKvStoreEntries(roKvConn, scopeContext, 0);
  }

  return { ok: true, empty: false };
}

export function initializeDatabaseWithV8Guard(conn, dbPath, options = {}, { targetVersion, runMigrationsFn }) {
  const configPath = String(options.configPath || '').trim();
  return runWithConfigLockIfPresent(configPath, () => {
    enableWalModeSafe(conn, dbPath);
    let currentVersion = readUserVersion(conn);
    assertNoV8CrashState({ configPath, dbAlreadyV8: currentVersion >= 8 });

    if (currentVersion >= targetVersion) {
      return { alreadyCurrent: true };
    }

    if (isFreshEmptyDatabase(conn)) {
      const freshRes = runFreshInitializationTx(conn, options, runMigrationsFn);
      if (freshRes.freshV8) {
        return { freshV8: true };
      }
      currentVersion = readUserVersion(conn);
      assertNoV8CrashState({ configPath, dbAlreadyV8: currentVersion >= 8 });
      if (currentVersion >= targetVersion) {
        return { alreadyCurrent: true };
      }
    }

    if (currentVersion >= 8) {
      const nowMs = Number(options.nowMs) || Date.now();
      return runMigrationsFn(conn, { ...options, nowMs });
    }

    const nowMs = Number(options.nowMs) || Date.now();
    const skipBackup = Boolean(options.skipBackup);
    const hasConfigFile = Boolean(configPath && fs.existsSync(configPath));
    const scopeContext = buildV8MigrationContext({
      configPath: hasConfigFile ? configPath : '',
      cfg: options.cfg || null,
      scopeMapping: options.scopeMapping || null,
    });

    if (!scopeContext.hasExplicitContext && hasAnyExistingData(conn)) {
      throw new Error(
        'Fail-closed Schema v8 migration aborted: non-empty legacy database requires explicit configPath, cfg, or scopeMapping context'
      );
    }

    assertWalCheckpointClean(conn, dbPath);

    if (!skipBackup && dbPath && dbPath !== ':memory:' && fs.existsSync(dbPath)) {
      writePrivateBackup(dbPath, `${dbPath}.v7.bak.${nowMs}`);
    }
    if (!skipBackup && hasConfigFile) {
      writePrivateBackup(configPath, `${configPath}.v7.bak.${nowMs}`);
    }

    const stagedPath = hasConfigFile && scopeContext.upgradedConfig ? getStagedConfigPath(configPath) : '';
    if (stagedPath) {
      fs.writeFileSync(stagedPath, `${JSON.stringify(scopeContext.upgradedConfig, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      fs.chmodSync(stagedPath, 0o600);
    }

    try {
      const res = runMigrationsFn(conn, { ...options, scopeContext, nowMs });
      if (stagedPath) {
        fs.chmodSync(stagedPath, 0o600);
        fs.renameSync(stagedPath, configPath);
      }
      return res;
    } catch (err) {
      if (stagedPath && fs.existsSync(stagedPath)) {
        if (readUserVersion(conn) >= 8) {
          fs.chmodSync(stagedPath, 0o600);
          fs.renameSync(stagedPath, configPath);
        } else {
          fs.rmSync(stagedPath, { force: true });
        }
      }
      throw err;
    }
  });
}
