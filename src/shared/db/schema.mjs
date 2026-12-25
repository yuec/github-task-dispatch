export const PRE_V6_BASELINE_SCHEMA_SQL = `
  -- Layer 1: Repository-level shared truth cache
  CREATE TABLE IF NOT EXISTS repos_sync_state (
    repo TEXT PRIMARY KEY,
    etag TEXT DEFAULT '',
    last_poll_at INTEGER DEFAULT 0,
    last_error TEXT DEFAULT '',
    last_error_transient INTEGER DEFAULT 0,
    last_auth_login TEXT DEFAULT '',
    updated_at INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS repo_items (
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT DEFAULT '',
    state TEXT DEFAULT 'open',
    is_draft INTEGER DEFAULT 0,
    is_merged INTEGER DEFAULT 0,
    author_login TEXT DEFAULT '',
    html_url TEXT DEFAULT '',
    labels_json TEXT DEFAULT '[]',
    assignees_json TEXT DEFAULT '[]',
    reviewers_json TEXT DEFAULT '[]',
    stage TEXT DEFAULT '',
    priority TEXT DEFAULT '',
    priority_rank INTEGER DEFAULT 99,
    track TEXT DEFAULT '',
    is_best_of_2 INTEGER DEFAULT 0,
    has_winner INTEGER DEFAULT 0,
    has_human_override INTEGER DEFAULT 0,
    active_leases_json TEXT DEFAULT '{}',
    events_etag TEXT DEFAULT '',
    events_synced_at INTEGER DEFAULT 0,
    updated_at_iso TEXT DEFAULT '',
    updated_at_ms INTEGER DEFAULT 0,
    synced_at INTEGER DEFAULT 0,
    PRIMARY KEY (repo, number)
  );
  CREATE INDEX IF NOT EXISTS idx_repo_items_stage ON repo_items (repo, state, stage, priority_rank, updated_at_ms);

  CREATE TABLE IF NOT EXISTS repo_events (
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    event_uid TEXT NOT NULL,
    event_type TEXT NOT NULL,
    author_login TEXT DEFAULT '',
    is_bot INTEGER DEFAULT 0,
    review_state TEXT DEFAULT '',
    body TEXT DEFAULT '',
    metadata_json TEXT DEFAULT '{}',
    created_at_iso TEXT DEFAULT '',
    created_at_ms INTEGER DEFAULT 0,
    PRIMARY KEY (repo, number, event_uid)
  );
  CREATE INDEX IF NOT EXISTS idx_repo_events_item ON repo_events (repo, number, created_at_ms);

  -- Layer 2: Subscription/role-isolated state
  CREATE TABLE IF NOT EXISTS subscription_items (
    subscription_id TEXT NOT NULL,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    unread_count INTEGER DEFAULT 0,
    pending_dispatch INTEGER DEFAULT 0,
    last_dispatch_action TEXT DEFAULT '',
    last_read_at INTEGER DEFAULT 0,
    last_dispatched_at INTEGER DEFAULT 0,
    muted INTEGER DEFAULT 0,
    pinned INTEGER DEFAULT 0,
    updated_at INTEGER DEFAULT 0,
    PRIMARY KEY (subscription_id, repo, number)
  );

  CREATE TABLE IF NOT EXISTS label_epochs (
    subscription_id TEXT NOT NULL,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    rule_key TEXT NOT NULL,
    is_active INTEGER DEFAULT 0,
    epoch INTEGER DEFAULT 0,
    last_transition_at INTEGER DEFAULT 0,
    PRIMARY KEY (subscription_id, repo, number, rule_key)
  );

  CREATE TABLE IF NOT EXISTS worker_occupancy (
    member_id TEXT NOT NULL,
    subscription_id TEXT NOT NULL,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    slot TEXT NOT NULL,
    conversation_id TEXT DEFAULT '',
    delivery_id TEXT DEFAULT '',
    unit TEXT DEFAULT '',
    acquired_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    status TEXT DEFAULT 'busy',
    PRIMARY KEY (member_id, repo, number, slot)
  );
  CREATE INDEX IF NOT EXISTS idx_worker_occupancy_member ON worker_occupancy (member_id, status, expires_at);

  CREATE TABLE IF NOT EXISTS dispatch_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_key TEXT UNIQUE NOT NULL,
    subscription_id TEXT NOT NULL,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    unit TEXT DEFAULT '',
    slot TEXT DEFAULT 'default',
    route_mode TEXT DEFAULT '',
    target_conversation_id TEXT DEFAULT '',
    delivery_id TEXT DEFAULT '',
    model_requested TEXT DEFAULT '',
    model_used TEXT DEFAULT '',
    fallback_attempts_json TEXT DEFAULT '[]',
    rule_reason TEXT DEFAULT '',
    status TEXT NOT NULL,
    detail TEXT DEFAULT '',
    prompt_preview TEXT DEFAULT '',
    retry_count INTEGER DEFAULT 0,
    next_retry_at INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_dispatch_log_sub ON dispatch_log (subscription_id, repo, number, updated_at);
  CREATE INDEX IF NOT EXISTS idx_dispatch_log_retry ON dispatch_log (status, next_retry_at);

  CREATE TABLE IF NOT EXISTS kv_store (
    key TEXT PRIMARY KEY,
    value_json TEXT DEFAULT 'null',
    updated_at INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS channel_cursors (
    subscription_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    cursor TEXT DEFAULT '',
    seeded_cursor TEXT DEFAULT '',
    thread_watermarks_json TEXT DEFAULT '{}',
    last_poll_at INTEGER DEFAULT 0,
    last_error TEXT DEFAULT '',
    updated_at INTEGER DEFAULT 0,
    PRIMARY KEY (subscription_id, provider, channel_id)
  );

  CREATE TABLE IF NOT EXISTS channel_messages (
    subscription_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    thread_id TEXT DEFAULT '',
    sender_id TEXT DEFAULT '',
    sender_name TEXT DEFAULT '',
    bot_id TEXT DEFAULT '',
    is_bot INTEGER DEFAULT 0,
    direction TEXT DEFAULT 'inbound',
    text TEXT DEFAULT '',
    raw_json TEXT DEFAULT '{}',
    attachments_json TEXT DEFAULT '[]',
    created_at_ms INTEGER DEFAULT 0,
    PRIMARY KEY (subscription_id, provider, channel_id, message_id)
  );
  CREATE INDEX IF NOT EXISTS idx_channel_messages_lookup
    ON channel_messages (subscription_id, provider, channel_id, created_at_ms);

  CREATE TABLE IF NOT EXISTS channel_inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_key TEXT UNIQUE NOT NULL,
    subscription_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    thread_id TEXT DEFAULT '',
    sender_id TEXT DEFAULT '',
    sender_name TEXT DEFAULT '',
    text_preview TEXT DEFAULT '',
    attachments_json TEXT DEFAULT '[]',
    matched_reason TEXT DEFAULT '',
    prompt TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    retry_count INTEGER DEFAULT 0,
    max_retries INTEGER DEFAULT 3,
    next_retry_at INTEGER DEFAULT 0,
    claimed_at INTEGER DEFAULT 0,
    last_error TEXT DEFAULT '',
    ack_reacted INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_channel_inbox_due
    ON channel_inbox (status, next_retry_at, created_at);
  CREATE INDEX IF NOT EXISTS idx_channel_inbox_sub
    ON channel_inbox (subscription_id, status, updated_at);

  CREATE TABLE IF NOT EXISTS distributed_locks (
    lock_key TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS channel_users (
    account_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    name TEXT DEFAULT '',
    display_name TEXT DEFAULT '',
    real_name TEXT DEFAULT '',
    avatar_url TEXT DEFAULT '',
    bot_id TEXT DEFAULT '',
    is_bot INTEGER DEFAULT 0,
    updated_at INTEGER DEFAULT 0,
    PRIMARY KEY (account_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS task_channel_threads (
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    subscription_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    progress_message_id TEXT DEFAULT '',
    progress_state_hash TEXT DEFAULT '',
    decision_baseline_at INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (repo, number, subscription_id)
  );
  CREATE INDEX IF NOT EXISTS idx_task_channel_threads_reverse
    ON task_channel_threads (subscription_id, provider, channel_id, thread_id);
  CREATE INDEX IF NOT EXISTS idx_task_channel_threads_lookup
    ON task_channel_threads (repo, number);

  CREATE TABLE IF NOT EXISTS channel_escalation_log (
    dedup_key TEXT PRIMARY KEY,
    subscription_id TEXT NOT NULL,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    stage TEXT NOT NULL,
    event_marker TEXT DEFAULT '',
    channel_id TEXT DEFAULT '',
    thread_id TEXT DEFAULT '',
    message_id TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'claimed',
    detail TEXT DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_escalation_log_sub
    ON channel_escalation_log (subscription_id, repo, number, updated_at);

  CREATE TABLE IF NOT EXISTS lease_watchdog_log (
    dedup_key TEXT PRIMARY KEY,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    subscription_id TEXT NOT NULL,
    unit TEXT NOT NULL,
    slot TEXT DEFAULT 'default',
    nonce TEXT NOT NULL,
    reason TEXT NOT NULL,
    action TEXT NOT NULL,
    retry_attempt INTEGER DEFAULT 0,
    conversation_id TEXT DEFAULT '',
    detail TEXT DEFAULT '',
    superseded INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_lease_watchdog_item
    ON lease_watchdog_log (repo, number, subscription_id, slot, superseded, created_at);

  CREATE TABLE IF NOT EXISTS github_project_mirrors (
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    project_id TEXT DEFAULT '',
    project_item_id TEXT DEFAULT '',
    mirror_hash TEXT DEFAULT '',
    stage TEXT DEFAULT '',
    priority TEXT DEFAULT '',
    state TEXT DEFAULT '',
    status_value TEXT DEFAULT '',
    priority_value TEXT DEFAULT '',
    last_synced_at INTEGER DEFAULT 0,
    updated_at INTEGER DEFAULT 0,
    PRIMARY KEY (repo, number)
  );
  CREATE INDEX IF NOT EXISTS idx_github_project_mirrors_repo
    ON github_project_mirrors (repo, project_id, updated_at);
`;

