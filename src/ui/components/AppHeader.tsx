import { Bell, GitBranch, Layers, RefreshCw, Settings } from 'lucide-react';
import type { AppState, SubscriptionConfig } from '@/types';
import { cn } from '@/lib/utils';
import { RepoSwitcher } from '@/components/RepoSwitcher';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

interface AppHeaderProps {
  state: AppState;
  activeRepo: string;
  activeSubs: SubscriptionConfig[];
  busyMsg: string;
  dispatchToggling?: boolean;
  highlightDispatch?: boolean;
  readonly?: boolean;
  alertCount: number;
  onOpenSettings: () => void;
  onChangeRepo?: () => void;
  onToggleDispatch: (nextVal: boolean) => void;
  onSyncNow: () => void;
  onOpenActivity: () => void;
  onOpenBusinessFlow?: () => void;
}

export function AppHeader({
  state,
  activeRepo,
  activeSubs,
  busyMsg,
  dispatchToggling = false,
  highlightDispatch = false,
  readonly = false,
  alertCount,
  onOpenSettings,
  onChangeRepo,
  onToggleDispatch,
  onSyncNow,
  onOpenActivity,
  onOpenBusinessFlow,
}: AppHeaderProps) {
  const hasActiveRepo = Boolean(activeRepo);
  return (
    <header className="flex min-h-11 shrink-0 items-center justify-between gap-2 border-b border-border bg-background px-3 py-1">
      {hasActiveRepo ? (
        <div className="flex min-w-0 flex-1 items-center [&>button]:max-w-[min(195px,100%)]">
          <RepoSwitcher
            state={state}
            activeRepo={activeRepo}
            activeSubs={activeSubs}
            busy={Boolean(busyMsg)}
            readonly={readonly}
            onChangeRepo={onChangeRepo}
            onSyncNow={onSyncNow}
          />
        </div>
      ) : (
        <div className="flex min-w-0 items-center gap-2">
          <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground">
            <Layers className="h-3.5 w-3.5" />
          </div>
          <span className="truncate text-[13px] font-semibold">GitHub Task Dispatch</span>
          <span className="shrink-0 text-[11px] text-muted-foreground">v{state.version}</span>
        </div>
      )}

      <div className="flex shrink-0 items-center gap-1">
        {hasActiveRepo && (
          <>
            {busyMsg && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span
                    tabIndex={0}
                    role="status"
                    className="inline-flex h-7 w-5 items-center justify-center rounded-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    aria-label={busyMsg}
                  >
                    <Spinner className="h-3.5 w-3.5 text-muted-foreground" />
                  </span>
                </TooltipTrigger>
                <TooltipContent>{busyMsg}</TooltipContent>
              </Tooltip>
            )}

            {activeSubs.length > 0 && (
              <Label
                htmlFor="header-dispatch-switch"
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 transition-colors',
                  dispatchToggling ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
                  highlightDispatch && 'bg-primary/10 ring-1 ring-primary/50'
                )}
              >
                <Switch
                  id="header-dispatch-switch"
                  aria-label="自动派发"
                  checked={state.config.dispatchEnabled}
                  disabled={dispatchToggling || readonly}
                  onCheckedChange={onToggleDispatch}
                  className="h-4 w-7 [&>span]:h-3 [&>span]:w-3 [&>span]:data-[state=checked]:translate-x-3"
                />
                <span className="whitespace-nowrap text-[12px] font-medium text-foreground">
                  自动派发
                </span>
              </Label>
            )}

            {onOpenBusinessFlow && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7"
                    onClick={onOpenBusinessFlow}
                    aria-label="业务地图"
                  >
                    <GitBranch className="h-3.5 w-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>业务地图</TooltipContent>
              </Tooltip>
            )}

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7"
                  disabled={Boolean(busyMsg) || readonly}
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
          </>
        )}

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-7 w-7"
              onClick={onOpenSettings}
              aria-label="设置"
            >
              <Settings className="h-3.5 w-3.5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>设置</TooltipContent>
        </Tooltip>
      </div>
    </header>
  );
}
