import crypto from 'node:crypto';

export const DEFAULT_GIT_HOST = 'github.com';
export const DEFAULT_SCOPE_ACCOUNT_ID = 'default';
export const RESERVED_SCOPE_ACCOUNT_ID = 'default';

const FORBIDDEN_CTRL_OR_MID_DOT_RE = /[\x00-\x1f\x7f\u00b7]/;
const WHITESPACE_RE = /\s/;
const REPO_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const ACCOUNT_ID_RE = /^[a-z0-9][a-z0-9._:@-]{0,63}$/;
const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PORT_RE = /^[1-9]\d{0,4}$/;
const SSH_USER_RE = /^[A-Za-z0-9._-]+$/;

function hasNonEmpty(v) {
  return v !== undefined && v !== null && v !== '';
}

function parseRepoAndHost(raw) {
  const s = String(raw ?? '').trim();
  const remote = parseGitRemoteUrl(s);
  const repo = remote ? remote.repo : normalizeRepoSlug(s);
  return { remote, gitHost: remote ? remote.gitHost : '', repo, slugLower: repo.toLowerCase() };
}

function hasForbiddenControlOrMidDot(raw) {
  return FORBIDDEN_CTRL_OR_MID_DOT_RE.test(raw);
}

function isValidHostnameAndPort(hostLower) {
  const match = hostLower.match(/^([^:]+)(?::(\d+))?$/);
  if (!match) return false;
  const hostname = match[1];
  const portStr = match[2];
  if (portStr !== undefined) {
    if (!PORT_RE.test(portStr)) return false;
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  if (!hostname || hostname.length > 253) return false;
  const labels = hostname.split('.');
  for (const label of labels) {
    if (!HOST_LABEL_RE.test(label)) return false;
  }
  return true;
}

function isValidRepoSegment(seg) {
  return (
    typeof seg === 'string' &&
    seg.length > 0 &&
    seg !== '.' &&
    seg !== '..' &&
    !seg.includes('..') &&
    REPO_SEGMENT_RE.test(seg)
  );
}

/**
 * Strictly normalize and validate a `gitHost` component for `scopeKey`.
 * Rejects protocols, paths, query/fragment, userinfo, `|`, whitespace, control chars, U+00B7, and `..`.
 */
export function normalizeScopeGitHost(raw = '', { allowEmpty = true } = {}) {
  if (raw === undefined || raw === null || raw === '') {
    return allowEmpty ? DEFAULT_GIT_HOST : '';
  }
  if (typeof raw !== 'string') return '';
  if (hasForbiddenControlOrMidDot(raw) || WHITESPACE_RE.test(raw)) return '';
  if (/[|/\\?#@]|\.\./.test(raw) || raw.includes('://')) return '';
  const lower = raw.toLowerCase();
  return isValidHostnameAndPort(lower) ? lower : '';
}

/**
 * Normalize a user-supplied GitHub/GHE host (stripping optional URL scheme and path)
 * for account configuration while failing closed on malformed hosts or forbidden chars.
 */
export function normalizeGithubHost(raw = '') {
  const str = String(raw ?? '');
  if (hasForbiddenControlOrMidDot(str)) return '';
  let host = str.trim().toLowerCase();
  if (!host) return DEFAULT_GIT_HOST;
  if (WHITESPACE_RE.test(host) || host.includes('|') || host.includes('..')) return '';
  host = host.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  if (!host || /[|/\\?#@]/.test(host)) return '';
  return isValidHostnameAndPort(host) ? host : '';
}

/**
 * Normalize and validate an explicit `githubAccountId` configuration field.
 * Returns `''` when unbound/empty; throws on reserved `'default'` (any case) or invalid characters.
 */
export function normalizeGithubAccountId(raw = '') {
  if (raw === undefined || raw === null) return '';
  const str = String(raw);
  if (hasForbiddenControlOrMidDot(str)) {
    throw new Error('Invalid githubAccountId: forbidden control or middle-dot character');
  }
  const trimmed = str.trim();
  if (!trimmed) return '';
  if (WHITESPACE_RE.test(trimmed) || /[|/\\?#@]|\.\./.test(trimmed)) {
    throw new Error(`Invalid githubAccountId "${trimmed}": contains forbidden characters`);
  }
  const lower = trimmed.toLowerCase();
  if (lower === RESERVED_SCOPE_ACCOUNT_ID) {
    throw new Error(
      'Invalid githubAccountId "default": "default" is reserved; omit githubAccountId or use "" for the default account'
    );
  }
  if (!ACCOUNT_ID_RE.test(lower)) {
    throw new Error(`Invalid githubAccountId "${trimmed}": invalid identifier format`);
  }
  return trimmed;
}

/**
 * Normalize an `accountId` component for `scopeKey` construction.
 * Missing/empty normalizes to `'default'`; explicit `'default'` (any case) throws.
 */
export function normalizeScopeAccountId(raw = '') {
  if (raw === undefined || raw === null || raw === '') {
    return DEFAULT_SCOPE_ACCOUNT_ID;
  }
  if (typeof raw !== 'string') {
    throw new Error('Invalid scope accountId: must be a string');
  }
  if (hasForbiddenControlOrMidDot(raw) || WHITESPACE_RE.test(raw)) {
    throw new Error(`Invalid scope accountId "${raw}": contains whitespace or forbidden characters`);
  }
  if (/[|/\\?#@]|\.\./.test(raw)) {
    throw new Error(`Invalid scope accountId "${raw}": contains forbidden characters`);
  }
  const lower = raw.toLowerCase();
  if (lower === RESERVED_SCOPE_ACCOUNT_ID) {
    throw new Error(
      'Invalid scope accountId "default": "default" is reserved; omit accountId or pass "" for default scope'
    );
  }
  if (!ACCOUNT_ID_RE.test(lower)) {
    throw new Error(`Invalid scope accountId "${raw}": invalid identifier format`);
  }
  return lower;
}

function parseOwnerRepoPath(rawPath) {
  const trimmed = rawPath.replace(/^\/+|\/+$/g, '');
  if (!trimmed || /\/\.git$/i.test(trimmed)) return '';
  const withoutGit = trimmed.replace(/\.git$/i, '');
  const parts = withoutGit.split('/');
  if (parts.length !== 2 || !isValidRepoSegment(parts[0]) || !isValidRepoSegment(parts[1])) {
    return '';
  }
  return `${parts[0]}/${parts[1]}`;
}

/**
 * Parse a Git remote URL (`git@host:owner/repo.git`, `ssh://git@host[:port]/owner/repo.git`,
 * or `https://host[:port]/owner/repo.git`) into `{ gitHost, repo }` or `null` when invalid.
 */
export function parseGitRemoteUrl(rawUrl = '') {
  if (typeof rawUrl !== 'string') return null;
  if (hasForbiddenControlOrMidDot(rawUrl)) return null;
  const s = rawUrl.trim();
  if (!s || WHITESPACE_RE.test(s) || /[|\\?#]|\.\./.test(s)) return null;

  const scpMatch = s.match(/^([A-Za-z0-9._-]+)@([^:/\s]+):([^:\s].*)$/);
  if (scpMatch) {
    const gitHost = normalizeScopeGitHost(scpMatch[2], { allowEmpty: false });
    if (!gitHost) return null;
    const repo = parseOwnerRepoPath(scpMatch[3]);
    return repo ? { gitHost, repo } : null;
  }

  if (/^(?:ssh|https):\/\//i.test(s)) {
    let url;
    try {
      url = new URL(s);
    } catch {
      return null;
    }
    const proto = url.protocol.toLowerCase();
    if (proto !== 'ssh:' && proto !== 'https:') return null;
    if (url.search || url.hash) return null;
    if (proto === 'ssh:') {
      if (url.password) return null;
      if (url.username && !SSH_USER_RE.test(url.username)) return null;
    } else if (url.username || url.password) {
      return null;
    }
    const gitHost = normalizeScopeGitHost(url.host, { allowEmpty: false });
    if (!gitHost) return null;
    const repo = parseOwnerRepoPath(url.pathname);
    return repo ? { gitHost, repo } : null;
  }

  return null;
}

/**
 * Normalize a repository slug (`owner/repo`, optional `.git`, or supported Git remote URL)
 * while preserving original case and rejecting invalid segments or path traversal.
 */
export function normalizeRepoSlug(raw = '') {
  if (raw === undefined || raw === null) return '';
  const str = String(raw);
  if (hasForbiddenControlOrMidDot(str)) return '';
  const s = str.trim();
  if (!s || WHITESPACE_RE.test(s) || /[|\\?#]|\.\./.test(s)) return '';

  if (/^(?:ssh|https):\/\//i.test(s) || /^[^@\s]+@[^:\s]+:/.test(s)) {
    const parsed = parseGitRemoteUrl(s);
    return parsed ? parsed.repo : '';
  }
  if (s.includes('://') || s.includes(':') || s.includes('@')) {
    return '';
  }

  return parseOwnerRepoPath(s);
}

/**
 * Build canonical `${gitHost}|${accountId}|${repoSlug.toLowerCase()}` from `(gitHost, accountId, repo)`
 * or an options object `{ gitHost, accountId, githubAccountId, repo, repoSlug }`.
 */
export function buildScopeKey(gitHostOrOpts, maybeAccountId, maybeRepo) {
  const opts =
    gitHostOrOpts && typeof gitHostOrOpts === 'object' && !Array.isArray(gitHostOrOpts)
      ? gitHostOrOpts
      : { gitHost: gitHostOrOpts, accountId: maybeAccountId, repo: maybeRepo };

  const rawRepoInput = opts.repo !== undefined ? opts.repo : opts.repoSlug;
  if (typeof rawRepoInput !== 'string' || !rawRepoInput.trim()) {
    throw new Error('Invalid repository slug: repo is required');
  }
  if (hasForbiddenControlOrMidDot(rawRepoInput) || WHITESPACE_RE.test(rawRepoInput.trim())) {
    throw new Error(`Invalid repository slug "${rawRepoInput}"`);
  }

  const remoteParsed = parseGitRemoteUrl(rawRepoInput);
  const repo = remoteParsed ? remoteParsed.repo : normalizeRepoSlug(rawRepoInput);
  if (!repo) {
    throw new Error(`Invalid repository slug "${rawRepoInput}"`);
  }

  let gitHost = '';
  if (hasNonEmpty(opts.gitHost)) {
    gitHost = normalizeScopeGitHost(opts.gitHost, { allowEmpty: false });
    if (!gitHost) {
      throw new Error(`Invalid gitHost "${opts.gitHost}"`);
    }
    if (remoteParsed && remoteParsed.gitHost !== gitHost) {
      throw new Error(
        `Conflicting gitHost "${gitHost}" does not match remote URL host "${remoteParsed.gitHost}"`
      );
    }
  } else {
    gitHost = remoteParsed ? remoteParsed.gitHost : DEFAULT_GIT_HOST;
  }

  const rawAcct = opts.accountId !== undefined ? opts.accountId : opts.githubAccountId;
  if (
    opts.accountId !== undefined &&
    opts.githubAccountId !== undefined &&
    String(opts.accountId || '').toLowerCase() !== String(opts.githubAccountId || '').toLowerCase()
  ) {
    throw new Error('Conflicting accountId and githubAccountId');
  }
  const accountId = normalizeScopeAccountId(rawAcct);

  return `${gitHost}|${accountId}|${repo.toLowerCase()}`;
}

/**
 * Deterministically parse a canonical `scopeKey` string into its components, or return `null` if invalid.
 */
export function parseScopeKey(scopeKey) {
  if (typeof scopeKey !== 'string' || !scopeKey) return null;
  if (hasForbiddenControlOrMidDot(scopeKey) || WHITESPACE_RE.test(scopeKey)) return null;
  const parts = scopeKey.split('|');
  if (parts.length !== 3) return null;
  const [rawHost, rawAccountId, rawRepo] = parts;

  const gitHost = normalizeScopeGitHost(rawHost, { allowEmpty: false });
  if (!gitHost || gitHost !== rawHost) return null;

  if (!rawAccountId || rawAccountId !== rawAccountId.toLowerCase()) return null;
  if (
    rawAccountId !== DEFAULT_SCOPE_ACCOUNT_ID &&
    (!ACCOUNT_ID_RE.test(rawAccountId) || rawAccountId.includes('..'))
  ) {
    return null;
  }

  const repo = normalizeRepoSlug(rawRepo);
  if (!repo || repo.toLowerCase() !== rawRepo) return null;

  return {
    scopeKey,
    gitHost,
    accountId: rawAccountId,
    repo: rawRepo,
    repoSlug: rawRepo,
    isDefaultAccount: rawAccountId === DEFAULT_SCOPE_ACCOUNT_ID,
  };
}

/**
 * Assert that `scopeKey` is valid and return its parsed components.
 */
export function assertValidScopeKey(scopeKey) {
  const parsed = parseScopeKey(scopeKey);
  if (!parsed) {
    throw new Error(`Invalid scopeKey "${String(scopeKey)}"`);
  }
  return parsed;
}

/**
 * Derive a deterministic, filesystem/CLI-safe `scopeId` from `scopeKey` for default subscription IDs.
 */
export function buildScopeId(scopeKey) {
  const parsed = assertValidScopeKey(scopeKey);
  const repoSlugPart = parsed.repo.replace('/', '__');
  const hash = crypto.createHash('sha256').update(parsed.scopeKey).digest('hex').slice(0, 8);
  return `${repoSlugPart}--${hash}`;
}

/**
 * Resolve canonical `{ scopeKey, gitHost, accountId, githubAccountId, repo }` from repo or subscription config input.
 * Returns `null` when no `repo`/`slug`/`scopeKey` is supplied or when bare `repo` slug is invalid.
 */
export function resolveScopeComponents(raw = {}, { allowSubscriptionOverride = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const rawScopeKeyVal = raw.scopeKey !== undefined ? raw.scopeKey : raw.scope_key;
  const hasScopeKey = hasNonEmpty(rawScopeKeyVal);
  const parsedScope = hasScopeKey ? assertValidScopeKey(rawScopeKeyVal) : null;

  const rawRepoStr = raw.repo !== undefined ? raw.repo : raw.slug;
  let remoteParsed = null;
  let repo = '';

  if (hasNonEmpty(rawRepoStr)) {
    const rawStr = String(rawRepoStr);
    if (hasForbiddenControlOrMidDot(rawStr)) return null;
    remoteParsed = parseGitRemoteUrl(rawStr.trim());
    repo = remoteParsed ? remoteParsed.repo : normalizeRepoSlug(rawStr);
    if (!repo) return null;
  } else if (parsedScope) {
    repo = parsedScope.repo;
  } else {
    return null;
  }

  if (parsedScope && repo.toLowerCase() !== parsedScope.repo) {
    throw new Error(`Repo "${repo}" does not match scopeKey "${parsedScope.scopeKey}"`);
  }

  let gitHost = DEFAULT_GIT_HOST;
  const rawGitHostVal = raw.gitHost !== undefined ? raw.gitHost : raw.git_host;
  if (hasNonEmpty(rawGitHostVal)) {
    const rawHostStr = String(rawGitHostVal);
    if (hasForbiddenControlOrMidDot(rawHostStr)) throw new Error('Invalid gitHost: forbidden control or middle-dot character');
    gitHost = normalizeScopeGitHost(rawHostStr, { allowEmpty: false });
    if (!gitHost) throw new Error(`Invalid gitHost "${rawGitHostVal}"`);
    if (remoteParsed && remoteParsed.gitHost !== gitHost) {
      throw new Error(`gitHost "${gitHost}" conflicts with remote URL host "${remoteParsed.gitHost}"`);
    }
    if (parsedScope && parsedScope.gitHost !== gitHost) {
      throw new Error(`gitHost "${gitHost}" conflicts with scopeKey "${parsedScope.scopeKey}"`);
    }
  } else if (parsedScope) {
    if (remoteParsed && remoteParsed.gitHost !== parsedScope.gitHost) {
      throw new Error(`Remote URL host "${remoteParsed.gitHost}" conflicts with scopeKey "${parsedScope.scopeKey}"`);
    }
    gitHost = parsedScope.gitHost;
  } else if (remoteParsed) {
    gitHost = remoteParsed.gitHost;
  }

  let explicitAcctScope = '';
  const rawAcctFieldVal = raw.accountId !== undefined ? raw.accountId : raw.account_id;
  const hasExplicitRawAccountId = hasNonEmpty(rawAcctFieldVal);
  if (hasExplicitRawAccountId) {
    if (parsedScope && rawAcctFieldVal === RESERVED_SCOPE_ACCOUNT_ID && parsedScope.isDefaultAccount) {
      explicitAcctScope = RESERVED_SCOPE_ACCOUNT_ID;
    } else {
      explicitAcctScope = normalizeGithubAccountId(rawAcctFieldVal).toLowerCase();
    }
    if (parsedScope && explicitAcctScope !== parsedScope.accountId) {
      throw new Error(`accountId "${rawAcctFieldVal}" conflicts with scopeKey "${parsedScope.scopeKey}"`);
    }
  }

  let githubAccountId = '';
  if (raw.githubAccountId !== undefined) {
    githubAccountId = normalizeGithubAccountId(raw.githubAccountId);
  } else if (rawAcctFieldVal !== undefined) {
    githubAccountId = explicitAcctScope === RESERVED_SCOPE_ACCOUNT_ID ? '' : normalizeGithubAccountId(rawAcctFieldVal);
  } else if (parsedScope && !parsedScope.isDefaultAccount) {
    githubAccountId = parsedScope.accountId;
  }

  if (!parsedScope && hasExplicitRawAccountId && raw.githubAccountId !== undefined && raw.githubAccountId !== null) {
    if (explicitAcctScope !== githubAccountId.toLowerCase()) {
      throw new Error(`Conflicting accountId "${rawAcctFieldVal}" and githubAccountId "${raw.githubAccountId}"`);
    }
  }

  const accountId = parsedScope
    ? parsedScope.accountId
    : githubAccountId ? githubAccountId.toLowerCase() : DEFAULT_SCOPE_ACCOUNT_ID;

  if (parsedScope && !allowSubscriptionOverride) {
    const expectedAccountId = githubAccountId ? githubAccountId.toLowerCase() : DEFAULT_SCOPE_ACCOUNT_ID;
    if (parsedScope.accountId !== expectedAccountId) {
      throw new Error(`githubAccountId "${githubAccountId || '(empty)'}" conflicts with scopeKey "${parsedScope.scopeKey}"`);
    }
  }

  const scopeKey = `${gitHost}|${accountId}|${repo.toLowerCase()}`;
  return { scopeKey, gitHost, accountId, githubAccountId, repo };
}

/**
 * Derive a subscription's canonical `scopeKey` even from unnormalized raw config objects.
 */
export function resolveSubscriptionScopeKey(sub) {
  if (!sub || typeof sub !== 'object' || Array.isArray(sub)) return '';
  const hasScopeKey = hasNonEmpty(sub.scopeKey);
  const candidate =
    !hasScopeKey && sub.githubAccountId === undefined && sub.accountId === RESERVED_SCOPE_ACCOUNT_ID
      ? { ...sub, accountId: '' }
      : sub;
  try {
    return resolveScopeComponents(candidate, { allowSubscriptionOverride: true })?.scopeKey || '';
  } catch {
    return '';
  }
}

export function resolveTargetScopeFilter({ repo = '', scopeKey = '', gitHost = '', githubAccountId = '' } = {}) {
  const hasScopeKey = hasNonEmpty(scopeKey);
  const rawRepo = String(repo ?? '').trim();
  const hasRepo = hasNonEmpty(repo);
  const hasGitHost = hasNonEmpty(gitHost);
  const hasExplicitAcct = hasNonEmpty(githubAccountId);

  if (hasScopeKey) {
    const parsed = assertValidScopeKey(scopeKey);
    if (hasRepo) {
      const parsedRepoScope = parseScopeKey(rawRepo);
      if (parsedRepoScope) {
        if (parsedRepoScope.scopeKey !== parsed.scopeKey) {
          throw new Error(`Repo scopeKey "${parsedRepoScope.scopeKey}" conflicts with scopeKey "${parsed.scopeKey}"`);
        }
      } else {
        const { remote: remoteParsed, repo: slug } = parseRepoAndHost(rawRepo);
        if (!slug) throw new Error(`Invalid repository slug "${repo}"`);
        if (slug.toLowerCase() !== parsed.repo) throw new Error(`Repo "${slug}" conflicts with scopeKey "${parsed.scopeKey}"`);
        if (remoteParsed && remoteParsed.gitHost !== parsed.gitHost) {
          throw new Error(`Remote URL host "${remoteParsed.gitHost}" conflicts with scopeKey "${parsed.scopeKey}"`);
        }
      }
    }
    if (hasGitHost) {
      const normHost = normalizeScopeGitHost(gitHost, { allowEmpty: false });
      if (!normHost) throw new Error(`Invalid gitHost "${gitHost}"`);
      if (normHost !== parsed.gitHost) {
        throw new Error(`gitHost "${normHost}" conflicts with scopeKey "${parsed.scopeKey}"`);
      }
    }
    if (hasExplicitAcct) {
      const normAcct = normalizeGithubAccountId(githubAccountId);
      if (normAcct.toLowerCase() !== parsed.accountId) {
        throw new Error(`githubAccountId "${normAcct}" conflicts with scopeKey "${parsed.scopeKey}"`);
      }
    }
    return parsed.scopeKey;
  }

  const parsedFromRepo = parseScopeKey(rawRepo);
  if (parsedFromRepo) {
    return resolveTargetScopeFilter({ scopeKey: parsedFromRepo.scopeKey, gitHost, githubAccountId });
  }
  if (hasGitHost || hasExplicitAcct) {
    return buildScopeKey({ gitHost, githubAccountId, repo: rawRepo });
  }
  return '';
}

export function upsertRepoInNormalizedConfig(next, repoInput, normalizeRepoConfigFn, pickDefinedFieldsFn) {
  const initial = normalizeRepoConfigFn(repoInput);
  if (!initial) {
    throw new Error('Invalid repository slug (expected owner/name)');
  }
  const hasExplicitId = Boolean(String(repoInput?.id || '').trim());
  const hasRemoteUrlHost = Boolean(parseGitRemoteUrl(String(repoInput?.repo || repoInput?.slug || '').trim()));
  const hasExplicitScope =
    hasRemoteUrlHost ||
    repoInput?.scopeKey !== undefined ||
    repoInput?.gitHost !== undefined ||
    repoInput?.githubAccountId !== undefined ||
    repoInput?.accountId !== undefined;

  let idx = hasExplicitId ? next.repos.findIndex((r) => r.id === initial.id) : -1;
  if (idx < 0) idx = next.repos.findIndex((r) => r.scopeKey === initial.scopeKey);
  if (idx < 0 && !hasExplicitId && !hasExplicitScope) {
    const repoLower = initial.repo.toLowerCase();
    const matches = next.repos.map((r, i) => ({ r, i })).filter(({ r }) => r.repo.toLowerCase() === repoLower);
    if (matches.length === 1) {
      idx = matches[0].i;
    } else if (matches.length >= 2) {
      throw new Error(
        `Ambiguous repository "${initial.repo}" matches ${matches.length} scopes; specify scopeKey, id, or githubAccountId`
      );
    }
  }
  if (idx >= 0) {
    const existing = next.repos[idx];
    const patch = pickDefinedFieldsFn(repoInput);
    const hasExplicitProject = Object.prototype.hasOwnProperty.call(patch, 'githubProject');
    const isAutoId = existing.id === `repo:${existing.scopeKey}`;
    const mergedInput = {
      ...existing,
      ...patch,
      id: isAutoId ? undefined : existing.id,
      repo: existing.repo,
      gitHost: patch.gitHost !== undefined ? patch.gitHost : existing.gitHost,
      githubProject: hasExplicitProject ? patch.githubProject : existing.githubProject,
    };
    if (patch.scopeKey === undefined) delete mergedInput.scopeKey;
    if (patch.accountId === undefined) delete mergedInput.accountId;
    const merged = normalizeRepoConfigFn(mergedInput);
    if (next.repos.some((r, i) => i !== idx && r.scopeKey === merged.scopeKey)) {
      throw new Error(`Conflicting repository scopeKey "${merged.scopeKey}" already exists`);
    }
    next.repos[idx] = merged;
    return { config: next, repo: merged };
  }
  next.repos.push(initial);
  return { config: next, repo: initial };
}

export function removeRepoInNormalizedConfig(next, repoOrId) {
  const key = String(repoOrId || '').trim();
  const directScope = parseScopeKey(key) || (key.startsWith('repo:') ? parseScopeKey(key.slice(5)) : null);
  let target = next.repos.find((r) => r.id === key || (directScope && r.scopeKey === directScope.scopeKey));
  if (!target) {
    const rawSlug = key.startsWith('repo:') ? key.slice(5) : key;
    const { remote: remoteParsed, repo: slug, slugLower } = parseRepoAndHost(rawSlug);
    if (slugLower) {
      const matches = next.repos.filter(
        (r) => r.repo.toLowerCase() === slugLower && (!remoteParsed || r.gitHost === remoteParsed.gitHost)
      );
      if (matches.length >= 2) {
        const label = remoteParsed ? `${remoteParsed.gitHost}/${remoteParsed.repo}` : slug;
        throw new Error(
          `Ambiguous repository "${label}" matches ${matches.length} scopes (${matches.map((m) => m.scopeKey).join(', ')}); specify scopeKey or repo id to remove`
        );
      }
      target = matches[0] || null;
    }
  }
  if (!target) {
    return { config: next, removed: false, removedRepo: '', removedScopeKey: '' };
  }
  next.repos = next.repos.filter((r) => r.scopeKey !== target.scopeKey);
  next.subscriptions = next.subscriptions.filter((s) => resolveSubscriptionScopeKey(s) !== target.scopeKey);
  return { config: next, removed: true, removedRepo: target.repo, removedScopeKey: target.scopeKey };
}

function findScopedSub(cfg, opts = {}, predicate) {
  if (hasNonEmpty(opts.scopeKey)) {
    assertValidScopeKey(opts.scopeKey);
  }
  let targetScope = '';
  try {
    targetScope = resolveTargetScopeFilter(opts);
  } catch {
    return null;
  }
  const parsedRaw = targetScope ? null : parseRepoAndHost(opts.repo);
  const hostFilter = parsedRaw ? parsedRaw.gitHost : '';
  const repoKey = parsedRaw ? parsedRaw.slugLower : '';
  const cleanExcludeSubId = String(opts.excludeSubscriptionId || '').trim();
  if (!targetScope && !repoKey) return null;
  for (const sub of cfg?.subscriptions || []) {
    if (!sub || sub.id === cleanExcludeSubId) continue;
    const subScope = parseScopeKey(resolveSubscriptionScopeKey(sub));
    if (targetScope) {
      if (subScope?.scopeKey !== targetScope) continue;
    } else {
      if (!subScope || subScope.repo !== repoKey) continue;
      if (hostFilter && subScope.gitHost !== hostFilter) continue;
    }
    if (predicate(sub)) return sub;
  }
  return null;
}

export function findScopedControlSub(cfg, opts = {}) {
  return findScopedSub(cfg, opts, (sub) => sub.role === 'control');
}

export function findScopedChannelSub(cfg, opts = {}) {
  return findScopedSub(
    cfg,
    opts,
    (sub) => Boolean(sub.humanChannel?.enabled && String(sub.humanChannel?.channelId || '').trim())
  );
}

export function selectActiveControlSubsScoped(cfg, { accountId = '', repo = '', scopeKey = '' } = {}) {
  const cleanAccountId = String(accountId || '').trim();
  const rawRepo = String(repo ?? '').trim();
  let scopeFilterKey = '';
  let hostFilter = '';
  let repoFilterKey = '';
  if (hasNonEmpty(scopeKey)) {
    const parsedScope = assertValidScopeKey(scopeKey);
    scopeFilterKey = parsedScope.scopeKey;
    if (rawRepo) {
      const parsedRepoScope = parseScopeKey(rawRepo);
      if (parsedRepoScope) {
        if (parsedRepoScope.scopeKey !== parsedScope.scopeKey) return [];
      } else {
        const { gitHost: rHost, slugLower } = parseRepoAndHost(rawRepo);
        if ((rHost && rHost !== parsedScope.gitHost) || !slugLower || slugLower !== parsedScope.repo) return [];
      }
    }
  } else if (rawRepo) {
    const parsedRepoScope = parseScopeKey(rawRepo);
    if (parsedRepoScope) {
      scopeFilterKey = parsedRepoScope.scopeKey;
    } else {
      const { gitHost: rHost, slugLower } = parseRepoAndHost(rawRepo);
      if (!slugLower) return [];
      hostFilter = rHost;
      repoFilterKey = slugLower;
    }
  }
  const seenScopes = new Set();
  const out = [];
  for (const sub of cfg?.subscriptions || []) {
    if (
      !sub ||
      sub.enabled === false ||
      sub.role !== 'control' ||
      sub.humanChannel?.enabled !== true ||
      !String(sub.humanChannel?.provider || '').trim() ||
      !String(sub.humanChannel?.accountId || '').trim() ||
      !String(sub.humanChannel?.channelId || '').trim()
    ) {
      continue;
    }
    if (cleanAccountId && sub.humanChannel.accountId !== cleanAccountId) continue;
    const parsedSubScope = parseScopeKey(resolveSubscriptionScopeKey(sub));
    if (!parsedSubScope) continue;
    if (scopeFilterKey && parsedSubScope.scopeKey !== scopeFilterKey) continue;
    if (hostFilter && parsedSubScope.gitHost !== hostFilter) continue;
    if (repoFilterKey && parsedSubScope.repo !== repoFilterKey) continue;
    if (seenScopes.has(parsedSubScope.scopeKey)) continue;
    seenScopes.add(parsedSubScope.scopeKey);
    out.push(sub);
  }
  return out;
}

function parseSubScopeCtx(subObj) {
  if (!subObj || typeof subObj !== 'object') return null;
  const hasSubScope = hasNonEmpty(subObj.scopeKey);
  const subScopeStr = resolveSubscriptionScopeKey(subObj);
  const parsedSubScope = parseScopeKey(subScopeStr);
  if (hasSubScope && !parsedSubScope) return { invalid: true };
  if (hasNonEmpty(subObj.githubAccountId)) {
    try {
      normalizeGithubAccountId(subObj.githubAccountId);
    } catch {
      return { invalid: true };
    }
  }
  let subHost = '';
  if (hasNonEmpty(subObj.gitHost)) {
    subHost = normalizeScopeGitHost(subObj.gitHost, { allowEmpty: false });
    if (!subHost) return { invalid: true };
  }
  let subSlugLower = '';
  let subRemoteHost = '';
  if (hasNonEmpty(subObj.repo)) {
    const parsedSubRepo = parseRepoAndHost(subObj.repo);
    if (!parsedSubRepo.slugLower) return { invalid: true };
    subSlugLower = parsedSubRepo.slugLower;
    subRemoteHost = parsedSubRepo.gitHost;
    if (subRemoteHost && subHost && subRemoteHost !== subHost) return { invalid: true };
  }
  return {
    invalid: false,
    hasSubScope,
    parsedSubScope,
    subScopeStr,
    subHostFilter: parsedSubScope ? parsedSubScope.gitHost : subHost || subRemoteHost,
    subSlugLower,
  };
}

function isRepoCompatibleWithSub(cand, subCtx) {
  if (!cand) return false;
  if (!subCtx) return true;
  if (subCtx.invalid) return false;
  if (subCtx.hasSubScope) return cand.scopeKey === subCtx.parsedSubScope.scopeKey;
  if (subCtx.subHostFilter && cand.gitHost !== subCtx.subHostFilter) return false;
  if (subCtx.subSlugLower && cand.repo.toLowerCase() !== subCtx.subSlugLower) return false;
  return true;
}

export function findScopedRepoForAccount(repos, { repo = null, subObj = null } = {}) {
  const list = Array.isArray(repos) ? repos : [];
  if (repo && typeof repo === 'object') return repo;
  const subCtx = parseSubScopeCtx(subObj);
  if (subCtx?.invalid) return null;
  const pick = (cand) => (isRepoCompatibleWithSub(cand, subCtx) ? cand : null);

  let slugLower = '';
  let hostFilter = '';
  if (typeof repo === 'string' && repo.trim()) {
    const key = repo.trim();
    const parsedScope = parseScopeKey(key);
    if (parsedScope) return pick(list.find((r) => r && r.scopeKey === parsedScope.scopeKey) || null);
    if (key.startsWith('repo:')) {
      const idScope = parseScopeKey(key.slice(5));
      return pick(list.find((r) => r && (r.id === key || (idScope && r.scopeKey === idScope.scopeKey))) || null);
    }
    const remoteParsed = parseGitRemoteUrl(key);
    if (remoteParsed) {
      hostFilter = remoteParsed.gitHost;
      slugLower = remoteParsed.repo.toLowerCase();
    } else {
      const byId = list.find((r) => r && r.id === key) || null;
      if (byId) return pick(byId);
      slugLower = normalizeRepoSlug(key).toLowerCase();
    }
    if (!slugLower) return null;
  } else if (!repo && subCtx) {
    if (subCtx.hasSubScope) return list.find((r) => r && r.scopeKey === subCtx.parsedSubScope.scopeKey) || null;
    if (!subCtx.subSlugLower) return null;
    slugLower = subCtx.subSlugLower;
    hostFilter = subCtx.subHostFilter;
  } else {
    return null;
  }

  if (subCtx) {
    if (subCtx.hasSubScope) {
      const ps = subCtx.parsedSubScope;
      if (ps.repo !== slugLower || (hostFilter && ps.gitHost !== hostFilter)) return null;
      return list.find((r) => r && r.scopeKey === ps.scopeKey) || null;
    }
    if (subCtx.subSlugLower && subCtx.subSlugLower !== slugLower) return null;
    if (hostFilter && subCtx.subHostFilter && hostFilter !== subCtx.subHostFilter) return null;
    hostFilter = hostFilter || subCtx.subHostFilter;
    if (subCtx.subScopeStr) {
      const exact = list.find((r) => r && r.scopeKey === subCtx.subScopeStr);
      if (exact && exact.repo.toLowerCase() === slugLower && (!hostFilter || exact.gitHost === hostFilter)) return exact;
    }
  }
  return list.find((r) => r && r.repo.toLowerCase() === slugLower && (!hostFilter || r.gitHost === hostFilter)) || null;
}

export function resolveRepoClearTarget(repos, { repo, id = '', scopeKey = '', gitHost = '' } = {}) {
  const parsedScope = scopeKey ? assertValidScopeKey(scopeKey) : null;
  const hasGitHost = hasNonEmpty(gitHost);
  const hostFlag = hasGitHost ? normalizeScopeGitHost(gitHost, { allowEmpty: false }) : '';
  if (hasGitHost && !hostFlag) throw new Error(`Invalid gitHost "${gitHost}"`);
  const { gitHost: remoteHost, repo: slug, slugLower } = parseRepoAndHost(repo);
  if (!slugLower) throw new Error(`Invalid repository slug "${repo}"`);
  if (hostFlag && remoteHost && hostFlag !== remoteHost) {
    throw new Error(`Conflicting --git-host "${hostFlag}" and remote URL host "${remoteHost}"`);
  }
  if (parsedScope && hostFlag && parsedScope.gitHost !== hostFlag) {
    throw new Error(`--git-host "${hostFlag}" conflicts with --scope-key "${parsedScope.scopeKey}"`);
  }
  if (parsedScope && remoteHost && parsedScope.gitHost !== remoteHost) {
    throw new Error(`Remote URL host "${remoteHost}" conflicts with --scope-key "${parsedScope.scopeKey}"`);
  }
  const hostFilter = hostFlag || remoteHost || '';
  const matches = (Array.isArray(repos) ? repos : []).filter((r) => {
    if (id && r.id !== id) return false;
    if (parsedScope && r.scopeKey !== parsedScope.scopeKey) return false;
    if (hostFilter && r.gitHost !== hostFilter) return false;
    return r.repo.toLowerCase() === slugLower;
  });
  if (matches.length >= 2) {
    throw new Error(`Ambiguous repository "${slug || repo}" matches ${matches.length} scopes; specify --scope-key or --id`);
  }
  if ((id || parsedScope) && matches.length === 0) throw new Error(`Repository scope not found for ${scopeKey || id}`);
  return matches[0] || null;
}
