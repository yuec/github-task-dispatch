import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { loadConfig, normalizeRepoSlug } from './config.mjs';
import { DEFAULT_SCOPE_ACCOUNT_ID, parseScopeKey, resolveScopeComponents } from './scope-key.mjs';
import { computeFactoryConfigHash, extractItemSignals, STAGE_LABELS } from './factory-protocol.mjs';
import { buildLeaseTakeoverContext } from './lease-takeover.mjs';
import { matchesLabelCompoundRule } from './rule-engine.mjs';
import { classifyLeaseForSubscription } from './stale-lease-guard.mjs';
import {
  buildIsolatedGhEnv,
  createSanitizedGithubError,
  extractGithubEnvCredentials,
  normalizeScopedGithubAuthError,
  redactGithubSecrets,
  resolveGithubAccountEnv,
  resolveScopedGithubAccountStrict,
  sanitizeGithubErrorMessage,
} from './github-accounts.mjs';
import { getConfigPath, resolveGhBin } from './paths.mjs';
import {
  GH_AUTH_CACHE_KV_KEY,
  GH_READ_INTERRUPTED,
  classifyDependencyApiFailure,
  extractBlockerRepo,
  getGhAuthCacheEntry,
  getGhAuthCacheKey,
  isTransientGhError,
  mapBlockedByDependencies,
  mapCommentsToEvents,
  mapReviewsToEvents,
  parseGhApiHttpOutput,
  parseJsonOrHttpOutput,
  setGhAuthCacheEntry,
  updateRepoDependencyWarning,
} from './github-sync-helpers.mjs';

export {
  GH_AUTH_CACHE_KV_KEY,
  getGhAuthCacheEntry,
  getGhAuthCacheKey,
  isTransientGhError,
  parseGhApiHttpOutput,
  setGhAuthCacheEntry,
};

const execFileAsync = promisify(execFile);

function pickGhAuthOpts(opts = {}) {
  return {
    ...(opts.accountId ? { accountId: opts.accountId } : {}),
    ...(opts.resolvedEnv ? { resolvedEnv: opts.resolvedEnv } : {}),
    ...(opts.cfg ? { cfg: opts.cfg } : {}),
    ...(Array.isArray(opts.repoSubs) ? { repoSubs: opts.repoSubs } : {}),
    ...(opts.configPath ? { configPath: opts.configPath } : {}),
    ...(opts.secretsPath ? { secretsPath: opts.secretsPath } : {}),
  };
}

function buildSyncTakeoverOpts(item, scope, opts, nowMs) {
  const repoSubs = Array.isArray(opts?.repoSubs) ? opts.repoSubs : opts?.cfg?.subscriptions;
  if (!Array.isArray(repoSubs) || repoSubs.length === 0) return null;
  const scopedItem = { ...item, repo: item?.repo || scope.repo, scopeKey: item?.scope_key || item?.scopeKey || scope.scopeKey, kind: item?.pull_request || item?.kind === 'pr' ? 'pr' : 'issue' };
  const takeoverCtx = buildLeaseTakeoverContext({ item: scopedItem, repoSubs, matchRuleFn: matchesLabelCompoundRule, classifyLeaseFn: classifyLeaseForSubscription, stageLabels: STAGE_LABELS, nowMs });
  return takeoverCtx ? { takeoverCtx } : null;
}

function resolveAuthOptsFromScope(ghOpts = {}, { repo = null, subscription = null, member = null } = {}) {
  const base = pickGhAuthOpts(ghOpts);
  if (base.resolvedEnv || base.accountId) {
    return base;
  }
  if (base.cfg) {
    const scoped = resolveScopedGithubAccountStrict(base.cfg, { repo, subscription, member });
    if (scoped?.id) {
      return { ...base, accountId: scoped.id };
    }
    return base;
  }
  if (repo && typeof repo === 'object' && String(repo.githubAccountId || '').trim()) {
    return { ...base, accountId: String(repo.githubAccountId).trim() };
  }
  return base;
}

