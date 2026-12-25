import type {
  AppState,
  DispatchLogItem,
  FactoryConfigDriftInfo,
  IdentityMismatchEntry,
  RepoConfig,
  SubscriptionConfig,
  TaskItem,
} from '@/types';

export interface ParsedScopeKeyUi {
  scopeKey: string;
  gitHost: string;
  accountId: string;
  repo: string;
}

export interface ScopeLike {
  scopeKey?: string;
  scope_key?: string;
  gitHost?: string;
  git_host?: string;
  accountId?: string;
  account_id?: string;
  githubAccountId?: string;
  repo?: string;
}

export function parseScopeKeyUi(raw = ''): ParsedScopeKeyUi | null {
  const s = String(raw || '').trim();
  if (!s) return null;
  const parts = s.split('|');
  if (parts.length !== 3) return null;
  const [gitHost, accountId, repo] = parts;
  if (!gitHost || !accountId || !repo || !repo.includes('/')) return null;
  return { scopeKey: s, gitHost, accountId, repo };
}

export function resolveEntryScopeKey(entry: ScopeLike | null | undefined): string {
  if (!entry || typeof entry !== 'object') return '';
  const explicit = String(entry.scopeKey || entry.scope_key || '').trim();
  if (explicit) return explicit;
  const rawRepo = String(entry.repo || '').trim();
  if (!rawRepo) return '';
  const direct = parseScopeKeyUi(rawRepo);
  if (direct) return direct.scopeKey;
  const host = String(entry.gitHost || entry.git_host || 'github.com').trim().toLowerCase() || 'github.com';
  const acct =
    String(entry.accountId || entry.account_id || entry.githubAccountId || 'default')
      .trim()
      .toLowerCase() || 'default';
  return `${host}|${acct}|${rawRepo.toLowerCase()}`;
}

export function isAmbiguousRepoSlug(repos: RepoConfig[] | undefined, repoSlug = ''): boolean {
  const slugLower = String(repoSlug || '').trim().toLowerCase();
  if (!slugLower || !Array.isArray(repos)) return false;
  let count = 0;
  for (const r of repos) {
    if (String(r?.repo || '').trim().toLowerCase() === slugLower) {
      count += 1;
      if (count >= 2) return true;
    }
  }
  return false;
}

export function matchesRepoScope(
  entry: ScopeLike | null | undefined,
  targetScopeKey = '',
  targetRepo = '',
  isAmbiguous = false
): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const cleanTargetScope = String(targetScopeKey || '').trim();
  const explicitEntryScope = String(entry.scopeKey || entry.scope_key || '').trim();
  if (cleanTargetScope && explicitEntryScope) {
    return explicitEntryScope === cleanTargetScope;
  }
  if (cleanTargetScope && isAmbiguous) {
    const derived = resolveEntryScopeKey(entry);
    return Boolean(derived && derived === cleanTargetScope);
  }
  const cleanRepo = String(targetRepo || parseScopeKeyUi(cleanTargetScope)?.repo || '')
    .trim()
    .toLowerCase();
  if (!cleanRepo) return false;
  return String(entry.repo || '').trim().toLowerCase() === cleanRepo;
}

