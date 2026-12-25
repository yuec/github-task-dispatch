import fs from 'node:fs';
import { withConfigLockSync } from '../config.mjs';
import {
  DEFAULT_GIT_HOST,
  DEFAULT_SCOPE_ACCOUNT_ID,
  assertValidScopeKey,
  normalizeGithubAccountId,
  normalizeRepoSlug,
  normalizeScopeGitHost,
  parseScopeKey,
  resolveScopeComponents,
} from '../scope-key.mjs';
import { readUserVersion } from './schema.mjs';

export const V8_STAGED_SUFFIX = '.v8.staged';

export const REPO_KV_KEYS = Object.freeze([
  'repo_local_paths',
  'active_pane_owners',
  'repo_dependency_warnings',
  'factory_config_sync',
  'github_identity_mismatches',
  'github_project_sync_state',
  'conversation_repo_bindings',
  'pending_thread_anchors',
  'dag_alert_dedup',
  'pr_misplaced_work_alert_dedup',
]);

const FORBIDDEN_RAW_CHARS_RE = /[\x00-\x1f\x7f\u00b7|/\\\s]/;

export function getStagedConfigPath(configPath) {
  return configPath ? `${configPath}${V8_STAGED_SUFFIX}` : '';
}

function readJsonStrict(filePath) {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid JSON object in ${filePath}`);
  }
  return raw;
}

function hasValidRawScopeKey(entry) {
  return Boolean(entry && typeof entry.scopeKey === 'string' && parseScopeKey(entry.scopeKey));
}

export function assertNoV8CrashState({ configPath = '', dbAlreadyV8 = false } = {}) {
  if (!configPath) return;
  const stagedPath = getStagedConfigPath(configPath);
  if (fs.existsSync(stagedPath)) {
    throw new Error(
      `Schema v8 upgrade incomplete: leftover staged config "${stagedPath}" detected. Inspect backups "${configPath}.v7.bak.<timestamp>" and "${stagedPath}" before retrying.`
    );
  }
  if (!dbAlreadyV8 || !fs.existsSync(configPath)) return;
  const rawCfg = readJsonStrict(configPath);
  const rawRepos = Array.isArray(rawCfg.repos) ? rawCfg.repos : [];
  const rawSubs = Array.isArray(rawCfg.subscriptions) ? rawCfg.subscriptions : [];
  if (rawRepos.length === 0 && rawSubs.length === 0) return;
  const unupgraded = rawRepos.some((r) => !hasValidRawScopeKey(r)) || rawSubs.some((s) => !hasValidRawScopeKey(s));
  if (unupgraded) {
    throw new Error(
      `Schema v8 crash recovery guard: database is v8 while non-empty "${configPath}" lacks scopeKey fields. Recover using "${configPath}.v7.bak.<timestamp>" / "${stagedPath}" backups.`
    );
  }
}

function resolveRawAccountMap(rawAccounts) {
  const map = new Map();
  if (!Array.isArray(rawAccounts)) return map;
  for (const acct of rawAccounts) {
    if (!acct || typeof acct !== 'object') continue;
    const rawId = acct.id ?? acct.accountId ?? '';
    const normId = normalizeGithubAccountId(rawId);
    if (!normId) {
      throw new Error('Invalid githubAccounts entry: non-empty id is required');
    }
    const rawHost = acct.host ?? acct.gitHost ?? '';
    const host = rawHost ? normalizeScopeGitHost(rawHost, { allowEmpty: false }) : DEFAULT_GIT_HOST;
    if (!host) {
      throw new Error(`Invalid host "${rawHost}" on githubAccount "${normId}"`);
    }
    map.set(normId.toLowerCase(), { id: normId, host });
  }
  return map;
}

function coerceScopeEntry(rawSpec, label) {
  if (typeof rawSpec === 'string') {
    const parsed = assertValidScopeKey(rawSpec);
    return {
      scopeKey: parsed.scopeKey,
      gitHost: parsed.gitHost,
      accountId: parsed.accountId,
      githubAccountId: parsed.isDefaultAccount ? '' : parsed.accountId,
      repo: parsed.repo,
    };
  }
  if (!rawSpec || typeof rawSpec !== 'object') {
    throw new Error(`Invalid scopeMapping entry for ${label}`);
  }
  const resolved = resolveScopeComponents(rawSpec);
  if (!resolved) {
    throw new Error(`Invalid scopeMapping entry for ${label}`);
  }
  return resolved;
}

function validateRepoEntry(rawRepo, accountMap) {
  if (!rawRepo || typeof rawRepo !== 'object') {
    throw new Error('Invalid config.repos entry: expected object');
  }
  const candidate = { ...rawRepo };
  const rawAcctId = rawRepo.githubAccountId !== undefined ? normalizeGithubAccountId(rawRepo.githubAccountId) : '';
  const acctInfo = rawAcctId ? accountMap.get(rawAcctId.toLowerCase()) || null : null;
  if (acctInfo && candidate.gitHost !== undefined && candidate.gitHost !== null && candidate.gitHost !== '') {
    const normHost = normalizeScopeGitHost(candidate.gitHost, { allowEmpty: false });
    if (!normHost || normHost !== acctInfo.host) {
      throw new Error(`Repo "${rawRepo.repo}" gitHost "${candidate.gitHost}" conflicts with githubAccount host "${acctInfo.host}"`);
    }
  } else if (acctInfo && !candidate.gitHost) {
    candidate.gitHost = acctInfo.host;
  }
  const scope = resolveScopeComponents(candidate);
  if (!scope) {
    throw new Error(`Invalid repository entry "${String(rawRepo.repo || rawRepo.slug || '')}" in v8 migration`);
  }
  const id = String(rawRepo.id || `repo:${scope.scopeKey}`).trim();
  if (FORBIDDEN_RAW_CHARS_RE.test(scope.gitHost)) {
    throw new Error(`Invalid gitHost in repo scopeKey "${scope.scopeKey}"`);
  }
  return { ...rawRepo, ...scope, id };
}

function validateSubEntry(rawSub, byScopeKey, byRepoLower, explicitSubMap, accountMap) {
  if (!rawSub || typeof rawSub !== 'object') {
    throw new Error('Invalid config.subscriptions entry: expected object');
  }
  const subId = String(rawSub.id || '').trim();
  if (!subId) {
    throw new Error('Invalid subscription entry: missing id during v8 migration');
  }
  const rawAcct = rawSub.githubAccountId !== undefined ? normalizeGithubAccountId(rawSub.githubAccountId) : '';
  if (rawSub.gitHost !== undefined && rawSub.gitHost !== null && rawSub.gitHost !== '') {
    const host = normalizeScopeGitHost(rawSub.gitHost, { allowEmpty: false });
    if (!host) throw new Error(`Invalid gitHost "${rawSub.gitHost}" on subscription "${subId}"`);
  }
  const explicitSubScope = explicitSubMap.get(subId) || null;
  const subParsedScope = rawSub.scopeKey ? assertValidScopeKey(rawSub.scopeKey) : null;
  const slug = normalizeRepoSlug(rawSub.repo || rawSub.slug || subParsedScope?.repo || '');
  if (!slug) {
    throw new Error(`Invalid repository slug "${String(rawSub.repo || '')}" on subscription "${subId}"`);
  }

  let parent = null;
  if (subParsedScope) {
    parent = byScopeKey.get(subParsedScope.scopeKey) || null;
  } else {
    const candidates = byRepoLower.get(slug.toLowerCase()) || [];
    if (candidates.length === 1) {
      parent = candidates[0];
    } else if (candidates.length >= 2) {
      const targetAcct = rawAcct ? rawAcct.toLowerCase() : '';
      const targetHost = rawSub.gitHost ? normalizeScopeGitHost(rawSub.gitHost, { allowEmpty: false }) : '';
      const narrowed = candidates.filter(
        (c) => (!targetAcct || c.accountId === targetAcct) && (!targetHost || c.gitHost === targetHost)
      );
      if (narrowed.length === 1 && (targetAcct || targetHost)) {
        parent = narrowed[0];
      } else {
        throw new Error(`Ambiguous parent repo "${slug}" for subscription "${subId}" across ${candidates.length} scopes`);
      }
    }
  }

  if (!parent) {
    if (explicitSubScope && explicitSubScope.repo.toLowerCase() === slug.toLowerCase()) {
      parent = explicitSubScope;
    } else {
      throw new Error(`Subscription "${subId}" (${slug}) is missing parent repo host/account context in config.repos`);
    }
  }

  if (subParsedScope && subParsedScope.scopeKey !== parent.scopeKey) {
    throw new Error(`Subscription "${subId}" scopeKey "${subParsedScope.scopeKey}" does not match parent "${parent.scopeKey}"`);
  }
  if (rawAcct && rawAcct.toLowerCase() !== String(parent.githubAccountId || '').toLowerCase()) {
    throw new Error(
      `Subscription "${subId}" githubAccountId "${rawAcct}" conflicts with parent repo githubAccountId "${parent.githubAccountId || '(default)'}"`
    );
  }
  const acctInfo = parent.githubAccountId ? accountMap.get(parent.githubAccountId.toLowerCase()) : null;
  if (acctInfo && acctInfo.host !== parent.gitHost) {
    throw new Error(`Subscription "${subId}" host "${parent.gitHost}" conflicts with account host "${acctInfo.host}"`);
  }
  return {
    ...rawSub,
    scopeKey: parent.scopeKey,
    gitHost: parent.gitHost,
    accountId: parent.accountId,
    repo: parent.repo,
    githubAccountId: rawAcct || parent.githubAccountId || '',
  };
}

export function buildV8MigrationContext({ configPath = '', cfg = null, scopeMapping = null } = {}) {
  let rawCfg = null;
  if (configPath && fs.existsSync(configPath)) {
    rawCfg = readJsonStrict(configPath);
  } else if (cfg && typeof cfg === 'object') {
    rawCfg = cfg;
  }

  const explicitRepos = new Map();
  if (scopeMapping?.repos && typeof scopeMapping.repos === 'object') {
    for (const [k, v] of Object.entries(scopeMapping.repos)) {
      const normKey = normalizeRepoSlug(k);
      const key = (normKey || k).toLowerCase();
      explicitRepos.set(key, coerceScopeEntry(v, `scopeMapping.repos[${k}]`));
    }
  }
  const explicitSubs = new Map();
  if (scopeMapping?.subscriptions && typeof scopeMapping.subscriptions === 'object') {
    for (const [k, v] of Object.entries(scopeMapping.subscriptions)) {
      explicitSubs.set(String(k).trim(), coerceScopeEntry(v, `scopeMapping.subscriptions[${k}]`));
    }
  }
  const explicitBlockers = new Map();
  if (scopeMapping?.blockedByRepos && typeof scopeMapping.blockedByRepos === 'object') {
    for (const [k, v] of Object.entries(scopeMapping.blockedByRepos)) {
      const normKey = normalizeRepoSlug(k);
      const key = (normKey || k).toLowerCase();
      explicitBlockers.set(key, coerceScopeEntry(v, `scopeMapping.blockedByRepos[${k}]`));
    }
  }

  const hasExplicitContext = Boolean(
    rawCfg || explicitRepos.size > 0 || explicitSubs.size > 0 || explicitBlockers.size > 0
  );

  const byScopeKey = new Map();
  const byRepoLower = new Map();
  const bySubId = new Map();
  const accountMap = resolveRawAccountMap(rawCfg?.githubAccounts);
  const seenRepoIds = new Set();

  const registerScope = (entry, { rejectCaseCollision = false } = {}) => {
    if (rejectCaseCollision && byScopeKey.has(entry.scopeKey)) {
      throw new Error(`Duplicate or case-colliding repository scopeKey "${entry.scopeKey}" in config.repos`);
    }
    if (!byScopeKey.has(entry.scopeKey)) {
      byScopeKey.set(entry.scopeKey, entry);
      const list = byRepoLower.get(entry.repo.toLowerCase()) || [];
      list.push(entry);
      byRepoLower.set(entry.repo.toLowerCase(), list);
    }
  };

  let upgradedConfig = null;
  if (rawCfg) {
    const upgradedRepos = [];
    for (const rawRepo of Array.isArray(rawCfg.repos) ? rawCfg.repos : []) {
      const repoEntry = validateRepoEntry(rawRepo, accountMap);
      if (seenRepoIds.has(repoEntry.id)) {
        throw new Error(`Duplicate repository id "${repoEntry.id}" in config.repos`);
      }
      seenRepoIds.add(repoEntry.id);
      registerScope(repoEntry, { rejectCaseCollision: true });
      upgradedRepos.push(repoEntry);
    }
    const upgradedSubs = [];
    for (const rawSub of Array.isArray(rawCfg.subscriptions) ? rawCfg.subscriptions : []) {
      const subEntry = validateSubEntry(rawSub, byScopeKey, byRepoLower, explicitSubs, accountMap);
      bySubId.set(String(subEntry.id).trim(), {
        scopeKey: subEntry.scopeKey,
        gitHost: subEntry.gitHost,
        accountId: subEntry.accountId,
        githubAccountId: subEntry.githubAccountId || '',
        repo: subEntry.repo,
      });
      upgradedSubs.push(subEntry);
    }
    upgradedConfig = {
      ...rawCfg,
      repos: upgradedRepos,
      subscriptions: upgradedSubs,
    };
  }

  for (const [subId, entry] of explicitSubs.entries()) {
    if (!bySubId.has(subId)) bySubId.set(subId, entry);
    registerScope(entry);
  }
  for (const entry of explicitRepos.values()) {
    registerScope(entry);
  }

  const resolveRepoScope = (rawRepo, { tableName = 'unknown', subscriptionId = '' } = {}) => {
    const subId = String(subscriptionId || '').trim();
    const rawStr = String(rawRepo || '').trim();
    const parsed = parseScopeKey(rawStr);
    if (parsed) {
      return {
        scopeKey: parsed.scopeKey,
        gitHost: parsed.gitHost,
        accountId: parsed.accountId,
        githubAccountId: parsed.isDefaultAccount ? '' : parsed.accountId,
        repo: parsed.repo,
      };
    }
    const normSlug = normalizeRepoSlug(rawStr);
    if (!normSlug) {
      throw new Error(`Cannot migrate "${tableName}": invalid repo slug "${rawStr}"`);
    }
    const slugLower = normSlug.toLowerCase();

    if (subId && bySubId.has(subId)) {
      const subEntry = bySubId.get(subId);
      if (subEntry.repo.toLowerCase() !== slugLower) {
        throw new Error(
          `Cannot migrate "${tableName}": subscription "${subId}" repo "${subEntry.repo}" conflicts with row repo "${normSlug}"`
        );
      }
      return subEntry;
    }

    if (explicitRepos.has(slugLower)) {
      return explicitRepos.get(slugLower);
    }
    const matches = byRepoLower.get(slugLower) || [];
    if (matches.length === 1) {
      return matches[0];
    }
    if (matches.length >= 2) {
      throw new Error(
        `Cannot migrate "${tableName}": repo "${normSlug}" is ambiguous across scopes (${matches.map((m) => m.scopeKey).join(', ')})`
      );
    }
    throw new Error(
      `Cannot migrate "${tableName}": missing deterministic scopeKey mapping for "${normSlug}". Run "dispatch.mjs db prune-orphans --dry-run" to inspect orphan rows.`
    );
  };

  const resolveSubscriptionOnly = (subscriptionId) => {
    const subId = String(subscriptionId || '').trim();
    if (subId && bySubId.has(subId)) {
      return bySubId.get(subId);
    }
    return null;
  };

  const resolveBlockerScope = (rawBlockedByRepo) => {
    const rawStr = String(rawBlockedByRepo || '').trim();
    const parsed = parseScopeKey(rawStr);
    if (parsed) return parsed.scopeKey;
    const normSlug = normalizeRepoSlug(rawStr);
    if (!normSlug) {
      throw new Error(`Cannot migrate "issue_dependencies": invalid blocked_by_repo "${rawStr}"`);
    }
    const slugLower = normSlug.toLowerCase();
    if (explicitBlockers.has(slugLower)) {
      return explicitBlockers.get(slugLower).scopeKey;
    }
    if (explicitRepos.has(slugLower)) {
      return explicitRepos.get(slugLower).scopeKey;
    }
    const matches = byRepoLower.get(slugLower) || [];
    if (matches.length >= 2) {
      throw new Error(
        `Cannot migrate "issue_dependencies": blocked_by_repo "${normSlug}" is ambiguous across ${matches.length} configured scopes`
      );
    }
    if (matches.length === 1) {
      return matches[0].scopeKey;
    }
    return `${DEFAULT_GIT_HOST}|${DEFAULT_SCOPE_ACCOUNT_ID}|${slugLower}`;
  };

  return {
    hasExplicitContext,
    upgradedConfig,
    resolveRepoScope,
    resolveSubscriptionOnly,
    resolveBlockerScope,
  };
}

export function assertWalCheckpointClean(conn, dbPath, { operation = 'Schema v8 migration' } = {}) {
  if (!dbPath || dbPath === ':memory:' || !fs.existsSync(dbPath)) return;
  const row = conn.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  if (Number(row?.busy || 0) > 0) {
    throw new Error(
      `${operation} aborted: PRAGMA wal_checkpoint(TRUNCATE) reported busy=${row.busy}. Close other DB connections before proceeding.`
    );
  }
}

export function writePrivateBackup(srcPath, destPath) {
  fs.copyFileSync(srcPath, destPath);
  fs.chmodSync(destPath, 0o600);
}

export function runWithConfigLockIfPresent(configPath, fn) {
  const stagedPath = getStagedConfigPath(configPath);
  if (configPath && (fs.existsSync(configPath) || (stagedPath && fs.existsSync(stagedPath)))) {
    return withConfigLockSync(fn, { configPath, timeoutMs: 15_000 });
  }
  return fn();
}

export function ensureV8CrashSafeVersion(conn) {
  return readUserVersion(conn);
}
