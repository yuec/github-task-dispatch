import { DEFAULT_SCOPE_ACCOUNT_ID, assertValidScopeKey, normalizeRepoSlug } from '../scope-key.mjs';
import { optionalScopeKey, parseJsonSafe, requireScopeParts } from './coordination.mjs';

function hydrateItem(row) {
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

// ---------- Repo Sync State ----------
export function getRepoSyncState(conn, scopeInput) {
  const scope = requireScopeParts(scopeInput, 'getRepoSyncState');
  return (
    conn.prepare('SELECT * FROM repos_sync_state WHERE scope_key = ?').get(scope.scopeKey) || {
      scope_key: scope.scopeKey,
      git_host: scope.gitHost,
      account_id: scope.accountId,
      repo: scope.repo,
      etag: '',
      last_poll_at: 0,
      last_error: '',
      last_error_transient: 0,
      last_auth_login: '',
      updated_at: 0,
    }
  );
}

export function upsertRepoSyncState(conn, scopeInput, patch = {}, nowMs = Date.now()) {
  const scope = requireScopeParts(scopeInput, 'upsertRepoSyncState');
  const prev = getRepoSyncState(conn, scope);
  const next = {
    scope_key: scope.scopeKey,
    git_host: scope.gitHost,
    account_id: scope.accountId,
    repo: scope.repo,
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
  conn
    .prepare(
      `INSERT INTO repos_sync_state (
         scope_key, git_host, account_id, repo, etag, last_poll_at,
         last_error, last_error_transient, last_auth_login, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope_key) DO UPDATE SET
         git_host = excluded.git_host,
         account_id = excluded.account_id,
         repo = excluded.repo,
         etag = excluded.etag,
         last_poll_at = excluded.last_poll_at,
         last_error = excluded.last_error,
         last_error_transient = excluded.last_error_transient,
         last_auth_login = excluded.last_auth_login,
         updated_at = excluded.updated_at`
    )
    .run(
      next.scope_key,
      next.git_host,
      next.account_id,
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

// ---------- Repo Items ----------
export function upsertRepoItem(conn, item, nowMs = Date.now()) {
  const scope = requireScopeParts(item, 'upsertRepoItem');
  const row = {
    scope_key: scope.scopeKey,
    git_host: scope.gitHost,
    account_id: scope.accountId,
    repo: scope.repo,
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

  conn
    .prepare(
      `INSERT INTO repo_items (
         scope_key, git_host, account_id, repo, number, kind, title, body, state, is_draft, is_merged,
         author_login, html_url, labels_json, assignees_json, reviewers_json,
         stage, priority, priority_rank, track, is_best_of_2, has_winner,
         has_human_override, active_leases_json, events_etag, events_synced_at,
         updated_at_iso, updated_at_ms, synced_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope_key, number) DO UPDATE SET
         git_host = excluded.git_host,
         account_id = excluded.account_id,
         repo = excluded.repo,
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
      row.scope_key,
      row.git_host,
      row.account_id,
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

  return getRepoItem(conn, row.scope_key, row.number);
}

export function getRepoItem(conn, scopeInput, number) {
  const scope = requireScopeParts(scopeInput, 'getRepoItem');
  const row = conn
    .prepare('SELECT * FROM repo_items WHERE scope_key = ? AND number = ?')
    .get(scope.scopeKey, Number(number));
  return hydrateItem(row);
}

export function listRepoItems(conn, opts = {}) {
  const scopeKey = optionalScopeKey(opts, 'listRepoItems');
  const { state = '', stage = '', priority = '', kind = '', query = '', assignee = '', limit = 200 } = opts || {};
  const where = [];
  const params = [];
  if (scopeKey) {
    where.push('scope_key = ?');
    params.push(scopeKey);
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
  const cleanAssignee = String(assignee || '').trim().replace(/^@+/, '').toLowerCase();
  if (cleanAssignee) {
    where.push(
      "json_valid(assignees_json) AND EXISTS (SELECT 1 FROM json_each(assignees_json) WHERE LOWER(LTRIM(value, '@')) = ?)"
    );
    params.push(cleanAssignee);
  }
  const unlimited = limit === null || limit === Infinity;
  const sql = `SELECT * FROM repo_items ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY priority_rank ASC, updated_at_ms DESC${unlimited ? '' : ' LIMIT ?'}`;
  if (!unlimited) {
    params.push(Math.max(1, Math.min(500, Number(limit) || 200)));
  }
  return conn.prepare(sql).all(...params).map((r) => hydrateItem(r));
}

// ---------- Repo Events ----------
export function upsertRepoEvents(conn, scopeInput, number, events = []) {
  if (!Array.isArray(events) || events.length === 0) return 0;
  const scope = requireScopeParts(scopeInput, 'upsertRepoEvents');
  const stmt = conn.prepare(
    `INSERT INTO repo_events (
       scope_key, git_host, account_id, repo, number, event_uid, event_type,
       author_login, is_bot, review_state, body, metadata_json, created_at_iso, created_at_ms
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(scope_key, number, event_uid) DO UPDATE SET
       body = excluded.body,
       review_state = excluded.review_state,
       metadata_json = excluded.metadata_json`
  );
  let inserted = 0;
  conn.exec('BEGIN IMMEDIATE');
  try {
    for (const ev of events) {
      stmt.run(
        scope.scopeKey,
        scope.gitHost,
        scope.accountId,
        scope.repo,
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
    conn.exec('COMMIT');
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
  return inserted;
}

export function listRepoEvents(conn, scopeInput, number, { limit = 200 } = {}) {
  const scope = requireScopeParts(scopeInput, 'listRepoEvents');
  const unlimited = limit === null || limit === Infinity;
  const sql = `SELECT * FROM repo_events WHERE scope_key = ? AND number = ?
       ORDER BY created_at_ms ASC, event_uid ASC${unlimited ? '' : ' LIMIT ?'}`;
  const rows = unlimited
    ? conn.prepare(sql).all(scope.scopeKey, Number(number))
    : conn.prepare(sql).all(scope.scopeKey, Number(number), Math.max(1, Number(limit) || 200));
  return rows.map((r) => ({
    ...r,
    is_bot: Boolean(r.is_bot),
    metadata: parseJsonSafe(r.metadata_json, {}),
  }));
}

// ---------- GitHub Project Mirrors ----------
export function getGithubProjectMirror(conn, scopeInput, number) {
  const num = Number(number);
  if (!scopeInput || !Number.isFinite(num) || num <= 0) return null;
  const scope = requireScopeParts(scopeInput, 'getGithubProjectMirror');
  return (
    conn
      .prepare('SELECT * FROM github_project_mirrors WHERE scope_key = ? AND number = ?')
      .get(scope.scopeKey, num) || null
  );
}

export function listGithubProjectMirrors(conn, scopeInput, { projectId = '', limit = 500 } = {}) {
  if (!scopeInput) return [];
  const scope = requireScopeParts(scopeInput, 'listGithubProjectMirrors');
  const where = ['scope_key = ?'];
  const params = [scope.scopeKey];
  if (projectId) {
    where.push('project_id = ?');
    params.push(String(projectId).trim());
  }
  params.push(Math.max(1, Math.min(1000, Number(limit) || 500)));
  return conn
    .prepare(
      `SELECT * FROM github_project_mirrors
       WHERE ${where.join(' AND ')}
       ORDER BY number ASC LIMIT ?`
    )
    .all(...params);
}

export function upsertGithubProjectMirror(conn, entry = {}, nowMs = Date.now()) {
  const num = Number(entry.number);
  if (!(entry.scopeKey ?? entry.scope_key) || !Number.isFinite(num) || num <= 0) return null;
  const scope = requireScopeParts(entry, 'upsertGithubProjectMirror');
  const ts = Number(nowMs) || Date.now();
  conn
    .prepare(
      `INSERT INTO github_project_mirrors (
         scope_key, git_host, account_id, repo, number, project_id, project_item_id, mirror_hash,
         stage, priority, state, status_value, priority_value,
         last_synced_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope_key, number) DO UPDATE SET
         git_host = excluded.git_host,
         account_id = excluded.account_id,
         repo = excluded.repo,
         project_id = excluded.project_id,
         project_item_id = CASE
           WHEN excluded.project_item_id <> '' THEN excluded.project_item_id
           WHEN github_project_mirrors.project_id = excluded.project_id THEN github_project_mirrors.project_item_id
           ELSE ''
         END,
         mirror_hash = excluded.mirror_hash,
         stage = excluded.stage,
         priority = excluded.priority,
         state = excluded.state,
         status_value = excluded.status_value,
         priority_value = excluded.priority_value,
         last_synced_at = excluded.last_synced_at,
         updated_at = excluded.updated_at`
    )
    .run(
      scope.scopeKey,
      scope.gitHost,
      scope.accountId,
      scope.repo,
      num,
      String(entry.project_id || entry.projectId || '').trim(),
      String(entry.project_item_id || entry.projectItemId || '').trim(),
      String(entry.mirror_hash || entry.mirrorHash || '').trim(),
      String(entry.stage || '').trim(),
      String(entry.priority || '').trim(),
      String(entry.state || 'open').trim().toLowerCase(),
      String(entry.status_value || entry.statusValue || '').trim(),
      String(entry.priority_value || entry.priorityValue || '').trim(),
      Number(entry.last_synced_at ?? entry.lastSyncedAt ?? ts),
      ts
    );
  return getGithubProjectMirror(conn, scope.scopeKey, num);
}

// ---------- Issue Dependencies (blocked_by) ----------
export function replaceIssueDependencies(
  conn,
  scopeInput,
  issueNumber,
  blockers = [],
  nowMs = Date.now()
) {
  const num = Number(issueNumber);
  if (!scopeInput || !Number.isInteger(num) || num <= 0) {
    return 0;
  }
  const scope = requireScopeParts(scopeInput, 'replaceIssueDependencies');

  const normalized = [];
  const seen = new Set();
  for (const b of Array.isArray(blockers) ? blockers : []) {
    if (!b || typeof b !== 'object') continue;
    const bNum = Number(b.blocked_by_number ?? b.number);
    if (!Number.isInteger(bNum) || bNum <= 0) continue;

    const explicitBlockerScope = String(b.blocked_by_scope_key ?? b.blockedByScopeKey ?? b.scopeKey ?? b.scope_key ?? '').trim();
    let blockedByScopeKey = '';
    let blockedByRepo = '';
    if (explicitBlockerScope) {
      const parsedB = assertValidScopeKey(explicitBlockerScope);
      blockedByScopeKey = parsedB.scopeKey;
      blockedByRepo = normalizeRepoSlug(b.blocked_by_repo || b.repo || parsedB.repo) || parsedB.repo;
    } else {
      const rawBRepo = String(b.blocked_by_repo || b.repo || scope.repo).trim() || scope.repo;
      blockedByRepo = normalizeRepoSlug(rawBRepo);
      if (!blockedByRepo) continue;
      blockedByScopeKey =
        blockedByRepo.toLowerCase() === scope.repo.toLowerCase()
          ? scope.scopeKey
          : `${scope.gitHost}|${DEFAULT_SCOPE_ACCOUNT_ID}|${blockedByRepo.toLowerCase()}`;
    }

    const dedupKey = `${blockedByScopeKey}#${bNum}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    normalized.push({
      blocked_by_scope_key: blockedByScopeKey,
      blocked_by_repo: blockedByRepo,
      blocked_by_number: bNum,
      blocked_by_state:
        String(b.blocked_by_state ?? b.state ?? 'open').trim().toLowerCase() === 'closed'
          ? 'closed'
          : 'open',
      blocked_by_stage: String(b.blocked_by_stage ?? b.stage ?? '').trim(),
      blocked_by_title: String(b.blocked_by_title ?? b.title ?? ''),
      blocked_by_html_url: String(b.blocked_by_html_url ?? b.html_url ?? '').trim(),
    });
  }

  const ts = Number(nowMs) || Date.now();
  const insertStmt = conn.prepare(
    `INSERT INTO issue_dependencies (
       scope_key, git_host, account_id, repo, issue_number,
       blocked_by_scope_key, blocked_by_repo, blocked_by_number,
       blocked_by_state, blocked_by_stage, blocked_by_title,
       blocked_by_html_url, synced_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(scope_key, issue_number, blocked_by_scope_key, blocked_by_number) DO UPDATE SET
       git_host = excluded.git_host,
       account_id = excluded.account_id,
       repo = excluded.repo,
       blocked_by_repo = excluded.blocked_by_repo,
       blocked_by_state = excluded.blocked_by_state,
       blocked_by_stage = excluded.blocked_by_stage,
       blocked_by_title = excluded.blocked_by_title,
       blocked_by_html_url = excluded.blocked_by_html_url,
       synced_at = excluded.synced_at`
  );

  conn.exec('BEGIN IMMEDIATE');
  try {
    conn
      .prepare('DELETE FROM issue_dependencies WHERE scope_key = ? AND issue_number = ?')
      .run(scope.scopeKey, num);

    for (const row of normalized) {
      insertStmt.run(
        scope.scopeKey,
        scope.gitHost,
        scope.accountId,
        scope.repo,
        num,
        row.blocked_by_scope_key,
        row.blocked_by_repo,
        row.blocked_by_number,
        row.blocked_by_state,
        row.blocked_by_stage,
        row.blocked_by_title,
        row.blocked_by_html_url,
        ts
      );
    }
    conn.exec('COMMIT');
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
  return normalized.length;
}

export function listIssueDependencies(conn, opts = {}) {
  const scopeKey = optionalScopeKey(opts, 'listIssueDependencies');
  const blockedByScopeKey = opts?.blockedByScopeKey ? assertValidScopeKey(opts.blockedByScopeKey).scopeKey : '';
  const num = opts?.issueNumber !== null && opts?.issueNumber !== undefined ? Number(opts.issueNumber) : null;
  const where = [];
  const params = [];
  if (scopeKey) {
    where.push('scope_key = ?');
    params.push(scopeKey);
  }
  if (blockedByScopeKey) {
    where.push('blocked_by_scope_key = ?');
    params.push(blockedByScopeKey);
  }
  if (num !== null && Number.isInteger(num) && num > 0) {
    where.push('issue_number = ?');
    params.push(num);
  }
  const sql = `SELECT * FROM issue_dependencies${where.length ? ` WHERE ${where.join(' AND ')}` : ''}
    ORDER BY issue_number ASC, blocked_by_number ASC`;
  return conn.prepare(sql).all(...params);
}