export const V6_ISSUE_DEPS_SQL = `
  CREATE TABLE IF NOT EXISTS issue_dependencies (
    repo TEXT NOT NULL,
    issue_number INTEGER NOT NULL,
    blocked_by_repo TEXT NOT NULL,
    blocked_by_number INTEGER NOT NULL,
    blocked_by_state TEXT DEFAULT 'open',
    blocked_by_stage TEXT DEFAULT '',
    blocked_by_title TEXT DEFAULT '',
    blocked_by_html_url TEXT DEFAULT '',
    synced_at INTEGER DEFAULT 0,
    PRIMARY KEY (repo, issue_number, blocked_by_repo, blocked_by_number)
  );
  CREATE INDEX IF NOT EXISTS idx_issue_dependencies_lookup
    ON issue_dependencies (repo, issue_number);
  CREATE INDEX IF NOT EXISTS idx_issue_dependencies_blocker
    ON issue_dependencies (blocked_by_repo, blocked_by_number);
`;

export const BASELINE_SCHEMA_SQL = `${PRE_V6_BASELINE_SCHEMA_SQL}\n${V6_ISSUE_DEPS_SQL}`;

export function initPreV6BaselineSchema(conn) {
  conn.exec(PRE_V6_BASELINE_SCHEMA_SQL);
}

