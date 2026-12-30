import { ArrowLeftRight, ChevronDown, FolderGit2, RefreshCw } from 'lucide-react';
import type { AppState, SubscriptionConfig } from '@/types';
import {
  getChannelRuntimeBadge,
  getControlChannelHealth,
  resolveSidecarPauseReason,
} from '@/lib/status';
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
  readonly?: boolean;
  onChangeRepo?: () => void;
  onSyncNow: () => void;
}

export function RepoSwitcher({
  state,
  activeRepo,
  activeSubs,
  busy,
  readonly = false,
  onChangeRepo,
  onSyncNow,
}: RepoSwitcherProps) {
  const badge = getRepoModeBadge(activeSubs);
  const sidecarLabel: Record<string, string> = {
    starting: '正在启动',
    paused:
      resolveSidecarPauseReason(state.sidecar, state.sidecarPause) === 'lifecycle'
        ? '随宿主周期暂停'
        : '已手动停止',
    retrying: '等待自动重试',
  };
  const channelSubs = activeSubs.filter(
    (s) => s.role === 'control' && s.humanChannel?.enabled && s.humanChannel?.channelId
  );
  const toolchain = state.toolchain;
  const runtimeStatus = toolchain?.hostRuntime || {
    id: state.hostInfo?.id || 'unknown',
    label: 'host-runtime',
    bin: toolchain?.agentapi?.bin || '',
    found: Boolean(toolchain?.agentapi?.found),
  };
  const sidecar = state.sidecar;
  const auth = state.auth;
  const isThinClient = state.controlMode === 'thin-client';
  const isControlOnline = isThinClient
    ? state.connectionState === 'online' && !state.readonlySnapshot
    : Boolean(sidecar?.running);
  const controlSyncTs = Number(state.lastSyncedAt || sidecar?.lastTickAt || 0);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className="-ml-1.5 h-7 max-w-[195px] gap-1.5 px-1.5"
        >
          <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate text-[13px] font-semibold">{activeRepo}</span>
          <ChevronDown className="h-3 w-3 shrink-0 opacity-60" />
        </Button>
      </DropdownMenuTrigger>

      <DropdownMenuContent align="start" className="max-h-[460px] w-[280px] overflow-y-auto">
        <DropdownMenuLabel>当前对话仓库</DropdownMenuLabel>
        <div className="flex items-center justify-between gap-2 px-2 py-1">
          <span className="min-w-0 flex-1 truncate font-mono text-xs font-medium">{activeRepo}</span>
          <Badge variant={badge.variant} className="shrink-0">
            {badge.label}
          </Badge>
        </div>

        {onChangeRepo && (
          <DropdownMenuItem disabled={busy || readonly} onClick={onChangeRepo}>
            <ArrowLeftRight className="h-3.5 w-3.5 text-muted-foreground" />
            <span>更换当前对话仓库</span>
          </DropdownMenuItem>
        )}

        <DropdownMenuSeparator />
        <DropdownMenuLabel>运行状态</DropdownMenuLabel>
        <div className="space-y-1.5 px-2 py-1 text-[11px]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">{isThinClient ? 'Control 中心' : 'Sidecar'}</span>
            {isThinClient ? (
              <span className={`font-medium ${!isControlOnline ? 'text-destructive' : ''}`}>
                {isControlOnline
                  ? controlSyncTs > 0
                    ? `已连接 | ${formatTimeAgo(controlSyncTs)}`
                    : '已连接'
                  : state.offlineReason
                    ? `离线 | ${state.offlineReason}`
                    : '离线'}
              </span>
            ) : (
              <span
                className={`font-medium ${!sidecar?.running && !sidecarLabel[sidecar?.status || ''] ? 'text-destructive' : ''}`}
              >
                {sidecar?.running
                  ? `运行中 | ${formatTimeAgo(sidecar.lastTickAt)}`
                  : sidecar?.status === 'unresponsive'
                    ? '心跳超时'
                    : sidecarLabel[sidecar?.status || ''] || '未运行'}
              </span>
            )}
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">GitHub CLI</span>
            {isThinClient ? (
              <span className="font-mono font-medium">
                {auth?.ok ? auth.login : '由 Control 托管'}
              </span>
            ) : (
              <span
                className={`font-mono font-medium ${!auth?.ok ? 'text-destructive' : ''}`}
              >
                {auth?.ok ? auth.login : '未登录'}
              </span>
            )}
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">{runtimeStatus.label}</span>
            <span className="font-medium">
              {runtimeStatus.found ? '可用' : '未找到'}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">轮询周期</span>
            <span className="font-mono">
              GitHub {state.config?.pollIntervalSec ?? 60}s | 渠道 {state.config?.channelPollIntervalSec ?? 3}s
            </span>
          </div>

          {channelSubs.map((sub) => {
            const ch = sub.humanChannel!;
            const providerLabel =
              state.channelProviders?.find((p) => p.id === ch.provider)?.name || ch.provider;
            const account = (state.config?.channelAccounts || []).find((a) => a.id === ch.accountId);
            const runtime = ch.accountId ? state.channelRuntimeStatus?.[ch.accountId] : undefined;
            const chHealth = getControlChannelHealth(
              sub,
              state.channelCursors,
              state.channelRuntimeStatus,
              state.config?.channelAccounts
            );
            const runtimeForBadge =
              runtime && chHealth.healthState !== 'error' && runtime.status === 'error'
                ? { ...runtime, status: 'polling', lastError: '' }
                : runtime;
            const errText = chHealth.errorText;
            const chBadge = getChannelRuntimeBadge(account, runtimeForBadge, errText);

            return (
              <div key={sub.id} className="space-y-0.5 border-t border-border/60 pt-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate font-medium">
                    {providerLabel} {ch.channelName ? `#${ch.channelName}` : ch.channelId}
                  </span>
                  <Badge variant={chBadge.variant} className="shrink-0">
                    {chBadge.label}
                  </Badge>
                </div>
                {errText && <div className="truncate text-[10px] text-destructive">{errText}</div>}
              </div>
            );
          })}
        </div>

        <DropdownMenuSeparator />
        <DropdownMenuItem disabled={busy || readonly} onClick={onSyncNow}>
          <RefreshCw className={`h-3.5 w-3.5 text-muted-foreground ${busy ? 'animate-spin' : ''}`} />
          <span>立即同步当前仓库</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