export async function runGh(
  args,
  {
    execFn = execFileAsync,
    timeout = 25_000,
    accountId = '',
    resolvedEnv = null,
    cfg = null,
    configPath = '',
    secretsPath = '',
  } = {}
) {
  const ghBin = resolveGhBin();
  const runner = typeof execFn === 'function' ? execFn : execFileAsync;
  const cleanAccountId = String(accountId || '').trim();
  const hasExplicitResolvedEnv = resolvedEnv !== null && resolvedEnv !== undefined;

  let effectiveCredentials = null;
  if (hasExplicitResolvedEnv) {
    effectiveCredentials = extractGithubEnvCredentials(resolvedEnv, {
      accountId: cleanAccountId,
    });
  } else if (cleanAccountId) {
    const effectiveCfg = cfg || loadConfig(configPath || getConfigPath());
    const resolved = await resolveGithubAccountEnv(effectiveCfg, cleanAccountId, {
      secretsPath,
      execFn: runner,
      timeout,
    });
    effectiveCredentials = extractGithubEnvCredentials(resolved.env, {
      accountId: cleanAccountId,
    });
  }

  const execOptions = {
    encoding: 'utf8',
    timeout,
    maxBuffer: 25 * 1024 * 1024,
  };

  if (effectiveCredentials) {
    execOptions.env = buildIsolatedGhEnv({
      token: effectiveCredentials.token,
      host: effectiveCredentials.host,
    });
  }

  try {
    return await runner(ghBin, args, execOptions);
  } catch (err) {
    if (effectiveCredentials || cleanAccountId) {
      const knownSecrets = effectiveCredentials?.knownSecrets || [];
      const stderrOrMsg = String(err?.stderr || err?.message || '');
      const stdoutStatus401 = /^HTTP\/\S+\s+401\b/im.test(String(err?.stdout || ''));
      if (
        stdoutStatus401 ||
        /HTTP 401|bad credentials|gh auth login|not (?:logged in|authenticated)|token.*expired|invalid.*token/i.test(
          stderrOrMsg
        )
      ) {
        throw createSanitizedGithubError(
          `GitHub account "${cleanAccountId || 'scoped'}" authentication failed (401); token missing, expired, or invalid`,
          {
            code: 'github_account_auth_failed',
            accountId: cleanAccountId,
            status: 401,
            knownSecrets,
          }
        );
      }
      if (knownSecrets.length > 0) {
        const safeErr = createSanitizedGithubError(
          sanitizeGithubErrorMessage(err, { knownSecrets }),
          {
            code: err?.code || 'github_command_failed',
            accountId: cleanAccountId,
            status: err?.status || 0,
            knownSecrets,
          }
        );
        if (err?.killed) safeErr.killed = true;
        if (err?.stdout) safeErr.stdout = redactGithubSecrets(err.stdout, { knownSecrets });
        if (err?.stderr) safeErr.stderr = redactGithubSecrets(err.stderr, { knownSecrets });
        throw safeErr;
      }
    }
    throw err;
  }
}

// Only retry the two read-only account lookups. Keep the original total time budget.
async function readGhAccountApi(endpoint, execFn, timeout, ghOpts = {}) {
  const cleanAccountId = String(ghOpts?.accountId || '').trim();
  const hasScopedAuth = Boolean(cleanAccountId || ghOpts?.resolvedEnv);
  const deadline = Date.now() + timeout;
  for (let attempt = 0; ; attempt++) {
    try {
      const { stdout } = await runGh(['api', endpoint], {
        ...ghOpts,
        execFn,
        timeout: Math.max(1, deadline - Date.now()),
      });
      return JSON.parse(stdout);
    } catch (err) {
      if (err?.code === 'github_account_auth_failed' || err?.code === 'GITHUB_ACCOUNT_NOT_FOUND') {
        throw err;
      }
      // execFile errors can include the entire command, local paths and URLs.
      const detail = String(err?.stderr || err?.message || '');
      if (err?.code === 'ENOENT') throw new Error('找不到 GitHub CLI，请先安装 gh。');
      if (/rate limit|HTTP 429/i.test(detail)) throw new Error('GitHub 请求已达上限，请稍后重试。');
      if (/HTTP 401|bad credentials|gh auth login|not (?:logged in|authenticated)/i.test(detail)) {
        if (hasScopedAuth) {
          throw createSanitizedGithubError(
            `GitHub account "${cleanAccountId || 'scoped'}" authentication failed (401); check or update credentials`,
            {
              code: 'github_account_auth_failed',
              accountId: cleanAccountId,
              status: 401,
              knownSecrets: [
                ghOpts?.resolvedEnv?.GH_TOKEN,
                ghOpts?.resolvedEnv?.GH_ENTERPRISE_TOKEN,
              ].filter(Boolean),
            }
          );
        }
        throw new Error('请在终端运行 gh auth login 登录 GitHub。');
      }
      if (/HTTP 403|forbidden/i.test(detail)) throw new Error('GitHub 拒绝了请求，请检查账号权限。');
      if (err?.killed || GH_READ_INTERRUPTED.test(detail)) {
        if (attempt === 0 && deadline - Date.now() > 500) {
          await delay(300);
          continue;
        }
        throw new Error('GitHub 连接中断，请检查网络后重试。');
      }
      throw new Error('暂时无法读取 GitHub 数据，请稍后重试。');
    }
  }
}

