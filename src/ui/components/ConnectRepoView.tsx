import * as React from 'react';
import { AlertCircle, FolderGit2, RefreshCw, Search } from 'lucide-react';
import type { RepoConfig, WorkspaceContext } from '@/types';
import { resolveEntryScopeKey } from '@/lib/scope';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from '@/components/ui/item';
import { Skeleton } from '@/components/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

export interface GithubRepoSummary {
  nameWithOwner: string;
  description: string;
  isPrivate?: boolean;
  updatedAt: string;
  scopeKey?: string;
  gitHost?: string;
  accountId?: string;
  githubAccountId?: string;
}

interface ConnectRepoViewProps {
  isThinClient?: boolean;
  repos: RepoConfig[];
  workspaceContext: WorkspaceContext | null;
  ghRepos: GithubRepoSummary[];
  ghReposLoading: boolean;
  ghReposError?: string;
  connectingRepo: string;
  readonly?: boolean;
  errorMsg?: string;
  onRefreshGithubRepos: () => void;
  onConnectRepo: (repo: string, localPath?: string) => void;
  onLinkExistingRepo?: (repo: string, scopeKey?: string) => void;
  sessionIsolated?: boolean;
  isFirstRun?: boolean;
}

function resolveGithubRepoScopeKey(repo: GithubRepoSummary): string {
  return resolveEntryScopeKey({
    repo: repo.nameWithOwner,
    scopeKey: repo.scopeKey,
    gitHost: repo.gitHost,
    accountId: repo.accountId,
    githubAccountId: repo.githubAccountId,
  });
}

