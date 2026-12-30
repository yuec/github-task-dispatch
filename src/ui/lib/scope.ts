import type {
  AppState,
  DispatchLogItem,
  FactoryConfigDriftInfo,
  IdentityMismatchEntry,
  PendingRebindRecord,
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
  const gitHost = parts[0].trim().toLowerCase();
  const accountId = parts[1].trim().toLowerCase();
  const repo = parts[2].trim().toLowerCase();
  if (!gitHost || !accountId || !repo || !repo.includes('/')) return null;
  return { scopeKey: `${gitHost}|${accountId}|${repo}`, gitHost, accountId, repo };
}

export function matchesFlowResponseTarget(
  res: { repo?: string; scopeKey?: string } | null | undefined,
  targetGuard = ''
): boolean {
  const guard = String(targetGuard || '').trim();
  if (!guard) return true;
  const parsed = parseScopeKeyUi(guard);
  const expectedRepo = parsed ? parsed.repo : guard.toLowerCase();
  const expectedScope = parsed ? parsed.scopeKey : '';
  if (expectedScope && res?.scopeKey && String(res.scopeKey).trim().toLowerCase() !== expectedScope) {
    return false;
  }
  if (res?.repo && String(res.repo).trim().toLowerCase() !== expectedRepo) {
    return false;
  }
  return true;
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
  _isAmbiguous = false
): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const cleanTargetScope =
    parseScopeKeyUi(targetScopeKey)?.scopeKey || String(targetScopeKey || '').trim().toLowerCase();
  if (cleanTargetScope) {
    const derived = resolveEntryScopeKey(entry).toLowerCase();
    return Boolean(derived && derived === cleanTargetScope);
  }
  const cleanRepo = String(targetRepo || '')
    .trim()
    .toLowerCase();
  if (!cleanRepo) return false;
  return String(entry.repo || '').trim().toLowerCase() === cleanRepo;
}