export async function checkGhAuth({
  execFn = execFileAsync,
  accountId = '',
  resolvedEnv = null,
  cfg = null,
  configPath = '',
  secretsPath = '',
  db = null,
  nowMs = Date.now(),
  ttlMs = 5 * 60_000,
  force = false,
} = {}) {
  const cleanAccountId = String(accountId || '').trim();
  const cacheKey = getGhAuthCacheKey(cleanAccountId);

  if (db && !force) {
    const cached = getGhAuthCacheEntry(db, cacheKey);
    if (cached && cached.ok && Number(cached.checkedAt || 0) + ttlMs > nowMs) {
      return cached;
    }
  }

  try {
    const effectiveCfg =
      cleanAccountId && !resolvedEnv ? cfg || loadConfig(configPath || getConfigPath()) : cfg;
    const configuredAccount =
      cleanAccountId && effectiveCfg
        ? (effectiveCfg.githubAccounts || []).find((a) => a && a.id === cleanAccountId) || null
        : null;

    const user = await readGhAccountApi('user', execFn, 10_000, {
      accountId: cleanAccountId,
      resolvedEnv,
      cfg: effectiveCfg,
      configPath,
      secretsPath,
    });
    const login = String(user?.login || '').trim();
    const name = String(user?.name || '').trim();

    if (cleanAccountId && !login) {
      throw createSanitizedGithubError(
        `GitHub account "${cleanAccountId}" GET /user response did not include login`,
        { code: 'github_account_auth_failed', accountId: cleanAccountId }
      );
    }

    if (
      cleanAccountId &&
      configuredAccount?.login &&
      configuredAccount.login.toLowerCase() !== login.toLowerCase()
    ) {
      throw createSanitizedGithubError(
        `GitHub account "${cleanAccountId}" login mismatch: expected @${configuredAccount.login}, got @${login}`,
        { code: 'github_account_auth_failed', accountId: cleanAccountId }
      );
    }

    const result = {
      ok: true,
      login,
      name,
      error: '',
      ...(cleanAccountId ? { accountId: cleanAccountId } : {}),
    };
    if (db) {
      const record = { ...result, accountId: cleanAccountId, checkedAt: nowMs };
      setGhAuthCacheEntry(db, cacheKey, record, nowMs);
      return record;
    }
    return result;
  } catch (err) {
    const result = {
      ok: false,
      login: '',
      name: '',
      error: err.message,
      ...(err?.code ? { code: err.code } : {}),
      ...(cleanAccountId ? { accountId: cleanAccountId } : {}),
    };
    if (db) {
      const record = { ...result, accountId: cleanAccountId, checkedAt: nowMs };
      setGhAuthCacheEntry(db, cacheKey, record, nowMs);
      return record;
    }
    return result;
  }
}

async function ghApiWithEtag(endpoint, etag = '', { execFn = execFileAsync, ...ghOpts } = {}) {
  const args = ['api', '-i', endpoint];
  if (etag) {
    args.push('-H', `If-None-Match: ${etag}`);
  }
  try {
    const { stdout } = await runGh(args, { execFn, ...resolveAuthOptsFromScope(ghOpts) });
    return parseGhApiHttpOutput(stdout);
  } catch (err) {
    const combined = `${err?.stdout || ''}\n${err?.stderr || ''}\n${err?.message || ''}`;
    if (/HTTP\/\S+\s+304/i.test(combined) || /304 Not Modified/i.test(combined)) {
      return { status: 304, etag, data: null, rawBody: '' };
    }
    throw err;
  }
}

/**
 * Fetch GitHub native `blocked_by` issue dependencies with pagination and graceful 404/403 degradation.
 */
export async function fetchIssueBlockedBy(
  repo,
  number,
  { execFn = execFileAsync, maxPages = 10, ...ghOpts } = {}
) {
  const num = Number(number);
  if (!repo || !Number.isInteger(num) || num <= 0) {
    return { ok: true, degraded: false, items: [] };
  }

  let allRaw = [];
  let reachedEnd = false;
  for (let page = 1; page <= maxPages && !reachedEnd; page++) {
    let res;
    try {
      res = await ghApiWithEtag(
        `/repos/${repo}/issues/${num}/dependencies/blocked_by?per_page=100&page=${page}`,
        '',
        { execFn, ...resolveAuthOptsFromScope(ghOpts, { repo }) }
      );
    } catch (err) {
      if (err?.code === 'github_account_auth_failed' || err?.code === 'GITHUB_ACCOUNT_NOT_FOUND') {
        throw err;
      }
      const failure = classifyDependencyApiFailure(err);
      return { ok: false, degraded: true, ...failure, items: [] };
    }

    if (res.status >= 400 || !Array.isArray(res.data)) {
      const msg =
        typeof res.data === 'object' && res.data?.message
          ? `HTTP ${res.status}: ${res.data.message}`
          : `HTTP ${res.status || 500}`;
      const failure = classifyDependencyApiFailure(new Error(msg), res.status);
      return { ok: false, degraded: true, ...failure, items: [] };
    }

    allRaw = allRaw.concat(res.data);
    if (res.data.length < 100) {
      reachedEnd = true;
    }
  }

  const truncated = !reachedEnd && allRaw.length > 0;
  if (truncated) {
    console.warn(
      `[github-sync] ${repo}#${num}: blocked_by pagination reached maxPages=${maxPages}, results truncated at ${allRaw.length} edges`
    );
  }

  return {
    ok: true,
    degraded: false,
    ...(truncated ? { truncated: true } : {}),
    items: mapBlockedByDependencies(allRaw, repo),
  };
}

function resolveSyncRepoScope(repoOrConfig, ghOpts = {}) {
  if (repoOrConfig && typeof repoOrConfig === 'object') {
    const sc = resolveScopeComponents(repoOrConfig);
    if (sc) return sc;
  }
  if (typeof repoOrConfig === 'string' && parseScopeKey(repoOrConfig.trim())) {
    const p = parseScopeKey(repoOrConfig.trim());
    return { scopeKey: p.scopeKey, gitHost: p.gitHost, accountId: p.accountId, githubAccountId: p.isDefaultAccount ? '' : p.accountId, repo: p.repo };
  }
  const repoSlug = normalizeRepoSlug(typeof repoOrConfig === 'string' ? repoOrConfig : repoOrConfig?.repo || '');
  if (ghOpts.scopeKey) {
    const sc = resolveScopeComponents({ scopeKey: ghOpts.scopeKey, ...(repoSlug ? { repo: repoSlug } : {}) });
    if (sc) return sc;
  }
  if (ghOpts.cfg && repoSlug) {
    const matches = (ghOpts.cfg.repos || []).filter((r) => r.repo.toLowerCase() === repoSlug.toLowerCase());
    if (matches.length === 1) return resolveScopeComponents(matches[0]);
    if (ghOpts.accountId) {
      const m = matches.find((r) => r.githubAccountId === ghOpts.accountId || r.accountId === ghOpts.accountId.toLowerCase());
      if (m) return resolveScopeComponents(m);
    }
  }
  return resolveScopeComponents({
    repo: repoSlug || String(repoOrConfig || ''),
    ...(ghOpts.gitHost ? { gitHost: ghOpts.gitHost } : {}),
    ...(ghOpts.accountId || ghOpts.githubAccountId ? { githubAccountId: ghOpts.accountId || ghOpts.githubAccountId } : {}),
  });
}