export function resolveActiveScopeKey(
  next: Pick<
    AppState,
    'config' | 'initialFocus' | 'workspaceContext' | 'sessionRepo' | 'sessionScopeKey' | 'currentConversationId'
  >,
  currentActiveScopeKey = ''
): string {
  const repos = Array.isArray(next?.config?.repos) ? next.config.repos : [];
  if (repos.length === 0) return '';

  const byScopeKey = new Map<string, RepoConfig>();
  const byRepoLower = new Map<string, RepoConfig[]>();
  for (const r of repos) {
    if (!r?.repo) continue;
    const sk = resolveEntryScopeKey(r);
    if (!sk) continue;
    byScopeKey.set(sk, r);
    const slugLower = String(r.repo).trim().toLowerCase();
    const list = byRepoLower.get(slugLower) || [];
    list.push(r);
    byRepoLower.set(slugLower, list);
  }

  const wsLocal = String(next?.workspaceContext?.localPath || '').trim();
  const matchCandidate = (raw = ''): string => {
    const val = String(raw || '').trim();
    if (!val) return '';
    if (byScopeKey.has(val)) return val;
    const matches = byRepoLower.get(val.toLowerCase()) || [];
    if (matches.length === 1) return resolveEntryScopeKey(matches[0]);
    if (matches.length >= 2 && wsLocal) {
      const byPath = matches.filter((m) => String(m.localPath || '').trim() === wsLocal);
      if (byPath.length === 1) return resolveEntryScopeKey(byPath[0]);
    }
    return '';
  };

  const convId = String(next?.currentConversationId || '').trim();
  const subScopes: string[] = [];
  if (convId) {
    for (const sub of next?.config?.subscriptions || []) {
      if (!sub?.repo) continue;
      const sk = matchCandidate(sub.scopeKey || '') || matchCandidate(sub.repo);
      if (!sk || !byScopeKey.has(sk)) continue;
      const matchedDirect = sub.conversationId === convId;
      const matchedPool =
        sub.routeMode === 'pool' &&
        Array.isArray(sub.poolMembers) &&
        sub.poolMembers.some((m) => m?.conversationId === convId);
      if ((matchedDirect || matchedPool) && !subScopes.includes(sk)) {
        subScopes.push(sk);
      }
    }
  }
  const boundSubScope =
    subScopes.length > 0
      ? (wsLocal && subScopes.find((sk) => String(byScopeKey.get(sk)?.localPath || '').trim() === wsLocal)) ||
        (next?.workspaceContext?.scopeKey && subScopes.includes(next.workspaceContext.scopeKey)
          ? next.workspaceContext.scopeKey
          : '') ||
        (next?.workspaceContext?.repo &&
          subScopes.find(
            (sk) =>
              String(byScopeKey.get(sk)?.repo || '').toLowerCase() ===
              String(next.workspaceContext?.repo || '').toLowerCase()
          )) ||
        subScopes[0]
      : '';

  const wsScope =
    convId && next?.workspaceContext
      ? matchCandidate(next.workspaceContext.scopeKey || '') ||
        (wsLocal
          ? (() => {
              const pathMatches = repos.filter((r) => String(r?.localPath || '').trim() === wsLocal);
              return pathMatches.length === 1 ? resolveEntryScopeKey(pathMatches[0]) : '';
            })()
          : '') ||
        matchCandidate(next.workspaceContext.repo || '')
      : '';

  const candidates = [
    next?.initialFocus?.scopeKey,
    next?.initialFocus?.repo,
    currentActiveScopeKey,
    next?.sessionScopeKey,
    next?.sessionRepo,
    boundSubScope,
    wsScope,
  ];
  for (const candidate of candidates) {
    const resolved = matchCandidate(candidate || '');
    if (resolved && byScopeKey.has(resolved)) {
      return resolved;
    }
  }
  return '';
}

export function resolveActiveRepoFromScope(
  next: Pick<
    AppState,
    'config' | 'initialFocus' | 'workspaceContext' | 'sessionRepo' | 'sessionScopeKey' | 'currentConversationId'
  >,
  currentActiveRepo = ''
): string {
  const sk = resolveActiveScopeKey(next, currentActiveRepo);
  if (!sk) return '';
  const match = (next?.config?.repos || []).find((r) => resolveEntryScopeKey(r) === sk);
  return match?.repo || parseScopeKeyUi(sk)?.repo || '';
}

export function resolveStateScopeKey(
  state: AppState | null | undefined,
  scopeKeyOrRepo: string
): string {
  const raw = String(scopeKeyOrRepo || '').trim();
  if (!raw) return '';
  if (parseScopeKeyUi(raw)) return raw;
  const matches = (state?.config?.repos || []).filter(
    (r) => String(r?.repo || '').trim().toLowerCase() === raw.toLowerCase()
  );
  if (matches.length === 1) {
    return resolveEntryScopeKey(matches[0]);
  }
  return '';
}

export function extractScopedMapValue<T>(
  map: Record<string, T> | undefined,
  scopeKeyOrRepo: string,
  state?: AppState | null
): T | undefined {
  if (!map || typeof map !== 'object') return undefined;
  const raw = String(scopeKeyOrRepo || '').trim();
  if (!raw) return undefined;
  if (Object.prototype.hasOwnProperty.call(map, raw)) {
    return map[raw];
  }
  const parsed = parseScopeKeyUi(raw);
  if (!parsed && state) {
    const sk = resolveStateScopeKey(state, raw);
    if (sk && Object.prototype.hasOwnProperty.call(map, sk)) {
      return map[sk];
    }
  }
  if (parsed && state && !isAmbiguousRepoSlug(state.config?.repos, parsed.repo)) {
    const matchedRepo = (state.config?.repos || []).find(
      (r) => String(r?.repo || '').trim().toLowerCase() === parsed.repo
    );
    const repoKey = matchedRepo?.repo || parsed.repo;
    if (Object.prototype.hasOwnProperty.call(map, repoKey)) {
      return map[repoKey];
    }
  }
  return undefined;
}

