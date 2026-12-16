import { Check, ChevronDown, FolderGit2, Plus, Settings2 } from 'lucide-react';
import type { RepoConfig, SubscriptionConfig } from '@/types';
import { getRepoModeBadge } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

interface RepoSwitcherProps {
  repos: RepoConfig[];
  subscriptions: SubscriptionConfig[];
  activeRepo: string;
  onSelectRepo: (repo: string) => void;
  onOpenConnect: () => void;
  onOpenRepoSettings: () => void;
}

export function RepoSwitcher({
  repos,
  subscriptions,
  activeRepo,
  onSelectRepo,
  onOpenConnect,
  onOpenRepoSettings,
}: RepoSwitcherProps) {
  const activeSubs = subscriptions.filter((s) => s.repo === activeRepo);
  const activeBadge = getRepoModeBadge(activeSubs);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          className="h-7 max-w-[220px] gap-1.5 px-2 text-xs sm:max-w-[290px]"
        >
          <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate font-medium">{activeRepo || '选择仓库'}</span>
          {activeRepo && (
            <Badge variant={activeBadge.variant} className="hidden sm:inline-flex">
              {activeBadge.label}
            </Badge>
          )}
          <ChevronDown className="h-3 w-3 shrink-0 opacity-60" />
        </Button>
      </DropdownMenuTrigger>

      <DropdownMenuContent align="start" className="w-[280px]">
        <DropdownMenuLabel>切换工作仓库</DropdownMenuLabel>
        {repos.map((r) => {
          const subs = subscriptions.filter((s) => s.repo === r.repo);
          const badge = getRepoModeBadge(subs);
          const isCurrent = r.repo === activeRepo;
          return (
            <DropdownMenuItem
              key={r.id}
              onClick={() => onSelectRepo(r.repo)}
              className="flex items-center justify-between gap-2"
            >
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <Check
                  className={`h-3.5 w-3.5 shrink-0 ${isCurrent ? 'opacity-100 text-primary' : 'opacity-0'}`}
                />
                <span className="truncate font-mono text-xs">{r.repo}</span>
              </div>
              <Badge variant={badge.variant} className="shrink-0">
                {badge.label}
              </Badge>
            </DropdownMenuItem>
          );
        })}

        <DropdownMenuSeparator />

        <DropdownMenuItem onClick={onOpenConnect}>
          <Plus className="h-3.5 w-3.5 text-primary" />
          <span>接入新仓库</span>
        </DropdownMenuItem>

        {activeRepo && (
          <DropdownMenuItem onClick={onOpenRepoSettings}>
            <Settings2 className="h-3.5 w-3.5 text-muted-foreground" />
            <span>仓库设置...</span>
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