function attachBlockerScopeKeys(blockers, scope, cfg = null) {
  return (Array.isArray(blockers) ? blockers : []).map((b) => {
    const bRepo = normalizeRepoSlug(b.blocked_by_repo || b.repo || '');
    if (!bRepo) return b;
    if (bRepo.toLowerCase() === scope.repo.toLowerCase()) {
      return { ...b, blocked_by_scope_key: scope.scopeKey };
    }
    const matches = (cfg?.repos || []).filter((r) => r.repo.toLowerCase() === bRepo.toLowerCase() && r.gitHost === scope.gitHost);
    const bScopeKey =
      matches.length === 1
        ? matches[0].scopeKey
        : `${scope.gitHost}|${DEFAULT_SCOPE_ACCOUNT_ID}|${bRepo.toLowerCase()}`;
    return { ...b, blocked_by_scope_key: bScopeKey };
  });
}

export async function syncIssueDependencies(
  db,
  repoOrConfig,
  number,
  { nowMs = Date.now(), execFn = execFileAsync, ...ghOpts } = {}
) {
  const scope = resolveSyncRepoScope(repoOrConfig, ghOpts);
  const repo = scope.repo;
  const res = await fetchIssueBlockedBy(repo, number, {
    execFn,
    ...resolveAuthOptsFromScope(ghOpts, { repo: typeof repoOrConfig === 'object' ? repoOrConfig : repo }),
  });
  if (!res.ok) {
    console.warn(`[github-sync] ${repo}#${number}: ${res.warning}`);
    return res;
  }
  const items = attachBlockerScopeKeys(res.items, scope, ghOpts.cfg || null);
  const count = db.replaceIssueDependencies(scope, number, items, nowMs);
  return { ok: true, degraded: false, count, items };
}

