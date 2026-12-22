import * as React from 'react';
import {
  AlertCircle,
  AtSign,
  FileText,
  Hash,
  Paperclip,
  RefreshCw,
  Send,
  ShieldAlert,
  X,
} from 'lucide-react';
import type {
  AppState,
  ChannelUserItem,
  PendingOutgoingFile,
  SlackScopeGap,
  TaskItem,
} from '@/types';
import { getConnectionRecoveryAction } from '@/lib/status';
import { cn } from '@/lib/utils';
import type { SlackDialogFocus } from '@/components/slack/types';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Spinner } from '@/components/ui/spinner';
import { useToast } from '@/components/ui/toaster';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { formatFileSize, readFileAsBase64 } from './formatters';

const MAX_PANEL_FILES = 10;
const MAX_PANEL_BYTES = 10 * 1024 * 1024;

export interface ChannelComposerProps {
  subscriptionId: string;
  channelId: string;
  threadId?: string;
  repo: string;
  knownUsers: ChannelUserItem[];
  openTasks: TaskItem[];
  scopeGap?: SlackScopeGap | null;
  placeholder?: string;
  autoFocus?: boolean;
  prefillText?: string;
  prefillToken?: number;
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
  prefillText = '',
  prefillToken = 0,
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
  const lastPrefillTokenRef = React.useRef<number>(0);
  const lastPrefillTextRef = React.useRef<string>('');

  React.useEffect(() => {
    if (!prefillToken || prefillToken === lastPrefillTokenRef.current) return;
    lastPrefillTokenRef.current = prefillToken;
    if (!prefillText) return;
    let nextLen = prefillText.length;
    setText((prev) => {
      const nextValue =
        !prev.trim() || prev === lastPrefillTextRef.current
          ? prefillText
          : `${prev.trimEnd()}\n${prefillText}`;
      nextLen = nextValue.length;
      return nextValue;
    });
    lastPrefillTextRef.current = prefillText;
    setMentionOpen(false);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus?.();
        el.setSelectionRange?.(nextLen, nextLen);
      }
    });
  }, [prefillToken, prefillText]);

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