export function ConnectRepoView({
  isThinClient = false,
  repos,
  workspaceContext,
  ghRepos,
  ghReposLoading,
  ghReposError = '',
  connectingRepo,
  readonly = false,
  errorMsg = '',
  onRefreshGithubRepos,
  onConnectRepo,
  onLinkExistingRepo,
  sessionIsolated = false,
  isFirstRun = false,
}: ConnectRepoViewProps) {
  const [query, setQuery] = React.useState('');
  const inputRef = React.useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    const t = setTimeout(() => inputRef.current?.focus(), 40);
    return () => clearTimeout(t);
  }, []);

  const trimmedQuery = query.trim();
  const isManualSlug = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(trimmedQuery);
  const workspaceSlug = workspaceContext?.repo || '';
  const workspaceSlugLower = workspaceSlug.toLowerCase();
  const manualTargetScopeKey = isManualSlug
    ? resolveEntryScopeKey({
        repo: trimmedQuery,
        ...(workspaceSlugLower &&
        trimmedQuery.toLowerCase() === workspaceSlugLower &&
        workspaceContext?.scopeKey
          ? { scopeKey: workspaceContext.scopeKey }
          : {}),
      })
    : '';
  const manualMatched = isManualSlug
    ? repos.find((r) => resolveEntryScopeKey(r) === manualTargetScopeKey) || null
    : null;
  const manualMatchedScopeKey = manualMatched ? resolveEntryScopeKey(manualMatched) : '';
  const manualAlready = Boolean(manualMatched);

  const configuredScopeKeys = React.useMemo(() => {
    const set = new Set<string>();
    for (const r of repos) {
      const sk = resolveEntryScopeKey(r);
      if (sk) set.add(sk);
    }
    return set;
  }, [repos]);

  const slugCounts = React.useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of repos) {
      const key = String(r.repo || '').trim().toLowerCase();
      if (key) counts.set(key, (counts.get(key) || 0) + 1);
    }
    return counts;
  }, [repos]);

  const filteredConfigured = React.useMemo(() => {
    if (!isThinClient) return [];
    const q = trimmedQuery.toLowerCase();
    return repos.filter((r) => {
      if (!q) return true;
      return `${r.repo} ${r.alias || ''} ${r.githubAccountId || r.accountId || ''} ${resolveEntryScopeKey(r)}`
        .toLowerCase()
        .includes(q);
    });
  }, [isThinClient, repos, trimmedQuery]);

  const availableGhRepos = React.useMemo(() => {
    if (!isThinClient) return ghRepos;
    return ghRepos.filter((r) => {
      const candidateScopeKey = resolveGithubRepoScopeKey(r);
      return !candidateScopeKey || !configuredScopeKeys.has(candidateScopeKey);
    });
  }, [isThinClient, ghRepos, configuredScopeKeys]);

  const filtered = React.useMemo(() => {
    const q = trimmedQuery.toLowerCase();
    return availableGhRepos.filter((r) => {
      if (!q) return true;
      return `${r.nameWithOwner} ${r.description}`.toLowerCase().includes(q);
    });
  }, [availableGhRepos, trimmedQuery]);

  const workspaceScopeKey = workspaceSlug
    ? resolveEntryScopeKey({
        repo: workspaceSlug,
        ...(workspaceContext?.scopeKey ? { scopeKey: workspaceContext.scopeKey } : {}),
      })
    : '';
  const hideConfiguredWorkspaceInThinClient =
    isThinClient && Boolean(workspaceScopeKey && configuredScopeKeys.has(workspaceScopeKey));

  const matchedWorkspaceGhRepo = workspaceSlug
    ? (workspaceScopeKey
        ? availableGhRepos.find((r) => resolveGithubRepoScopeKey(r) === workspaceScopeKey)
        : undefined) ||
      (!isThinClient || !workspaceContext?.scopeKey
        ? availableGhRepos.find((r) => r.nameWithOwner.toLowerCase() === workspaceSlugLower)
        : undefined)
    : undefined;
  const synthesizedWorkspaceItem: GithubRepoSummary | null =
    workspaceSlug && !hideConfiguredWorkspaceInThinClient
      ? matchedWorkspaceGhRepo || {
          nameWithOwner: workspaceSlug,
          ...(workspaceContext?.scopeKey ? { scopeKey: workspaceContext.scopeKey } : {}),
          description: isThinClient ? '' : workspaceContext?.localPath || '',
          updatedAt: '',
        }
      : null;
  const workspaceMatchesQuery =
    !trimmedQuery ||
    `${synthesizedWorkspaceItem?.nameWithOwner || ''} ${synthesizedWorkspaceItem?.description || ''}`
      .toLowerCase()
      .includes(trimmedQuery.toLowerCase());
  const workspaceItem =
    synthesizedWorkspaceItem && workspaceMatchesQuery ? synthesizedWorkspaceItem : null;
  const workspaceItemScopeKey = workspaceItem ? resolveGithubRepoScopeKey(workspaceItem) : '';
  const otherItems = workspaceItem
    ? filtered.filter((r) =>
        isThinClient || workspaceItemScopeKey
          ? resolveGithubRepoScopeKey(r) !== workspaceItemScopeKey
          : r.nameWithOwner.toLowerCase() !== workspaceSlugLower
      )
    : filtered;
  const manualInList =
    isManualSlug &&
    (availableGhRepos.some((r) => {
      if (r.nameWithOwner.toLowerCase() !== trimmedQuery.toLowerCase()) return false;
      const candidateScopeKey = resolveGithubRepoScopeKey(r);
      return !manualTargetScopeKey || !candidateScopeKey || candidateScopeKey === manualTargetScopeKey;
    }) ||
      Boolean(workspaceSlugLower && trimmedQuery.toLowerCase() === workspaceSlugLower));
  const showManualRow = isManualSlug && !manualInList && (!manualAlready || Boolean(onLinkExistingRepo));

  const renderConfiguredRow = (repoEntry: RepoConfig) => {
    const entryScopeKey = resolveEntryScopeKey(repoEntry);
    const rawAccount = String(repoEntry.githubAccountId || repoEntry.accountId || '').trim();
    const hasDuplicateSlug = (slugCounts.get(String(repoEntry.repo || '').trim().toLowerCase()) || 0) > 1;
    const accountLabel =
      rawAccount && rawAccount !== 'default' ? rawAccount : hasDuplicateSlug ? 'default' : '';
    const isWorkspaceFactory = Boolean(
      workspaceContext?.hasFactoryConfig &&
        repoEntry.repo.toLowerCase() === workspaceSlugLower &&
        (!workspaceContext.scopeKey || workspaceContext.scopeKey === entryScopeKey)
    );
    const isBusyThis = Boolean(
      (entryScopeKey && connectingRepo === entryScopeKey) ||
        (!entryScopeKey && connectingRepo.toLowerCase() === repoEntry.repo.toLowerCase())
    );

    return (
      <Item key={entryScopeKey || repoEntry.id || repoEntry.repo}>
        <ItemMedia>
          <FolderGit2 className="h-3.5 w-3.5 text-muted-foreground" />
        </ItemMedia>
        <ItemContent>
          <ItemTitle>
            <span className="truncate font-mono">{repoEntry.repo}</span>
            {accountLabel && <Badge variant="outline">{accountLabel}</Badge>}
            {isWorkspaceFactory && <Badge variant="info">含 Factory v3</Badge>}
          </ItemTitle>
          {repoEntry.alias && <ItemDescription>{repoEntry.alias}</ItemDescription>}
        </ItemContent>
        <ItemActions>
          {onLinkExistingRepo ? (
            <Button
              size="sm"
              variant="outline"
              disabled={readonly || Boolean(connectingRepo)}
              onClick={() => onLinkExistingRepo(repoEntry.repo, entryScopeKey || undefined)}
            >
              {isBusyThis ? '关联中...' : '关联本对话'}
            </Button>
          ) : (
            <Badge variant="secondary">已接入</Badge>
          )}
        </ItemActions>
      </Item>
    );
  };

  const renderRepoRow = (r: GithubRepoSummary, isPrimary = false) => {
    const candidateScopeKey = resolveGithubRepoScopeKey(r);
    const matchingConfigured = repos.filter(
      (cr) => cr.repo.toLowerCase() === r.nameWithOwner.toLowerCase()
    );
    const localHint =
      !isThinClient &&
      workspaceContext &&
      String(workspaceContext.repo || '').toLowerCase() === r.nameWithOwner.toLowerCase()
        ? workspaceContext.localPath
        : '';
    const matchedConfigured = isThinClient
      ? matchingConfigured.find((cr) => resolveEntryScopeKey(cr) === candidateScopeKey) || null
      : (localHint &&
          matchingConfigured.find(
            (cr) => String(cr.localPath || '').trim() === String(localHint).trim()
          )) ||
        (workspaceContext?.scopeKey &&
          matchingConfigured.find((cr) => resolveEntryScopeKey(cr) === workspaceContext.scopeKey)) ||
        matchingConfigured.find((cr) => resolveEntryScopeKey(cr) === candidateScopeKey) ||
        matchingConfigured[0] ||
        null;
    const already = Boolean(matchedConfigured);
    const linkSlug = matchedConfigured?.repo || r.nameWithOwner;
    const linkScopeKey = matchedConfigured ? resolveEntryScopeKey(matchedConfigured) : '';
    const isWorkspaceFactory = Boolean(
      workspaceContext?.hasFactoryConfig &&
        r.nameWithOwner.toLowerCase() === String(workspaceContext.repo || '').toLowerCase() &&
        (!workspaceContext.scopeKey || workspaceContext.scopeKey === candidateScopeKey)
    );
    const isBusyThis = already
      ? Boolean(
          (linkScopeKey && connectingRepo === linkScopeKey) ||
            (!linkScopeKey && connectingRepo.toLowerCase() === linkSlug.toLowerCase())
        )
      : Boolean(
          (candidateScopeKey && connectingRepo === candidateScopeKey) ||
            connectingRepo.toLowerCase() === r.nameWithOwner.toLowerCase()
        );

    return (
      <Item key={candidateScopeKey || r.nameWithOwner}>
        <ItemMedia>
          <FolderGit2 className="h-3.5 w-3.5 text-muted-foreground" />
        </ItemMedia>
        <ItemContent>
          <ItemTitle>
            <span className="truncate font-mono">{r.nameWithOwner}</span>
            {typeof r.isPrivate === 'boolean' && (
              <Badge variant="outline">{r.isPrivate ? 'Private' : 'Public'}</Badge>
            )}
            {isWorkspaceFactory && <Badge variant="info">含 Factory v3</Badge>}
          </ItemTitle>
          {r.description && <ItemDescription>{r.description}</ItemDescription>}
        </ItemContent>
        <ItemActions>
          {already ? (
            onLinkExistingRepo ? (
              <Button
                size="sm"
                variant={isPrimary ? 'default' : 'outline'}
                disabled={readonly || Boolean(connectingRepo)}
                onClick={() => onLinkExistingRepo(linkSlug, linkScopeKey || undefined)}
              >
                {isBusyThis ? '关联中...' : '关联本对话'}
              </Button>
            ) : (
              <Badge variant="secondary">已接入</Badge>
            )
          ) : (
            <Button
              size="sm"
              variant={isPrimary ? 'default' : 'outline'}
              disabled={readonly || Boolean(connectingRepo)}
              onClick={() =>
                isThinClient
                  ? onConnectRepo(r.nameWithOwner)
                  : onConnectRepo(r.nameWithOwner, localHint)
              }
            >
              {isBusyThis ? '接入中...' : '接入'}
            </Button>
          )}
        </ItemActions>
      </Item>
    );
  };

  const isManualLinking = Boolean(
    manualMatchedScopeKey
      ? connectingRepo === manualMatchedScopeKey
      : connectingRepo.toLowerCase() === (manualMatched?.repo || trimmedQuery).toLowerCase()
  );
  const isManualConnecting = Boolean(
    (manualTargetScopeKey && connectingRepo === manualTargetScopeKey) ||
      connectingRepo.toLowerCase() === trimmedQuery.toLowerCase()
  );

  return (
    <div
      className={
        isFirstRun || sessionIsolated
          ? 'mx-auto flex w-full max-w-lg flex-col gap-3 py-4'
          : 'flex flex-col gap-3'
      }
    >
      {(isFirstRun || sessionIsolated) && (
        <div className="space-y-1">
          <h2 className="text-sm font-semibold tracking-tight">
            {sessionIsolated
              ? workspaceSlug
                ? '接入当前对话仓库'
                : '为当前对话关联 GitHub 仓库'
              : '接入第一个 GitHub 仓库'}
          </h2>
          <p className="text-xs text-muted-foreground">
            {isThinClient
              ? sessionIsolated
                ? workspaceSlug
                  ? '已开启会话隔离，将基于 Center 的 GitHub 账号与登录态关联当前仓库；确认后当前对话将仅展示此仓库的看板与角色，已有 factory/config.json 将自动导入。'
                  : '将基于 Center 的 GitHub 账号与登录态拉取或接入仓库，可选择已接入 Center 的仓库关联到本对话，或搜索/输入 owner/name 远程接入。'
                : '将基于 Center 的 GitHub 账号与登录态选择要协作的仓库；已有 factory/config.json 将自动导入角色，普通仓库可在下一步选择模式。'
              : sessionIsolated
                ? workspaceSlug
                  ? '已开启会话隔离，确认后当前对话将仅展示此仓库的看板与角色；已有 factory/config.json 将自动导入。'
                  : '当前对话工作区未检测到 GitHub 仓库，可选择已有或新的仓库关联到本对话，或先切换包含 git remote 的项目目录后重新识别。'
                : '选择要协作的仓库；已有 factory/config.json 将自动导入角色，普通仓库可在下一步选择模式。'}
          </p>
        </div>
      )}

      <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索仓库，或直接输入 owner/name..."
            className="pl-8"
          />
        </div>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="outline"
              size="icon"
              onClick={onRefreshGithubRepos}
              disabled={readonly || ghReposLoading}
              aria-label="刷新 GitHub 仓库列表"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${ghReposLoading ? 'animate-spin' : ''}`} />
            </Button>
          </TooltipTrigger>
          <TooltipContent>刷新 GitHub 仓库列表</TooltipContent>
        </Tooltip>
      </div>

      {errorMsg && (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertDescription className="min-w-0 [overflow-wrap:anywhere]">{errorMsg}</AlertDescription>
        </Alert>
      )}

      {ghReposError && (
        <Alert variant="destructive" className="items-center gap-2">
          <AlertCircle />
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="text-xs font-medium">
              {isThinClient ? '拉取 Center 可接入仓库列表失败' : '拉取 GitHub 仓库列表失败'}
            </div>
            <AlertDescription className="min-w-0 [overflow-wrap:anywhere]">
              {ghReposError}
            </AlertDescription>
          </div>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={readonly || ghReposLoading}
            onClick={onRefreshGithubRepos}
            className="shrink-0"
          >
            重试
          </Button>
        </Alert>
      )}

      <div className="space-y-3">
        {showManualRow && (
          <ItemGroup>
            <Item>
              <ItemMedia>
                <FolderGit2 className="h-3.5 w-3.5 text-primary" />
              </ItemMedia>
              <ItemContent>
                <ItemTitle>
                  <span className="font-mono">{trimmedQuery}</span>
                </ItemTitle>
                <ItemDescription>
                  {manualAlready ? '已接入仓库，关联到当前对话' : '手动输入仓库地址'}
                </ItemDescription>
              </ItemContent>
              <ItemActions>
                {manualAlready && onLinkExistingRepo ? (
                  <Button
                    size="sm"
                    disabled={readonly || Boolean(connectingRepo)}
                    onClick={() =>
                      onLinkExistingRepo(
                        manualMatched?.repo || trimmedQuery,
                        manualMatchedScopeKey || undefined
                      )
                    }
                  >
                    {isManualLinking ? '关联中...' : `关联 ${manualMatched?.repo || trimmedQuery}`}
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    disabled={readonly || Boolean(connectingRepo)}
                    onClick={() => onConnectRepo(trimmedQuery)}
                  >
                    {isManualConnecting ? '接入中...' : `接入 ${trimmedQuery}`}
                  </Button>
                )}
              </ItemActions>
            </Item>
          </ItemGroup>
        )}

        {isThinClient && filteredConfigured.length > 0 && (
          <div className="space-y-1.5">
            <div className="text-xs font-medium text-muted-foreground">已接入 Center</div>
            <ItemGroup>{filteredConfigured.map((r) => renderConfiguredRow(r))}</ItemGroup>
          </div>
        )}

        {workspaceItem && (
          <div className="space-y-1.5">
            <div className="text-xs font-medium text-muted-foreground">当前对话工作区</div>
            <ItemGroup>{renderRepoRow(workspaceItem, !showManualRow)}</ItemGroup>
          </div>
        )}

        {ghReposLoading ? (
          <ItemGroup>
            {[0, 1, 2].map((i) => (
              <div key={i} className="flex items-center gap-3 px-3 py-2.5">
                <Skeleton className="h-4 w-4 rounded" />
                <div className="flex-1 space-y-1.5">
                  <Skeleton className="h-3.5 w-44" />
                  <Skeleton className="h-3 w-64" />
                </div>
                <Skeleton className="h-7 w-12" />
              </div>
            ))}
          </ItemGroup>
        ) : (
          <>
            {otherItems.length > 0 ? (
              <div className="space-y-1.5">
                {(isThinClient || workspaceItem) && (
                  <div className="text-xs font-medium text-muted-foreground">
                    {isThinClient ? '可接入仓库' : '全部仓库'}
                  </div>
                )}
                <ItemGroup>{otherItems.map((r) => renderRepoRow(r, false))}</ItemGroup>
              </div>
            ) : (
              !workspaceItem &&
              !showManualRow &&
              !ghReposError &&
              !(isThinClient && filteredConfigured.length > 0 && ghRepos.length > 0 && !trimmedQuery) &&
              !(isThinClient && filteredConfigured.length > 0 && Boolean(trimmedQuery)) && (
                <EmptyState
                  icon={<FolderGit2 className="h-7 w-7" />}
                  title={ghRepos.length === 0 ? '暂未读取到仓库列表' : '没有匹配的仓库'}
                  description={
                    ghRepos.length === 0
                      ? isThinClient
                        ? '请在上方直接输入 owner/name 远程接入，或确认 Center 的 GitHub 账号与登录态。'
                        : '请在上方直接输入 owner/name 后接入，或检查 gh CLI 登录状态。'
                      : '换个关键词试试，或直接输入完整 owner/name。'
                  }
                />
              )
            )}
          </>
        )}
      </div>
    </div>
  );
}

interface ConnectRepoFooterProps {
  convTitle: string;
  changingRepo: boolean;
  activeRepo: string;
  identifying: boolean;
  identifySlow: boolean;
  readonly?: boolean;
  onReturnToRepo: () => void;
  onReidentify: () => void;
  onCancelIdentify: () => void;
}

export function ConnectRepoFooter({
  convTitle,
  changingRepo,
  activeRepo,
  identifying,
  identifySlow,
  readonly = false,
  onReturnToRepo,
  onReidentify,
  onCancelIdentify,
}: ConnectRepoFooterProps) {
  return (
    <footer className="flex shrink-0 flex-col gap-1 border-t border-border bg-muted/25 px-3 py-2 text-[11px]">
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 truncate text-muted-foreground">当前对话: {convTitle}</span>
        <div className="flex shrink-0 items-center gap-1">
          {changingRepo && activeRepo && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={onReturnToRepo}
              className="shrink-0"
            >
              返回 {activeRepo}
            </Button>
          )}
          {identifying ? (
            <>
              <Button type="button" size="xs" variant="ghost" disabled className="shrink-0">
                识别中...
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={onCancelIdentify}
                className="shrink-0"
              >
                取消
              </Button>
            </>
          ) : (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={readonly}
              onClick={onReidentify}
              className="shrink-0"
            >
              重新识别
            </Button>
          )}
        </div>
      </div>
      {identifying && identifySlow && (
        <p className="min-w-0 truncate text-[10px] text-muted-foreground">
          当前模型耗时较长，完成后将自动刷新进入
        </p>
      )}
    </footer>
  );
}