export interface ScopedWorkspaceSlice {
  activeRepoConfig: RepoConfig | null;
  effectiveScopeKey: string;
  isAmbiguous: boolean;
  activeSubs: SubscriptionConfig[];
  activeTasks: TaskItem[];
  activeOccupancies: NonNullable<AppState['occupancies']>;
  activeDispatchLogs: DispatchLogItem[];
  activeIdentityMismatches: Record<string, IdentityMismatchEntry>;
  activeFactoryDrift?: FactoryConfigDriftInfo;
  activeWorkspaceLocalPath: string;
}

export function deriveScopedWorkspaceSlice(
  state: AppState | null | undefined,
  activeScopeKey: string,
  activeRepo: string
): ScopedWorkspaceSlice {
  const repos = state?.config?.repos || [];
  const activeRepoConfig = activeScopeKey
    ? repos.find((r) => resolveEntryScopeKey(r) === activeScopeKey) || null
    : activeRepo
      ? repos.find((r) => r.repo === activeRepo) || null
      : null;
  const effectiveScopeKey = resolveEntryScopeKey(activeRepoConfig) || activeScopeKey;
  const targetRepo = activeRepoConfig?.repo || activeRepo;
  const isAmbig = isAmbiguousRepoSlug(repos, targetRepo);
  const subs = (state?.config?.subscriptions || []).filter((s) =>
    matchesRepoScope(s, effectiveScopeKey, targetRepo, isAmbig)
  );
  const tasks = (state?.tasks || []).filter((t) =>
    matchesRepoScope(t, effectiveScopeKey, targetRepo, isAmbig)
  );
  const occupancies = (state?.occupancies || []).filter((o) =>
    matchesRepoScope(o, effectiveScopeKey, targetRepo, isAmbig)
  );
  const dispatchLogs = (state?.dispatchLogs || []).filter((l) =>
    matchesRepoScope(l, effectiveScopeKey, targetRepo, isAmbig)
  );
  const activeIdentityMismatches =
    extractScopedMapValue(state?.identityMismatches, effectiveScopeKey || targetRepo, state) || {};
  const activeFactoryDrift = extractScopedMapValue(
    state?.factoryConfigDrift,
    effectiveScopeKey || targetRepo,
    state
  );
  const ws = state?.workspaceContext;
  let activeWorkspaceLocalPath = '';
  if (ws && targetRepo) {
    if (ws.scopeKey) {
      activeWorkspaceLocalPath = ws.scopeKey === effectiveScopeKey ? ws.localPath || '' : '';
    } else if (ws.repo === targetRepo) {
      if (!isAmbig || (activeRepoConfig?.localPath && ws.localPath === activeRepoConfig.localPath)) {
        activeWorkspaceLocalPath = ws.localPath || '';
      }
    }
  }
  return {
    activeRepoConfig,
    effectiveScopeKey,
    isAmbiguous: isAmbig,
    activeSubs: subs,
    activeTasks: tasks,
    activeOccupancies: occupancies,
    activeDispatchLogs: dispatchLogs,
    activeIdentityMismatches,
    activeFactoryDrift,
    activeWorkspaceLocalPath,
  };
}

export function resolveFactoryInitTarget(
  factoryInitRepo: string,
  subscriptions: SubscriptionConfig[] = []
): { repo: string; scopeKey: string; hasExistingSubs: boolean } {
  const parsed = parseScopeKeyUi(factoryInitRepo);
  const repo = parsed ? parsed.repo : factoryInitRepo;
  const scopeKey = parsed ? parsed.scopeKey : '';
  const hasExistingSubs = subscriptions.some((s) =>
    scopeKey ? resolveEntryScopeKey(s) === scopeKey : s.repo === repo
  );
  return { repo, scopeKey, hasExistingSubs };
}
