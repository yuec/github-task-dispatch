import * as React from 'react';
import { useMessageHistory } from '@/components/MessageHistory';
import {
  AlertCircle,
  ArrowUpRight,
  AtSign,
  Check,
  Copy,
  Download,
  FileText,
  Hash,
  MessageSquare,
  Paperclip,
  RefreshCw,
  Send,
  ShieldAlert,
  X,
} from 'lucide-react';
import type {
  AppState,
  ChannelAttachmentItem,
  ChannelAttachmentPreview,
  ChannelCursorInfo,
  ChannelMessageItem,
  ChannelRuntimeStatus,
  ChannelUserItem,
  PendingOutgoingFile,
  SlackScopeGap,
  TaskItem,
} from '@/types';
import { getConnectionRecoveryAction } from '@/lib/status';
import { cn, copyTextToClipboard } from '@/lib/utils';
import type { SlackDialogFocus } from '@/components/slack/types';
import { RoleAvatar } from '@/components/RoleAvatar';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty';
import { Input, Textarea } from '@/components/ui/input';
import { Item, ItemContent, ItemGroup } from '@/components/ui/item';
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { useToast } from '@/components/ui/toaster';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

const MAX_PANEL_FILES = 10;
const MAX_PANEL_BYTES = 10 * 1024 * 1024;
const AUTO_IMAGE_PREVIEW_MAX_BYTES = 4 * 1024 * 1024;

export function formatFileSize(bytes: number): string {
  const n = Math.max(0, Number(bytes || 0));
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n >= 10 * 1024 ? 0 : 1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatClockTime(ms: number): string {
  if (!ms) return '';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function getInboxBadgeMeta(
  status: string
): { label: string; tone: string } | null {
  switch (status) {
    case 'pending':
    case 'claimed':
    case 'started':
    case 'queued':
      return {
        label: status === 'queued' ? '已排队' : '处理中',
        tone: 'border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300',
      };
    case 'waiting_target':
    case 'unconfirmed':
      return {
        label: status === 'unconfirmed' ? '待确认' : '待绑定窗口',
        tone: 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300',
      };
    case 'failed':
      return {
        label: '派发失败',
        tone: 'border-destructive/40 bg-destructive/10 text-destructive',
      };
    case 'blocked_hop_limit':
      return {
        label: '已拦截防循环',
        tone: 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300',
      };
    default:
      return null;
  }
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error(`读取文件「${file.name}」失败`));
    reader.readAsDataURL(file);
  });
}