export function initBaselineSchema(conn) {
  conn.exec(BASELINE_SCHEMA_SQL);
}

export function readUserVersion(conn) {
  const row = conn.prepare('PRAGMA user_version').get();
  const v = Number(row?.user_version ?? 0);
  return Number.isInteger(v) && v >= 0 ? v : 0;
}

export function ensureColumn(conn, table, column, definition) {
  const columns = conn.prepare(`PRAGMA table_info(${table})`).all();
  if (columns.some((c) => c.name === column)) return;
  try {
    conn.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  } catch (err) {
    if (!/duplicate column name/i.test(String(err?.message || ''))) throw err;
  }
}

// Schema v8: scope_key composite primary keys across repo/subscription/channel/coordination tables.
// distributed_locks uses scoped lock keys `sync:${scopeKey}` and `tick:${scopeKey}` when scoped.
export const V8_SCHEMA_SQL = `
  -- Layer 1: Repository-level shared truth cache
  CREATE TABLE IF NOT EXISTS repos_sync_state (
    scope_key TEXT PRIMARY KEY,
    git_host TEXT NOT NULL DEFAULT 'github.com',
    account_id TEXT NOT NULL DEFAULT 'default',
    repo TEXT NOT NULL,
    etag TEXT DEFAULT '',
    last_poll_at INTEGER DEFAULT 0,
    last_error TEXT DEFAULT '',
    last_error_transient INTEGER DEFAULT 0,
    last_auth_login TEXT DEFAULT '',
    updated_at INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS repo_items (
    scope_key TEXT NOT NULL,
    git_host TEXT NOT NULL DEFAULT 'github.com',
    account_id TEXT NOT NULL DEFAULT 'default',
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT DEFAULT '',
    state TEXT DEFAULT 'open',
    is_draft INTEGER DEFAULT 0,
    is_merged INTEGER DEFAULT 0,
    author_login TEXT DEFAULT '',
    html_url TEXT DEFAULT '',
    labels_json TEXT DEFAULT '[]',
    assignees_json TEXT DEFAULT '[]',
    reviewers_json TEXT DEFAULT '[]',
    stage TEXT DEFAULT '',
    priority TEXT DEFAULT '',
    priority_rank INTEGER DEFAULT 99,
    track TEXT DEFAULT '',
    is_best_of_2 INTEGER DEFAULT 0,
    has_winner INTEGER DEFAULT 0,
    has_human_override INTEGER DEFAULT 0,
    active_leases_json TEXT DEFAULT '{}',
    events_etag TEXT DEFAULT '',
    events_synced_at INTEGER DEFAULT 0,
    updated_at_iso TEXT DEFAULT '',
    updated_at_ms INTEGER DEFAULT 0,
    synced_at INTEGER DEFAULT 0,
    PRIMARY KEY (scope_key, number)
  );
  CREATE INDEX IF NOT EXISTS idx_repo_items_stage ON repo_items (scope_key, state, stage, priority_rank, updated_at_ms);

  CREATE TABLE IF NOT EXISTS repo_events (
    scope_key TEXT NOT NULL,
    git_host TEXT NOT NULL DEFAULT 'github.com',
    account_id TEXT NOT NULL DEFAULT 'default',
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    event_uid TEXT NOT NULL,
    event_type TEXT NOT NULL,
    author_login TEXT DEFAULT '',
    is_bot INTEGER DEFAULT 0,
    review_state TEXT DEFAULT '',
    body TEXT DEFAULT '',
    metadata_json TEXT DEFAULT '{}',
    created_at_iso TEXT DEFAULT '',
    created_at_ms INTEGER DEFAULT 0,
    PRIMARY KEY (scope_key, number, event_uid)
  );
  CREATE INDEX IF NOT EXISTS idx_repo_events_item ON repo_events (scope_key, number, created_at_ms);

  -- Layer 2: Subscription/role-isolated state
  CREATE TABLE IF NOT EXISTS subscription_items (
    subscription_id TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    git_host TEXT NOT NULL DEFAULT 'github.com',
    account_id TEXT NOT NULL DEFAULT 'default',
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    unread_count INTEGER DEFAULT 0,
    pending_dispatch INTEGER DEFAULT 0,
    last_dispatch_action TEXT DEFAULT '',
    last_read_at INTEGER DEFAULT 0,
    last_dispatched_at INTEGER DEFAULT 0,
    muted INTEGER DEFAULT 0,
    pinned INTEGER DEFAULT 0,
    updated_at INTEGER DEFAULT 0,
    PRIMARY KEY (subscription_id, scope_key, number)
  );

  CREATE TABLE IF NOT EXISTS label_epochs (
    subscription_id TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    git_host TEXT NOT NULL DEFAULT 'github.com',
    account_id TEXT NOT NULL DEFAULT 'default',
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    rule_key TEXT NOT NULL,
    is_active INTEGER DEFAULT 0,
    epoch INTEGER DEFAULT 0,
    last_transition_at INTEGER DEFAULT 0,
    PRIMARY KEY (subscription_id, scope_key, number, rule_key)
  );

  CREATE TABLE IF NOT EXISTS worker_occupancy (
    member_id TEXT NOT NULL,
    subscription_id TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    git_host TEXT NOT NULL DEFAULT 'github.com',
    account_id TEXT NOT NULL DEFAULT 'default',
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    slot TEXT NOT NULL,
    conversation_id TEXT DEFAULT '',
    delivery_id TEXT DEFAULT '',
    unit TEXT DEFAULT '',
    acquired_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    status TEXT DEFAULT 'busy',
    PRIMARY KEY (member_id, scope_key, number, slot)
  );
  CREATE INDEX IF NOT EXISTS idx_worker_occupancy_member ON worker_occupancy (member_id, status, expires_at);

  CREATE TABLE IF NOT EXISTS dispatch_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_key TEXT UNIQUE NOT NULL,
    subscription_id TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    git_host TEXT NOT NULL DEFAULT 'github.com',
    account_id TEXT NOT NULL DEFAULT 'default',
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    unit TEXT DEFAULT '',
    slot TEXT DEFAULT 'default',
    route_mode TEXT DEFAULT '',
    target_conversation_id TEXT DEFAULT '',
    delivery_id TEXT DEFAULT '',
    model_requested TEXT DEFAULT '',
    model_used TEXT DEFAULT '',
    fallback_attempts_json TEXT DEFAULT '[]',
    rule_reason TEXT DEFAULT '',
    status TEXT NOT NULL,
    detail TEXT DEFAULT '',
    prompt_preview TEXT DEFAULT '',
    retry_count INTEGER DEFAULT 0,
    next_retry_at INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_dispatch_log_sub ON dispatch_log (subscription_id, scope_key, number, updated_at);
  CREATE INDEX IF NOT EXISTS idx_dispatch_log_retry ON dispatch_log (status, next_retry_at);
  CREATE INDEX IF NOT EXISTS idx_dispatch_log_scope_status ON dispatch_log (scope_key, status, created_at);
  CREATE INDEX IF NOT EXISTS idx_dispatch_receipts ON dispatch_log (delivery_id) WHERE status IN ('queued', 'started');

  CREATE TABLE IF NOT EXISTS kv_store (
    key TEXT PRIMARY KEY,
    value_json TEXT DEFAULT 'null',
    updated_at INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS channel_cursors (
    subscription_id TEXT NOT NULL,
    scope_key TEXT NOT NULL DEFAULT '',
    provider TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    cursor TEXT DEFAULT '',
    seeded_cursor TEXT DEFAULT '',
    thread_watermarks_json TEXT DEFAULT '{}',
    last_poll_at INTEGER DEFAULT 0,
    last_error TEXT DEFAULT '',
    updated_at INTEGER DEFAULT 0,
    PRIMARY KEY (subscription_id, provider, channel_id)
  );

  CREATE TABLE IF NOT EXISTS channel_messages (
    subscription_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    thread_id TEXT DEFAULT '',
    sender_id TEXT DEFAULT '',
    sender_name TEXT DEFAULT '',
    bot_id TEXT DEFAULT '',
    is_bot INTEGER DEFAULT 0,
    direction TEXT DEFAULT 'inbound',
    text TEXT DEFAULT '',
    raw_json TEXT DEFAULT '{}',
    attachments_json TEXT DEFAULT '[]',
    created_at_ms INTEGER DEFAULT 0,
    PRIMARY KEY (subscription_id, provider, channel_id, message_id)
  );
  CREATE INDEX IF NOT EXISTS idx_channel_messages_lookup
    ON channel_messages (subscription_id, provider, channel_id, created_at_ms);

  CREATE TABLE IF NOT EXISTS channel_inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_key TEXT UNIQUE NOT NULL,
    subscription_id TEXT NOT NULL,
    scope_key TEXT NOT NULL DEFAULT '',
    provider TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    thread_id TEXT DEFAULT '',
    sender_id TEXT DEFAULT '',
    sender_name TEXT DEFAULT '',
    text_preview TEXT DEFAULT '',
    attachments_json TEXT DEFAULT '[]',
    matched_reason TEXT DEFAULT '',
    prompt TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    retry_count INTEGER DEFAULT 0,
    max_retries INTEGER DEFAULT 3,
    next_retry_at INTEGER DEFAULT 0,
    claimed_at INTEGER DEFAULT 0,
    last_error TEXT DEFAULT '',
    ack_reacted INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_channel_inbox_due
    ON channel_inbox (status, next_retry_at, created_at);
  CREATE INDEX IF NOT EXISTS idx_channel_inbox_sub
    ON channel_inbox (subscription_id, status, updated_at);
  CREATE INDEX IF NOT EXISTS idx_channel_inbox_scope
    ON channel_inbox (scope_key, status, updated_at);

  -- Lock keys use sync:<scopeKey> / tick:<scopeKey> conventions when repo-scoped.
  CREATE TABLE IF NOT EXISTS distributed_locks (
    lock_key TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS channel_users (
    account_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    name TEXT DEFAULT '',
    display_name TEXT DEFAULT '',
    real_name TEXT DEFAULT '',
    avatar_url TEXT DEFAULT '',
    bot_id TEXT DEFAULT '',
    is_bot INTEGER DEFAULT 0,
    updated_at INTEGER DEFAULT 0,
    PRIMARY KEY (account_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS task_channel_threads (
    scope_key TEXT NOT NULL,
    git_host TEXT NOT NULL DEFAULT 'github.com',
    account_id TEXT NOT NULL DEFAULT 'default',
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    subscription_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    progress_message_id TEXT DEFAULT '',
    progress_state_hash TEXT DEFAULT '',
    decision_baseline_at INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (scope_key, number, subscription_id)
  );
  CREATE INDEX IF NOT EXISTS idx_task_channel_threads_reverse
    ON task_channel_threads (subscription_id, provider, channel_id, thread_id);
  CREATE INDEX IF NOT EXISTS idx_task_channel_threads_lookup
    ON task_channel_threads (scope_key, number);

  CREATE TABLE IF NOT EXISTS channel_escalation_log (
    dedup_key TEXT PRIMARY KEY,
    subscription_id TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    git_host TEXT NOT NULL DEFAULT 'github.com',
    account_id TEXT NOT NULL DEFAULT 'default',
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    stage TEXT NOT NULL,
    event_marker TEXT DEFAULT '',
    channel_id TEXT DEFAULT '',
    thread_id TEXT DEFAULT '',
    message_id TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'claimed',
    detail TEXT DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_escalation_log_sub
    ON channel_escalation_log (subscription_id, scope_key, number, updated_at);

  CREATE TABLE IF NOT EXISTS lease_watchdog_log (
    dedup_key TEXT PRIMARY KEY,
    scope_key TEXT NOT NULL,
    git_host TEXT NOT NULL DEFAULT 'github.com',
    account_id TEXT NOT NULL DEFAULT 'default',
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    subscription_id TEXT NOT NULL,
    unit TEXT NOT NULL,
    slot TEXT DEFAULT 'default',
    nonce TEXT NOT NULL,
    reason TEXT NOT NULL,
    action TEXT NOT NULL,
    retry_attempt INTEGER DEFAULT 0,
    conversation_id TEXT DEFAULT '',
    detail TEXT DEFAULT '',
    superseded INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_lease_watchdog_item
    ON lease_watchdog_log (scope_key, number, subscription_id, slot, superseded, created_at);

  CREATE TABLE IF NOT EXISTS github_project_mirrors (
    scope_key TEXT NOT NULL,
    git_host TEXT NOT NULL DEFAULT 'github.com',
    account_id TEXT NOT NULL DEFAULT 'default',
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    project_id TEXT DEFAULT '',
    project_item_id TEXT DEFAULT '',
    mirror_hash TEXT DEFAULT '',
    stage TEXT DEFAULT '',
    priority TEXT DEFAULT '',
    state TEXT DEFAULT '',
    status_value TEXT DEFAULT '',
    priority_value TEXT DEFAULT '',
    last_synced_at INTEGER DEFAULT 0,
    updated_at INTEGER DEFAULT 0,
    PRIMARY KEY (scope_key, number)
  );
  CREATE INDEX IF NOT EXISTS idx_github_project_mirrors_repo
    ON github_project_mirrors (scope_key, project_id, updated_at);

  CREATE TABLE IF NOT EXISTS issue_dependencies (
    scope_key TEXT NOT NULL,
    git_host TEXT NOT NULL DEFAULT 'github.com',
    account_id TEXT NOT NULL DEFAULT 'default',
    repo TEXT NOT NULL,
    issue_number INTEGER NOT NULL,
    blocked_by_scope_key TEXT NOT NULL,
    blocked_by_repo TEXT NOT NULL,
    blocked_by_number INTEGER NOT NULL,
    blocked_by_state TEXT DEFAULT 'open',
    blocked_by_stage TEXT DEFAULT '',
    blocked_by_title TEXT DEFAULT '',
    blocked_by_html_url TEXT DEFAULT '',
    synced_at INTEGER DEFAULT 0,
    PRIMARY KEY (scope_key, issue_number, blocked_by_scope_key, blocked_by_number)
  );
  CREATE INDEX IF NOT EXISTS idx_issue_dependencies_lookup
    ON issue_dependencies (scope_key, issue_number);
  CREATE INDEX IF NOT EXISTS idx_issue_dependencies_blocker
    ON issue_dependencies (blocked_by_scope_key, blocked_by_number);
`;

export function initV8Schema(conn) {
  conn.exec(V8_SCHEMA_SQL);
}
