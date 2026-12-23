import * as React from 'react';
import {
  ArrowUpRight,
  Check,
  Copy,
  Download,
  FileText,
  MessageSquare,
  Reply,
  ShieldAlert,
} from 'lucide-react';
import type {
  ChannelAttachmentItem,
  ChannelAttachmentPreview,
  ChannelMessageItem,
} from '@/types';
import { cn, copyTextToClipboard } from '@/lib/utils';
import { RoleAvatar } from '@/components/RoleAvatar';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Item, ItemContent } from '@/components/ui/item';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { useToast } from '@/components/ui/toaster';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { formatClockTime, formatFileSize, getInboxBadgeMeta } from './formatters';

const AUTO_IMAGE_PREVIEW_MAX_BYTES = 4 * 1024 * 1024;

export interface ChannelMessageRowProps {
  message: ChannelMessageItem;
  selfBotAvatarUrl?: string;
  previews: Record<string, ChannelAttachmentPreview>;
  onLoadAttachment: (att: ChannelAttachmentItem, msg: ChannelMessageItem, refresh?: boolean) => void;
  onPreviewImage: (att: ChannelAttachmentItem, msg: ChannelMessageItem) => void;
  onOpenTask?: (repo: string, number: number) => void;
  onOpenThread?: (msg: ChannelMessageItem) => void;
  onReplyToMessage?: (msg: ChannelMessageItem) => void;
  onOpenChannelSettings?: () => void;
  onOpenActivity?: () => void;
  onBindSubscription?: (subscriptionId: string) => void;
  isThreadHeader?: boolean;
  hideThreadAction?: boolean;
}