interface ChannelMessageRowProps {
  message: ChannelMessageItem;
  selfBotAvatarUrl?: string;
  previews: Record<string, ChannelAttachmentPreview>;
  onLoadAttachment: (att: ChannelAttachmentItem, msg: ChannelMessageItem, refresh?: boolean) => void;
  onPreviewImage: (att: ChannelAttachmentItem, msg: ChannelMessageItem) => void;
  onOpenTask?: (repo: string, number: number) => void;
  onOpenThread?: (msg: ChannelMessageItem) => void;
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
        </div>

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

interface ChannelComposerProps {
  subscriptionId: string;
  channelId: string;
  threadId?: string;
  repo: string;
  knownUsers: ChannelUserItem[];
  openTasks: TaskItem[];
  scopeGap?: SlackScopeGap | null;
  placeholder?: string;
  autoFocus?: boolean;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onSent: (res: any) => void;
  onStateUpdated?: (next: AppState) => void;
  onOpenChannelSettings?: (focus?: SlackDialogFocus) => void;
}

export function ChannelComposer({
  subscriptionId,
  channelId,
  threadId = '',
  repo,
  knownUsers,
  openTasks,
  scopeGap = null,
  placeholder,
  autoFocus = false,
  callUiTool,
  onSent,
  onStateUpdated,
  onOpenChannelSettings,
}: ChannelComposerProps) {
  const { toast } = useToast();
  const [text, setText] = React.useState('');
  const [sending, setSending] = React.useState(false);
  const [pendingFiles, setPendingFiles] = React.useState<PendingOutgoingFile[]>([]);
  const [linkedIssue, setLinkedIssue] = React.useState<TaskItem | null>(null);
  const [issuePickerOpen, setIssuePickerOpen] = React.useState(false);
  const [issuePickerQuery, setIssuePickerQuery] = React.useState('');
  const [missingScopeError, setMissingScopeError] = React.useState('');
  const [sendError, setSendError] = React.useState('');
  const [dragOver, setDragOver] = React.useState(false);

  const [mentionQuery, setMentionQuery] = React.useState('');
  const [mentionStart, setMentionStart] = React.useState<number>(-1);
  const [mentionEnd, setMentionEnd] = React.useState<number>(-1);
  const [mentionOpen, setMentionOpen] = React.useState(false);
  const [mentionIdx, setMentionIdx] = React.useState(0);

  const textareaRef = React.useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const pendingFilesRef = React.useRef<PendingOutgoingFile[]>([]);
  pendingFilesRef.current = pendingFiles;

  React.useEffect(() => {
    return () => {
      for (const f of pendingFilesRef.current) {
        if (f.previewUrl) URL.revokeObjectURL(f.previewUrl);
      }
    };
  }, []);

  const filteredOpenTasks = React.useMemo(() => {
    const q = issuePickerQuery.trim().toLowerCase();
    if (!q) return openTasks;
    return openTasks.filter(
      (t) =>
        String(t.number).includes(q) ||
        `#${t.number}`.includes(q) ||
        (t.title || '').toLowerCase().includes(q)
    );
  }, [openTasks, issuePickerQuery]);

  const missingFilesWriteScope = Boolean(
    scopeGap?.missing?.includes('files:write') && pendingFiles.length > 0
  );

  const mentionCandidates = React.useMemo(() => {
    const q = mentionQuery.trim().toLowerCase();
    const labelCounts = new Map<string, number>();
    for (const u of knownUsers) {
      const label = (u.displayName || u.name || u.id || '').trim().toLowerCase();
      if (label) {
        labelCounts.set(label, (labelCounts.get(label) || 0) + 1);
      }
    }
    const orderedUsers = [
      ...knownUsers.filter((u) => u.isSelfBot),
      ...knownUsers.filter((u) => !u.isSelfBot),
    ];
    const base: Array<{
      key: string;
      label: string;
      handle: string;
      botTag: string;
      botSuffix: string;
      isSelfBot: boolean;
      isBot: boolean;
      sub: string;
      insert: string;
      avatarDataUrl?: string;
    }> = [
      ...orderedUsers.map((u) => {
        const label = u.displayName || u.name || u.id;
        const handle =
          u.name && u.name.toLowerCase() !== label.toLowerCase() ? `@${u.name}` : '';
        const isBot = Boolean(u.isBot);
        const isSelfBot = Boolean(u.isSelfBot);
        const botTag = isSelfBot ? '本插件 Bot' : isBot ? 'Bot' : '';
        const botSuffix = isBot ? u.botId || u.id : '';
        const hasDuplicateLabel = (labelCounts.get(label.trim().toLowerCase()) || 0) > 1;
        return {
          key: u.id,
          label,
          handle,
          botTag,
          botSuffix,
          isSelfBot,
          isBot,
          sub: isBot ? [handle, botTag, botSuffix].filter(Boolean).join(' ') : handle,
          insert: hasDuplicateLabel && u.name ? u.name : label,
          avatarDataUrl: u.avatarDataUrl || '',
        };
      }),
      {
        key: '__here__',
        label: 'here',
        handle: '',
        botTag: '',
        botSuffix: '',
        isSelfBot: false,
        isBot: false,
        sub: '频道在线成员',
        insert: 'here',
      },
      {
        key: '__channel__',
        label: 'channel',
        handle: '',
        botTag: '',
        botSuffix: '',
        isSelfBot: false,
        isBot: false,
        sub: '频道全体成员',
        insert: 'channel',
      },
    ];
    return base
      .filter(
        (c) =>
          !q ||
          c.label.toLowerCase().includes(q) ||
          c.handle.toLowerCase().includes(q) ||
          c.botSuffix.toLowerCase().includes(q) ||
          c.botTag.toLowerCase().includes(q) ||
          c.sub.toLowerCase().includes(q)
      )
      .slice(0, 8);
  }, [knownUsers, mentionQuery]);

  const appendFiles = React.useCallback(
    async (rawList: File[]) => {
      if (rawList.length === 0) return;
      const existing = pendingFilesRef.current;
      if (existing.length + rawList.length > MAX_PANEL_FILES) {
        toast({
          variant: 'destructive',
          title: '附件数量超限',
          description: `单条消息最多发送 ${MAX_PANEL_FILES} 个附件`,
        });
        return;
      }
      let totalSize = existing.reduce((sum, f) => sum + f.size, 0);
      const nextAdded: PendingOutgoingFile[] = [];

      for (let i = 0; i < rawList.length; i++) {
        const file = rawList[i];
        if (!file) continue;
        if (file.size === 0) {
          toast({
            variant: 'destructive',
            title: '空文件已跳过',
            description: `「${file.name || '文件'}」为空文件，Slack 不支持上传`,
          });
          continue;
        }
        totalSize += file.size;
        if (totalSize > MAX_PANEL_BYTES) {
          toast({
            variant: 'destructive',
            title: '附件总大小超限',
            description: `侧栏直传单次合计不能超过 ${MAX_PANEL_BYTES / 1024 / 1024} MB`,
          });
          break;
        }
        const mimeType = file.type || 'application/octet-stream';
        const isImage = mimeType.startsWith('image/');
        const rawName =
          file.name && file.name !== 'image.png'
            ? file.name
            : isImage
              ? `screenshot-${Date.now()}-${i + 1}.png`
              : `attachment-${Date.now()}-${i + 1}`;
        try {
          const base64 = await readFileAsBase64(file);
          const previewUrl = isImage ? URL.createObjectURL(file) : undefined;
          nextAdded.push({
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            name: rawName,
            size: file.size,
            mimeType,
            isImage,
            previewUrl,
            base64,
          });
        } catch (err: any) {
          toast({
            variant: 'destructive',
            title: '读取附件失败',
            description: err?.message || rawName,
          });
        }
      }

      if (nextAdded.length > 0) {
        setPendingFiles((prev) => [...prev, ...nextAdded]);
        setMissingScopeError('');
      }
    },
    [toast]
  );

  const removePendingFile = (id: string) => {
    setPendingFiles((prev) => {
      const target = prev.find((f) => f.id === id);
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((f) => f.id !== id);
    });
  };

  const syncMentionPopover = (nextText: string, cursorPos: number | null) => {
    const pos = typeof cursorPos === 'number' ? cursorPos : nextText.length;
    const prefix = nextText.slice(0, pos);
    const match = prefix.match(/(?:^|[\s\n])@([^\s@\n]*)$/);
    if (match) {
      const atIdx = prefix.lastIndexOf('@');
      setMentionStart(atIdx);
      setMentionEnd(pos);
      setMentionQuery(match[1] || '');
      setMentionIdx(0);
      setMentionOpen(true);
    } else {
      setMentionOpen(false);
    }
  };

  const applyMentionChoice = (insertName: string) => {
    if (mentionStart < 0 || mentionEnd < mentionStart) return;
    const before = text.slice(0, mentionStart);
    const after = text.slice(mentionEnd);
    const insertion = `@${insertName} `;
    const nextText = `${before}${insertion}${after}`;
    setText(nextText);
    setMentionOpen(false);
    const nextCursor = before.length + insertion.length;
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      }
    });
  };

  const handleSend = async () => {
    const cleanText = text.trim();
    if ((!cleanText && pendingFiles.length === 0) || sending) return;
    setSending(true);
    setMissingScopeError('');
    setSendError('');
    try {
      const payload: Record<string, any> = {
        subscriptionId,
        channelId,
        text: cleanText,
      };
      if (threadId) {
        payload.threadId = threadId;
      } else if (linkedIssue) {
        payload.repo = linkedIssue.repo || repo;
        payload.issueNumber = linkedIssue.number;
      }
      if (pendingFiles.length > 0) {
        payload.files = pendingFiles.map((f) => ({ name: f.name, data: f.base64 }));
      }
      const res = await callUiTool('ui_channel_send_message', payload);
      if (res?.missingScope) {
        if (res?.state && onStateUpdated) {
          onStateUpdated(res.state as AppState);
        }
        setMissingScopeError(
          res.error || '当前 Bot 缺少 files:write 权限，附件和文字未发出。'
        );
        return;
      }
      if (res?.ok === false) {
        if (res?.state && onStateUpdated) {
          onStateUpdated(res.state as AppState);
        }
        const errText = String(res.error || 'Slack 消息发送失败');
        setSendError(errText);
        toast({
          variant: 'destructive',
          title: '发送失败',
          description: errText,
        });
        return;
      }
      for (const f of pendingFiles) {
        if (f.previewUrl) URL.revokeObjectURL(f.previewUrl);
      }
      setPendingFiles([]);
      setText('');
      setLinkedIssue(null);
      setMentionOpen(false);
      onSent(res);
      if (res?.pending) {
        toast({
          title: '附件已上传，等待 Slack 处理',
          description: '消息记录将在几秒内自动同步显示',
        });
      }
    } catch (err: any) {
      const errText = String(err?.message || 'Slack 消息发送失败');
      setSendError(errText);
      toast({
        variant: 'destructive',
        title: '发送失败',
        description: errText,
      });
    } finally {
      setSending(false);
    }
  };

  const canSend = (text.trim().length > 0 || pendingFiles.length > 0) && !sending;

  return (
    <div
      className={cn(
        'shrink-0 border-t border-border bg-background/95 px-3 py-2.5 backdrop-blur',
        dragOver && 'bg-primary/5 ring-2 ring-inset ring-primary/40'
      )}
      onDragOver={(e) => {
        if (e.dataTransfer?.types?.includes('Files')) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        setDragOver(false);
        const dropped = Array.from(e.dataTransfer?.files || []);
        if (dropped.length > 0) {
          e.preventDefault();
          void appendFiles(dropped);
        }
      }}
    >
      {(missingScopeError || missingFilesWriteScope) && (
        <Alert variant="warning" className="mb-2 py-2">
          <ShieldAlert />
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>
              {missingScopeError ||
                '当前 Bot 尚未授予 files:write 权限，发送图片/文件需先补齐权限'}
            </span>
            {onOpenChannelSettings && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => onOpenChannelSettings('permissions')}
              >
                去补齐权限
              </Button>
            )}
          </AlertDescription>
        </Alert>
      )}

      {sendError && (
        <Alert variant="destructive" className="mb-2 py-2">
          <AlertCircle />
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 flex-1">{sendError}</span>
            <div className="flex shrink-0 items-center gap-1">
              {onOpenChannelSettings &&
                (() => {
                  const action = getConnectionRecoveryAction(sendError);
                  return action.isRecoverable ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => onOpenChannelSettings(action.focus)}
                    >
                      {action.label}
                    </Button>
                  ) : null;
                })()}
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={sending || (!text.trim() && pendingFiles.length === 0)}
                onClick={() => void handleSend()}
              >
                <RefreshCw className="h-3 w-3" />
                <span>重试</span>
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}

      {pendingFiles.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-1.5">
          {pendingFiles.map((file) => (
            <div
              key={file.id}
              className="group flex items-center gap-1.5 rounded-md border border-border bg-muted/40 p-1 pr-1.5 text-[11px]"
            >
              {file.isImage && file.previewUrl ? (
                <img
                  src={file.previewUrl}
                  alt={file.name}
                  className="h-7 w-7 rounded object-cover"
                />
              ) : (
                <FileText className="ml-1 h-3.5 w-3.5 text-muted-foreground" />
              )}
              <div className="max-w-[140px]">
                <div className="truncate font-medium text-foreground">{file.name}</div>
                <div className="text-[10px] text-muted-foreground">
                  {formatFileSize(file.size)}
                </div>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                onClick={() => removePendingFile(file.id)}
                aria-label={`移除 ${file.name}`}
                className="text-muted-foreground hover:text-foreground"
              >
                <X className="h-3 w-3" />
              </Button>
            </div>
          ))}
        </div>
      )}

      {!threadId && linkedIssue && (
        <div className="mb-2 flex min-w-0 items-center gap-1.5">
          <Badge
            variant="outline"
            className="max-w-full min-w-0 gap-1 border-primary/30 bg-primary/8 text-[11px] text-primary"
          >
            <Hash className="h-3 w-3 shrink-0" />
            <span
              className="min-w-0 truncate"
              title={`关联任务 #${linkedIssue.number} ${linkedIssue.title}`}
            >
              关联任务 #{linkedIssue.number} {linkedIssue.title}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              onClick={() => setLinkedIssue(null)}
              className="ml-0.5 h-3.5 w-3.5 shrink-0 text-primary hover:bg-primary/15 hover:text-primary"
              aria-label="取消关联任务"
            >
              <X className="h-2.5 w-2.5" />
            </Button>
          </Badge>
        </div>
      )}

      <Popover open={mentionOpen && mentionCandidates.length > 0} onOpenChange={setMentionOpen}>
        <PopoverAnchor asChild>
          <div className="space-y-1.5">
            <Textarea
              ref={textareaRef}
              value={text}
              autoFocus={autoFocus}
              rows={2}
              placeholder={
                placeholder ||
                (threadId
                  ? '回复此 Slack 线程... 支持 @提及、粘贴截图或拖入文件（Enter 发送）'
                  : '发消息到 Slack 频道... 支持 @Control、粘贴截图或拖入文件（Enter 发送）')
              }
              className="min-h-[56px] resize-none text-xs"
              onChange={(e) => {
                const next = e.target.value;
                setText(next);
                syncMentionPopover(next, e.target.selectionStart);
              }}
              onClick={(e) => {
                syncMentionPopover(text, e.currentTarget.selectionStart);
              }}
              onPaste={(e) => {
                const itemFiles = Array.from(e.clipboardData?.items || [])
                  .filter((it) => it.kind === 'file')
                  .map((it) => it.getAsFile())
                  .filter((f): f is File => Boolean(f));
                const pasteFiles =
                  itemFiles.length > 0 ? itemFiles : Array.from(e.clipboardData?.files || []);
                if (pasteFiles.length > 0) {
                  e.preventDefault();
                  void appendFiles(pasteFiles);
                }
              }}
              onKeyDown={(e) => {
                if (mentionOpen && mentionCandidates.length > 0) {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setMentionIdx((idx) => (idx + 1) % mentionCandidates.length);
                    return;
                  }
                  if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setMentionIdx(
                      (idx) => (idx - 1 + mentionCandidates.length) % mentionCandidates.length
                    );
                    return;
                  }
                  if ((e.key === 'Enter' || e.key === 'Tab') && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    const picked = mentionCandidates[mentionIdx];
                    if (picked) applyMentionChoice(picked.insert);
                    return;
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    setMentionOpen(false);
                    return;
                  }
                }
                if (
                  e.key === 'Enter' &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing &&
                  !mentionOpen
                ) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
            />

            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1">
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    const selected = Array.from(e.target.files || []);
                    e.currentTarget.value = '';
                    void appendFiles(selected);
                  }}
                />
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      className="h-7 w-7"
                      onClick={() => fileInputRef.current?.click()}
                      aria-label="添加附件"
                    >
                      <Paperclip className="h-3.5 w-3.5" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>添加附件（最多 10 个，共 10 MB，支持粘贴截图）</TooltipContent>
                </Tooltip>

                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      className="h-7 w-7"
                      onClick={() => {
                        const next = text && !text.endsWith(' ') && !text.endsWith('\n') ? `${text} @` : `${text}@`;
                        setText(next);
                        setMentionStart(next.length - 1);
                        setMentionEnd(next.length);
                        setMentionQuery('');
                        setMentionIdx(0);
                        setMentionOpen(true);
                        requestAnimationFrame(() => textareaRef.current?.focus());
                      }}
                      aria-label="@提及成员"
                    >
                      <AtSign className="h-3.5 w-3.5" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>@提及成员或 Control</TooltipContent>
                </Tooltip>

                {!threadId && openTasks.length > 0 && (
                  <Popover
                    open={issuePickerOpen}
                    onOpenChange={(nextOpen) => {
                      setIssuePickerOpen(nextOpen);
                      if (!nextOpen) setIssuePickerQuery('');
                    }}
                  >
                    <PopoverTrigger asChild>
                      <Button
                        type="button"
                        size="icon"
                        variant={linkedIssue ? 'secondary' : 'ghost'}
                        className="h-7 w-7"
                        aria-label="关联 GitHub 任务"
                      >
                        <Hash className="h-3.5 w-3.5" />
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent side="top" align="start" className="w-64 p-1.5">
                      <div className="px-1.5 py-1 text-[10px] font-medium text-muted-foreground">
                        发送并关联到 GitHub Issue/PR
                      </div>
                      <Input
                        value={issuePickerQuery}
                        onChange={(e) => setIssuePickerQuery(e.target.value)}
                        placeholder="搜索 #编号或标题..."
                        aria-label="搜索关联任务"
                        className="mb-1 h-7 text-[11px]"
                      />
                      <div className="max-h-48 space-y-0.5 overflow-y-auto">
                        {filteredOpenTasks.length === 0 ? (
                          <div className="px-2 py-2 text-center text-[11px] text-muted-foreground">
                            没有匹配的开放任务
                          </div>
                        ) : (
                          filteredOpenTasks.slice(0, 20).map((t) => (
                            <button
                              key={`${t.repo}#${t.number}`}
                              type="button"
                              onClick={() => {
                                setLinkedIssue(t);
                                setIssuePickerOpen(false);
                                setIssuePickerQuery('');
                              }}
                              className="flex w-full cursor-pointer items-center gap-1.5 rounded px-2 py-1.5 text-left text-[11px] hover:bg-muted"
                            >
                              <span className="shrink-0 font-mono text-muted-foreground">
                                #{t.number}
                              </span>
                              <span className="min-w-0 flex-1 truncate">{t.title}</span>
                            </button>
                          ))
                        )}
                      </div>
                      {filteredOpenTasks.length > 20 && (
                        <div className="mt-1 border-t border-border px-1.5 pt-1 text-[10px] text-muted-foreground">
                          仅显示前 20 条（共 {filteredOpenTasks.length} 条），请输入关键词缩小范围
                        </div>
                      )}
                    </PopoverContent>
                  </Popover>
                )}

                <span className="hidden text-[10px] text-muted-foreground sm:inline">
                  Enter 发送 | Shift+Enter 换行
                </span>
              </div>

              <Button type="button" size="xs" disabled={!canSend} onClick={() => void handleSend()}>
                {sending ? (
                  <>
                    <Spinner className="h-3 w-3" />
                    <span>发送中</span>
                  </>
                ) : (
                  <>
                    <Send className="h-3 w-3" />
                    <span>发送</span>
                  </>
                )}
              </Button>
            </div>
          </div>
        </PopoverAnchor>

        <PopoverContent
          side="top"
          align="start"
          sideOffset={6}
          onOpenAutoFocus={(e) => e.preventDefault()}
          className="w-72 p-1"
        >
          <div className="px-2 py-1 text-[10px] font-medium text-muted-foreground">
            选择要 @提及的对象
          </div>
          <div className="max-h-48 space-y-0.5 overflow-y-auto">
            {mentionCandidates.map((c, idx) => (
              <button
                key={c.key}
                type="button"
                title={
                  c.isBot
                    ? [`@${c.label}`, c.handle, c.botSuffix ? `Bot ID: ${c.botSuffix}` : '']
                        .filter(Boolean)
                        .join(' | ')
                    : [`@${c.label}`, c.sub].filter(Boolean).join(' | ')
                }
                onMouseDown={(e) => {
                  e.preventDefault();
                  applyMentionChoice(c.insert);
                }}
                className={cn(
                  'flex w-full cursor-pointer items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs',
                  idx === mentionIdx ? 'bg-accent text-accent-foreground' : 'hover:bg-muted'
                )}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  {c.avatarDataUrl && (
                    <img
                      src={c.avatarDataUrl}
                      alt=""
                      className="h-4 w-4 shrink-0 rounded-full object-cover"
                    />
                  )}
                  <span className="truncate font-medium">@{c.label}</span>
                  {c.isBot && c.handle && (
                    <span className="truncate text-[10px] text-muted-foreground">{c.handle}</span>
                  )}
                </span>
                {c.isBot ? (
                  <span className="flex shrink-0 items-center gap-1.5">
                    <span
                      className={cn(
                        'rounded px-1 py-0.5 text-[9px] font-medium leading-none',
                        c.isSelfBot
                          ? 'bg-primary/12 text-primary'
                          : 'bg-muted text-muted-foreground'
                      )}
                    >
                      {c.isSelfBot ? '本插件' : 'Bot'}
                    </span>
                    {c.botSuffix && (
                      <span className="font-mono text-[10px] text-muted-foreground">
                        {c.botSuffix}
                      </span>
                    )}
                  </span>
                ) : (
                  c.sub && (
                    <span className="shrink-0 text-[10px] text-muted-foreground">{c.sub}</span>
                  )
                )}
              </button>
            ))}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}

