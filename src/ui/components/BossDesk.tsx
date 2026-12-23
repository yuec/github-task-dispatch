import * as React from 'react';
import { MessageSquare } from 'lucide-react';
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

export function formatChannelPreviewSummary(raw: string): string {
  const input = String(raw || '');
  if (!input) return '';
  return input
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, '@$1')
    .replace(/<([@#][^|>]+)\|([^>]+)>/g, (_, prefix, label) => `${prefix[0]}${label}`)
    .replace(/<([^|>]+)\|([^>]+)>/g, '$2')
    .replace(/<([^>]+)>/g, '$1')
    .replace(/```[^\n]*\n?/g, ' ')
    .replace(/[`*]/g, '')
    .replace(/(^|[^\w])_+([^_\n]+?)_+(?=$|[^\w])/g, '$1$2')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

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
          'inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1 overflow-hidden rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          channelHealth.healthState === 'error'
            ? 'border-destructive/30 bg-destructive/10 text-destructive hover:bg-destructive/15'
            : channelHealth.healthState === 'reconnecting'
              ? 'border-amber-500/30 bg-amber-500/10 text-amber-700 hover:bg-amber-500/15 dark:text-amber-300'
              : 'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/15 dark:text-emerald-300'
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
        <span
          className={cn(
            'min-w-0 truncate',
            channelHealth.healthState !== 'error' && 'font-mono'
          )}
        >
          {channelHealth.healthState === 'error'
            ? 'Slack 异常'
            : channelHealth.channelDisplay}
        </span>
      </button>
    ) : null;

  const channelMessagesButton = canOpenChannel ? (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          size="icon"
          variant="outline"
          value="messages"
          aria-label={ready ? '打开全部对话' : '选择频道'}
          className="h-6 w-6 shrink-0 text-primary dark:text-blue-300"
          onClick={onOpenChannel}
        >
          <MessageSquare className="size-3.5" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>
        {ready ? '打开全部对话' : '选择频道'}
      </TooltipContent>
    </Tooltip>
  ) : null;

  const topTodo = todos[0] || null;
  const isUrgent = todos.some(
    (todo) =>
      todo.category === 'approval' ||
      todo.inboxStatus === 'failed' ||
      todo.sourceKinds.includes('identity-mismatch')
  );
  const statusLabel = topTodo ? getBossTodoStatusLabel(topTodo) : '';
  const waiting = topTodo && topTodo.waitingSinceMs > 0 ? formatElapsedDuration(topTodo.waitingSinceMs) : '';
  const summaryText = topTodo ? (topTodo.number ? `#${topTodo.number} ${topTodo.title}` : topTodo.title) : '';
  const latestPreviewText = latest?.text ? formatChannelPreviewSummary(latest.text) : '';
  const latestTimeAgo = latest?.createdAtMs ? formatCompactTimeAgo(latest.createdAtMs) : '';

  return (
    <div
      data-slot="boss-desk"
      data-urgency={topTodo ? (isUrgent ? 'urgent' : 'warning') : 'none'}
      className={cn(
        'shrink-0 border-b border-border border-l-[3px] px-2 py-1',
        !topTodo
          ? 'border-l-transparent'
          : isUrgent
            ? 'border-l-destructive'
            : 'border-l-amber-500'
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        <span aria-hidden="true" className="gtd-boss-portrait size-[38px] shrink-0" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 items-center justify-between gap-1.5">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className="shrink-0 text-[12px] font-semibold">老板席</span>
              {channelStatusButton}
              {!topTodo && inbox.length > 0 && (
                <Badge className="shrink-0" variant="info">
                  {inbox.length} 队列中
                </Badge>
              )}
            </div>

            {(topTodo || channelMessagesButton) && (
              <div className="flex shrink-0 items-center gap-1">
                {topTodo && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        className={cn(
                          'h-6 shrink-0 rounded-full px-2 text-[11px] font-semibold shadow-none',
                          isUrgent
                            ? 'border-destructive/35 bg-destructive/15 text-destructive hover:bg-destructive/20'
                            : 'border-amber-500/35 bg-amber-500/15 text-amber-800 hover:bg-amber-500/25 dark:text-amber-300'
                        )}
                        onClick={onOpenInbox}
                      >
                        待办 {todos.length}
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>打开老板待办收件箱查看全部 {todos.length} 项待办</TooltipContent>
                  </Tooltip>
                )}

                {channelMessagesButton}
              </div>
            )}
          </div>

          {topTodo ? (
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
          ) : (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  className="h-auto w-full min-w-0 justify-start gap-1.5 rounded px-1 py-0.5 text-left text-[11px] font-normal text-muted-foreground"
                  onClick={onOpenChannel}
                >
                  <span className="min-w-0 flex-1 truncate">
                    {latestPreviewText ? (
                      <>
                        {latest?.sender && (
                          <span className="mr-1.5 font-medium text-foreground">
                            {latest.sender}
                            {latest.isReply ? ' 回复' : ''}
                          </span>
                        )}
                        {latestPreviewText}
                      </>
                    ) : ready ? (
                      '与频道成员共享消息和回复'
                    ) : (
                      '选择频道，与其他负责人共享对话'
                    )}
                  </span>
                  {latestTimeAgo && (
                    <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
                      {latestTimeAgo}
                    </span>
                  )}
                </Button>
              </TooltipTrigger>
              <TooltipContent className="max-w-[250px]">
                {ready ? '打开共享频道的消息和线程。' : '打开 Slack 频道设置。'}
                {inbox.length > 0 && '数字为入站指令队列中的消息数，不代表未读聊天。'}
              </TooltipContent>
            </Tooltip>
          )}
        </div>
      </div>
    </div>
  );
}
