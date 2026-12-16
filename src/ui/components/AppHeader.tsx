import { Layers } from 'lucide-react';
import type { AppState, SubscriptionConfig } from '@/types';
import { RepoSwitcher } from '@/components/RepoSwitcher';
import { StatusPopover } from '@/components/StatusPopover';
import { Badge } from '@/components/ui/badge';
import { Spinner } from '@/components/ui/spinner';

interface AppHeaderProps {
  state: AppState;
  hasRepos: boolean;
  activeRepo: string;
  activeSubs: SubscriptionConfig[];
  busyMsg: string;
  onSelectRepo: (repo: string) => void;
  onOpenConnect: () => void;
  onOpenRepoSettings: () => void;
  onToggleDispatch: (nextVal: boolean) => void;
  onSyncNow: () => void;
}

export function AppHeader({
  state,
  hasRepos,
  activeRepo,
  activeSubs,
  busyMsg,
  onSelectRepo,
  onOpenConnect,
  onOpenRepoSettings,
  onToggleDispatch,
  onSyncNow,
}: AppHeaderProps) {
  return (
    <header className="flex items-center justify-between gap-2 border-b border-border bg-muted/30 px-3 py-2">
      {hasRepos ? (
        <RepoSwitcher
          repos={state.config.repos}
          subscriptions={state.config.subscriptions}
          activeRepo={activeRepo}
          onSelectRepo={onSelectRepo}
          onOpenConnect={onOpenConnect}
          onOpenRepoSettings={onOpenRepoSettings}
        />
      ) : (
        <div className="flex items-center gap-2">
          <div className="flex h-6 w-6 items-center justify-center rounded-md bg-primary text-primary-foreground">
            <Layers className="h-3.5 w-3.5" />
          </div>
          <span className="text-xs font-semibold">GitHub Task Dispatch</span>
          <Badge variant="secondary">v{state.version}</Badge>
        </div>
      )}

      <div className="flex min-w-0 shrink-0 items-center gap-2">
        {busyMsg && (
          <div className="flex max-w-[140px] items-center gap-1.5 text-[11px] text-muted-foreground">
            <Spinner className="h-3 w-3 shrink-0" />
            <span className="truncate">{busyMsg}</span>
          </div>
        )}
        <StatusPopover
          state={state}
          activeRepo={activeRepo}
          activeSubs={activeSubs}
          busy={Boolean(busyMsg)}
          onToggleDispatch={onToggleDispatch}
          onSyncNow={onSyncNow}
        />
      </div>
    </header>
  );
}
