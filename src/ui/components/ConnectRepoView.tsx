import * as React from 'react';
import { FolderGit2, RefreshCw, Search } from 'lucide-react';
import type { RepoConfig, WorkspaceContext } from '@/types';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';

export interface GithubRepoSummary {
  nameWithOwner: string;
  description: string;
  isPrivate: boolean;
  updatedAt: string;
}

interface ConnectRepoViewProps {
  repos: RepoConfig[];
  workspaceContext: WorkspaceContext | null;
  ghRepos: GithubRepoSummary[];
  ghReposLoading: boolean;
  connectingRepo: string;
  onRefreshGithubRepos: () => void;
  onConnectRepo: (repo: string, localPath?: string) => void;
  isFirstRun?: boolean;
}

export function ConnectRepoView({
  repos,
  workspaceContext,
  ghRepos,
  ghReposLoading,
  connectingRepo,
  onRefreshGithubRepos,
  onConnectRepo,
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
  const manualAlready = isManualSlug && repos.some((r) => r.repo.toLowerCase() === trimmedQuery.toLowerCase());

  const filtered = React.useMemo(() => {
    const q = trimmedQuery.toLowerCase();
    return ghRepos
      .filter((r) => {
        if (!q) return true;
        return `${r.nameWithOwner} ${r.description}`.toLowerCase().includes(q);
      })
      .sort((a, b) => {
        const aWork = workspaceContext?.hasFactoryConfig && a.nameWithOwner === workspaceContext.repo ? 1 : 0;
        const bWork = workspaceContext?.hasFactoryConfig && b.nameWithOwner === workspaceContext.repo ? 1 : 0;
        return bWork - aWork;
      });
  }, [ghRepos, trimmedQuery, workspaceContext]);

  return (
    <div className={isFirstRun ? 'mx-auto flex w-full max-w-xl flex-col gap-4 py-4' : 'flex flex-col gap-3'}>
      {isFirstRun && (
        <div className="space-y-1">
          <h2 className="text-base font-semibold tracking-tight">接入第一个 GitHub 仓库</h2>
          <p className="text-xs text-muted-foreground">
            选择你要协作的仓库。如果仓库内已有 <code className="rounded bg-muted px-1">factory/config.json</code> 会自动导入角色；普通仓库也可直接接入并套用预设模板。
          </p>
        </div>
      )}

      <div className="flex items-center gap-2">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索仓库，或直接输入 owner/name..."
            className="pl-8"
          />
        </div>
        <Button
          type="button"
          variant="outline"
          size="icon"
          onClick={onRefreshGithubRepos}
          disabled={ghReposLoading}
          title="刷新 GitHub 仓库列表"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${ghReposLoading ? 'animate-spin' : ''}`} />
        </Button>
      </div>

      {isManualSlug && !manualAlready && !ghRepos.some((r) => r.nameWithOwner.toLowerCase() === trimmedQuery.toLowerCase()) && (
        <Card className="flex items-center justify-between gap-2 p-2.5">
          <div className="min-w-0">
            <div className="font-mono text-xs font-medium">{trimmedQuery}</div>
            <div className="text-[11px] text-muted-foreground">直接接入手动输入的仓库</div>
          </div>
          <Button
            size="sm"
            onClick={() => onConnectRepo(trimmedQuery)}
            disabled={Boolean(connectingRepo)}
          >
            {connectingRepo === trimmedQuery ? '接入中...' : '接入'}
          </Button>
        </Card>
      )}

      {ghReposLoading ? (
        <div className="flex items-center justify-center gap-2 rounded-lg border border-dashed py-10 text-xs text-muted-foreground">
          <RefreshCw className="h-3.5 w-3.5 animate-spin" />
          <span>正在读取你的 GitHub 仓库列表...</span>
        </div>
      ) : filtered.length === 0 ? (
        <div className="rounded-lg border border-dashed py-8 text-center text-xs text-muted-foreground">
          {ghRepos.length === 0
            ? '暂未读取到仓库列表，请在上方直接输入 owner/name 后接入。'
            : '没有匹配的仓库，试试调整关键词。'}
        </div>
      ) : (
        <div className="max-h-[340px] space-y-2 overflow-y-auto pr-0.5">
          {filtered.map((r) => {
            const already = repos.some((cr) => cr.repo === r.nameWithOwner);
            const isWorkspaceFactory = Boolean(
              workspaceContext?.hasFactoryConfig && r.nameWithOwner === workspaceContext.repo
            );
            const isBusyThis = connectingRepo === r.nameWithOwner;
            const localHint =
              workspaceContext && workspaceContext.repo === r.nameWithOwner
                ? workspaceContext.localPath
                : '';

            return (
              <Card
                key={r.nameWithOwner}
                className="flex items-center justify-between gap-3 px-3 py-2.5 transition-colors hover:bg-muted/40"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-sky-500" />
                    <span className="truncate font-mono text-xs font-medium">
                      {r.nameWithOwner}
                    </span>
                    <Badge variant="outline">{r.isPrivate ? 'Private' : 'Public'}</Badge>
                    {isWorkspaceFactory && <Badge variant="info">含 Factory v3</Badge>}
                  </div>
                  {r.description && (
                    <p className="mt-1 truncate text-[11px] text-muted-foreground">
                      {r.description}
                    </p>
                  )}
                </div>

                <Button
                  size="sm"
                  variant={already ? 'secondary' : 'default'}
                  disabled={already || Boolean(connectingRepo)}
                  onClick={() => onConnectRepo(r.nameWithOwner, localHint)}
                  className="shrink-0"
                >
                  {isBusyThis ? '接入中...' : already ? '已接入' : '接入'}
                </Button>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