export async function syncItemDetails(
  db,
  repoOrConfig,
  rawItem,
  { nowMs = Date.now(), execFn = execFileAsync, syncDependencies = false, ...ghOpts } = {}
) {
  const scope = resolveSyncRepoScope(repoOrConfig, ghOpts);
  const repo = scope.repo;
  const authOpts = resolveAuthOptsFromScope(ghOpts, { repo: typeof repoOrConfig === 'object' ? repoOrConfig : repo });
  const number = Number(rawItem.number);
  const kind = rawItem.pull_request || rawItem.kind === 'pr' ? 'pr' : 'issue';
  const commentsRes = await ghApiWithEtag(
    `/repos/${repo}/issues/${number}/comments?per_page=100&page=1`,
    '',
    { execFn, ...authOpts }
  );
  let allComments = Array.isArray(commentsRes.data) ? [...commentsRes.data] : [];
  let reachedCommentsEnd = allComments.length < 100;
  for (let page = 2; page <= 10 && !reachedCommentsEnd; page++) {
    const nextRes = await ghApiWithEtag(
      `/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`,
      '',
      { execFn, ...authOpts }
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
        { execFn, ...authOpts }
      );
      events.push(...mapReviewsToEvents(reviewsRes.data || []));
    } catch (err) {
      if (err?.code === 'github_account_auth_failed' || err?.code === 'GITHUB_ACCOUNT_NOT_FOUND') {
        throw err;
      }
      // PR reviews fetch failure must not block item sync
    }
  }

  db.upsertRepoEvents(scope, number, events);
  const allEvents = db.listRepoEvents(scope, number, { limit: null });
  const signals = extractItemSignals(rawItem, allEvents, nowMs, buildSyncTakeoverOpts(rawItem, scope, ghOpts, nowMs));

  const saved = db.upsertRepoItem(
    {
      scopeKey: scope.scopeKey,
      gitHost: scope.gitHost,
      accountId: scope.accountId,
      repo,
      number,
      kind,
      title: rawItem.title || '',
      body: rawItem.body || '',
      state: rawItem.state || 'open',
      is_draft: Boolean(rawItem.draft || rawItem.is_draft),
      is_merged: Boolean(rawItem.pull_request?.merged_at || rawItem.merged_at || rawItem.is_merged),
      author_login: rawItem.user?.login || rawItem.author_login || '',
      html_url: rawItem.html_url || `https://${scope.gitHost}/${repo}/issues/${number}`,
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

  let dependencySync = null;
  if (syncDependencies && kind === 'issue') {
    dependencySync = await syncIssueDependencies(db, typeof repoOrConfig === 'object' ? repoOrConfig : scope, number, {
      nowMs,
      execFn,
      ...authOpts,
    });
  }

  return { item: saved, events: allEvents, signals, ...(dependencySync ? { dependencySync } : {}) };
}

export async function syncRepo(
  db,
  repoConfig,
  { authLogin = '', nowMs = Date.now(), execFn = execFileAsync, forceFull = false, skipDetails = false, ...ghOpts } = {}
) {
  const scope = resolveSyncRepoScope(repoConfig, ghOpts);
  const scopeKey = scope.scopeKey;
  const repo = scope.repo;
  const syncState = db.getRepoSyncState(scope);
  const etagToSend = forceFull ? '' : syncState.etag || '';
  let authOpts = pickGhAuthOpts(ghOpts);

  try {
    authOpts = resolveAuthOptsFromScope(ghOpts, { repo: repoConfig });
    const res = await ghApiWithEtag(
      `/repos/${repo}/issues?state=open&per_page=100&sort=updated&direction=desc`,
      etagToSend,
      { execFn, ...authOpts }
    );

    if (res.status === 304) {
      // Refresh active lease expiration snapshots cleanly without calling GitHub
      const openItems = db.listRepoItems({ scopeKey, state: 'open', limit: 200 });
      for (const item of openItems) {
        const events = db.listRepoEvents(scopeKey, item.number, { limit: null });
        const signals = extractItemSignals(item, events, nowMs, buildSyncTakeoverOpts(item, scope, ghOpts, nowMs));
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
        scope,
        {
          last_poll_at: nowMs,
          last_error: '',
          last_error_transient: false,
          last_auth_login: authLogin || syncState.last_auth_login,
        },
        nowMs
      );
      return { scopeKey, repo, notModified: true, syncedCount: 0, detailFetched: 0 };
    }

    let remoteItems = Array.isArray(res.data) ? [...res.data] : [];
    let reachedEnd = remoteItems.length < 100;
    for (let page = 2; page <= 5 && !reachedEnd; page++) {
      const nextPage = await ghApiWithEtag(
        `/repos/${repo}/issues?state=open&per_page=100&sort=updated&direction=desc&page=${page}`,
        '',
        { execFn, ...authOpts }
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
      const prev = db.getRepoItem(scopeKey, number);
      const remoteUpdatedMs = Date.parse(raw.updated_at || '') || 0;
      const needDetails =
        !skipDetails &&
        (forceFull || !prev || !prev.events_synced_at || remoteUpdatedMs > Number(prev.updated_at_ms || 0));

      if (needDetails) {
        detailQueue.push(raw);
      } else {
        const events = db.listRepoEvents(scopeKey, number, { limit: null });
        const signals = extractItemSignals(raw, events, nowMs, buildSyncTakeoverOpts(raw, scope, ghOpts, nowMs));
        db.upsertRepoItem(
          {
            ...(prev || {}),
            scopeKey,
            gitHost: scope.gitHost,
            accountId: scope.accountId,
            repo,
            number,
            kind: raw.pull_request || raw.kind === 'pr' ? 'pr' : 'issue',
            title: raw.title || prev?.title || '',
            body: raw.body ?? prev?.body ?? '',
            state: raw.state || 'open',
            is_draft: Boolean(raw.draft || prev?.is_draft),
            is_merged: Boolean(raw.pull_request?.merged_at || raw.merged_at || prev?.is_merged),
            author_login: raw.user?.login || prev?.author_login || '',
            html_url: raw.html_url || prev?.html_url || `https://${scope.gitHost}/${repo}/issues/${number}`,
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
          await syncItemDetails(db, repoConfig, raw, { nowMs, execFn, ...authOpts });
          detailFetched++;
        }
      });
      await Promise.all(workers);
    }

    let dependencyWarning = '';
    if (!skipDetails) {
      const openIssueNumbers = remoteItems
        .filter((raw) => raw && !(raw.pull_request || raw.kind === 'pr'))
        .map((raw) => Number(raw.number))
        .filter((num) => Number.isInteger(num) && num > 0);
      if (openIssueNumbers.length > 0) {
        let depIdx = 0;
        let stopFeatureUnsupported = false;
        let depSuccessCount = 0;
        const depWorkers = Array.from({ length: Math.min(8, openIssueNumbers.length) }, async () => {
          while (depIdx < openIssueNumbers.length && !stopFeatureUnsupported) {
            const num = openIssueNumbers[depIdx++];
            const depRes = await syncIssueDependencies(db, repoConfig, num, { nowMs, execFn, ...authOpts });
            if (depRes.ok) {
              depSuccessCount++;
            } else {
              if (!dependencyWarning) {
                dependencyWarning = depRes.warning || '';
              }
              if (depRes.featureUnsupported) {
                stopFeatureUnsupported = true;
              }
            }
          }
        });
        await Promise.all(depWorkers);
        if (dependencyWarning) {
          updateRepoDependencyWarning(db, scopeKey, dependencyWarning, nowMs);
        } else if (depSuccessCount > 0) {
          updateRepoDependencyWarning(db, scopeKey, '', nowMs);
        }
      }
    }

    // Reconcile items that were open locally only when complete open set was retrieved
    let reconcileWarning = '';
    if (reachedEnd) {
      const localOpen = db.listRepoItems({ scopeKey, state: 'open', limit: 600 });
      for (const item of localOpen) {
        if (seenOpenNumbers.has(Number(item.number))) continue;
        if (!skipDetails) {
          try {
            await syncSingleTask(db, repoConfig, item.number, { nowMs, execFn, ...authOpts });
            detailFetched++;
          } catch (err) {
            if (err?.code === 'github_account_auth_failed' || err?.code === 'GITHUB_ACCOUNT_NOT_FOUND') {
              throw err;
            }
            const errMsg = String(err?.stderr || err?.message || err || 'unknown error').trim();
            console.warn(
              `[github-sync] ${repo}#${item.number}: failed to refresh task details during reconciliation, keeping local open state: ${errMsg}`
            );
            if (!reconcileWarning) {
              reconcileWarning = `Failed to verify #${item.number}: ${errMsg}`;
            }
          }
        } else {
          db.upsertRepoItem({ ...item, state: 'closed' }, nowMs);
        }
      }
    }

    db.upsertRepoSyncState(
      scope,
      {
        // Keep etag empty on fast skipDetails pass or partial reconciliation failure so next full sync retries
        etag: skipDetails || reconcileWarning ? '' : res.etag || '',
        last_poll_at: nowMs,
        last_error: '',
        last_error_transient: false,
        last_auth_login: authLogin || syncState.last_auth_login,
      },
      nowMs
    );

    return {
      scopeKey,
      repo,
      notModified: false,
      syncedCount: remoteItems.length,
      detailFetched,
      ...(dependencyWarning ? { dependencyWarning } : {}),
      ...(reconcileWarning ? { reconcileWarning } : {}),
    };
  } catch (err) {
    const isAuthErr =
      err?.code === 'github_account_auth_failed' || err?.code === 'GITHUB_ACCOUNT_NOT_FOUND';
    const normalizedErr = isAuthErr ? normalizeScopedGithubAuthError(err, authOpts.accountId) : err;
    const errMsg = String(normalizedErr?.stderr || normalizedErr?.message || normalizedErr || 'GitHub sync failed').trim();
    const transient = isAuthErr ? false : isTransientGhError(errMsg);
    db.upsertRepoSyncState(
      scope,
      {
        last_poll_at: nowMs,
        last_error: errMsg,
        last_error_transient: transient,
        last_auth_login: authLogin || syncState.last_auth_login,
      },
      nowMs
    );
    return {
      scopeKey,
      repo,
      error: errMsg,
      transient,
      ...(isAuthErr ? { code: 'github_account_auth_failed' } : {}),
      ...(normalizedErr?.accountId || authOpts?.accountId
        ? { accountId: normalizedErr?.accountId || authOpts?.accountId }
        : {}),
    };
  }
}

export async function syncSingleTask(
  db,
  repoOrConfig,
  number,
  { nowMs = Date.now(), execFn = execFileAsync, ...ghOpts } = {}
) {
  const scope = resolveSyncRepoScope(repoOrConfig, ghOpts);
  const repo = scope.repo;
  const authOpts = resolveAuthOptsFromScope(ghOpts, { repo: typeof repoOrConfig === 'object' ? repoOrConfig : repo });
  const { stdout } = await runGh([`api`, `/repos/${repo}/issues/${Number(number)}`], { execFn, ...authOpts });
  const raw = JSON.parse(stdout);
  const res = await syncItemDetails(db, typeof repoOrConfig === 'object' ? repoOrConfig : scope, raw, {
    nowMs,
    execFn,
    syncDependencies: true,
    ...authOpts,
  });
  if (res.dependencySync) {
    updateRepoDependencyWarning(
      db,
      scope.scopeKey,
      res.dependencySync.ok ? '' : res.dependencySync.warning || '',
      nowMs
    );
  }
  return res;
}

export async function postGitHubComment(repo, number, body, { execFn = execFileAsync, ...ghOpts } = {}) {
  const cleanBody = String(body || '').trim();
  if (!cleanBody) {
    throw new Error('Comment body cannot be empty');
  }
  const authOpts = resolveAuthOptsFromScope(ghOpts, { repo });
  const { stdout } = await runGh(
    ['api', '-X', 'POST', `/repos/${repo}/issues/${Number(number)}/comments`, '-f', `body=${cleanBody}`],
    { execFn, ...authOpts }
  );
  return JSON.parse(stdout);
}

export async function fetchRemoteFactoryConfig(
  repo,
  factoryConfigPath = 'factory/config.json',
  { execFn = execFileAsync, ...ghOpts } = {}
) {
  const authOpts = resolveAuthOptsFromScope(ghOpts, { repo });
  try {
    const { stdout } = await runGh(
      ['api', `/repos/${repo}/contents/${factoryConfigPath}`, '-H', 'Accept: application/vnd.github.raw'],
      { execFn, ...authOpts }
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

export async function listAccessibleRepos({ limit = 40, execFn = execFileAsync, ...ghOpts } = {}) {
  const perPage = Math.max(1, Math.min(100, Number(limit) || 40));
  const raw = await readGhAccountApi(
    `/user/repos?affiliation=owner,collaborator,organization_member&sort=pushed&per_page=${perPage}`,
    execFn,
    25_000,
    resolveAuthOptsFromScope(ghOpts)
  );
  if (!Array.isArray(raw)) return [];
  return raw.map((r) => ({
    nameWithOwner: String(r.full_name || '').trim(),
    description: String(r.description || '').trim(),
    isPrivate: Boolean(r.private),
    updatedAt: String(r.pushed_at || r.updated_at || ''),
  }));
}

/**
 * List existing GitHub labels on a repository (up to 500 labels, deduplicated case-insensitively).
 */
export async function listRepoLabels(repo, { execFn = execFileAsync, ...ghOpts } = {}) {
  const slug = normalizeRepoSlug(repo);
  if (!slug) {
    throw new Error('Invalid repository slug (expected owner/name)');
  }
  const authOpts = resolveAuthOptsFromScope(ghOpts, { repo: slug });
  const byLower = new Map();
  for (let page = 1; page <= 5; page++) {
    const { stdout } = await runGh(
      ['api', `/repos/${slug}/labels?per_page=100&page=${page}`],
      { execFn, timeout: 15_000, ...authOpts }
    );
    const items = JSON.parse(stdout);
    if (!Array.isArray(items) || items.length === 0) break;
    for (const raw of items) {
      const name = String(raw?.name || '').trim();
      if (!name) continue;
      const lower = name.toLowerCase();
      if (byLower.has(lower)) continue;
      byLower.set(lower, {
        name,
        color: String(raw?.color || '').trim().replace(/^#/, '').toUpperCase(),
        description: String(raw?.description || '').trim(),
      });
    }
    if (items.length < 100) break;
  }
  return Array.from(byLower.values());
}

/**
 * Fetch metadata (blob sha) for factory/config.json from GitHub Contents API without failing on 404.
 */
export async function fetchRemoteFactoryConfigMeta(
  repo,
  factoryConfigPath = 'factory/config.json',
  { execFn = execFileAsync, ...ghOpts } = {}
) {
  const slug = normalizeRepoSlug(repo);
  if (!slug) return null;
  const authOpts = resolveAuthOptsFromScope(ghOpts, { repo: slug });
  try {
    const { stdout } = await runGh(
      ['api', `/repos/${slug}/contents/${factoryConfigPath}`],
      { execFn, timeout: 15_000, ...authOpts }
    );
    const data = JSON.parse(stdout);
    const sha = String(data?.sha || '').trim();
    if (!sha && !data?.content) return null;
    return {
      sha,
      path: String(data?.path || factoryConfigPath).trim(),
    };
  } catch (err) {
    const msg = String(err?.stderr || err?.message || err || '');
    if (/\b404\b|Not Found/i.test(msg)) {
      return null;
    }
    throw err;
  }
}

/**
 * Check whether local or remote factory/config.json changed since the last import baseline.
 * Strictly no-ops unless a factory_config_sync baseline was already recorded for this repository.
 */
export async function checkFactoryConfigDrift(
  db,
  repoConfig,
  { nowMs = Date.now(), execFn = execFileAsync, remoteCheckIntervalMs = 5 * 60_000, ...ghOpts } = {}
) {
  const scope = resolveSyncRepoScope(repoConfig, ghOpts);
  const slug = scope?.repo || '';
  const scopeKey = scope?.scopeKey || '';
  if (!db || !slug || !scopeKey) {
    return { checked: false, hasUpdate: false, latestHash: '' };
  }
  const store = db.getKv('factory_config_sync', {});
  const entry = store && typeof store === 'object' ? store[scopeKey] : null;
  if (!entry?.lastImportedHash) {
    return { checked: false, hasUpdate: false, latestHash: '' };
  }

  const factoryRel = String(repoConfig?.factoryConfigPath || 'factory/config.json').trim() || 'factory/config.json';
  const localPath = String(repoConfig?.localPath || '').trim();
  const localFile = localPath ? path.join(path.resolve(localPath), factoryRel) : '';
  const authOpts = resolveAuthOptsFromScope(ghOpts, { repo: repoConfig });

  let checked = false;
  let latestHash = String(entry.latestHash || entry.lastImportedHash || '').trim();
  let latestSource = String(entry.latestSource || 'local').trim();
  let lastCheckedRemoteSha = String(entry.lastCheckedRemoteSha || '').trim();

  if (localFile && fs.existsSync(localFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(localFile, 'utf8'));
      const hash = computeFactoryConfigHash(parsed);
      if (hash) {
        latestHash = hash;
        latestSource = 'local';
        checked = true;
      }
    } catch {
      // ignore local parse errors non-fatally
    }
  } else if (nowMs - Number(entry.lastCheckedAt || 0) >= remoteCheckIntervalMs) {
    checked = true;
    try {
      const meta = await fetchRemoteFactoryConfigMeta(slug, factoryRel, { execFn, ...authOpts });
      if (meta?.sha) {
        if (meta.sha !== lastCheckedRemoteSha || !latestHash) {
          const remoteJson = await fetchRemoteFactoryConfig(slug, factoryRel, { execFn, ...authOpts });
          const hash = computeFactoryConfigHash(remoteJson);
          if (hash) {
            latestHash = hash;
            latestSource = 'remote';
          }
          lastCheckedRemoteSha = meta.sha;
        } else {
          latestSource = 'remote';
        }
      }
    } catch {
      // ignore remote probe failures non-fatally
    }
  }

  if (!checked) {
    return {
      checked: false,
      hasUpdate: Boolean(entry.hasUpdate),
      latestHash,
    };
  }

  const hasUpdate = Boolean(
    latestHash &&
      latestHash !== entry.lastImportedHash &&
      latestHash !== entry.dismissedHash
  );

  const nextStore = {
    ...(store && typeof store === 'object' ? store : {}),
    [scopeKey]: {
      ...entry,
      scopeKey,
      gitHost: scope.gitHost,
      accountId: scope.accountId,
      repo: slug,
      latestHash,
      latestSource,
      lastCheckedRemoteSha,
      hasUpdate,
      lastCheckedAt: nowMs,
    },
  };
  db.setKv('factory_config_sync', nextStore, nowMs);

  return { checked: true, hasUpdate, latestHash, latestSource };
}

/**
 * Fetch fresh GitHub issue/PR metadata (including assignees) and comments for claim readback.
 */
export async function fetchIssueSnapshot(
  repo,
  number,
  { execFn = execFileAsync, maxCommentPages = 10, ...ghOpts } = {}
) {
  const slug = normalizeRepoSlug(repo);
  const num = Number(number);
  if (!slug || !Number.isInteger(num) || num <= 0) {
    throw new Error(`Invalid repo or issue number: ${repo}#${number}`);
  }
  const authOpts = resolveAuthOptsFromScope(ghOpts, { repo: slug });
  const { stdout: issueStdout } = await runGh(['api', `/repos/${slug}/issues/${num}`], { execFn, ...authOpts });
  const rawIssue = parseJsonOrHttpOutput(issueStdout);

  let allComments = [];
  for (let page = 1; page <= maxCommentPages; page += 1) {
    const { stdout: commentsStdout } = await runGh(
      ['api', `/repos/${slug}/issues/${num}/comments?per_page=100&page=${page}`],
      { execFn, ...authOpts }
    );
    const batch = parseJsonOrHttpOutput(commentsStdout);
    if (!Array.isArray(batch) || batch.length === 0) break;
    allComments = allComments.concat(batch);
    if (batch.length < 100) break;
  }

  return {
    rawIssue,
    events: mapCommentsToEvents(allComments),
  };
}

export async function addIssueAssignees(repo, number, assignees = [], { execFn = execFileAsync, ...ghOpts } = {}) {
  const slug = normalizeRepoSlug(repo);
  const num = Number(number);
  const logins = (Array.isArray(assignees) ? assignees : [assignees])
    .map((a) => String(a || '').trim().replace(/^@+/, ''))
    .filter(Boolean);
  if (!slug || !Number.isInteger(num) || num <= 0 || logins.length === 0) {
    return null;
  }
  const args = ['api', '-X', 'POST', `/repos/${slug}/issues/${num}/assignees`];
  for (const login of logins) {
    args.push('-f', `assignees[]=${login}`);
  }
  const { stdout } = await runGh(args, { execFn, ...resolveAuthOptsFromScope(ghOpts, { repo: slug }) });
  return parseJsonOrHttpOutput(stdout);
}

export async function removeIssueAssignees(repo, number, assignees = [], { execFn = execFileAsync, ...ghOpts } = {}) {
  const slug = normalizeRepoSlug(repo);
  const num = Number(number);
  const logins = (Array.isArray(assignees) ? assignees : [assignees])
    .map((a) => String(a || '').trim().replace(/^@+/, ''))
    .filter(Boolean);
  if (!slug || !Number.isInteger(num) || num <= 0 || logins.length === 0) {
    return null;
  }
  const args = ['api', '-X', 'DELETE', `/repos/${slug}/issues/${num}/assignees`];
  for (const login of logins) {
    args.push('-f', `assignees[]=${login}`);
  }
  const { stdout } = await runGh(args, { execFn, ...resolveAuthOptsFromScope(ghOpts, { repo: slug }) });
  return parseJsonOrHttpOutput(stdout);
}

/**
 * Add and/or remove labels on a GitHub issue/PR using the scoped account.
 */
export async function updateGithubItemLabels(
  repo,
  number,
  { addLabels = [], removeLabels = [], execFn = execFileAsync, ...ghOpts } = {}
) {
  const slug = normalizeRepoSlug(repo);
  const num = Number(number);
  if (!slug || !Number.isInteger(num) || num <= 0) {
    throw new Error(`Invalid repo or issue number: ${repo}#${number}`);
  }
  const authOpts = resolveAuthOptsFromScope(ghOpts, { repo: slug });
  const toAdd = Array.from(new Set((Array.isArray(addLabels) ? addLabels : []).map((l) => String(l || '').trim()).filter(Boolean)));
  const toRemove = Array.from(new Set((Array.isArray(removeLabels) ? removeLabels : []).map((l) => String(l || '').trim()).filter(Boolean)));

  if (toAdd.length > 0) {
    const args = ['api', '-X', 'POST', `/repos/${slug}/issues/${num}/labels`];
    for (const label of toAdd) {
      args.push('-f', `labels[]=${label}`);
    }
    await runGh(args, { execFn, ...authOpts });
  }

  for (const label of toRemove) {
    try {
      await runGh(
        ['api', '-X', 'DELETE', `/repos/${slug}/issues/${num}/labels/${encodeURIComponent(label)}`],
        { execFn, ...authOpts }
      );
    } catch (err) {
      if (err?.code === 'github_account_auth_failed' || err?.code === 'GITHUB_ACCOUNT_NOT_FOUND') {
        throw err;
      }
      const msg = String(err?.stderr || err?.message || err || '');
      if (!/\b404\b|Label does not exist|Not Found/i.test(msg)) {
        throw err;
      }
    }
  }

  return { ok: true, repo: slug, number: num, added: toAdd, removed: toRemove };
}
