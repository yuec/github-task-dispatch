import * as React from 'react';
import { AlertTriangle, MessageCircle, RefreshCw, RotateCcw, Unlock, X } from 'lucide-react';
import type {
  AppState,
  ChannelCursorInfo,
  ChannelInboxItem,
  ChannelProviderMeta,
  DispatchLogItem,
  OccupancyItem,
  SubscriptionConfig,
} from '@/types';
import { formatTimeAgo } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';

interface LogsViewProps {
  state: AppState;
  subscriptions?: SubscriptionConfig[];
  channelCursors?: ChannelCursorInfo[];
  channelProviders?: ChannelProviderMeta[];
  channelInboxItems?: ChannelInboxItem[];
  occupancies: OccupancyItem[];
  dispatchLogs: DispatchLogItem[];
  onRefreshState: () => void;
  onReleaseSlot: (args: { repo?: string; number?: number; memberId?: string; slot?: string }) => void;
  onRetryChannelInbox?: (args: { id?: number; subscriptionId?: string }) => void;
  onDismissChannelInbox?: (id: number) => void;
}

export function LogsView({
  state,
  subscriptions = [],
  channelCursors = [],
  channelProviders = [],
  channelInboxItems = [],
  occupancies,
  dispatchLogs,
  onRefreshState,
  onReleaseSlot,
  onRetryChannelInbox,
  onDismissChannelInbox,
}: LogsViewProps) {
  const [expandedLogId, setExpandedLogId] = React.useState<number | null>(null);

  return (
    <div className="flex flex-col gap-3">
      {Number(state.pendingPaneCount || 0) > 0 && (
        <div className="rounded-md border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
          当前有 <strong>{state.pendingPaneCount}</strong> 条待认领的 active-pane 派发。
        </div>
      )}

      {/* Compact Health Summary */}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <Card className="p-3">
          <div className="text-[11px] text-muted-foreground">Sidecar 守护进程</div>
          <div className="mt-1 flex items-center gap-1.5 text-xs font-semibold">
            <span
              className={`h-2 w-2 rounded-full ${
                state.sidecar.running ? 'bg-emerald-500' : 'bg-amber-500'
              }`}
            />
            <span>{state.sidecar.running ? '运行中' : state.sidecar.status}</span>
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            最近轮询: {formatTimeAgo(state.sidecar.lastTickAt)}
          </div>
        </Card>

        <Card className="p-3">
          <div className="text-[11px] text-muted-foreground">CLI 工具链</div>
          <div className="mt-1 space-y-0.5 font-mono text-[11px]">
            <div>
              gh: {state.toolchain.gh.found ? 'OK' : 'MISSING'} ({state.auth.login || '未登录'})
            </div>
            <div>agentapi: {state.toolchain.agentapi.found ? 'OK' : 'MISSING'}</div>
          </div>
        </Card>

        <Card className="p-3">
          <div className="flex items-center justify-between gap-2">
            <div className="text-[11px] text-muted-foreground">轮询周期</div>
            <Button variant="outline" size="xs" onClick={onRefreshState}>
              <RefreshCw className="h-3 w-3" />
              <span>刷新</span>
            </Button>
          </div>
          <div className="mt-1 space-y-0.5 text-xs font-semibold">
            <div>GitHub: {state.config.pollIntervalSec}s</div>
            <div>Control 渠道: {state.config.channelPollIntervalSec ?? 5}s</div>
          </div>
        </Card>
      </div>

      {/* Control Human Channel Status Strip (only when linked) */}
      {subscriptions
        .filter((s) => s.role === 'control' && s.humanChannel?.enabled && s.humanChannel?.channelId)
        .map((sub) => {
          const ch = sub.humanChannel!;
          const cursor = channelCursors.find(
            (c) =>
              c.subscription_id === sub.id &&
              c.provider === ch.provider &&
              c.channel_id === ch.channelId
          );
          const providerLabel =
            channelProviders.find((p) => p.id === ch.provider)?.name || ch.provider;
          const account = (state.config.channelAccounts || []).find(
            (a) => a.id === ch.accountId
          );
          const runtime = ch.accountId ? state.channelRuntimeStatus?.[ch.accountId] : undefined;
          const transportMode =
            runtime?.transportMode || account?.transportMode || 'polling';
          const lastError = runtime?.lastError || cursor?.last_error || '';

          let statusBadge: {
            label: string;
            variant: 'success' | 'info' | 'warning' | 'destructive' | 'secondary';
          };
          if (transportMode === 'socket') {
            if (runtime?.status === 'connected') {
              statusBadge = { label: 'Socket 实时已连接', variant: 'success' };
            } else if (runtime?.status === 'reconnecting' || runtime?.status === 'fallback_polling') {
              statusBadge = { label: 'Socket 重连中 (已降级轮询)', variant: 'warning' };
            } else if (runtime?.status === 'error') {
              statusBadge = { label: 'Socket 异常 (已降级轮询)', variant: 'destructive' };
            } else if (runtime?.status === 'polling') {
              statusBadge = { label: '轮询中', variant: 'secondary' };
            } else {
              statusBadge = { label: 'Socket 连接中', variant: 'info' };
            }
          } else {
            statusBadge = {
              label: '轮询中',
              variant: lastError ? 'warning' : 'success',
            };
          }

          return (
            <Card key={sub.id} className="flex flex-col gap-1.5 p-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <MessageCircle className="h-3.5 w-3.5 text-indigo-500" />
                  <span className="font-medium">Control 沟通渠道:</span>
                  <Badge variant="info">{providerLabel}</Badge>
                  <span className="font-mono">
                    {ch.channelName ? `#${ch.channelName}` : ch.channelId}
                  </span>
                  <Badge variant={transportMode === 'socket' ? 'info' : 'outline'}>
                    {transportMode === 'socket' ? 'Socket Mode' : 'HTTP 轮询'}
                  </Badge>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-[11px]">
                  <Badge variant={statusBadge.variant}>{statusBadge.label}</Badge>
                  {cursor?.last_poll_at ? (
                    <span className="text-muted-foreground">
                      最近轮询: {formatTimeAgo(cursor.last_poll_at)}
                    </span>
                  ) : null}
                  {transportMode === 'socket' && runtime?.lastEventAt ? (
                    <span className="text-muted-foreground">
                      最近事件: {formatTimeAgo(runtime.lastEventAt)}
                    </span>
                  ) : null}
                </div>
              </div>
              {lastError && (
                <div className="truncate rounded border border-destructive/30 bg-destructive/10 px-2 py-1 text-[11px] text-destructive">
                  最近错误: {lastError}
                </div>
              )}
            </Card>
          );
        })}

      {/* Undelivered Channel Inbox Queue (hidden when 0) */}
      {channelInboxItems.length > 0 && (
        <Card className="border-amber-500/35 p-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold">
              <AlertTriangle className="h-3.5 w-3.5 text-amber-500" />
              <span>未送达的渠道消息 ({channelInboxItems.length})</span>
            </div>
            {onRetryChannelInbox && (
              <Button
                variant="outline"
                size="xs"
                onClick={() => onRetryChannelInbox({})}
              >
                <RotateCcw className="h-3 w-3" />
                <span>全部重试</span>
              </Button>
            )}
          </div>
          <div className="flex flex-col gap-1.5">
            {channelInboxItems.map((item) => {
              const badge =
                item.status === 'failed'
                  ? { label: '投递失败', variant: 'destructive' as const }
                  : item.status === 'waiting_target'
                    ? { label: '等待绑定窗口', variant: 'warning' as const }
                    : {
                        label:
                          item.retry_count > 0
                            ? `重试中 (${item.retry_count}/${item.max_retries || 3})`
                            : '待投递',
                        variant: 'info' as const,
                      };
              return (
                <div
                  key={item.id}
                  className="flex flex-col gap-1 rounded-md border border-border bg-muted/30 p-2 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <Badge variant={badge.variant}>{badge.label}</Badge>
                      <span className="font-medium">{item.sender_name || item.sender_id || 'human'}</span>
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {item.channel_id}
                      </span>
                      <span className="text-[11px] text-muted-foreground">
                        {formatTimeAgo(item.updated_at)}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {onRetryChannelInbox && (
                        <Button
                          variant="outline"
                          size="xs"
                          onClick={() =>
                            onRetryChannelInbox({
                              id: item.id,
                              subscriptionId: item.subscription_id,
                            })
                          }
                        >
                          <RotateCcw className="h-3 w-3" />
                          <span>立即重试</span>
                        </Button>
                      )}
                      {onDismissChannelInbox && (
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => onDismissChannelInbox(item.id)}
                          aria-label="忽略消息"
                        >
                          <X className="h-3 w-3" />
                          <span>忽略</span>
                        </Button>
                      )}
                    </div>
                  </div>
                  {item.text_preview && (
                    <div className="truncate text-[11px] text-foreground/90">
                      {item.text_preview}
                    </div>
                  )}
                  {item.last_error && (
                    <div className="truncate text-[11px] text-destructive">
                      {item.last_error}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </Card>
      )}

      {/* Active Busy Slots (hidden when 0) */}
      {occupancies.length > 0 && (
        <Card className="p-3">
          <div className="mb-2 text-xs font-semibold">
            活跃占用槽位 ({occupancies.length})
          </div>
          <div className="flex flex-col gap-1.5">
            {occupancies.map((occ) => (
              <div
                key={`${occ.member_id}:${occ.repo}#${occ.number}:${occ.slot}`}
                className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs"
              >
                <div className="min-w-0 truncate">
                  <strong>{occ.unit}</strong> {'→'} #{occ.number} ({occ.slot})
                  <span className="ml-2 text-[11px] text-muted-foreground">
                    剩余 {Math.max(0, Math.round((occ.expires_at - Date.now()) / 60_000))}m
                  </span>
                </div>
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() =>
                    onReleaseSlot({
                      repo: occ.repo,
                      number: occ.number,
                      memberId: occ.member_id,
                      slot: occ.slot,
                    })
                  }
                  className="shrink-0 text-amber-700 dark:text-amber-300"
                >
                  <Unlock className="h-3 w-3" />
                  <span>释放</span>
                </Button>
              </div>
            ))}
          </div>
        </Card>
      )}

      {/* Dispatch Logs */}
      <Card className="p-3">
        <div className="mb-2 text-xs font-semibold">最近派发日志</div>
        {dispatchLogs.length === 0 ? (
          <div className="py-8 text-center text-xs text-muted-foreground">
            当前仓库暂无派发记录
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {dispatchLogs.map((log) => (
              <div
                key={log.id}
                className="rounded-md border border-border bg-muted/30 p-2.5 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge
                      variant={
                        log.status === 'sent'
                          ? 'success'
                          : log.status === 'queued_busy'
                            ? 'warning'
                            : log.status === 'failed'
                              ? 'destructive'
                              : 'info'
                      }
                    >
                      {log.status}
                    </Badge>
                    <span className="font-medium">
                      {log.unit || log.subscription_id} ({log.slot}) {'→'} #{log.number}
                    </span>
                    {log.model_used && (
                      <span className="font-mono text-[10px] text-muted-foreground">
                        {log.model_used}
                        {log.fallback_attempts.length > 1 ? ` (回退 x${log.fallback_attempts.length})` : ''}
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                    <span>{formatTimeAgo(log.updated_at)}</span>
                    {log.prompt_preview && (
                      <Button
                        variant="link"
                        size="xs"
                        className="h-auto p-0 text-[11px]"
                        onClick={() =>
                          setExpandedLogId(expandedLogId === log.id ? null : log.id)
                        }
                      >
                        {expandedLogId === log.id ? '收起' : 'Prompt'}
                      </Button>
                    )}
                  </div>
                </div>

                {log.detail && (
                  <div className="mt-1 truncate text-[11px] text-muted-foreground">
                    {log.detail}
                  </div>
                )}

                {expandedLogId === log.id && log.prompt_preview && (
                  <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap rounded border border-border bg-card p-2 font-mono text-[11px]">
                    {log.prompt_preview}
                  </pre>
                )}
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}
