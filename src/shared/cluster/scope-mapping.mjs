import fs from 'node:fs';
import { parseScopeKey, resolveScopeComponents } from '../scope-key.mjs';
import { normalizeScopeMappingEntry, normalizeScopeMappings } from './discovery-config.mjs';
import { stripTopFrontmatterGhAccount } from './remote-task-envelope.mjs';

export { normalizeScopeMappingEntry, normalizeScopeMappings };

const isPlainObject = (val) => Boolean(val && typeof val === 'object' && !Array.isArray(val));

/**
 * Verify a configured `localPath` via `fs.realpathSync` and confirm it resolves to a directory.
 */
export function validateLocalRepoDirectory(localPath) {
  const trimmed = typeof localPath === 'string' ? localPath.trim() : '';
  if (!trimmed) {
    return { ok: false, realPath: '', reason: 'missing_local_path' };
  }
  try {
    const realPath = fs.realpathSync(trimmed);
    const st = fs.statSync(realPath);
    if (!st.isDirectory()) {
      return { ok: false, realPath: '', reason: 'not_a_directory' };
    }
    return { ok: true, realPath, reason: '' };
  } catch {
    return { ok: false, realPath: '', reason: 'directory_unavailable' };
  }
}

function resolveLocalAccountInfo(repoEntry, parsedLocal) {
  const rawGhAcct =
    typeof repoEntry?.githubAccountId === 'string' ? repoEntry.githubAccountId.trim() : '';
  const explicitAcct =
    rawGhAcct && rawGhAcct.toLowerCase() !== 'default'
      ? rawGhAcct
      : parsedLocal.accountId && parsedLocal.accountId !== 'default'
        ? parsedLocal.accountId
        : '';
  return {
    localAccountId: explicitAcct || 'default',
    ghAccountId: explicitAcct,
  };
}

function indexLocalRepos(localRepos) {
  const byScopeKey = new Map();
  for (const r of Array.isArray(localRepos) ? localRepos : []) {
    if (!isPlainObject(r)) continue;
    let scopeKey = '';
    try {
      const rawSk = typeof r.scopeKey === 'string' ? r.scopeKey.trim() : '';
      scopeKey = rawSk ? parseScopeKey(rawSk)?.scopeKey || '' : resolveScopeComponents(r)?.scopeKey || '';
    } catch {
      scopeKey = '';
    }
    if (!scopeKey) continue;
    const parsed = parseScopeKey(scopeKey);
    if (!parsed) continue;
    if (!byScopeKey.has(scopeKey)) {
      byScopeKey.set(scopeKey, { repoEntry: r, parsed, scopeKey });
    }
  }
  return byScopeKey;
}

/**
 * Resolve the local authorized repository and account for a claimed remote dispatch (Fail-Closed).
 * Priority 1: Explicit `(clusterId, remoteScopeKey) -> localScopeKey` mapping.
 * Priority 2: Unique `gitHost + repoSlug` match across enabled local `cfg.repos` with valid `localPath`.
 * Returns `UNCONFIGURED_LOCAL_SCOPE` (0 matches or invalid/disabled target) or
 * `AMBIGUOUS_LOCAL_SCOPE` (>= 2 distinct local scopes matching same repo).
 */
