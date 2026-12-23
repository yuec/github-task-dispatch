import * as React from 'react';
import { ChevronRight, MessageSquare } from 'lucide-react';
import type {
  AppState,
  ChannelAccountConfig,
  ChannelCursorInfo,
  ChannelInboxItem,
  ChannelRuntimeStatus,
  SubscriptionConfig,
} from '@/types';
import { getBossTodoStatusLabel, type BossTodoItem } from '@/lib/boss-todos';
import { getControlChannelHealth } from '@/lib/status';
import { cn, formatCompactTimeAgo, formatElapsedDuration } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

export interface BossDeskProps {
  subscription: SubscriptionConfig | null;
  preview: AppState['channelPreview'];
  inbox: ChannelInboxItem[];
  todos: BossTodoItem[];
  channelCursors?: ChannelCursorInfo[];
  channelRuntimeStatus?: Record<string, ChannelRuntimeStatus>;
  channelAccounts?: ChannelAccountConfig[];
  onOpenChannel: () => void;
  onOpenChannelSettings?: (subscription: SubscriptionConfig) => void;
  onOpenInbox: () => void;
  onOpenTodo: (todo: BossTodoItem) => void;
}

// A human seat links to a shared conversation and human action inbox. It never occupies a worker slot.
export function BossDesk({
  subscription,
  preview,
  inbox,
  todos,
  channelCursors = [],
  channelRuntimeStatus = {},
  channelAccounts = [],
  onOpenChannel,
  onOpenChannelSettings,
  onOpenInbox,
  onOpenTodo,
}: BossDeskProps) {
  const channel = subscription?.humanChannel;
  const latest =
    subscription &&
    preview &&
    preview.repo === subscription.repo &&
    preview.subscriptionId === subscription.id &&
    preview.accountId === channel?.accountId &&
    preview.channelId === channel?.channelId
      ? preview
      : null;
  const ready = Boolean(channel?.channelId);
  const canOpenChannel = Boolean(subscription);

  const channelHealth = React.useMemo(
    () =>
      getControlChannelHealth(
        subscription,
        channelCursors,
        channelRuntimeStatus,
        channelAccounts
      ),
    [subscription, channelCursors, channelRuntimeStatus, channelAccounts]
  );

  const botIdText = channelHealth.account?.botId || channelHealth.account?.accountId || '';
  const channelStatusButton =
    channelHealth.enabled && subscription ? (
      <button
        type="button"
        onClick={() => {
          if (channelHealth.healthState === 'error' && onOpenChannelSettings) {
            onOpenChannelSettings(subscription);
          } else {
            onOpenChannel();
          }
        }}
        title={`${channelHealth.providerLabel} ${channelHealth.channelDisplay} (${channelHealth.statusLabel})${botIdText ? ` | Bot ID: ${botIdText}` : ''}${channelHealth.errorText ? `: ${channelHealth.errorText}` : ''}`}
        aria-label={
          channelHealth.healthState === 'error'
            ? 'Slack 异常，点击打开渠道设置'
            : `Slack 渠道 ${channelHealth.channelDisplay}，点击打开全部对话`
        }
        className={cn(
          'inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          channelHealth.healthState === 'error'
            ? 'bg-destructive/10 text-destructive hover:bg-destructive/15'
            : 'text-foreground/80 hover:bg-muted'
        )}
      >
        <span
          className={cn(
            'h-1.5 w-1.5 shrink-0 rounded-full',
            channelHealth.healthState === 'error'
              ? 'bg-destructive'
              : channelHealth.healthState === 'reconnecting'
                ? 'bg-amber-500'
                : 'bg-emerald-500'
          )}
        />
        <span className="max-w-[64px] truncate font-mono sm:max-w-[96px]">
          {channelHealth.healthState === 'error'
            ? 'Slack 异常'
            : channelHealth.channelDisplay}
        </span>
      </button>
    ) : null;

  const topTodo = todos[0] || null;

  if (topTodo) {
    const statusLabel = getBossTodoStatusLabel(topTodo);
    const waiting = topTodo.waitingSinceMs > 0 ? formatElapsedDuration(topTodo.waitingSinceMs) : '';
    const isUrgent =
      topTodo.category === 'approval' ||
      topTodo.inboxStatus === 'failed' ||
      topTodo.sourceKinds.includes('identity-mismatch');
    const summaryText = topTodo.number ? `#${topTodo.number} ${topTodo.title}` : topTodo.title;

    return (
      <div
        data-slot="boss-desk"
        data-urgency={isUrgent ? 'urgent' : 'warning'}
        className={cn(
          'shrink-0 border-b border-border border-l-[3px] px-2 py-1',
          isUrgent ? 'border-l-destructive' : 'border-l-amber-500'
        )}
      >
        <div className="flex min-w-0 items-center gap-2">
          <span aria-hidden="true" className="gtd-boss-portrait size-[38px] shrink-0" />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <div className="flex min-w-0 items-center justify-between gap-1">
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <span className="shrink-0 text-[12px] font-semibold">老板席</span>
                <Badge className="shrink-0" variant={isUrgent ? 'destructive' : 'warning'}>
                  {todos.length} 项待我处理
                </Badge>
                {channelStatusButton}
              </div>

              <div className="flex shrink-0 items-center gap-1">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      className="h-6 shrink-0 px-1.5 text-[11px]"
                      onClick={onOpenInbox}
                    >
                      待办 ({todos.length})
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>打开老板待办收件箱查看全部 {todos.length} 项待办</TooltipContent>
                </Tooltip>

                {canOpenChannel && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        value="messages"
                        aria-label={ready ? '打开全部对话' : '选择频道'}
                        className="h-6 w-6 shrink-0 text-primary dark:text-blue-300"
                        onClick={onOpenChannel}
                      >
                        <MessageSquare className="size-3.5" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>
                      {ready ? '打开全部对话' : '打开 Slack 频道设置。'}
                    </TooltipContent>
                  </Tooltip>
                )}
              </div>
            </div>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  className="h-auto w-full min-w-0 justify-start gap-1.5 rounded px-1 py-0.5 text-left text-[11px] font-normal text-muted-foreground"
                  onClick={() => onOpenTodo(topTodo)}
                >
                  <span className="shrink-0 font-medium text-foreground">{statusLabel}</span>
                  <span className="min-w-0 flex-1 truncate">{summaryText}</span>
                  {waiting && (
                    <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
                      已等 {waiting}
                    </span>
                  )}
                </Button>
              </TooltipTrigger>
              <TooltipContent className="max-w-[260px]">
                {topTodo.thread
                  ? '点击直达该待办关联的 Slack Thread 并快捷回复。'
                  : topTodo.category === 'delivery'
                    ? '点击打开活动与重试视图处理异常。'
                    : '点击打开任务详情查看时间线与评论。'}
              </TooltipContent>
            </Tooltip>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      data-slot="boss-desk"
      data-urgency="none"
      className="shrink-0 border-b border-border border-l-[3px] border-l-transparent px-2 py-1"
    >
      <div className="flex min-w-0 items-center gap-1">
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              value="messages"
              variant="ghost"
              className="h-auto min-w-0 flex-1 justify-start gap-2 px-1.5 py-1 text-left"
              onClick={onOpenChannel}
            >
              <span aria-hidden="true" className="gtd-boss-portrait size-[38px] shrink-0" />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex items-center gap-1.5">
                  <span className="shrink-0 text-[12px] font-semibold">老板席</span>
                  <Badge className="shrink-0" variant="secondary">
                    无待办
                  </Badge>
                  {inbox.length > 0 && (
                    <Badge className="shrink-0" variant="info">
                      {inbox.length} 队列中
                    </Badge>
                  )}
                </span>
                <span className="truncate text-[11px] font-normal text-muted-foreground">
                  {latest?.text ? (
                    <>
                      {latest.sender && (
                        <span className="mr-1.5 font-medium text-foreground">
                          {latest.sender}
                          {latest.isReply ? ' 回复' : ''}
                        </span>
                      )}
                      {latest.text}
                    </>
                  ) : ready ? (
                    '与频道成员共享消息和回复'
                  ) : (
                    '选择频道，与其他负责人共享对话'
                  )}
                </span>
              </span>
              <span className="flex shrink-0 flex-col items-end gap-0.5">
                <span className="inline-flex items-center gap-0.5 text-[11px] text-primary dark:text-blue-300">
                  {ready ? '全部对话' : '选择频道'}
                  <ChevronRight className="size-3.5" />
                </span>
                {latest?.createdAtMs ? (
                  <span className="pr-1 text-[10px] font-normal text-muted-foreground">
                    {formatCompactTimeAgo(latest.createdAtMs)}
                  </span>
                ) : null}
              </span>
            </Button>
          </TooltipTrigger>
          <TooltipContent className="max-w-[250px]">
            {ready ? '打开共享频道的消息和线程。' : '打开 Slack 频道设置。'}
            {inbox.length > 0 && '数字为入站指令队列中的消息数，不代表未读聊天。'}
          </TooltipContent>
        </Tooltip>
        {channelStatusButton}
      </div>
    </div>
  );
}
