import { DatabaseSync } from 'node:sqlite';
import { getDbPath } from './paths.mjs';

export const PANE_OWNER_TTL_MS = 90_000;

function parseJsonSafe(str, fallback = null) {
  if (!str) return fallback;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

export class DispatchDb {
  constructor(dbPath = getDbPath()) {
    this.dbPath = dbPath;
    this.conn = new DatabaseSync(dbPath);
    this.conn.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);
    this.#initSchema();
  }

  #initSchema() {
    this.conn.exec(`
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
    `);

    const cmCols = this.conn.prepare('PRAGMA table_info(channel_messages)').all();
    if (!cmCols.some((c) => c.name === 'attachments_json')) {
      this.conn.exec(`ALTER TABLE channel_messages ADD COLUMN attachments_json TEXT DEFAULT '[]'`);
    }
  }

  close() {
    try {
      this.conn.close();
    } catch {
      // ignore double-close
    }
  }

  // ---------- KV Store ----------
  getKv(key, fallback = null) {
    const row = this.conn.prepare('SELECT value_json FROM kv_store WHERE key = ?').get(key);
    if (!row) return fallback;
    return parseJsonSafe(row.value_json, fallback);
  }

  setKv(key, value, nowMs = Date.now()) {
    this.conn
      .prepare(
        `INSERT INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
      )
      .run(key, JSON.stringify(value ?? null), nowMs);
  }

  // ---------- Active Pane Ownership ----------
  registerActivePaneOwner(repo, paneId, { conversationId = '', nowMs = Date.now() } = {}) {
    if (!repo || !paneId) return;
    const cur = this.getKv('active_pane_owners', {});
    const clean = {};
    for (const [k, v] of Object.entries(cur || {})) {
      if (v && Number(v.updatedAt || 0) + PANE_OWNER_TTL_MS > nowMs) {
        clean[k] = v;
      }
    }
    clean[`${repo}:${paneId}`] = { repo, paneId, conversationId, updatedAt: nowMs };
    this.setKv('active_pane_owners', clean, nowMs);
  }

  hasLiveActivePaneOwner(repo, nowMs = Date.now()) {
    const cur = this.getKv('active_pane_owners', {});
    for (const v of Object.values(cur || {})) {
      if (v && v.repo === repo && Number(v.updatedAt || 0) + PANE_OWNER_TTL_MS > nowMs) {
        return true;
      }
    }
    return false;
  }

  // ---------- Layer 1: Repo Sync State, Items & Events ----------
  getRepoSyncState(repo) {
    return (
      this.conn.prepare('SELECT * FROM repos_sync_state WHERE repo = ?').get(repo) || {
        repo,
        etag: '',
        last_poll_at: 0,
        last_error: '',
        last_error_transient: 0,
        last_auth_login: '',
        updated_at: 0,
      }
    );
  }

  upsertRepoSyncState(repo, patch = {}, nowMs = Date.now()) {
    const prev = this.getRepoSyncState(repo);
    const next = {
      repo,
      etag: patch.etag ?? prev.etag ?? '',
      last_poll_at: patch.last_poll_at ?? prev.last_poll_at ?? 0,
      last_error: patch.last_error ?? prev.last_error ?? '',
      last_error_transient:
        patch.last_error_transient !== undefined
          ? Number(Boolean(patch.last_error_transient))
          : Number(prev.last_error_transient || 0),
      last_auth_login: patch.last_auth_login ?? prev.last_auth_login ?? '',
      updated_at: nowMs,
    };
    this.conn
      .prepare(
        `INSERT INTO repos_sync_state (repo, etag, last_poll_at, last_error, last_error_transient, last_auth_login, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(repo) DO UPDATE SET
           etag = excluded.etag,
           last_poll_at = excluded.last_poll_at,
           last_error = excluded.last_error,
           last_error_transient = excluded.last_error_transient,
           last_auth_login = excluded.last_auth_login,
           updated_at = excluded.updated_at`
      )
      .run(
        next.repo,
        next.etag,
        next.last_poll_at,
        next.last_error,
        next.last_error_transient,
        next.last_auth_login,
        next.updated_at
      );
    return next;
  }

  upsertRepoItem(item, nowMs = Date.now()) {
    const row = {
      repo: item.repo,
      number: Number(item.number),
      kind: item.kind === 'pr' ? 'pr' : 'issue',
      title: String(item.title || ''),
      body: String(item.body || ''),
      state: String(item.state || 'open'),
      is_draft: item.is_draft ? 1 : 0,
      is_merged: item.is_merged ? 1 : 0,
      author_login: String(item.author_login || ''),
      html_url: String(item.html_url || ''),
      labels_json: JSON.stringify(Array.isArray(item.labels) ? item.labels : parseJsonSafe(item.labels_json, [])),
      assignees_json: JSON.stringify(
        Array.isArray(item.assignees) ? item.assignees : parseJsonSafe(item.assignees_json, [])
      ),
      reviewers_json: JSON.stringify(
        Array.isArray(item.reviewers) ? item.reviewers : parseJsonSafe(item.reviewers_json, [])
      ),
      stage: String(item.stage || ''),
      priority: String(item.priority || ''),
      priority_rank: Number.isFinite(Number(item.priority_rank)) ? Number(item.priority_rank) : 99,
      track: String(item.track || ''),
      is_best_of_2: item.is_best_of_2 ? 1 : 0,
      has_winner: item.has_winner ? 1 : 0,
      has_human_override: item.has_human_override ? 1 : 0,
      active_leases_json: JSON.stringify(
        item.active_leases && typeof item.active_leases === 'object'
          ? item.active_leases
          : parseJsonSafe(item.active_leases_json, {})
      ),
      events_etag: String(item.events_etag || ''),
      events_synced_at: Number(item.events_synced_at || 0),
      updated_at_iso: String(item.updated_at_iso || ''),
      updated_at_ms: Number(item.updated_at_ms || 0),
      synced_at: nowMs,
    };

    this.conn
      .prepare(
        `INSERT INTO repo_items (
           repo, number, kind, title, body, state, is_draft, is_merged,
           author_login, html_url, labels_json, assignees_json, reviewers_json,
           stage, priority, priority_rank, track, is_best_of_2, has_winner,
           has_human_override, active_leases_json, events_etag, events_synced_at,
           updated_at_iso, updated_at_ms, synced_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(repo, number) DO UPDATE SET
           kind = excluded.kind,
           title = excluded.title,
           body = excluded.body,
           state = excluded.state,
           is_draft = excluded.is_draft,
           is_merged = excluded.is_merged,
           author_login = excluded.author_login,
           html_url = excluded.html_url,
           labels_json = excluded.labels_json,
           assignees_json = excluded.assignees_json,
           reviewers_json = excluded.reviewers_json,
           stage = excluded.stage,
           priority = excluded.priority,
           priority_rank = excluded.priority_rank,
           track = excluded.track,
           is_best_of_2 = excluded.is_best_of_2,
           has_winner = excluded.has_winner,
           has_human_override = excluded.has_human_override,
           active_leases_json = excluded.active_leases_json,
           events_etag = CASE WHEN excluded.events_etag <> '' THEN excluded.events_etag ELSE repo_items.events_etag END,
           events_synced_at = CASE WHEN excluded.events_synced_at > 0 THEN excluded.events_synced_at ELSE repo_items.events_synced_at END,
           updated_at_iso = excluded.updated_at_iso,
           updated_at_ms = excluded.updated_at_ms,
           synced_at = excluded.synced_at`
      )
      .run(
        row.repo,
        row.number,
        row.kind,
        row.title,
        row.body,
        row.state,
        row.is_draft,
        row.is_merged,
        row.author_login,
        row.html_url,
        row.labels_json,
        row.assignees_json,
        row.reviewers_json,
        row.stage,
        row.priority,
        row.priority_rank,
        row.track,
        row.is_best_of_2,
        row.has_winner,
        row.has_human_override,
        row.active_leases_json,
        row.events_etag,
        row.events_synced_at,
        row.updated_at_iso,
        row.updated_at_ms,
        row.synced_at
      );

    return this.getRepoItem(row.repo, row.number);
  }

  #hydrateItem(row) {
    if (!row) return null;
    return {
      ...row,
      is_draft: Boolean(row.is_draft),
      is_merged: Boolean(row.is_merged),
      is_best_of_2: Boolean(row.is_best_of_2),
      has_winner: Boolean(row.has_winner),
      has_human_override: Boolean(row.has_human_override),
      labels: parseJsonSafe(row.labels_json, []),
      assignees: parseJsonSafe(row.assignees_json, []),
      reviewers: parseJsonSafe(row.reviewers_json, []),
      active_leases: parseJsonSafe(row.active_leases_json, {}),
    };
  }

  getRepoItem(repo, number) {
    const row = this.conn
      .prepare('SELECT * FROM repo_items WHERE repo = ? AND number = ?')
      .get(repo, Number(number));
    return this.#hydrateItem(row);
  }

  listRepoItems({ repo = '', state = '', stage = '', priority = '', kind = '', query = '', limit = 200 } = {}) {
    const where = [];
    const params = [];
    if (repo) {
      where.push('repo = ?');
      params.push(repo);
    }
    if (state) {
      where.push('state = ?');
      params.push(state);
    }
    if (stage) {
      where.push('stage = ?');
      params.push(stage);
    }
    if (priority) {
      where.push('priority = ?');
      params.push(priority);
    }
    if (kind) {
      where.push('kind = ?');
      params.push(kind);
    }
    if (query) {
      const q = `%${String(query).trim()}%`;
      where.push('(title LIKE ? OR body LIKE ? OR CAST(number AS TEXT) LIKE ?)');
      params.push(q, q, q);
    }
    const sql = `SELECT * FROM repo_items ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY priority_rank ASC, updated_at_ms DESC LIMIT ?`;
    params.push(Math.max(1, Math.min(500, Number(limit) || 200)));
    return this.conn.prepare(sql).all(...params).map((r) => this.#hydrateItem(r));
  }

  upsertRepoEvents(repo, number, events = []) {
    if (!Array.isArray(events) || events.length === 0) return 0;
    const stmt = this.conn.prepare(
      `INSERT INTO repo_events (
         repo, number, event_uid, event_type, author_login, is_bot,
         review_state, body, metadata_json, created_at_iso, created_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(repo, number, event_uid) DO UPDATE SET
         body = excluded.body,
         review_state = excluded.review_state,
         metadata_json = excluded.metadata_json`
    );
    let inserted = 0;
    this.conn.exec('BEGIN IMMEDIATE');
    try {
      for (const ev of events) {
        stmt.run(
          repo,
          Number(number),
          String(ev.event_uid),
          String(ev.event_type || 'comment'),
          String(ev.author_login || ''),
          ev.is_bot ? 1 : 0,
          String(ev.review_state || ''),
          String(ev.body || ''),
          JSON.stringify(ev.metadata || {}),
          String(ev.created_at_iso || ''),
          Number(ev.created_at_ms || 0)
        );
        inserted++;
      }
      this.conn.exec('COMMIT');
    } catch (err) {
      this.conn.exec('ROLLBACK');
      throw err;
    }
    return inserted;
  }

  listRepoEvents(repo, number, { limit = 200 } = {}) {
    return this.conn
      .prepare(
        `SELECT * FROM repo_events WHERE repo = ? AND number = ?
         ORDER BY created_at_ms ASC, event_uid ASC LIMIT ?`
      )
      .all(repo, Number(number), limit)
      .map((r) => ({
        ...r,
        is_bot: Boolean(r.is_bot),
        metadata: parseJsonSafe(r.metadata_json, {}),
      }));
  }

  // ---------- Layer 2: Subscription-Isolated State ----------
  getSubscriptionItem(subscriptionId, repo, number) {
    const row = this.conn
      .prepare(
        'SELECT * FROM subscription_items WHERE subscription_id = ? AND repo = ? AND number = ?'
      )
      .get(subscriptionId, repo, Number(number));
    if (!row) {
      return {
        subscription_id: subscriptionId,
        repo,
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

  upsertSubscriptionItem(subscriptionId, repo, number, patch = {}, nowMs = Date.now()) {
    const prev = this.getSubscriptionItem(subscriptionId, repo, number);
    const next = {
      subscription_id: subscriptionId,
      repo,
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

    this.conn
      .prepare(
        `INSERT INTO subscription_items (
           subscription_id, repo, number, unread_count, pending_dispatch,
           last_dispatch_action, last_read_at, last_dispatched_at, muted, pinned, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(subscription_id, repo, number) DO UPDATE SET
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

  getLabelEpoch(subscriptionId, repo, number, ruleKey = 'stage_rule') {
    return (
      this.conn
        .prepare(
          `SELECT * FROM label_epochs WHERE subscription_id = ? AND repo = ? AND number = ? AND rule_key = ?`
        )
        .get(subscriptionId, repo, Number(number), ruleKey) || {
        subscription_id: subscriptionId,
        repo,
        number: Number(number),
        rule_key: ruleKey,
        is_active: 0,
        epoch: 0,
        last_transition_at: 0,
      }
    );
  }

  setLabelEpoch(subscriptionId, repo, number, ruleKey, { isActive, epoch }, nowMs = Date.now()) {
    this.conn
      .prepare(
        `INSERT INTO label_epochs (subscription_id, repo, number, rule_key, is_active, epoch, last_transition_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(subscription_id, repo, number, rule_key) DO UPDATE SET
           is_active = excluded.is_active,
           epoch = excluded.epoch,
           last_transition_at = excluded.last_transition_at`
      )
      .run(subscriptionId, repo, Number(number), ruleKey, isActive ? 1 : 0, Number(epoch), nowMs);
  }

  // ---------- Worker Occupancy ----------
  reapExpiredOccupancy(nowMs = Date.now()) {
    const res = this.conn
      .prepare(`DELETE FROM worker_occupancy WHERE status = 'released' OR expires_at <= ?`)
      .run(nowMs);
    return Number(res?.changes || 0);
  }

  listActiveOccupancy({ memberId = '', subscriptionId = '', repo = '', number = null, nowMs = Date.now() } = {}) {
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
    if (repo) {
      where.push('repo = ?');
      params.push(repo);
    }
    if (number !== null && number !== undefined) {
      where.push('number = ?');
      params.push(Number(number));
    }
    return this.conn
      .prepare(`SELECT * FROM worker_occupancy WHERE ${where.join(' AND ')} ORDER BY acquired_at ASC`)
      .all(...params);
  }

  countActiveOccupancyForMember(memberId, nowMs = Date.now(), { subscriptionId = '' } = {}) {
    if (subscriptionId) {
      const row = this.conn
        .prepare(
          `SELECT COUNT(*) AS cnt FROM worker_occupancy WHERE subscription_id = ? AND member_id = ? AND status = 'busy' AND expires_at > ?`
        )
        .get(subscriptionId, memberId, nowMs);
      return Number(row?.cnt || 0);
    }
    const row = this.conn
      .prepare(`SELECT COUNT(*) AS cnt FROM worker_occupancy WHERE member_id = ? AND status = 'busy' AND expires_at > ?`)
      .get(memberId, nowMs);
    return Number(row?.cnt || 0);
  }

  countActiveOccupancyForSubscription(subscriptionId, nowMs = Date.now()) {
    const row = this.conn
      .prepare(
        `SELECT COUNT(*) AS cnt FROM worker_occupancy WHERE subscription_id = ? AND status = 'busy' AND expires_at > ?`
      )
      .get(subscriptionId, nowMs);
    return Number(row?.cnt || 0);
  }

  acquireOccupancy({
    memberId,
    subscriptionId,
    repo,
    number,
    slot = 'default',
    conversationId = '',
    unit = '',
    ttlMs = 45 * 60_000,
    nowMs = Date.now(),
  }) {
    const expiresAt = nowMs + Math.max(60_000, Number(ttlMs));
    this.conn
      .prepare(
        `INSERT INTO worker_occupancy (
           member_id, subscription_id, repo, number, slot, conversation_id, unit, acquired_at, expires_at, status
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'busy')
         ON CONFLICT(member_id, repo, number, slot) DO UPDATE SET
           subscription_id = excluded.subscription_id,
           conversation_id = excluded.conversation_id,
           unit = excluded.unit,
           acquired_at = excluded.acquired_at,
           expires_at = excluded.expires_at,
           status = 'busy'`
      )
      .run(
        memberId,
        subscriptionId,
        repo,
        Number(number),
        slot,
        conversationId,
        unit,
        nowMs,
        expiresAt
      );
  }

  releaseOccupancy({ memberId = '', subscriptionId = '', repo = '', number = null, slot = '' } = {}) {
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
    if (repo) {
      where.push('repo = ?');
      params.push(repo);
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
    const res = this.conn.prepare(`DELETE FROM worker_occupancy WHERE ${where.join(' AND ')}`).run(...params);
    return Number(res?.changes || 0);
  }

  // ---------- Dispatch Log & Atomic Claims ----------
  claimDispatchEvent({
    eventKey,
    subscriptionId,
    repo,
    number,
    unit = '',
    slot = 'default',
    routeMode = '',
    ruleReason = '',
    modelRequested = '',
    promptPreview = '',
    nowMs = Date.now(),
  }) {
    this.conn.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.conn
        .prepare('SELECT id, status FROM dispatch_log WHERE event_key = ?')
        .get(eventKey);
      if (existing) {
        this.conn.exec('COMMIT');
        return false;
      }
      this.conn
        .prepare(
          `INSERT INTO dispatch_log (
             event_key, subscription_id, repo, number, unit, slot, route_mode,
             model_requested, rule_reason, status, prompt_preview, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'claimed', ?, ?, ?)`
        )
        .run(
          eventKey,
          subscriptionId,
          repo,
          Number(number),
          unit,
          slot,
          routeMode,
          modelRequested,
          ruleReason,
          promptPreview,
          nowMs,
          nowMs
        );
      this.conn.exec('COMMIT');
      return true;
    } catch (err) {
      this.conn.exec('ROLLBACK');
      throw err;
    }
  }

  getDispatchByEventKey(eventKey) {
    const row = this.conn.prepare('SELECT * FROM dispatch_log WHERE event_key = ?').get(eventKey);
    if (!row) return null;
    return {
      ...row,
      fallback_attempts: parseJsonSafe(row.fallback_attempts_json, []),
    };
  }

  updateDispatchStatus(
    eventKey,
    status,
    {
      detail,
      targetConversationId,
      modelUsed,
      fallbackAttempts,
      retryCount,
      nextRetryAt,
      promptPreview,
      unit,
      slot,
      routeMode,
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
    params.push(eventKey);
    this.conn.prepare(`UPDATE dispatch_log SET ${sets.join(', ')} WHERE event_key = ?`).run(...params);
  }

  getLastDispatchedAtForSubscription(subscriptionId, repo, number) {
    const row = this.conn
      .prepare(
        `SELECT MAX(updated_at) AS last_at FROM dispatch_log
         WHERE subscription_id = ? AND repo = ? AND number = ? AND status IN ('sent', 'notified', 'pending_pane')`
      )
      .get(subscriptionId, repo, Number(number));
    return Number(row?.last_at || 0);
  }

  listPendingRetries(nowMs = Date.now(), limit = 20) {
    return this.conn
      .prepare(
        `SELECT * FROM dispatch_log
         WHERE status = 'failed' AND next_retry_at > 0 AND next_retry_at <= ?
         ORDER BY next_retry_at ASC LIMIT ?`
      )
      .all(nowMs, limit)
      .map((r) => ({
        ...r,
        fallback_attempts: parseJsonSafe(r.fallback_attempts_json, []),
      }));
  }

  listQueuedBusyDispatches(subscriptionId = '', limit = 50) {
    const where = [`status = 'queued_busy'`];
    const params = [];
    if (subscriptionId) {
      where.push('subscription_id = ?');
      params.push(subscriptionId);
    }
    params.push(limit);
    return this.conn
      .prepare(`SELECT * FROM dispatch_log WHERE ${where.join(' AND ')} ORDER BY created_at ASC LIMIT ?`)
      .all(...params)
      .map((r) => ({
        ...r,
        fallback_attempts: parseJsonSafe(r.fallback_attempts_json, []),
      }));
  }

  clearUnreadForItem(repo, number, nowMs = Date.now()) {
    this.conn
      .prepare(
        `UPDATE subscription_items SET unread_count = 0, pending_dispatch = 0, last_read_at = ?, updated_at = ?
         WHERE repo = ? AND number = ?`
      )
      .run(nowMs, nowMs, repo, Number(number));
  }

  hasProcessedDispatchForPrefix(baseEventKey) {
    const row = this.conn
      .prepare(
        `SELECT COUNT(*) AS cnt FROM dispatch_log
         WHERE (event_key = ? OR event_key LIKE ?) AND status != 'queued_busy'`
      )
      .get(baseEventKey, `${baseEventKey}:%`);
    return Number(row?.cnt || 0) > 0;
  }

  countPendingPaneDispatches() {
    const row = this.conn
      .prepare(`SELECT COUNT(*) AS cnt FROM dispatch_log WHERE status = 'pending_pane'`)
      .get();
    return Number(row?.cnt || 0);
  }

  listDispatchLogs({ subscriptionId = '', repo = '', number = null, limit = 80 } = {}) {
    const where = [];
    const params = [];
    if (subscriptionId) {
      where.push('subscription_id = ?');
      params.push(subscriptionId);
    }
    if (repo) {
      where.push('repo = ?');
      params.push(repo);
    }
    if (number !== null && number !== undefined) {
      where.push('number = ?');
      params.push(Number(number));
    }
    const sql = `SELECT * FROM dispatch_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY updated_at DESC, id DESC LIMIT ?`;
    params.push(limit);
    return this.conn
      .prepare(sql)
      .all(...params)
      .map((r) => ({
        ...r,
        fallback_attempts: parseJsonSafe(r.fallback_attempts_json, []),
      }));
  }

  /**
   * Purge all cached Layer 1 & Layer 2 records for a removed repository.
   */
  deleteRepoData(repo, { subscriptionIds = [] } = {}) {
    const slug = String(repo || '').trim();
    if (!slug) {
      return { deletedItems: 0, deletedEvents: 0, deletedLogs: 0, deletedOccupancies: 0 };
    }
    this.conn.exec('BEGIN IMMEDIATE');
    try {
      const linkedSubsRows = this.conn
        .prepare('SELECT DISTINCT subscription_id FROM subscription_items WHERE repo = ?')
        .all(slug);
      const subIds = Array.from(
        new Set([
          ...linkedSubsRows.map((r) => r.subscription_id).filter(Boolean),
          ...(Array.isArray(subscriptionIds) ? subscriptionIds.filter(Boolean) : []),
        ])
      );

      this.conn.prepare('DELETE FROM repos_sync_state WHERE repo = ?').run(slug);
      const itemsRes = this.conn.prepare('DELETE FROM repo_items WHERE repo = ?').run(slug);
      const eventsRes = this.conn.prepare('DELETE FROM repo_events WHERE repo = ?').run(slug);
      this.conn.prepare('DELETE FROM subscription_items WHERE repo = ?').run(slug);
      this.conn.prepare('DELETE FROM label_epochs WHERE repo = ?').run(slug);
      const occRes = this.conn.prepare('DELETE FROM worker_occupancy WHERE repo = ?').run(slug);
      const logsRes = this.conn.prepare('DELETE FROM dispatch_log WHERE repo = ?').run(slug);
      for (const sid of subIds) {
        this.conn.prepare('DELETE FROM channel_cursors WHERE subscription_id = ?').run(sid);
        this.conn.prepare('DELETE FROM channel_messages WHERE subscription_id = ?').run(sid);
      }
      this.conn.exec('COMMIT');

      const owners = this.getKv('active_pane_owners', null);
      if (owners && typeof owners === 'object') {
        let changed = false;
        const cleaned = {};
        for (const [k, v] of Object.entries(owners)) {
          if (v && v.repo === slug) {
            changed = true;
            continue;
          }
          cleaned[k] = v;
        }
        if (changed) {
          this.setKv('active_pane_owners', cleaned);
        }
      }

      return {
        deletedItems: Number(itemsRes?.changes || 0),
        deletedEvents: Number(eventsRes?.changes || 0),
        deletedLogs: Number(logsRes?.changes || 0),
        deletedOccupancies: Number(occRes?.changes || 0),
      };
    } catch (err) {
      this.conn.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Purge subscription-scoped caches when a subscription is deleted.
   */
  deleteSubscriptionData(subscriptionId) {
    const subId = String(subscriptionId || '').trim();
    if (!subId) return 0;
    this.conn.exec('BEGIN IMMEDIATE');
    try {
      const sRes = this.conn.prepare('DELETE FROM subscription_items WHERE subscription_id = ?').run(subId);
      const eRes = this.conn.prepare('DELETE FROM label_epochs WHERE subscription_id = ?').run(subId);
      const oRes = this.conn.prepare('DELETE FROM worker_occupancy WHERE subscription_id = ?').run(subId);
      const cRes = this.conn.prepare('DELETE FROM channel_cursors WHERE subscription_id = ?').run(subId);
      const mRes = this.conn.prepare('DELETE FROM channel_messages WHERE subscription_id = ?').run(subId);
      this.conn.exec('COMMIT');
      return (
        Number(sRes?.changes || 0) +
        Number(eRes?.changes || 0) +
        Number(oRes?.changes || 0) +
        Number(cRes?.changes || 0) +
        Number(mRes?.changes || 0)
      );
    } catch (err) {
      this.conn.exec('ROLLBACK');
      throw err;
    }
  }

  // ---------- External Human Channel State ----------
  getChannelCursor(subscriptionId, provider, channelId) {
    return (
      this.conn
        .prepare(
          `SELECT * FROM channel_cursors WHERE subscription_id = ? AND provider = ? AND channel_id = ?`
        )
        .get(subscriptionId, provider, channelId) || {
        subscription_id: subscriptionId,
        provider,
        channel_id: channelId,
        cursor: '',
        last_poll_at: 0,
        last_error: '',
        updated_at: 0,
      }
    );
  }

  upsertChannelCursor(subscriptionId, provider, channelId, patch = {}) {
    const prev = this.getChannelCursor(subscriptionId, provider, channelId);
    const nowMs = patch.nowMs ?? Date.now();
    const next = {
      subscription_id: subscriptionId,
      provider,
      channel_id: channelId,
      cursor: patch.cursor !== undefined ? String(patch.cursor) : String(prev.cursor || ''),
      last_poll_at:
        patch.lastPollAt !== undefined ? Number(patch.lastPollAt) : Number(prev.last_poll_at || 0),
      last_error:
        patch.lastError !== undefined ? String(patch.lastError) : String(prev.last_error || ''),
      updated_at: nowMs,
    };
    this.conn
      .prepare(
        `INSERT INTO channel_cursors (
           subscription_id, provider, channel_id, cursor, last_poll_at, last_error, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(subscription_id, provider, channel_id) DO UPDATE SET
           cursor = excluded.cursor,
           last_poll_at = excluded.last_poll_at,
           last_error = excluded.last_error,
           updated_at = excluded.updated_at`
      )
      .run(
        next.subscription_id,
        next.provider,
        next.channel_id,
        next.cursor,
        next.last_poll_at,
        next.last_error,
        next.updated_at
      );
    return next;
  }

  resetChannelCursor(subscriptionId) {
    const subId = String(subscriptionId || '').trim();
    if (!subId) return 0;
    const res = this.conn.prepare('DELETE FROM channel_cursors WHERE subscription_id = ?').run(subId);
    return Number(res?.changes || 0);
  }

  listChannelCursors({ subscriptionId = '' } = {}) {
    if (subscriptionId) {
      return this.conn
        .prepare('SELECT * FROM channel_cursors WHERE subscription_id = ? ORDER BY updated_at DESC')
        .all(subscriptionId);
    }
    return this.conn.prepare('SELECT * FROM channel_cursors ORDER BY updated_at DESC').all();
  }

  upsertChannelMessages(subscriptionId, provider, channelId, messages = []) {
    if (!Array.isArray(messages) || messages.length === 0) return 0;
    const stmt = this.conn.prepare(
      `INSERT INTO channel_messages (
         subscription_id, provider, channel_id, message_id, thread_id,
         sender_id, sender_name, bot_id, is_bot, direction, text, raw_json, attachments_json, created_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(subscription_id, provider, channel_id, message_id) DO UPDATE SET
         sender_name = excluded.sender_name,
         text = excluded.text,
         raw_json = excluded.raw_json,
         attachments_json = CASE
           WHEN excluded.attachments_json <> '[]' THEN excluded.attachments_json
           ELSE channel_messages.attachments_json
         END`
    );
    let inserted = 0;
    this.conn.exec('BEGIN IMMEDIATE');
    try {
      for (const m of messages) {
        const attachments = Array.isArray(m.attachments)
          ? m.attachments
          : parseJsonSafe(m.attachments_json, []);
        stmt.run(
          subscriptionId,
          provider,
          channelId,
          String(m.messageId),
          String(m.threadId || ''),
          String(m.senderId || ''),
          String(m.senderName || ''),
          String(m.botId || ''),
          m.isBot ? 1 : 0,
          String(m.direction || 'inbound'),
          String(m.text || ''),
          JSON.stringify(m.raw || {}),
          JSON.stringify(Array.isArray(attachments) ? attachments : []),
          Number(m.createdAtMs || 0)
        );
        inserted++;
      }
      this.conn.exec('COMMIT');
    } catch (err) {
      this.conn.exec('ROLLBACK');
      throw err;
    }
    return inserted;
  }

  listChannelMessages({ subscriptionId, provider = '', channelId = '', threadId = '', limit = 40 } = {}) {
    const where = ['subscription_id = ?'];
    const params = [subscriptionId];
    if (provider) {
      where.push('provider = ?');
      params.push(provider);
    }
    if (channelId) {
      where.push('channel_id = ?');
      params.push(channelId);
    }
    if (threadId) {
      where.push('(thread_id = ? OR message_id = ?)');
      params.push(threadId, threadId);
    }
    const maxLimit = Math.max(1, Math.min(200, Number(limit) || 40));
    params.push(maxLimit);
    const rows = this.conn
      .prepare(
        `SELECT * FROM (
           SELECT * FROM channel_messages WHERE ${where.join(' AND ')}
           ORDER BY created_at_ms DESC, message_id DESC LIMIT ?
         ) sub ORDER BY created_at_ms ASC, message_id ASC`
      )
      .all(...params);
    return rows.map((r) => ({
      ...r,
      is_bot: Boolean(r.is_bot),
      raw: parseJsonSafe(r.raw_json, {}),
      attachments: parseJsonSafe(r.attachments_json, []),
    }));
  }

  findChannelAttachment(subscriptionId, fileId, { provider = '', channelId = '', messageId = '' } = {}) {
    const subId = String(subscriptionId || '').trim();
    const targetId = String(fileId || '').trim();
    if (!subId || !targetId) return null;

    const where = [
      'subscription_id = ?',
      'attachments_json IS NOT NULL',
      "attachments_json <> '[]'",
      "attachments_json <> ''",
    ];
    const params = [subId];
    if (provider) {
      where.push('provider = ?');
      params.push(String(provider).trim());
    }
    if (channelId) {
      where.push('channel_id = ?');
      params.push(String(channelId).trim());
    }
    if (messageId) {
      where.push('message_id = ?');
      params.push(String(messageId).trim());
    }

    const rows = this.conn
      .prepare(
        `SELECT subscription_id, provider, channel_id, message_id, attachments_json
         FROM channel_messages
         WHERE ${where.join(' AND ')}
         ORDER BY created_at_ms DESC, message_id DESC
         LIMIT 500`
      )
      .all(...params);

    for (const r of rows) {
      const list = parseJsonSafe(r.attachments_json, []);
      if (!Array.isArray(list)) continue;
      const matched = list.find((a) => a && String(a.id || '').trim() === targetId);
      if (matched) {
        return {
          subscriptionId: r.subscription_id,
          provider: r.provider,
          channelId: r.channel_id,
          messageId: r.message_id,
          attachment: matched,
        };
      }
    }
    return null;
  }
}

let sharedDb = null;

export function getSharedDb() {
  if (!sharedDb) {
    sharedDb = new DispatchDb();
  }
  return sharedDb;
}

export function closeSharedDb() {
  if (sharedDb) {
    sharedDb.close();
    sharedDb = null;
  }
}
