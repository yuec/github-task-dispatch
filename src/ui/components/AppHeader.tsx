import { Bell, Layers, RefreshCw } from 'lucide-react';
import type { AppState, SubscriptionConfig } from '@/types';
import { cn } from '@/lib/utils';
import { RepoSwitcher } from '@/components/RepoSwitcher';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

interface AppHeaderProps {
  state: AppState;
  hasRepos: boolean;
  activeRepo: string;
  activeSubs: SubscriptionConfig[];
  busyMsg: string;
  dispatchToggling?: boolean;
  highlightDispatch?: boolean;
  alertCount: number;
  onSelectRepo: (repo: string) => void;
  onOpenConnect: () => void;
  onOpenRepoSettings: () => void;
  onToggleDispatch: (nextVal: boolean) => void;
  onSyncNow: () => void;
  onOpenActivity: () => void;
}

export function AppHeader({
  state,
  hasRepos,
  activeRepo,
  activeSubs,
  busyMsg,
  dispatchToggling = false,
  highlightDispatch = false,
  alertCount,
  onSelectRepo,
  onOpenConnect,
  onOpenRepoSettings,
  onToggleDispatch,
  onSyncNow,
  onOpenActivity,
}: AppHeaderProps) {
  return (
    <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border bg-background px-3">
      {hasRepos ? (
        <RepoSwitcher
          state={state}
          activeRepo={activeRepo}
          activeSubs={activeSubs}
          busy={Boolean(busyMsg)}
          onSelectRepo={onSelectRepo}
          onOpenConnect={onOpenConnect}
          onOpenRepoSettings={onOpenRepoSettings}
          onSyncNow={onSyncNow}
        />
      ) : (
        <div className="flex items-center gap-2">
          <div className="flex h-6 w-6 items-center justify-center rounded-md bg-primary text-primary-foreground">
            <Layers className="h-3.5 w-3.5" />
          </div>
          <span className="text-[13px] font-semibold">GitHub Task Dispatch</span>
          <span className="text-[11px] text-muted-foreground">v{state.version}</span>
        </div>
      )}

      {hasRepos && (
        <div className="flex shrink-0 items-center gap-1">
          {busyMsg && (
            <Tooltip>
              <TooltipTrigger asChild>
                <span
                  className="inline-flex h-7 w-5 items-center justify-center"
                  aria-label={busyMsg}
                >
                  <Spinner className="h-3.5 w-3.5 text-muted-foreground" />
                </span>
              </TooltipTrigger>
              <TooltipContent>{busyMsg}</TooltipContent>
            </Tooltip>
          )}

          {activeSubs.length > 0 && (
            <label
              className={cn(
                'inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 transition-colors',
                dispatchToggling ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
                highlightDispatch && 'bg-primary/10 ring-1 ring-primary/50'
              )}
            >
              <Switch
                checked={state.config.dispatchEnabled}
                disabled={dispatchToggling}
                onCheckedChange={onToggleDispatch}
                className="h-4 w-7 [&>span]:h-3 [&>span]:w-3 [&>span]:data-[state=checked]:translate-x-3"
              />
              <span className="whitespace-nowrap text-[12px] font-medium text-foreground">
                自动派发
              </span>
            </label>
          )}

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                disabled={Boolean(busyMsg)}
                onClick={onSyncNow}
                aria-label="同步 GitHub 任务"
              >
                <RefreshCw className={cn('h-3.5 w-3.5', busyMsg && 'animate-spin')} />
              </Button>
            </TooltipTrigger>
            <TooltipContent>同步 GitHub 任务</TooltipContent>
          </Tooltip>

          {activeSubs.length > 0 && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="relative h-7 w-7"
                  onClick={onOpenActivity}
                  aria-label={
                    alertCount > 0
                      ? `活动与运行（${alertCount} 条需处理）`
                      : '活动与运行'
                  }
                >
                  <Bell className="h-3.5 w-3.5" />
                  {alertCount > 0 && (
                    <span className="absolute top-1.5 right-1.5 h-2 w-2 rounded-full bg-destructive ring-2 ring-background" />
                  )}
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                {alertCount > 0 ? `活动与运行（${alertCount} 条需处理）` : '活动与运行'}
              </TooltipContent>
            </Tooltip>
          )}
        </div>
      )}
    </header>
  );
}