interface ChannelThreadSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  subscriptionId: string;
  channelId: string;
  channelName: string;
  threadId: string;
  repo: string;
  selfBotAvatarUrl?: string;
  knownUsers: ChannelUserItem[];
  scopeGap?: SlackScopeGap | null;
  previews: Record<string, ChannelAttachmentPreview>;
  onLoadAttachment: (att: ChannelAttachmentItem, msg: ChannelMessageItem, refresh?: boolean) => void;
  onPreviewImage: (att: ChannelAttachmentItem, msg: ChannelMessageItem) => void;
  onEnsurePreviews: (msgs: ChannelMessageItem[]) => void;
  onOpenTask?: (repo: string, number: number) => void;
  onOpenChannelSettings?: (focus?: SlackDialogFocus) => void;
  onOpenActivity?: () => void;
  onBindSubscription?: (subscriptionId: string) => void;
  onStateUpdated?: (next: AppState) => void;
  onChannelHealthSync?: (patch: {
    subscriptionId: string;
    provider: string;
    channelId: string;
    channelCursor?: ChannelCursorInfo | null;
    accountId?: string;
    accountRuntime?: ChannelRuntimeStatus | null;
  }) => void;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
}

export function ChannelThreadSheet({
  open,
  onOpenChange,
  subscriptionId,
  channelId,
  channelName,
  threadId,
  repo,
  selfBotAvatarUrl = '',
  knownUsers: fallbackUsers,
  scopeGap = null,
  previews,
  onLoadAttachment,
  onPreviewImage,
  onEnsurePreviews,
  onOpenTask,
  onOpenChannelSettings,
  onOpenActivity,
  onBindSubscription,
  onStateUpdated,
  onChannelHealthSync,
  callUiTool,
}: ChannelThreadSheetProps) {
  const { messages, setNewest, earlier } = useMessageHistory({
    subscriptionId: open ? subscriptionId : '', channelId, threadId, limit: 100,
  }, callUiTool);
  const [users, setUsers] = React.useState<ChannelUserItem[]>(fallbackUsers);
  const [loading, setLoading] = React.useState(false);
  const [refreshing, setRefreshing] = React.useState(false);
  const [errorMsg, setErrorMsg] = React.useState('');

  const bottomRef = React.useRef<HTMLDivElement | null>(null);
  const initialSyncedRef = React.useRef<string>('');
  const threadGenRef = React.useRef<number>(0);
  const fallbackUsersRef = React.useRef(fallbackUsers);
  fallbackUsersRef.current = fallbackUsers;
  const ensurePreviewsRef = React.useRef(onEnsurePreviews);
  ensurePreviewsRef.current = onEnsurePreviews;
  const onChannelHealthSyncRef = React.useRef(onChannelHealthSync);
  onChannelHealthSyncRef.current = onChannelHealthSync;

  const fetchThread = React.useCallback(
    async (refresh: boolean) => {
      if (!subscriptionId || !threadId) return null;
      const reqGen = ++threadGenRef.current;
      if (refresh) setRefreshing(true);
      try {
        const res = await callUiTool('ui_channel_list_messages', {
          subscriptionId,
          channelId,
          threadId,
          limit: 100,
          refresh,
        });
        if (reqGen !== threadGenRef.current) return null;
        const list = Array.isArray(res?.messages) ? (res.messages as ChannelMessageItem[]) : [];
        setNewest(list, Boolean(res?.hasMore));
        if (Array.isArray(res?.knownUsers) && res.knownUsers.length > 0) {
          setUsers(res.knownUsers as ChannelUserItem[]);
        }
        if (refresh) {
          setErrorMsg(res?.syncWarning || '');
        } else if (res?.syncWarning) {
          setErrorMsg(res.syncWarning);
        }
        if (res?.channelCursor !== undefined || res?.accountRuntime !== undefined) {
          onChannelHealthSyncRef.current?.({
            subscriptionId,
            provider: String(res?.provider || 'slack'),
            channelId: String(res?.channelId || channelId || ''),
            channelCursor: (res?.channelCursor as ChannelCursorInfo | null) ?? undefined,
            accountId: res?.accountRuntime?.accountId ? String(res.accountRuntime.accountId) : '',
            accountRuntime: (res?.accountRuntime as ChannelRuntimeStatus | null) ?? undefined,
          });
        }
        ensurePreviewsRef.current(list);
        return list;
      } catch (err: any) {
        if (reqGen !== threadGenRef.current) return null;
        setErrorMsg(err?.message || '读取线程消息失败');
        return null;
      } finally {
        if (reqGen === threadGenRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [subscriptionId, channelId, threadId, callUiTool, setNewest]
  );

  React.useEffect(() => {
    threadGenRef.current += 1;
    setUsers(fallbackUsersRef.current);
    setErrorMsg('');
    setRefreshing(false);
    if (!open || !subscriptionId || !threadId) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    let initialDone = false;
    const threadKey = `${subscriptionId}::${channelId}::${threadId}`;
    setLoading(true);

    const runInitialOrPoll = () => {
      if (cancelled) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      if (!initialDone) {
        initialDone = true;
        void fetchThread(false).then((list) => {
          if (
            !cancelled &&
            list &&
            list.length <= 1 &&
            initialSyncedRef.current !== threadKey
          ) {
            initialSyncedRef.current = threadKey;
            void fetchThread(true);
          }
          if (!cancelled) {
            requestAnimationFrame(() => bottomRef.current?.scrollIntoView({ block: 'end' }));
          }
        });
        return;
      }
      void fetchThread(false);
    };

    runInitialOrPoll();

    const timer = setInterval(() => {
      runInitialOrPoll();
    }, 3000);

    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        runInitialOrPoll();
      }
    };

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    return () => {
      cancelled = true;
      threadGenRef.current += 1;
      clearInterval(timer);
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [open, subscriptionId, channelId, threadId, fetchThread]);

  const linkedTask = React.useMemo(
    () => messages.find((m) => m.linkedTask)?.linkedTask || null,
    [messages]
  );

  const handleOpenActivityFromThread = onOpenActivity
    ? () => {
        onOpenChange(false);
        onOpenActivity();
      }
    : undefined;

  const handleBindSubscriptionFromThread = onBindSubscription
    ? (subId: string) => {
        onOpenChange(false);
        onBindSubscription(subId);
      }
    : undefined;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent variant="thread">
        <SheetHeader>
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 space-y-0.5">
              <SheetTitle className="flex items-center gap-1.5 text-sm">
                <MessageSquare className="h-3.5 w-3.5 text-primary" />
                <span>线程讨论</span>
                <Badge variant="outline" className="min-w-0 truncate font-mono text-[10px]">
                  #{channelName || channelId}
                </Badge>
              </SheetTitle>
              <SheetDescription className="text-[11px]">
                {earlier ? '已显示 ' + messages.length + ' 条记录' :
                  '共 ' + messages.filter(m => m.message_id !== threadId).length + ' 条回复'}
              </SheetDescription>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {linkedTask && onOpenTask && (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => onOpenTask(linkedTask.repo, linkedTask.number)}
                >
                  <span className="font-mono">#{linkedTask.number}</span>
                  <ArrowUpRight className="h-3 w-3" />
                </Button>
              )}
              <Button
                type="button"
                size="icon"
                variant="ghost"
                disabled={refreshing}
                onClick={() => void fetchThread(true)}
                aria-label="同步 Slack 线程"
              >
                <RefreshCw className={cn('h-3.5 w-3.5', refreshing && 'animate-spin')} />
              </Button>
            </div>
          </div>
        </SheetHeader>

        <SheetBody data-history-feed="" className="min-h-0 flex-1 overflow-y-auto p-3">
          {earlier}
          {errorMsg && (
            <Alert variant="warning" className="mb-2.5">
              <AlertCircle />
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 flex-1">{errorMsg}</span>
                {onOpenChannelSettings &&
                  (() => {
                    const action = getConnectionRecoveryAction(errorMsg);
                    return action.isRecoverable ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => onOpenChannelSettings(action.focus)}
                      >
                        {action.label}
                      </Button>
                    ) : null;
                  })()}
              </AlertDescription>
            </Alert>
          )}

          {loading && messages.length === 0 ? (
            <div className="space-y-2">
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-16 w-full" />
            </div>
          ) : messages.length === 0 ? (
            <EmptyState
              icon={<MessageSquare className="h-6 w-6" />}
              title="暂无线程消息"
              description="可点击右上角刷新从 Slack 拉取最新回复，或直接在下方回复"
            />
          ) : (
            <ItemGroup>
              {messages.map(msg => (
                <ChannelMessageRow
                  key={`${msg.channel_id}::${msg.message_id}`}
                  message={msg}
                  selfBotAvatarUrl={selfBotAvatarUrl}
                  previews={previews}
                  onLoadAttachment={onLoadAttachment}
                  onPreviewImage={onPreviewImage}
                  onOpenTask={onOpenTask}
                  onOpenChannelSettings={
                    onOpenChannelSettings
                      ? () => onOpenChannelSettings('permissions')
                      : undefined
                  }
                  onOpenActivity={handleOpenActivityFromThread}
                  onBindSubscription={handleBindSubscriptionFromThread}
                  isThreadHeader={msg.message_id === threadId}
                  hideThreadAction
                />
              ))}
            </ItemGroup>
          )}
          <div ref={bottomRef} />
        </SheetBody>

        {subscriptionId && channelId && threadId && (
          <ChannelComposer
            key={`${subscriptionId}::${channelId}::${threadId}`}
            subscriptionId={subscriptionId}
            channelId={channelId}
            threadId={threadId}
            repo={repo}
            knownUsers={users}
            openTasks={[]}
            scopeGap={scopeGap}
            callUiTool={callUiTool}
            onStateUpdated={onStateUpdated}
            onOpenChannelSettings={onOpenChannelSettings}
            onSent={(res) => {
              if (res?.state && onStateUpdated) onStateUpdated(res.state as AppState);
              void fetchThread(false).then(() => {
                requestAnimationFrame(() => bottomRef.current?.scrollIntoView({ block: 'end' }));
              });
            }}
          />
        )}
      </SheetContent>
    </Sheet>
  );
}
