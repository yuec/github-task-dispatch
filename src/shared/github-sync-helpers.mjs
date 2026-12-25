import { normalizeRepoSlug } from './config.mjs';
import { extractItemSignals } from './factory-protocol.mjs';

export const GH_READ_INTERRUPTED =
  /\b(?:EOF|ECONNRESET|ETIMEDOUT|EAI_AGAIN|timeout|timed out|connection reset by peer|HTTP (?:502|503|504))\b/i;

export function isTransientGhError(message = '') {
  return GH_READ_INTERRUPTED.test(message) || /ENOTFOUND|502|503|504|rate limit|429|TLS/i.test(message);
}

/**
 * Parse `gh api -i` output (headers + body) cleanly, handling 304 Not Modified and ETag extraction.
 */
export function parseGhApiHttpOutput(rawOutput = '') {
  const raw = String(rawOutput || '');
  // Normalize CRLF for splitting header blocks (follow last block in case of redirects)
  const normalized = raw.replace(/\r\n/g, '\n');
  let headerBlock = normalized;
  let bodyText = '';

  const splitIdx = normalized.indexOf('\n\n');
  if (splitIdx >= 0) {
    headerBlock = normalized.slice(0, splitIdx);
    bodyText = normalized.slice(splitIdx + 2);
    // Check if there's another HTTP header block (e.g. redirect)
    while (/^HTTP\/\d/i.test(bodyText.trimStart())) {
      const nextIdx = bodyText.indexOf('\n\n');
      if (nextIdx < 0) break;
      headerBlock = bodyText.slice(0, nextIdx);
      bodyText = bodyText.slice(nextIdx + 2);
    }
  }

  const lines = headerBlock.split('\n');
  const statusMatch = String(lines[0] || '').match(/HTTP\/\S+\s+(\d{3})/);
  const status = statusMatch ? Number(statusMatch[1]) : 200;
  let etag = '';
  for (const line of lines.slice(1)) {
    const m = line.match(/^etag:\s*(.+)$/i);
    if (m) {
      etag = m[1].trim();
      break;
    }
  }

  let data = null;
  if (status !== 304 && bodyText.trim()) {
    try {
      data = JSON.parse(bodyText);
    } catch {
      data = bodyText;
    }
  }

  return { status, etag, data, rawBody: bodyText };
}

export function parseJsonOrHttpOutput(stdout = '') {
  const text = String(stdout || '');
  if (/^HTTP\/\d/i.test(text.trimStart())) {
    return parseGhApiHttpOutput(text).data;
  }
  return text.trim() ? JSON.parse(text) : null;
}

export const GH_AUTH_CACHE_KV_KEY = 'gh_auth_cache_by_account';

export function getGhAuthCacheKey(accountId = '') {
  return String(accountId || '').trim() || 'default';
}

export function getGhAuthCacheEntry(db, accountId = '') {
  if (!db || typeof db.getKv !== 'function') return null;
  const store = db.getKv(GH_AUTH_CACHE_KV_KEY, null);
  if (!store || typeof store !== 'object' || Array.isArray(store)) return null;
  const key = getGhAuthCacheKey(accountId);
  const entry = store[key];
  return entry && typeof entry === 'object' ? entry : null;
}

export function setGhAuthCacheEntry(db, accountId = '', record = null, nowMs = Date.now()) {
  if (!db || typeof db.getKv !== 'function' || typeof db.setKv !== 'function') return null;
  const rawStore = db.getKv(GH_AUTH_CACHE_KV_KEY, {});
  const store =
    rawStore && typeof rawStore === 'object' && !Array.isArray(rawStore) ? { ...rawStore } : {};
  const key = getGhAuthCacheKey(accountId);
  if (record === null) {
    delete store[key];
  } else {
    store[key] = record;
  }
  db.setKv(GH_AUTH_CACHE_KV_KEY, store, nowMs);
  return record;
}

export function mapCommentsToEvents(comments = []) {
  return (Array.isArray(comments) ? comments : []).map((c) => ({
    event_uid: `comment:${c.id}`,
    event_type: 'comment',
    author_login: c.user?.login || '',
    is_bot: String(c.user?.type || '').toLowerCase() === 'bot',
    review_state: '',
    body: String(c.body || ''),
    metadata: { html_url: c.html_url || '' },
    created_at_iso: c.created_at || '',
    created_at_ms: Date.parse(c.created_at || '') || 0,
  }));
}

