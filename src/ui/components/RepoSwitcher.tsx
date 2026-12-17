import { Check, ChevronDown, FolderGit2, Plus, RefreshCw, Settings2 } from 'lucide-react';
import type { AppState, SubscriptionConfig } from '@/types';
import { getChannelRuntimeBadge } from '@/lib/status';
import { formatTimeAgo, getRepoModeBadge } from '@/lib/utils';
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
  state: AppState;
  activeRepo: string;
  activeSubs: SubscriptionConfig[];
  busy: boolean;
  onSelectRepo: (repo: string) => void;
  onOpenConnect: () => void;
  onOpenRepoSettings: () => void;
  onSyncNow: () => void;
}

export function RepoSwitcher({
  state,
  activeRepo,
  activeSubs,
  busy,
  onSelectRepo,
  onOpenConnect,
  onOpenRepoSettings,
  onSyncNow,
}: RepoSwitcherProps) {
  const repos = state.config.repos || [];
  const subscriptions = state.config.subscriptions || [];
  const channelSubs = activeSubs.filter(
    (s) => s.role === 'control' && s.humanChannel?.enabled && s.humanChannel?.channelId
  );

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className="-ml-1.5 h-7 max-w-[185px] gap-1.5 px-1.5"
        >
          <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate text-[13px] font-semibold">{activeRepo || '选择仓库'}</span>
          <ChevronDown className="h-3 w-3 shrink-0 opacity-60" />
        </Button>
      </DropdownMenuTrigger>

      <DropdownMenuContent align="start" className="max-h-[460px] w-[280px] overflow-y-auto">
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

        <DropdownMenuSeparator />
        <DropdownMenuLabel>运行状态</DropdownMenuLabel>
        <div className="space-y-1.5 px-2 py-1 text-[11px]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">Sidecar</span>
            <span
              className={`font-medium ${!state.sidecar.running ? 'text-destructive' : ''}`}
            >
              {state.sidecar.running
                ? `运行中 | ${formatTimeAgo(state.sidecar.lastTickAt)}`
                : state.sidecar.status || '未运行'}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">GitHub CLI</span>
            <span
              className={`font-mono font-medium ${!state.auth.ok ? 'text-destructive' : ''}`}
            >
              {state.auth.ok ? state.auth.login : '未登录'}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">agentapi</span>
            <span className="font-medium">
              {state.toolchain.agentapi.found ? '可用' : '未找到'}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">轮询周期</span>
            <span className="font-mono">
              GitHub {state.config.pollIntervalSec}s | 渠道 {state.config.channelPollIntervalSec ?? 3}s
            </span>
          </div>

          {channelSubs.map((sub) => {
            const ch = sub.humanChannel!;
            const providerLabel =
              state.channelProviders?.find((p) => p.id === ch.provider)?.name || ch.provider;
            const account = (state.config.channelAccounts || []).find((a) => a.id === ch.accountId);
            const runtime = ch.accountId ? state.channelRuntimeStatus?.[ch.accountId] : undefined;
            const cursor = (state.channelCursors || []).find(
              (c) =>
                c.subscription_id === sub.id &&
                c.provider === ch.provider &&
                c.channel_id === ch.channelId
            );
            const errText = runtime?.lastError || cursor?.last_error || '';
            const badge = getChannelRuntimeBadge(account, runtime, errText);

            return (
              <div key={sub.id} className="space-y-0.5 border-t border-border/60 pt-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate font-medium">
                    {providerLabel} {ch.channelName ? `#${ch.channelName}` : ch.channelId}
                  </span>
                  <Badge variant={badge.variant} className="shrink-0">
                    {badge.label}
                  </Badge>
                </div>
                {errText && <div className="truncate text-[10px] text-destructive">{errText}</div>}
              </div>
            );
          })}
        </div>

        {activeRepo && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled={busy} onClick={onSyncNow}>
              <RefreshCw className={`h-3.5 w-3.5 text-muted-foreground ${busy ? 'animate-spin' : ''}`} />
              <span>立即同步当前仓库</span>
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
