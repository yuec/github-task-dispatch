import { Check, ChevronDown, FolderGit2, Plus, Trash2, Wrench } from 'lucide-react';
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
  onOpenFactoryInit: (repo: string) => void;
  onRequestDeleteRepo: (repo: string) => void;
}

export function RepoSwitcher({
  repos,
  subscriptions,
  activeRepo,
  onSelectRepo,
  onOpenConnect,
  onOpenFactoryInit,
  onRequestDeleteRepo,
}: RepoSwitcherProps) {
  const activeSubs = subscriptions.filter((s) => s.repo === activeRepo);
  const activeBadge = getRepoModeBadge(activeSubs);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          className="h-7 max-w-[230px] gap-1.5 px-2 text-xs sm:max-w-[300px]"
        >
          <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-sky-500" />
          <span className="truncate font-medium">{activeRepo || '选择仓库'}</span>
          {activeRepo && (
            <Badge variant={activeBadge.variant} className="hidden sm:inline-flex">
              {activeBadge.label}
            </Badge>
          )}
          <ChevronDown className="h-3 w-3 shrink-0 opacity-60" />
        </Button>
      </DropdownMenuTrigger>

      <DropdownMenuContent align="start" className="w-[290px]">
        <DropdownMenuLabel>切换当前工作仓库</DropdownMenuLabel>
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
                <Check className={`h-3.5 w-3.5 shrink-0 ${isCurrent ? 'opacity-100 text-primary' : 'opacity-0'}`} />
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
          <>
            <DropdownMenuItem onClick={() => onOpenFactoryInit(activeRepo)}>
              <Wrench className="h-3.5 w-3.5 text-indigo-500" />
              <span>初始化 / 升级 Factory v3</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onClick={() => onRequestDeleteRepo(activeRepo)}
              className="text-destructive focus:bg-destructive/10 focus:text-destructive"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>移除当前仓库 ({activeRepo.split('/')[1] || activeRepo})</span>
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