export function mapReviewsToEvents(reviews = []) {
  return (Array.isArray(reviews) ? reviews : [])
    .filter((r) => String(r.body || '').trim() || r.state)
    .map((r) => ({
      event_uid: `review:${r.id}`,
      event_type: 'review',
      author_login: r.user?.login || '',
      is_bot: String(r.user?.type || '').toLowerCase() === 'bot',
      review_state: String(r.state || ''),
      body: String(r.body || ''),
      metadata: { html_url: r.html_url || '' },
      created_at_iso: r.submitted_at || '',
      created_at_ms: Date.parse(r.submitted_at || '') || 0,
    }));
}

export function extractBlockerRepo(raw, fallbackRepo) {
  const fullName = normalizeRepoSlug(raw?.repository?.full_name || '');
  if (fullName) return fullName;

  const repoUrl = String(raw?.repository_url || '').trim();
  if (repoUrl) {
    const stripped = repoUrl.replace(/^https?:\/\/[^/]+\/repos\//i, '');
    const fromRepoUrl = normalizeRepoSlug(stripped);
    if (fromRepoUrl) return fromRepoUrl;
  }

  const htmlUrl = String(raw?.html_url || '').trim();
  const m = htmlUrl.match(/^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/(?:issues|pull)\//i);
  if (m) {
    const fromHtml = normalizeRepoSlug(m[1]);
    if (fromHtml) return fromHtml;
  }

  return fallbackRepo;
}

export function mapBlockedByDependencies(items = [], fallbackRepo = '') {
  const out = [];
  for (const raw of Array.isArray(items) ? items : []) {
    if (!raw || typeof raw !== 'object') continue;
    const num = Number(raw.number);
    if (!Number.isInteger(num) || num <= 0) continue;
    const blockerRepo = extractBlockerRepo(raw, fallbackRepo);
    const signals = extractItemSignals(raw, []);
    out.push({
      blocked_by_repo: blockerRepo,
      blocked_by_number: num,
      blocked_by_state:
        String(raw.state || 'open').trim().toLowerCase() === 'closed' ? 'closed' : 'open',
      blocked_by_stage: signals.stage || '',
      blocked_by_title: String(raw.title || ''),
      blocked_by_html_url:
        String(raw.html_url || '').trim() || `https://github.com/${blockerRepo}/issues/${num}`,
    });
  }
  return out;
}

export function classifyDependencyApiFailure(err, status = 0) {
  const detail = String(err?.stderr || err?.message || err || '').trim();
  const httpMatch = detail.match(/HTTP(?:\s+|\/[\d.]+\s+)(\d{3})/i);
  const resolvedStatus = Number(status || (httpMatch ? httpMatch[1] : 0)) || 0;
  const isRateLimit = /rate limit|secondary rate limit|abuse detection|HTTP\s+429/i.test(detail);
  const featureUnsupported =
    !isRateLimit &&
    (resolvedStatus === 403 ||
      resolvedStatus === 404 ||
      resolvedStatus === 410 ||
      /not found|forbidden|resource not accessible|does not have issues|unavailable|not supported/i.test(
        detail
      ));
  const transient = !featureUnsupported && (isRateLimit || isTransientGhError(detail));
  const warning = featureUnsupported
    ? `GitHub Issue Dependencies (blocked_by) 不可用或权限不足 (HTTP ${resolvedStatus || '404/403'})，已优雅降级跳过依赖同步`
    : `GitHub Issue Dependencies (blocked_by) 同步失败，已降级保留既有状态: ${detail || 'unknown error'}`;
  return {
    status: resolvedStatus,
    featureUnsupported,
    transient,
    warning,
  };
}

export function updateRepoDependencyWarning(db, scopeKey, warning, nowMs = Date.now()) {
  if (!db || typeof db.getKv !== 'function' || typeof db.setKv !== 'function' || !scopeKey) return;
  const key = String(scopeKey?.scopeKey || scopeKey?.scope_key || scopeKey || '').trim();
  if (!key) return;
  const store = db.getKv('repo_dependency_warnings', {});
  const next = store && typeof store === 'object' ? { ...store } : {};
  if (warning) {
    next[key] = { warning, updatedAt: nowMs };
  } else if (Object.prototype.hasOwnProperty.call(next, key)) {
    delete next[key];
  } else {
    return;
  }
  db.setKv('repo_dependency_warnings', next, nowMs);
}