export function resolveLocalScopeForRemoteDispatch({
  clusterId = '',
  remoteScopeKey = '',
  gitHost = '',
  repo = '',
  scopeMappings = [],
  localRepos = [],
  isControlLocal = false,
} = {}) {
  const cleanRemoteScope = String(remoteScopeKey || '').trim();
  if (isControlLocal) {
    return {
      ok: true,
      mode: 'control_local',
      localScopeKey: cleanRemoteScope,
      localPath: '',
      localAccountId: '',
      ghAccountId: '',
      repo: null,
    };
  }

  const parsedRemote = parseScopeKey(cleanRemoteScope);
  const targetHost = parsedRemote?.gitHost || String(gitHost || '').trim().toLowerCase();
  const targetRepo = parsedRemote?.repo || String(repo || '').trim().toLowerCase();
  const canonicalRemoteScope = parsedRemote?.scopeKey || cleanRemoteScope;
  if (!canonicalRemoteScope || !targetHost || !targetRepo) {
    return {
      ok: false,
      code: 'UNCONFIGURED_LOCAL_SCOPE',
      detail: 'UNCONFIGURED_LOCAL_SCOPE: Invalid or missing remote scopeKey',
    };
  }

  const cleanClusterId = String(clusterId || '').trim();
  const repoByScope = indexLocalRepos(localRepos);

  // Priority 1: Explicit (clusterId, remoteScopeKey) -> localScopeKey mapping
  const mappings = Array.isArray(scopeMappings) ? scopeMappings : [];
  const explicitMatch = cleanClusterId
    ? mappings.find(
        (m) =>
          isPlainObject(m) &&
          String(m.clusterId || '').trim() === cleanClusterId &&
          String(m.remoteScopeKey || '').trim() === canonicalRemoteScope
      )
    : null;

  if (explicitMatch) {
    const targetLocalScope = String(explicitMatch.localScopeKey || '').trim();
    const record = repoByScope.get(targetLocalScope);
    if (!record || record.repoEntry.enabled === false) {
      return {
        ok: false,
        code: 'UNCONFIGURED_LOCAL_SCOPE',
        detail: 'UNCONFIGURED_LOCAL_SCOPE: Mapped local repository is missing or disabled',
      };
    }
    if (record.parsed.gitHost !== targetHost || record.parsed.repo !== targetRepo) {
      return {
        ok: false,
        code: 'UNCONFIGURED_LOCAL_SCOPE',
        detail: 'UNCONFIGURED_LOCAL_SCOPE: Mapped local scope does not match remote repository',
      };
    }
    const dirCheck = validateLocalRepoDirectory(record.repoEntry.localPath);
    if (!dirCheck.ok) {
      return {
        ok: false,
        code: 'UNCONFIGURED_LOCAL_SCOPE',
        detail: 'UNCONFIGURED_LOCAL_SCOPE: Mapped local repository directory does not exist',
      };
    }
    const acct = resolveLocalAccountInfo(record.repoEntry, record.parsed);
    return {
      ok: true,
      mode: 'explicit',
      localScopeKey: record.scopeKey,
      localPath: dirCheck.realPath,
      localAccountId: acct.localAccountId,
      ghAccountId: acct.ghAccountId,
      repo: record.repoEntry,
    };
  }

  // Priority 2: Unique enabled local repository matching (gitHost, repoSlug) with valid directory
  const candidates = [];
  for (const record of repoByScope.values()) {
    if (record.repoEntry.enabled === false) continue;
    if (record.parsed.gitHost !== targetHost || record.parsed.repo !== targetRepo) continue;
    const dirCheck = validateLocalRepoDirectory(record.repoEntry.localPath);
    if (!dirCheck.ok) continue;
    candidates.push({ ...record, realPath: dirCheck.realPath });
  }

  if (candidates.length === 0) {
    return {
      ok: false,
      code: 'UNCONFIGURED_LOCAL_SCOPE',
      detail: 'UNCONFIGURED_LOCAL_SCOPE: No authorized local repository matches remote scope',
    };
  }
  if (candidates.length >= 2) {
    return {
      ok: false,
      code: 'AMBIGUOUS_LOCAL_SCOPE',
      detail:
        'AMBIGUOUS_LOCAL_SCOPE: Multiple authorized local scopes match remote repository; configure an explicit scope mapping',
    };
  }

  const chosen = candidates[0];
  const acct = resolveLocalAccountInfo(chosen.repoEntry, chosen.parsed);
  return {
    ok: true,
    mode: 'unique_fallback',
    localScopeKey: chosen.scopeKey,
    localPath: chosen.realPath,
    localAccountId: acct.localAccountId,
    ghAccountId: acct.ghAccountId,
    repo: chosen.repoEntry,
  };
}

/**
 * Reverse-lookup candidate `remoteScopeKey[]` for a local `localScopeKey` on a Thin Client.
 * Used by `ui_claim_pending_dispatch` when remote and local account scopes differ.
 */
