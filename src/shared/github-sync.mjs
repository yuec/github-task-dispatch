import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { extractItemSignals } from './factory-protocol.mjs';
import { resolveGhBin } from './paths.mjs';

const execFileAsync = promisify(execFile);

export function isTransientGhError(message = '') {
  return /(timeout|timed out|ECONNRESET|ENOTFOUND|EAI_AGAIN|502|503|504|rate limit|429|TLS)/i.test(
    String(message || '')
  );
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

async function runGh(args, { execFn = execFileAsync, timeout = 25_000 } = {}) {
  const ghBin = resolveGhBin();
  return execFn(ghBin, args, { encoding: 'utf8', timeout, maxBuffer: 25 * 1024 * 1024 });
}

export async function checkGhAuth({ execFn = execFileAsync } = {}) {
  try {
    const { stdout } = await runGh(['api', 'user'], { execFn, timeout: 10_000 });
    const user = JSON.parse(stdout);
    return {
      ok: true,
      login: String(user?.login || '').trim(),
      name: String(user?.name || '').trim(),
      error: '',
    };
  } catch (err) {
    return {
      ok: false,
      login: '',
      name: '',
      error: String(err?.stderr || err?.message || err || 'gh auth check failed').trim(),
    };
  }
}

async function ghApiWithEtag(endpoint, etag = '', { execFn = execFileAsync } = {}) {
  const args = ['api', '-i', endpoint];
  if (etag) {
    args.push('-H', `If-None-Match: ${etag}`);
  }
  try {
    const { stdout } = await runGh(args, { execFn });
    return parseGhApiHttpOutput(stdout);
  } catch (err) {
    const combined = `${err?.stdout || ''}\n${err?.stderr || ''}\n${err?.message || ''}`;
    if (/HTTP\/\S+\s+304/i.test(combined) || /304 Not Modified/i.test(combined)) {
      return { status: 304, etag, data: null, rawBody: '' };
    }
    throw err;
  }
}

function mapCommentsToEvents(comments = []) {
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

function mapReviewsToEvents(reviews = []) {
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

export async function syncItemDetails(
  db,
  repo,
  rawItem,
  { nowMs = Date.now(), execFn = execFileAsync } = {}
) {
  const number = Number(rawItem.number);
  const kind = rawItem.pull_request || rawItem.kind === 'pr' ? 'pr' : 'issue';
  const commentsRes = await ghApiWithEtag(
    `/repos/${repo}/issues/${number}/comments?per_page=100&page=1`,
    '',
    { execFn }
  );
  let allComments = Array.isArray(commentsRes.data) ? [...commentsRes.data] : [];
  let reachedCommentsEnd = allComments.length < 100;
  for (let page = 2; page <= 10 && !reachedCommentsEnd; page++) {
    const nextRes = await ghApiWithEtag(
      `/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`,
      '',
      { execFn }
    );
    const batch = Array.isArray(nextRes.data) ? nextRes.data : [];
    allComments = allComments.concat(batch);
    if (batch.length < 100) {
      reachedCommentsEnd = true;
    }
  }
  const events = mapCommentsToEvents(allComments);

  if (kind === 'pr') {
    try {
      const reviewsRes = await ghApiWithEtag(
        `/repos/${repo}/pulls/${number}/reviews?per_page=50`,
        '',
        { execFn }
      );
      events.push(...mapReviewsToEvents(reviewsRes.data || []));
    } catch {
      // PR reviews fetch failure must not block item sync
    }
  }

  db.upsertRepoEvents(repo, number, events);
  const allEvents = db.listRepoEvents(repo, number);
  const signals = extractItemSignals(rawItem, allEvents, nowMs);

  const saved = db.upsertRepoItem(
    {
      repo,
      number,
      kind,
      title: rawItem.title || '',
      body: rawItem.body || '',
      state: rawItem.state || 'open',
      is_draft: Boolean(rawItem.draft || rawItem.is_draft),
      is_merged: Boolean(rawItem.pull_request?.merged_at || rawItem.merged_at || rawItem.is_merged),
      author_login: rawItem.user?.login || rawItem.author_login || '',
      html_url: rawItem.html_url || `https://github.com/${repo}/issues/${number}`,
      labels: signals.labels,
      assignees: (rawItem.assignees || []).map((a) => (typeof a === 'string' ? a : a.login)).filter(Boolean),
      reviewers: (rawItem.requested_reviewers || []).map((r) => (typeof r === 'string' ? r : r.login)).filter(Boolean),
      stage: signals.stage,
      priority: signals.priority,
      priority_rank: signals.priorityRank,
      track: signals.track,
      is_best_of_2: signals.isBestOf2,
      has_winner: signals.hasWinner,
      has_human_override: signals.hasHumanOverride,
      active_leases: signals.activeLeases,
      events_etag: commentsRes.etag || '',
      events_synced_at: nowMs,
      updated_at_iso: rawItem.updated_at || '',
      updated_at_ms: Date.parse(rawItem.updated_at || '') || nowMs,
    },
    nowMs
  );

  return { item: saved, events: allEvents, signals };
}

export async function syncRepo(
  db,
  repoConfig,
  { authLogin = '', nowMs = Date.now(), execFn = execFileAsync, forceFull = false, skipDetails = false } = {}
) {
  const repo = repoConfig.repo;
  const syncState = db.getRepoSyncState(repo);
  const etagToSend = forceFull ? '' : syncState.etag || '';

  try {
    const res = await ghApiWithEtag(
      `/repos/${repo}/issues?state=open&per_page=100&sort=updated&direction=desc`,
      etagToSend,
      { execFn }
    );

    if (res.status === 304) {
      // Refresh active lease expiration snapshots cleanly without calling GitHub
      const openItems = db.listRepoItems({ repo, state: 'open', limit: 200 });
      for (const item of openItems) {
        const events = db.listRepoEvents(repo, item.number);
        const signals = extractItemSignals(item, events, nowMs);
        if (JSON.stringify(signals.activeLeases) !== JSON.stringify(item.active_leases)) {
          db.upsertRepoItem(
            {
              ...item,
              active_leases: signals.activeLeases,
              has_human_override: signals.hasHumanOverride,
            },
            nowMs
          );
        }
      }
      db.upsertRepoSyncState(
        repo,
        {
          last_poll_at: nowMs,
          last_error: '',
          last_error_transient: false,
          last_auth_login: authLogin || syncState.last_auth_login,
        },
        nowMs
      );
      return { repo, notModified: true, syncedCount: 0, detailFetched: 0 };
    }

    let remoteItems = Array.isArray(res.data) ? [...res.data] : [];
    let reachedEnd = remoteItems.length < 100;
    for (let page = 2; page <= 5 && !reachedEnd; page++) {
      const nextPage = await ghApiWithEtag(
        `/repos/${repo}/issues?state=open&per_page=100&sort=updated&direction=desc&page=${page}`,
        '',
        { execFn }
      );
      const batch = Array.isArray(nextPage.data) ? nextPage.data : [];
      remoteItems = remoteItems.concat(batch);
      if (batch.length < 100) {
        reachedEnd = true;
      }
    }

    const seenOpenNumbers = new Set();
    let detailFetched = 0;
    const detailQueue = [];

    for (const raw of remoteItems) {
      const number = Number(raw.number);
      seenOpenNumbers.add(number);
      const prev = db.getRepoItem(repo, number);
      const remoteUpdatedMs = Date.parse(raw.updated_at || '') || 0;
      const needDetails =
        !skipDetails &&
        (forceFull || !prev || !prev.events_synced_at || remoteUpdatedMs > Number(prev.updated_at_ms || 0));

      if (needDetails) {
        detailQueue.push(raw);
      } else {
        const events = db.listRepoEvents(repo, number);
        const signals = extractItemSignals(raw, events, nowMs);
        db.upsertRepoItem(
          {
            ...(prev || {}),
            repo,
            number,
            kind: raw.pull_request || raw.kind === 'pr' ? 'pr' : 'issue',
            title: raw.title || prev?.title || '',
            body: raw.body ?? prev?.body ?? '',
            state: raw.state || 'open',
            is_draft: Boolean(raw.draft || prev?.is_draft),
            is_merged: Boolean(raw.pull_request?.merged_at || raw.merged_at || prev?.is_merged),
            author_login: raw.user?.login || prev?.author_login || '',
            html_url: raw.html_url || prev?.html_url || `https://github.com/${repo}/issues/${number}`,
            labels: signals.labels,
            assignees: (raw.assignees || []).map((a) => (typeof a === 'string' ? a : a.login)).filter(Boolean),
            reviewers: (raw.requested_reviewers || []).map((r) => (typeof r === 'string' ? r : r.login)).filter(Boolean),
            stage: signals.stage,
            priority: signals.priority,
            priority_rank: signals.priorityRank,
            track: signals.track,
            is_best_of_2: signals.isBestOf2,
            has_winner: signals.hasWinner,
            has_human_override: signals.hasHumanOverride,
            active_leases: signals.activeLeases,
            events_etag: prev?.events_etag || '',
            events_synced_at: prev?.events_synced_at || 0,
            updated_at_iso: raw.updated_at || prev?.updated_at_iso || '',
            updated_at_ms: remoteUpdatedMs || prev?.updated_at_ms || nowMs,
          },
          nowMs
        );
      }
    }

    if (detailQueue.length > 0) {
      let nextIdx = 0;
      const workers = Array.from({ length: Math.min(8, detailQueue.length) }, async () => {
        while (nextIdx < detailQueue.length) {
          const raw = detailQueue[nextIdx++];
          await syncItemDetails(db, repo, raw, { nowMs, execFn });
          detailFetched++;
        }
      });
      await Promise.all(workers);
    }

    // Reconcile items that were open locally only when complete open set was retrieved
    if (reachedEnd) {
      const localOpen = db.listRepoItems({ repo, state: 'open', limit: 600 });
      for (const item of localOpen) {
        if (!seenOpenNumbers.has(Number(item.number))) {
          if (!skipDetails) {
            try {
              await syncSingleTask(db, repo, item.number, { nowMs, execFn });
              detailFetched++;
              continue;
            } catch {
              // Preserve compatibility with mock execFn tests that only stub list/comment endpoints
            }
          }
          db.upsertRepoItem({ ...item, state: 'closed' }, nowMs);
        }
      }
    }

    db.upsertRepoSyncState(
      repo,
      {
        // Keep etag empty on fast skipDetails pass so next full sync populates comment timelines
        etag: skipDetails ? '' : res.etag || '',
        last_poll_at: nowMs,
        last_error: '',
        last_error_transient: false,
        last_auth_login: authLogin || syncState.last_auth_login,
      },
      nowMs
    );

    return {
      repo,
      notModified: false,
      syncedCount: remoteItems.length,
      detailFetched,
    };
  } catch (err) {
    const errMsg = String(err?.stderr || err?.message || err || 'GitHub sync failed').trim();
    db.upsertRepoSyncState(
      repo,
      {
        last_poll_at: nowMs,
        last_error: errMsg,
        last_error_transient: isTransientGhError(errMsg),
        last_auth_login: authLogin || syncState.last_auth_login,
      },
      nowMs
    );
    return { repo, error: errMsg, transient: isTransientGhError(errMsg) };
  }
}

export async function syncSingleTask(
  db,
  repo,
  number,
  { nowMs = Date.now(), execFn = execFileAsync } = {}
) {
  const { stdout } = await runGh([`api`, `/repos/${repo}/issues/${Number(number)}`], { execFn });
  const raw = JSON.parse(stdout);
  return syncItemDetails(db, repo, raw, { nowMs, execFn });
}

export async function postGitHubComment(repo, number, body, { execFn = execFileAsync } = {}) {
  const cleanBody = String(body || '').trim();
  if (!cleanBody) {
    throw new Error('Comment body cannot be empty');
  }
  const { stdout } = await runGh(
    ['api', '-X', 'POST', `/repos/${repo}/issues/${Number(number)}/comments`, '-f', `body=${cleanBody}`],
    { execFn }
  );
  return JSON.parse(stdout);
}

export async function fetchRemoteFactoryConfig(
  repo,
  factoryConfigPath = 'factory/config.json',
  { execFn = execFileAsync } = {}
) {
  try {
    const { stdout } = await runGh(
      ['api', `/repos/${repo}/contents/${factoryConfigPath}`, '-H', 'Accept: application/vnd.github.raw'],
      { execFn }
    );
    return JSON.parse(stdout);
  } catch (err) {
    const msg = String(err?.stderr || err?.message || err || '');
    if (/\b404\b|Not Found/i.test(msg)) {
      const notFoundErr = new Error(
        `仓库 ${repo} 未找到 ${factoryConfigPath}（HTTP 404）。该仓库未初始化 Factory v3 编排配置，如需监控请作为普通仓库接入。`
      );
      notFoundErr.code = 'FACTORY_CONFIG_NOT_FOUND';
      throw notFoundErr;
    }
    throw err;
  }
}

export async function listAccessibleRepos({ limit = 40, execFn = execFileAsync } = {}) {
  const perPage = Math.max(1, Math.min(100, Number(limit) || 40));
  const { stdout } = await runGh(
    ['api', `/user/repos?affiliation=owner,collaborator,organization_member&sort=pushed&per_page=${perPage}`],
    { execFn }
  );
  const raw = JSON.parse(stdout);
  if (!Array.isArray(raw)) return [];
  return raw.map((r) => ({
    nameWithOwner: String(r.full_name || '').trim(),
    description: String(r.description || '').trim(),
    isPrivate: Boolean(r.private),
    updatedAt: String(r.pushed_at || r.updated_at || ''),
  }));
}
