import * as React from 'react';
import { ChevronRight } from 'lucide-react';
import type { AppState, ChannelInboxItem, SubscriptionConfig } from '@/types';
import { getBossTodoStatusLabel, type BossTodoItem } from '@/lib/boss-todos';
import { formatCompactTimeAgo, formatElapsedDuration } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

export interface BossDeskProps {
  subscription: SubscriptionConfig | null;
  preview: AppState['channelPreview'];
  inbox: ChannelInboxItem[];
  todos: BossTodoItem[];
  onOpenChannel: () => void;
  onOpenInbox: () => void;
  onOpenTodo: (todo: BossTodoItem) => void;
}

// A human seat links to a shared conversation and human action inbox. It never occupies a worker slot.
export function BossDesk({
  subscription,
  preview,
  inbox,
  todos,
  onOpenChannel,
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
  const name = channel?.channelName || channel?.channelId;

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
      <div className="shrink-0 border-b border-border px-2 py-1">
        <div className="flex min-w-0 items-center gap-1">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                className="h-auto min-w-0 flex-1 justify-start gap-2 px-1.5 py-1 text-left"
                onClick={() => onOpenTodo(topTodo)}
              >
                <span aria-hidden="true" className="gtd-boss-portrait size-[42px] shrink-0" />
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="shrink-0 text-[12px] font-semibold">老板席</span>
                    <Badge
                      className="shrink-0"
                      variant={isUrgent ? 'destructive' : 'warning'}
                    >
                      {todos.length} 项待我处理
                    </Badge>
                    {ready && (
                      <span className="hidden truncate text-[11px] font-normal text-muted-foreground sm:inline">
                        #{name}
                      </span>
                    )}
                  </span>
                  <span className="flex min-w-0 items-center gap-1.5 text-[11px] font-normal text-muted-foreground">
                    <span className="shrink-0 font-medium text-foreground">{statusLabel}</span>
                    <span className="min-w-0 flex-1 truncate">{summaryText}</span>
                    {waiting && (
                      <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
                        已等 {waiting}
                      </span>
                    )}
                  </span>
                </span>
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

          <div className="flex shrink-0 items-center gap-1">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  className="h-7 shrink-0 px-2 text-[11px]"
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
                    size="xs"
                    variant="ghost"
                    value="messages"
                    className="h-7 shrink-0 gap-0.5 px-1.5 text-[11px] text-primary dark:text-blue-300"
                    onClick={onOpenChannel}
                  >
                    <span>{ready ? '频道' : '选择频道'}</span>
                    <ChevronRight className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  {ready ? '打开完整共享频道对话。' : '打开 Slack 频道设置。'}
                </TooltipContent>
              </Tooltip>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="shrink-0 border-b border-border px-2 py-1">
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            value="messages"
            variant="ghost"
            className="h-auto w-full min-w-0 justify-start gap-2 px-1.5 py-1 text-left"
            onClick={onOpenChannel}
          >
            <span aria-hidden="true" className="gtd-boss-portrait size-[42px] shrink-0" />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex items-center gap-1.5">
                <span className="shrink-0 text-[12px] font-semibold">老板席</span>
                {ready && (
                  <span className="truncate text-[11px] font-normal text-muted-foreground">
                    #{name}
                  </span>
                )}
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
    </div>
  );
}