export function findRemoteScopeKeysForLocalScope({
  clusterId = '',
  localScopeKey = '',
  scopeMappings = [],
  remoteRepos = [],
} = {}) {
  const cleanLocal = String(localScopeKey || '').trim();
  const parsedLocal = parseScopeKey(cleanLocal);
  const canonicalLocal = parsedLocal?.scopeKey || cleanLocal;
  if (!canonicalLocal) return [];

  const cleanClusterId = String(clusterId || '').trim();
  const explicit = [];
  const seen = new Set();
  for (const m of Array.isArray(scopeMappings) ? scopeMappings : []) {
    if (!isPlainObject(m)) continue;
    if (cleanClusterId && String(m.clusterId || '').trim() !== cleanClusterId) continue;
    if (String(m.localScopeKey || '').trim() !== canonicalLocal) continue;
    const remoteSk = String(m.remoteScopeKey || '').trim();
    if (remoteSk && !seen.has(remoteSk)) {
      seen.add(remoteSk);
      explicit.push(remoteSk);
    }
  }
  if (explicit.length > 0) {
    return explicit;
  }

  const remoteList = Array.isArray(remoteRepos) ? remoteRepos : [];
  if (remoteList.some((r) => String(r?.scopeKey || '').trim() === canonicalLocal)) {
    return [canonicalLocal];
  }
  if (parsedLocal) {
    const repoMatches = remoteList
      .filter((r) => {
        const p = parseScopeKey(String(r?.scopeKey || '').trim());
        return p && p.gitHost === parsedLocal.gitHost && p.repo === parsedLocal.repo;
      })
      .map((r) => String(r.scopeKey).trim());
    const uniqueMatches = [...new Set(repoMatches)];
    if (uniqueMatches.length === 1) {
      return uniqueMatches;
    }
  }
  return [canonicalLocal];
}

/**
 * Rewrite only the top `--- ... ---` frontmatter `gh_account:` line on a Thin Client.
 * Explicit non-default accounts write `gh_account: <localAccountId>`; `'default'` omits the line.
 * Body text outside top frontmatter is never modified.
 */
export function rewritePromptForLocalScope(rawPrompt = '', resolvedScope = null) {
  const stripped = stripTopFrontmatterGhAccount(rawPrompt);
  const ghAcct = String(resolvedScope?.ghAccountId || '').trim();
  if (!ghAcct || ghAcct.toLowerCase() === 'default') {
    return stripped;
  }
  const match = stripped.match(/^---\r?\n([\s\S]*?)\r?\n---(\r?\n[\s\S]*)?$/);
  if (!match) return stripped;
  const fmLines = match[1].split(/\r?\n/).filter((line) => line !== '');
  fmLines.push(`gh_account: ${ghAcct}`);
  const tail = match[2] ?? '';
  return `---\n${fmLines.join('\n')}\n---${tail}`;
}

/**
 * Shared Thin Client dispatch resolution and prompt rewriting for `remote-dispatch-worker` and `pane.mjs`.
 */
export function prepareRemoteDispatchExecution({
  dispatch,
  clientState = null,
  localNodeId = '',
  scopeMappings = [],
  localRepos = [],
  getScopeMappings = null,
  getLocalRepos = null,
} = {}) {
  const effectiveMappings =
    typeof getScopeMappings === 'function' ? getScopeMappings() : scopeMappings;
  const effectiveRepos = typeof getLocalRepos === 'function' ? getLocalRepos() : localRepos;
  const centerNodeId = String(clientState?.centerNodeId || '').trim();
  const effectiveLocalNodeId = String(localNodeId || clientState?.localNodeId || '').trim();
  const isControlLocal = Boolean(
    centerNodeId && effectiveLocalNodeId && centerNodeId === effectiveLocalNodeId
  );
  const resolved = resolveLocalScopeForRemoteDispatch({
    clusterId: String(clientState?.clusterId || '').trim(),
    remoteScopeKey: dispatch?.scopeKey || '',
    gitHost: dispatch?.gitHost || '',
    repo: dispatch?.repo || '',
    scopeMappings: Array.isArray(effectiveMappings) ? effectiveMappings : [],
    localRepos: Array.isArray(effectiveRepos) ? effectiveRepos : [],
    isControlLocal,
  });
  if (!resolved.ok) {
    return {
      ok: false,
      code: resolved.code,
      detail: resolved.detail,
    };
  }
  const prompt = isControlLocal
    ? String(dispatch?.prompt || '')
    : rewritePromptForLocalScope(dispatch?.prompt || '', resolved);
  return {
    ok: true,
    resolved,
    prompt,
    localScopeKey: resolved.localScopeKey,
    localPath: resolved.localPath,
    localAccountId: resolved.localAccountId,
  };
}
