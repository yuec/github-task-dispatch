import * as React from 'react';
import { ChevronRight } from 'lucide-react';
import type { AppState, ChannelInboxItem, SubscriptionConfig } from '@/types';
import { formatCompactTimeAgo } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

interface BossDeskProps {
  subscription: SubscriptionConfig;
  preview: AppState['channelPreview'];
  inbox: ChannelInboxItem[];
  onOpen: () => void;
}

// A human seat links to a shared conversation. It never occupies a worker slot.
export function BossDesk({ subscription, preview, inbox, onOpen }: BossDeskProps) {
  const channel = subscription.humanChannel;
  const latest = preview && preview.repo === subscription.repo &&
    preview.subscriptionId === subscription.id && preview.accountId === channel?.accountId &&
    preview.channelId === channel?.channelId ? preview : null;
  const failed = inbox.some(i => ['failed', 'blocked_hop_limit'].includes(i.status));
  const attention = failed || inbox.some(i => ['waiting_target', 'unconfirmed'].includes(i.status));
  const ready = Boolean(channel?.channelId);
  const name = channel?.channelName || channel?.channelId;
  return (
    <div className="shrink-0 border-b border-border px-2 py-1">
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            value="messages"
            variant="ghost"
            className="h-auto w-full min-w-0 justify-start gap-2 px-1.5 py-1 text-left"
            onClick={onOpen}
          >
            <span aria-hidden="true" className="gtd-boss-portrait size-[42px] shrink-0" />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex items-center gap-1.5">
                <span className="shrink-0 text-[12px] font-semibold">老板席</span>
                {ready && <span className="truncate text-[11px] font-normal text-muted-foreground">#{name}</span>}
                {inbox.length > 0 && (
                  <Badge className="shrink-0" variant={failed ? 'destructive' : attention ? 'warning' : 'info'}>
                    {inbox.length} {attention ? '待处理' : '队列中'}
                  </Badge>
                )}
              </span>
              <span className="truncate text-[11px] font-normal text-muted-foreground">
                {latest?.text ? (
                  <>{latest.sender && <span className="mr-1.5 font-medium text-foreground">{latest.sender}{latest.isReply ? ' 回复' : ''}</span>}{latest.text}</>
                ) : ready ? '与频道成员共享消息和回复' : '选择频道，与其他负责人共享对话'}
              </span>
            </span>
            <span className="flex shrink-0 flex-col items-end gap-0.5">
              <span className="inline-flex items-center gap-0.5 text-[11px] text-primary dark:text-blue-300">
                {ready ? '全部对话' : '选择频道'}<ChevronRight className="size-3.5" />
              </span>
              {latest?.createdAtMs ? <span className="pr-1 text-[10px] font-normal text-muted-foreground">{formatCompactTimeAgo(latest.createdAtMs)}</span> : null}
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
