import { RefreshCw } from 'lucide-react';
import type { AppState, SubscriptionConfig } from '@/types';
import { getChannelRuntimeBadge } from '@/lib/status';
import { formatTimeAgo } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Separator } from '@/components/ui/separator';
import { Switch } from '@/components/ui/switch';

interface StatusPopoverProps {
  state: AppState;
  activeRepo: string;
  activeSubs: SubscriptionConfig[];
  busy: boolean;
  onToggleDispatch: (nextVal: boolean) => void;
  onSyncNow: () => void;
}

export function StatusPopover({
  state,
  activeRepo,
  activeSubs,
  busy,
  onToggleDispatch,
  onSyncNow,
}: StatusPopoverProps) {
  const needsAttention = !state.sidecar.running || !state.auth.ok;
  const isDispatching = !needsAttention && state.config.dispatchEnabled;

  const dotClass = needsAttention
    ? 'bg-destructive'
    : isDispatching
      ? 'bg-emerald-500'
      : 'bg-muted-foreground/60';
  const statusLabel = needsAttention
    ? '需处理'
    : isDispatching
      ? '自动派发中'
      : '已暂停';

  const channelSubs = activeSubs.filter(
    (s) => s.role === 'control' && s.humanChannel?.enabled && s.humanChannel?.channelId
  );

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="sm" className="h-7 gap-1.5 px-2 text-xs">
          <span className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`} />
          <span>{statusLabel}</span>
        </Button>
      </PopoverTrigger>

      <PopoverContent align="end" className="space-y-3 text-xs">
        {/* Global Auto-Dispatch Toggle */}
        <div className="flex items-start justify-between gap-3">
          <div className="space-y-0.5">
            <div className="font-semibold">自动派发</div>
            <div className="text-[11px] leading-relaxed text-muted-foreground">
              开启后会把匹配的任务自动发送到对应窗口
            </div>
          </div>
          <Switch
            checked={state.config.dispatchEnabled}
            onCheckedChange={onToggleDispatch}
          />
        </div>

        <Separator />

        {/* Diagnostic Status Rows */}
        <div className="space-y-1.5 text-[11px]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">Sidecar</span>
            <span className="font-medium">
              {state.sidecar.running
                ? `运行中 | ${formatTimeAgo(state.sidecar.lastTickAt)}`
                : state.sidecar.status}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">GitHub CLI</span>
            <span className="font-mono font-medium">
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
              GitHub {state.config.pollIntervalSec}s | 渠道 {state.config.channelPollIntervalSec ?? 5}s
            </span>
          </div>
        </div>

        {channelSubs.length > 0 && (
          <>
            <Separator />
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-muted-foreground">Control 外部渠道</div>
              {channelSubs.map((sub) => {
                const ch = sub.humanChannel!;
                const providerLabel =
                  state.channelProviders?.find((p) => p.id === ch.provider)?.name || ch.provider;
                const account = (state.config.channelAccounts || []).find(
                  (a) => a.id === ch.accountId
                );
                const runtime = ch.accountId
                  ? state.channelRuntimeStatus?.[ch.accountId]
                  : undefined;
                const cursor = (state.channelCursors || []).find(
                  (c) =>
                    c.subscription_id === sub.id &&
                    c.provider === ch.provider &&
                    c.channel_id === ch.channelId
                );
                const errText = runtime?.lastError || cursor?.last_error || '';
                const badge = getChannelRuntimeBadge(account, runtime, errText);

                return (
                  <div key={sub.id} className="space-y-1">
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="min-w-0 truncate font-medium">
                        {providerLabel} {ch.channelName ? `#${ch.channelName}` : ch.channelId}
                      </span>
                      <Badge variant={badge.variant} className="shrink-0">
                        {badge.label}
                      </Badge>
                    </div>
                    {errText && (
                      <div className="truncate text-[10px] text-destructive">{errText}</div>
                    )}
                  </div>
                );
              })}
            </div>
          </>
        )}

        {activeRepo && (
          <>
            <Separator />
            <Button
              variant="outline"
              size="sm"
              className="w-full"
              disabled={busy}
              onClick={onSyncNow}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
              <span>立即同步当前仓库</span>
            </Button>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}