export function ChannelMessageRow({
  message,
  selfBotAvatarUrl = '',
  previews,
  onLoadAttachment,
  onPreviewImage,
  onOpenTask,
  onOpenThread,
  onReplyToMessage,
  onOpenChannelSettings,
  onOpenActivity,
  onBindSubscription,
  isThreadHeader = false,
  hideThreadAction = false,
}: ChannelMessageRowProps) {
  const { toast } = useToast();
  const [copiedFileId, setCopiedFileId] = React.useState<string>('');
  const [avatarImgError, setAvatarImgError] = React.useState(false);
  const effectiveAvatarUrl = message.isSelfBot
    ? message.senderAvatarDataUrl || selfBotAvatarUrl
    : message.senderAvatarDataUrl || '';

  React.useEffect(() => {
    setAvatarImgError(false);
  }, [effectiveAvatarUrl]);

  const inboxMeta = getInboxBadgeMeta(message.inboxStatus);
  const avatarInitial = (message.sender_name || message.sender_id || '?')
    .replace(/^@+/, '')
    .slice(0, 1)
    .toUpperCase();

  const handleCopyPath = async (fileId: string, localPath: string) => {
    try {
      await copyTextToClipboard(localPath);
      setCopiedFileId(fileId);
      setTimeout(() => setCopiedFileId((prev) => (prev === fileId ? '' : prev)), 1800);
      toast({ title: '已复制本地路径', description: localPath });
    } catch {
      toast({ variant: 'destructive', title: '复制失败', description: localPath });
    }
  };

  return (
    <Item
      className={cn(
        'items-start gap-2.5 px-3 py-2.5',
        isThreadHeader && 'bg-muted/30',
        message.inboxStatus === 'failed' && 'bg-destructive/[0.03]'
      )}
    >
      {message.isSelfBot ? (
        <RoleAvatar
          role="control"
          size="sm"
          className="mt-0.5"
          imageUrl={effectiveAvatarUrl}
          label={message.sender_name}
        />
      ) : effectiveAvatarUrl && !avatarImgError ? (
        <img
          src={effectiveAvatarUrl}
          alt={message.sender_name}
          onError={() => setAvatarImgError(true)}
          className="mt-0.5 h-6 w-6 shrink-0 rounded-full bg-muted object-cover"
        />
      ) : (
        <span
          className={cn(
            'mt-0.5 inline-flex h-6 w-6 shrink-0 select-none items-center justify-center rounded-full text-[11px] font-semibold',
            message.is_bot
              ? 'bg-indigo-500/12 text-indigo-700 dark:text-indigo-300'
              : 'bg-secondary text-secondary-foreground'
          )}
          aria-label={message.sender_name}
        >
          {avatarInitial || 'U'}
        </span>
      )}

      <ItemContent className="space-y-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs font-semibold text-foreground">{message.sender_name}</span>
          {(message.is_bot || message.isSelfBot) && (
            <Badge variant="secondary" className="h-4 px-1 text-[10px]">
              {message.isSelfBot ? '本插件 Bot' : 'Bot'}
            </Badge>
          )}
          <span className="text-[10px] text-muted-foreground tabular-nums">
            {formatClockTime(message.created_at_ms)}
          </span>
          {inboxMeta && (
            <>
              {message.inboxError ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Badge
                      variant="outline"
                      tabIndex={0}
                      aria-label={`${inboxMeta.label}: ${message.inboxError}`}
                      className={cn(
                        'h-4 cursor-help px-1.5 text-[10px] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                        inboxMeta.tone
                      )}
                    >
                      {inboxMeta.label}
                    </Badge>
                  </TooltipTrigger>
                  <TooltipContent>{message.inboxError}</TooltipContent>
                </Tooltip>
              ) : (
                <Badge variant="outline" className={cn('h-4 px-1.5 text-[10px]', inboxMeta.tone)}>
                  {inboxMeta.label}
                </Badge>
              )}
              {message.inboxStatus === 'waiting_target' &&
                (onBindSubscription || onOpenActivity) && (
                  <Button
                    type="button"
                    variant="link"
                    size="inline"
                    onClick={() =>
                      onBindSubscription
                        ? onBindSubscription(message.subscription_id)
                        : onOpenActivity?.()
                    }
                    className="text-[10px]"
                  >
                    去绑定窗口
                  </Button>
                )}
              {(message.inboxStatus === 'failed' || message.inboxStatus === 'unconfirmed' || message.inboxStatus === 'blocked_hop_limit') &&
                onOpenActivity && (
                  <Button
                    type="button"
                    variant="link"
                    size="inline"
                    onClick={() => onOpenActivity()}
                    className="text-[10px]"
                  >
                    去处理
                  </Button>
                )}
            </>
          )}
          {message.linkedTask && (
            <button
              type="button"
              onClick={() =>
                onOpenTask?.(message.linkedTask!.repo, message.linkedTask!.number)
              }
              className="inline-flex cursor-pointer items-center gap-0.5 rounded border border-primary/25 bg-primary/8 px-1.5 py-0.5 text-[10px] font-medium text-primary transition-colors hover:bg-primary/15"
              title={`${message.linkedTask.repo} #${message.linkedTask.number} ${message.linkedTask.title}`}
            >
              <span className="font-mono">#{message.linkedTask.number}</span>
              {message.linkedTask.title && (
                <span className="max-w-[140px] truncate">{message.linkedTask.title}</span>
              )}
              <ArrowUpRight className="h-2.5 w-2.5 shrink-0" />
            </button>
          )}
          {onReplyToMessage && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  onClick={() => onReplyToMessage(message)}
                  aria-label="回复此条"
                  className="ml-auto h-5 w-5 shrink-0 text-muted-foreground hover:text-foreground"
                >
                  <Reply className="h-3 w-3" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>回复此条</TooltipContent>
            </Tooltip>
          )}
        </div>

        {message.replyTo && (
          <div className="flex min-w-0 items-center gap-1 rounded border-l-2 border-primary/40 bg-muted/40 px-2 py-0.5 text-[10px] text-muted-foreground">
            <Reply className="h-2.5 w-2.5 shrink-0" />
            <span className="truncate">
              回复{' '}
              {message.replyTo.issueNumber ? `#${message.replyTo.issueNumber} ` : ''}
              {message.replyTo.senderName}
              {message.replyTo.textPreview ? `: 「${message.replyTo.textPreview}」` : ''}
            </span>
          </div>
        )}

        {message.text && (
          <div className="whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground">
            {message.text}
          </div>
        )}

        {message.attachments.length > 0 && (
          <div className="space-y-1.5 pt-0.5">
            {message.attachments.map((att) => {
              const preview =
                (message.subscription_id
                  ? previews[`${message.subscription_id}::${att.id}`]
                  : undefined) ?? previews[att.id];
              const sizeStr = formatFileSize(att.size);
              if (att.isImage) {
                return (
                  <div key={att.id} className="space-y-1">
                    {preview?.dataUrl ? (
                      <div className="inline-flex flex-col gap-1 rounded-md border border-border bg-muted/20 p-1.5">
                        <button
                          type="button"
                          onClick={() => onPreviewImage(att, message)}
                          className="group relative cursor-zoom-in overflow-hidden rounded bg-background"
                        >
                          <img
                            src={preview.dataUrl}
                            alt={att.name}
                            className="max-h-44 max-w-full rounded object-contain transition-opacity group-hover:opacity-95"
                          />
                        </button>
                        <div className="flex items-center justify-between gap-2 px-0.5 text-[10px] text-muted-foreground">
                          <span className="min-w-0 truncate">
                            {att.name} ({sizeStr})
                          </span>
                          {preview.localPath && (
                            <button
                              type="button"
                              onClick={() => void handleCopyPath(att.id, preview.localPath!)}
                              className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 text-primary hover:underline"
                            >
                              {copiedFileId === att.id ? (
                                <>
                                  <Check className="h-2.5 w-2.5" />
                                  <span>已复制</span>
                                </>
                              ) : (
                                <>
                                  <Copy className="h-2.5 w-2.5" />
                                  <span>路径</span>
                                </>
                              )}
                            </button>
                          )}
                        </div>
                      </div>
                    ) : preview?.loading ? (
                      <div className="flex items-center gap-2 rounded-md border border-border bg-muted/20 p-2">
                        <Skeleton className="h-12 w-16 rounded" />
                        <div className="space-y-1 text-[11px] text-muted-foreground">
                          <div className="font-medium text-foreground">{att.name}</div>
                          <div className="flex items-center gap-1">
                            <Spinner className="h-3 w-3" />
                            <span>正在加载图片...</span>
                          </div>
                        </div>
                      </div>
                    ) : preview?.missingScope ? (
                      <Alert variant="warning" className="py-2">
                        <ShieldAlert />
                        <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                          <span>查看图片「{att.name}」需要补充 files:read 权限</span>
                          <div className="flex items-center gap-1.5">
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              onClick={() => onLoadAttachment(att, message, true)}
                            >
                              重试
                            </Button>
                            {onOpenChannelSettings && (
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                onClick={onOpenChannelSettings}
                              >
                                去补齐权限
                              </Button>
                            )}
                          </div>
                        </AlertDescription>
                      </Alert>
                    ) : (
                      <Card className="bg-muted/20 shadow-none">
                        <CardContent className="flex items-center justify-between gap-2 p-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
                            <div className="min-w-0">
                              <div className="truncate text-[11px] font-medium text-foreground">
                                {att.name}
                              </div>
                              <div className="text-[10px] text-muted-foreground">
                                {preview?.error
                                  ? preview.error
                                  : preview?.tooLarge || att.size > AUTO_IMAGE_PREVIEW_MAX_BYTES
                                    ? `大图 (${sizeStr})，点击下载到本地查看`
                                    : `${att.mimeType} | ${sizeStr}`}
                              </div>
                            </div>
                          </div>
                          {preview?.localPath ? (
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              onClick={() => void handleCopyPath(att.id, preview.localPath!)}
                            >
                              {copiedFileId === att.id ? (
                                <Check className="h-3 w-3" />
                              ) : (
                                <Copy className="h-3 w-3" />
                              )}
                              <span>{copiedFileId === att.id ? '已复制' : '复制路径'}</span>
                            </Button>
                          ) : (
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              onClick={() =>
                                onLoadAttachment(att, message, Boolean(preview?.error))
                              }
                            >
                              <Download className="h-3 w-3" />
                              <span>{preview?.error ? '重试' : '加载图片'}</span>
                            </Button>
                          )}
                        </CardContent>
                      </Card>
                    )}
                  </div>
                );
              }

              return (
                <Card key={att.id} className="bg-muted/20 shadow-none">
                  <CardContent className="flex items-center justify-between gap-2 p-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
                      <div className="min-w-0">
                        <div className="truncate text-[11px] font-medium text-foreground">
                          {att.name}
                        </div>
                        <div className="truncate text-[10px] text-muted-foreground">
                          {att.filetype || att.mimeType} | {sizeStr}
                          {preview?.error ? ` | ${preview.error}` : ''}
                        </div>
                      </div>
                    </div>
                    {preview?.missingScope ? (
                      <div className="flex items-center gap-1.5">
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() => onLoadAttachment(att, message, true)}
                        >
                          重试
                        </Button>
                        {onOpenChannelSettings ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            onClick={onOpenChannelSettings}
                          >
                            去补齐权限
                          </Button>
                        ) : null}
                      </div>
                    ) : preview?.loading ? (
                      <Button type="button" size="xs" variant="ghost" disabled>
                        <Spinner className="h-3 w-3" />
                        <span>下载中</span>
                      </Button>
                    ) : preview?.localPath ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => void handleCopyPath(att.id, preview.localPath!)}
                      >
                        {copiedFileId === att.id ? (
                          <Check className="h-3 w-3" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        <span>{copiedFileId === att.id ? '已复制' : '复制路径'}</span>
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => onLoadAttachment(att, message, Boolean(preview?.error))}
                      >
                        <Download className="h-3 w-3" />
                        <span>下载查看</span>
                      </Button>
                    )}
                  </CardContent>
                </Card>
              );
            })}
          </div>
        )}

        {!hideThreadAction && onOpenThread && (
          <div className="flex items-center gap-2 pt-0.5">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => onOpenThread(message)}
              className={cn(
                'h-auto gap-1 px-1.5 py-0.5 text-[11px] font-normal',
                message.replyCount > 0
                  ? 'bg-primary/8 font-medium text-primary hover:bg-primary/15 hover:text-primary'
                  : 'text-muted-foreground hover:bg-muted hover:text-foreground'
              )}
            >
              <MessageSquare className="h-3 w-3" />
              {message.replyCount > 0 ? (
                <span>
                  {message.replyCount} 条回复
                  {message.latestReplyAtMs
                    ? ` | 最新 ${formatClockTime(message.latestReplyAtMs)}`
                    : ''}
                </span>
              ) : (
                <span>回复</span>
              )}
            </Button>
          </div>
        )}
      </ItemContent>
    </Item>
  );
}