export function resolveActiveScopeKey(
  next: Pick<
    AppState,
    'config' | 'initialFocus' | 'workspaceContext' | 'sessionRepo' | 'sessionScopeKey' | 'currentConversationId'
  > &
    Partial<Pick<AppState, 'activeScopeKey' | 'scopeKey'>>,
  currentActiveScopeKey = '',
  opts: { fromPoll?: boolean } = {}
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
      const explicitSubScope = String(sub.scopeKey || '').trim();
      const sk = explicitSubScope
        ? byScopeKey.has(explicitSubScope)
          ? explicitSubScope
          : ''
        : matchCandidate(sub.repo);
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

  const explicitWsScope = String(next?.workspaceContext?.scopeKey || '').trim();
  const wsScope =
    convId && next?.workspaceContext
      ? explicitWsScope
        ? byScopeKey.has(explicitWsScope)
          ? explicitWsScope
          : ''
        : (wsLocal
            ? (() => {
                const pathMatches = repos.filter((r) => String(r?.localPath || '').trim() === wsLocal);
                return pathMatches.length === 1 ? resolveEntryScopeKey(pathMatches[0]) : '';
              })()
            : '') || matchCandidate(next.workspaceContext.repo || '')
      : '';

  const focusCandidate = String(next?.initialFocus?.scopeKey || '').trim()
    ? next?.initialFocus?.scopeKey
    : next?.initialFocus?.repo;
  const sessionCandidate = String(next?.sessionScopeKey || '').trim()
    ? next?.sessionScopeKey
    : next?.sessionRepo;
  const resolvedFocus = matchCandidate(focusCandidate || '');
  if (resolvedFocus && byScopeKey.has(resolvedFocus)) {
    return resolvedFocus;
  }

  const explicitTarget = String(next?.activeScopeKey || next?.scopeKey || '').trim();
  const resolvedExplicit = matchCandidate(explicitTarget);
  const resolvedCurrent = matchCandidate(currentActiveScopeKey || '');
  const resolvedSession = matchCandidate(sessionCandidate || '');
  const wsConflictsExplicit = Boolean(resolvedExplicit && wsScope && wsScope !== resolvedExplicit);
  const explicitConfirmed = Boolean(
    resolvedExplicit &&
      byScopeKey.has(resolvedExplicit) &&
      !wsConflictsExplicit &&
      (!opts.fromPoll ||
        !resolvedCurrent ||
        wsScope === resolvedExplicit ||
        resolvedSession === resolvedExplicit ||
        boundSubScope === resolvedExplicit)
  );

  const candidates = [
    explicitConfirmed ? resolvedExplicit : '',
    currentActiveScopeKey,
    sessionCandidate,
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
  const parsed = parseScopeKeyUi(raw);
  if (parsed) return parsed.scopeKey;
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
  if (parsed && Object.prototype.hasOwnProperty.call(map, parsed.scopeKey)) {
    return map[parsed.scopeKey];
  }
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
  activePendingRebinds: PendingRebindRecord[];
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
  const cleanEffectiveScope =
    parseScopeKeyUi(effectiveScopeKey)?.scopeKey || String(effectiveScopeKey || '').trim().toLowerCase();
  const cleanTargetRepo = String(targetRepo || '').trim().toLowerCase();
  const activePendingRebinds = (state?.pendingRebinds || []).filter((p) => {
    if (!p || typeof p !== 'object') return false;
    const pScope = parseScopeKeyUi(p.scopeKey)?.scopeKey || String(p.scopeKey || '').trim().toLowerCase();
    if (cleanEffectiveScope) return Boolean(pScope && pScope === cleanEffectiveScope);
    if (!isAmbig && cleanTargetRepo) {
      return (parseScopeKeyUi(pScope)?.repo || '') === cleanTargetRepo;
    }
    return false;
  });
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
    activePendingRebinds,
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

export type EmptySubsViewMode =
  | 'team_office'
  | 'thin_client_offline'
  | 'thin_client_loading'
  | 'mode_setup';

/**
 * Return true when Thin Client is currently in an offline / readonly snapshot state.
 */
export function isThinClientOfflineState(state: AppState | null | undefined): boolean {
  return Boolean(
    state &&
      state.controlMode === 'thin-client' &&
      (state.connectionState === 'control_offline' || Boolean(state.readonlySnapshot))
  );
}

/**
 * Return true when an online Thin Client is connected to a Center currently in
 * a guard state (`fenced_standby` or `split_brain_conflict`).
 */
export function isRemoteCenterFenced(
  state:
    | Pick<AppState, 'controlMode' | 'connectionState' | 'readonlySnapshot' | 'clusterRole'>
    | {
        controlMode?: string;
        connectionState?: string;
        readonlySnapshot?: boolean;
        clusterRole?: string;
      }
    | null
    | undefined
): boolean {
  return Boolean(
    state &&
      state.controlMode === 'thin-client' &&
      state.connectionState !== 'control_offline' &&
      !state.readonlySnapshot &&
      (state.clusterRole === 'fenced_standby' || state.clusterRole === 'split_brain_conflict')
  );
}

/**
 * Return true when remote business write operations in the UI must be locked
 * (readonly snapshot, control_offline, or online remote fenced Center).
 */
export function isUiWriteLocked(state: AppState | null | undefined): boolean {
  return Boolean(
    state?.readonlySnapshot ||
      state?.connectionState === 'control_offline' ||
      isRemoteCenterFenced(state)
  );
}

function isFinitePositiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * Monotonic snapshot guard for `applyNextState`: reject a strictly older healthy
 * snapshot (`next.lastSyncedAt < prev.lastSyncedAt`) when the UI is already in
 * an online Thin Client remote-fenced state, while allowing real recovery
 * (`next.lastSyncedAt >= prev.lastSyncedAt`) or fixtures without timestamps.
 */
export function shouldRejectStaleHealthySnapshot(
  prevSnapshot: AppState | null | undefined,
  nextSnapshot: AppState | null | undefined
): boolean {
  if (!prevSnapshot || !nextSnapshot) return false;
  if (!isRemoteCenterFenced(prevSnapshot)) return false;
  if (isUiWriteLocked(nextSnapshot)) return false;
  return (
    isFinitePositiveNumber(prevSnapshot.lastSyncedAt) &&
    isFinitePositiveNumber(nextSnapshot.lastSyncedAt) &&
    nextSnapshot.lastSyncedAt < prevSnapshot.lastSyncedAt
  );
}

export interface StaleBusinessReceiptParams {
  startWriteLockEpoch?: number;
  currentWriteLockEpoch?: number;
  startStateEpoch?: number;
  currentStateEpoch?: number;
  wasWriteLockedAtStart?: boolean;
  latestState: AppState | null | undefined;
  incomingState?: AppState | null | undefined;
}

/**
 * Determine whether an async business RPC receipt (or error) became stale
 * because the UI entered a write-locked state while the request was in flight
 * and the receipt does not carry a write-locked snapshot.
 */
export function isStaleBusinessReceipt({
  startWriteLockEpoch,
  currentWriteLockEpoch,
  startStateEpoch,
  currentStateEpoch,
  wasWriteLockedAtStart,
  latestState,
  incomingState,
}: StaleBusinessReceiptParams): boolean {
  if (!isUiWriteLocked(latestState)) return false;
  if (isUiWriteLocked(incomingState)) return false;
  if (
    startWriteLockEpoch !== undefined &&
    currentWriteLockEpoch !== undefined &&
    currentWriteLockEpoch !== startWriteLockEpoch
  ) {
    return true;
  }
  if (
    startStateEpoch !== undefined &&
    currentStateEpoch !== undefined &&
    currentStateEpoch !== startStateEpoch
  ) {
    return true;
  }
  return wasWriteLockedAtStart === false;
}

/**
 * Verify that Thin Client's projected `state.scope` belongs to the active workspace
 * rather than being null, unready, or a cross-repo scope from another repository.
 */
export function hasMatchingWorkspaceScope(
  state: AppState | null | undefined,
  targetScopeKey = '',
  targetRepo = ''
): boolean {
  if (!state) return false;
  if (state.controlMode !== 'thin-client') return true;
  if (!state.scope || typeof state.scope !== 'object') return false;
  const returnedRaw = String(state.scope.scopeKey || '').trim();
  if (!returnedRaw) return false;
  const returnedScope =
    parseScopeKeyUi(returnedRaw)?.scopeKey || returnedRaw.toLowerCase();
  const cleanTargetScope = String(targetScopeKey || '').trim();
  if (cleanTargetScope) {
    const normalizedTarget =
      parseScopeKeyUi(cleanTargetScope)?.scopeKey || cleanTargetScope.toLowerCase();
    return returnedScope === normalizedTarget;
  }
  const cleanRepo = String(targetRepo || '').trim().toLowerCase();
  if (!cleanRepo) return false;
  if (isAmbiguousRepoSlug(state.config?.repos, cleanRepo)) return false;
  const parsedReturned = parseScopeKeyUi(returnedScope);
  return Boolean(parsedReturned && parsedReturned.repo === cleanRepo);
}

/**
 * Resolve workspace view when evaluating Thin Client scope readiness vs ModeSetupView.
 */
export function resolveEmptySubsViewMode(params: {
  isThinClient: boolean;
  isReadonlyOffline: boolean;
  hasScope: boolean;
  activeSubsCount: number;
}): EmptySubsViewMode {
  if (params.activeSubsCount > 0) return 'team_office';
  if (params.isThinClient && !params.hasScope) {
    return params.isReadonlyOffline ? 'thin_client_offline' : 'thin_client_loading';
  }
  return 'mode_setup';
}

export function shouldEnableLivePolling(params: {
  state: AppState | null | undefined;
  showRepoWorkspace: boolean;
  hasWindowConvId: boolean;
  isNativeSidebar: boolean;
  canMessageConversation: boolean;
  pendingIdentifyNonce: boolean;
  identifyWait: boolean;
  bindingWait: boolean;
}): boolean {
  if (!params.state || params.identifyWait || params.bindingWait) return false;
  if (params.showRepoWorkspace) return true;
  if (isThinClientOfflineState(params.state) && (params.hasWindowConvId || params.isNativeSidebar)) {
    return true;
  }
  return (
    !params.hasWindowConvId &&
    !params.isNativeSidebar &&
    params.canMessageConversation &&
    params.pendingIdentifyNonce
  );
}

export function shouldHideOfflineBannerActions(params: {
  isThinClient: boolean;
  isReadonlyOffline: boolean;
  hasScope: boolean;
  activeSubsCount: number;
  showRepoWorkspace: boolean;
  hasWindowConvId: boolean;
  isNativeSidebar: boolean;
  showConnectView: boolean;
}): boolean {
  if (!(params.showRepoWorkspace || params.hasWindowConvId || params.isNativeSidebar)) return false;
  if (params.showConnectView) return false;
  return (
    resolveEmptySubsViewMode({
      isThinClient: params.isThinClient,
      isReadonlyOffline: params.isReadonlyOffline,
      hasScope: params.hasScope,
      activeSubsCount: params.activeSubsCount,
    }) === 'thin_client_offline'
  );
}

function normalizeScopeKeyLower(raw = ''): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  return parseScopeKeyUi(s)?.scopeKey || s.toLowerCase();
}

function resolveInitialFocusScopeKey(next: AppState): string {
  const focus = next.initialFocus;
  if (!focus) return '';
  const explicit = String(focus.scopeKey || '').trim();
  if (explicit) return normalizeScopeKeyLower(explicit);
  const rawRepo = String(focus.repo || '').trim();
  if (!rawRepo) return '';
  return normalizeScopeKeyLower(resolveStateScopeKey(next, rawRepo));
}

export function isControlRevokedOfflineReason(offlineReason?: string): boolean {
  const code = String(offlineReason || '').trim().toUpperCase();
  return (
    code === 'PEER_REVOKED' ||
    code === 'NODE_NOT_PAIRED' ||
    code === 'FORBIDDEN' ||
    code === 'SALT_EPOCH_MISMATCH'
  );
}

/**
 * Determine whether an offline/readonly frame may reuse the previous cached
 * workspace snapshot without crossing revocation, Center node, cluster, or scope boundaries.
 */
export function shouldKeepPrevOfflineSnapshot(params: {
  prevSnapshot: AppState | null | undefined;
  next: AppState;
  prevScopeKey: string;
  currentActiveScopeKey?: string;
  resetActiveRepo?: boolean;
}): boolean {
  const { prevSnapshot, next, prevScopeKey, currentActiveScopeKey = '', resetActiveRepo = false } = params;
  if (resetActiveRepo || !prevSnapshot) return false;
  const isOfflineSnapshot =
    next.connectionState === 'control_offline' || Boolean(next.readonlySnapshot);
  if (!isOfflineSnapshot || !prevSnapshot.config?.repos?.length) return false;
  if (
    isControlRevokedOfflineReason(next.offlineReason) ||
    isControlRevokedOfflineReason(prevSnapshot.offlineReason) ||
    Boolean(next.scopeError)
  ) {
    return false;
  }
  if (prevSnapshot.controlMode && next.controlMode && prevSnapshot.controlMode !== next.controlMode) {
    return false;
  }
  const prevCenter = String(prevSnapshot.centerNodeId || prevSnapshot.controlNodeId || '').trim();
  const nextCenter = String(next.centerNodeId || next.controlNodeId || '').trim();
  if (nextCenter && prevCenter !== nextCenter) return false;
  const prevCluster = String(prevSnapshot.clusterId || '').trim();
  const nextCluster = String(next.clusterId || '').trim();
  if (nextCluster && prevCluster !== nextCluster) return false;

  const normPrev = normalizeScopeKeyLower(prevScopeKey);
  const normNextActive = normalizeScopeKeyLower(next.activeScopeKey || next.scopeKey || '');
  if (normNextActive && normPrev && normNextActive !== normPrev) return false;
  const hasFocusTarget = Boolean(
    String(next.initialFocus?.scopeKey || '').trim() || String(next.initialFocus?.repo || '').trim()
  );
  if (hasFocusTarget && normPrev && resolveInitialFocusScopeKey(next) !== normPrev) return false;

  const isBareEmptyOffline = !(next.config?.repos?.length) && !next.lastSyncedAt;
  const isUnscopedThinOffline =
    next.controlMode === 'thin-client' &&
    next.scope === null &&
    !(next.config?.subscriptions?.length) &&
    !next.activeScopeKey &&
    Boolean(prevScopeKey) &&
    prevScopeKey === currentActiveScopeKey;
  return isBareEmptyOffline || isUnscopedThinOffline;
}

/**
 * Determine whether an online Thin Client `scopeResyncing` frame with `scope: null`
 * should retain the previous same-scope snapshot instead of falling back to Skeleton.
 */
export function shouldRetainScopeResyncSnapshot(params: {
  prevSnapshot: AppState | null | undefined;
  next: AppState;
  prevScopeKey: string;
  currentActiveScopeKey?: string;
  resetActiveRepo?: boolean;
}): boolean {
  const { prevSnapshot, next, prevScopeKey, currentActiveScopeKey = '', resetActiveRepo = false } = params;
  if (resetActiveRepo || !prevSnapshot) return false;
  if (
    next.connectionState !== 'online' ||
    Boolean(next.readonlySnapshot) ||
    next.scopeResyncing !== true ||
    next.scope !== null ||
    Boolean(next.scopeError) ||
    isControlRevokedOfflineReason(prevSnapshot.offlineReason) ||
    isControlRevokedOfflineReason(next.offlineReason) ||
    next.controlMode !== 'thin-client' ||
    prevSnapshot.controlMode !== 'thin-client' ||
    prevSnapshot.scope == null
  ) {
    return false;
  }
  if (!next.centerNodeId || next.centerNodeId !== prevSnapshot.centerNodeId) {
    return false;
  }
  if (next.clusterId !== prevSnapshot.clusterId) {
    return false;
  }
  const normalizedPrevScope = normalizeScopeKeyLower(
    String(prevSnapshot.scope?.scopeKey || '').trim() || prevScopeKey
  );
  if (!normalizedPrevScope) return false;

  const hasFocusTarget = Boolean(
    String(next.initialFocus?.scopeKey || '').trim() || String(next.initialFocus?.repo || '').trim()
  );
  if (hasFocusTarget && resolveInitialFocusScopeKey(next) !== normalizedPrevScope) {
    return false;
  }

  const nextActiveSk = normalizeScopeKeyLower(next.activeScopeKey || '');
  const refActiveSk = normalizeScopeKeyLower(currentActiveScopeKey);
  if (nextActiveSk) {
    if (nextActiveSk !== normalizedPrevScope || nextActiveSk !== refActiveSk) return false;
  } else {
    if (refActiveSk && refActiveSk !== normalizedPrevScope) return false;
    const repos = Array.isArray(next.config?.repos) ? next.config.repos : [];
    const stillHasPrevRepo = repos.some(
      (r) => normalizeScopeKeyLower(resolveEntryScopeKey(r)) === normalizedPrevScope
    );
    if (!stillHasPrevRepo) return false;
  }

  return true;
}

/**
 * Overlay fresh directory/connection/guard fields from `next` onto the retained
 * scoped snapshot fields from `prevSnapshot` during online `scopeResyncing`.
 */
export function applyScopeResyncOverlay(prevSnapshot: AppState, next: AppState): AppState {
  return {
    ...next,
    scope: prevSnapshot.scope,
    lastSyncedAt: prevSnapshot.lastSyncedAt || 0,
    config: {
      ...next.config,
      subscriptions: prevSnapshot.config?.subscriptions || [],
    },
    tasks: prevSnapshot.tasks,
    tasksTruncated: prevSnapshot.tasksTruncated ?? next.tasksTruncated,
    occupancies: prevSnapshot.occupancies,
    stageSummary: prevSnapshot.stageSummary ?? next.stageSummary,
    syncStates: prevSnapshot.syncStates,
    agentStates: prevSnapshot.agentStates,
    syncSummary: prevSnapshot.syncSummary,
    dependencySummary: prevSnapshot.dependencySummary,
    identityMismatches: prevSnapshot.identityMismatches,
    dispatchLogs: prevSnapshot.dispatchLogs,
    channelCursors: prevSnapshot.channelCursors,
    channelRuntimeStatus: prevSnapshot.channelRuntimeStatus,
    channelPreview: prevSnapshot.channelPreview,
    taskChannelThreads: prevSnapshot.taskChannelThreads,
    pendingQuickReplyThreads: prevSnapshot.pendingQuickReplyThreads,
    channelInboxItems: prevSnapshot.channelInboxItems,
    channelInboxSummary: prevSnapshot.channelInboxSummary,
    factoryConfigDrift: prevSnapshot.factoryConfigDrift,
    pendingRebinds: prevSnapshot.pendingRebinds,
  };
}
