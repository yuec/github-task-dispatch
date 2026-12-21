import * as React from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  MessageSquare,
  RefreshCw,
} from 'lucide-react';
import type {
  AppState,
  ChannelAttachmentItem,
  ChannelAttachmentPreview,
  ChannelCursorInfo,
  ChannelMessageItem,
  ChannelRuntimeStatus,
  ChannelUserItem,
  SlackScopeGap,
} from '@/types';
import { getConnectionRecoveryAction } from '@/lib/status';
import { cn } from '@/lib/utils';
import { useMessageHistory } from '@/components/MessageHistory';
import type { SlackDialogFocus } from '@/components/slack/types';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty';
import { ItemGroup } from '@/components/ui/item';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { ChannelComposer } from './ChannelComposer';
import { ChannelMessageRow } from './ChannelMessageRow';

export interface ChannelThreadSheetProps {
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
