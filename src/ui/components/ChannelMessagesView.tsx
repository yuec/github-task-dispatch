import * as React from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowUpRight,
  Check,
  Copy,
  Info,
  MessageSquare,
  RefreshCw,
  Search,
  Settings2,
  ShieldAlert,
} from 'lucide-react';
import type {
  AppState,
  ChannelAccountConfig,
  ChannelAttachmentItem,
  ChannelAttachmentPreview,
  ChannelCursorInfo,
  ChannelInboxItem,
  ChannelMessageItem,
  ChannelRuntimeStatus,
  ChannelUserItem,
  SlackScopeGap,
  SubscriptionConfig,
  TaskItem,
} from '@/types';
import { getConnectionRecoveryAction, getControlChannelHealth } from '@/lib/status';
import { cn, copyTextToClipboard } from '@/lib/utils';
import { useMessageHistory } from '@/components/MessageHistory';
import { RoleAvatar } from '@/components/RoleAvatar';
import {
  ChannelComposer,
  ChannelMessageRow,
  ChannelThreadSheet,
  formatFileSize,
} from '@/components/ChannelMessageShared';
import type { SlackDialogFocus } from '@/components/slack/types';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { ItemGroup } from '@/components/ui/item';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Separator } from '@/components/ui/separator';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toaster';

const AUTO_IMAGE_PREVIEW_MAX_BYTES = 4 * 1024 * 1024;
const MAX_CONCURRENT_ATTACHMENT_LOADS = 2;

function formatDateGroupLabel(ms: number): string {
  if (!ms) return '更早';
  const target = new Date(ms);
  if (Number.isNaN(target.getTime())) return '更早';
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfTarget = new Date(
    target.getFullYear(),
    target.getMonth(),
    target.getDate()
  ).getTime();
  const diffDays = Math.round((startOfToday - startOfTarget) / 86_400_000);
  if (diffDays === 0) return '今天';
  if (diffDays === 1) return '昨天';
  const y = target.getFullYear();
  const m = String(target.getMonth() + 1).padStart(2, '0');
  const d = String(target.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export interface ChannelHealthSyncPatch {
  subscriptionId: string;
  provider: string;
  channelId: string;
  channelCursor?: ChannelCursorInfo | null;
  accountId?: string;
  accountRuntime?: ChannelRuntimeStatus | null;
}

interface ChannelMessagesViewProps {
  repo: string;
  subscriptions: SubscriptionConfig[];
  controlSubscriptionId?: string;
  channelAccounts: ChannelAccountConfig[];
  channelAccountAvatars?: Record<string, string>;
  channelScopeGaps: Record<string, SlackScopeGap>;
  channelCursors?: ChannelCursorInfo[];
  channelRuntimeStatus?: Record<string, ChannelRuntimeStatus>;
  inboxItems: ChannelInboxItem[];
  tasks: TaskItem[];
  active: boolean;
  onBack?: () => void;
  onOpenExternalUrl?: (url: string) => Promise<boolean>;
  requestedThread?: { subscriptionId: string; channelId: string; threadId: string } | null;
  onConsumeRequestedThread?: () => void;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onOpenTask: (repo: string, number: number) => void;
  onOpenChannelSettings: (subscriptionId: string, focus?: SlackDialogFocus) => void;
  onOpenActivity?: () => void;
  onBindSubscription?: (subscriptionId: string) => void;
  onStateUpdated: (next: AppState) => void;
  onChannelHealthSync?: (patch: ChannelHealthSyncPatch) => void;
}

export function ChannelMessagesView({
  repo,
  subscriptions,
  controlSubscriptionId = '',
  channelAccounts,
  channelAccountAvatars = {},
  channelScopeGaps,
  channelCursors = [],
  channelRuntimeStatus = {},
  inboxItems,
  tasks,
  active,
  onBack,
  onOpenExternalUrl,
  requestedThread = null,
  onConsumeRequestedThread,
  callUiTool,
  onOpenTask,
  onOpenChannelSettings,
  onOpenActivity,
  onBindSubscription,
  onStateUpdated,
  onChannelHealthSync,
}: ChannelMessagesViewProps) {
  const { toast } = useToast();
  const [selectedSubId, setSelectedSubId] = React.useState<string>('');
  const [searchInput, setSearchInput] = React.useState<string>('');
  const [debouncedQuery, setDebouncedQuery] = React.useState<string>('');
  const [knownUsers, setKnownUsers] = React.useState<ChannelUserItem[]>([]);
  const [channelMeta, setChannelMeta] = React.useState<{
    channelId: string;
    channelName: string;
    scopeGap: SlackScopeGap | null;
  }>({ channelId: '', channelName: '', scopeGap: null });
  const [loading, setLoading] = React.useState<boolean>(false);
  const [refreshing, setRefreshing] = React.useState<boolean>(false);
  const [syncWarning, setSyncWarning] = React.useState<string>('');

  const [previews, setPreviews] = React.useState<Record<string, ChannelAttachmentPreview>>({});
  const previewsRef = React.useRef<Record<string, ChannelAttachmentPreview>>({});
  previewsRef.current = previews;

  const [activeThread, setActiveThread] = React.useState<{
    subscriptionId: string;
    channelId: string;
    channelName: string;
    threadId: string;
  } | null>(null);
  const [lightbox, setLightbox] = React.useState<{
    att: ChannelAttachmentItem;
    message: ChannelMessageItem;
  } | null>(null);
  const [copiedLightboxPath, setCopiedLightboxPath] = React.useState(false);

  const feedScrollRef = React.useRef<HTMLDivElement | null>(null);
  const wasNearBottomRef = React.useRef<boolean>(true);
  const prevLastMsgIdRef = React.useRef<string>('');
  const initialSyncedChannelsRef = React.useRef<Set<string>>(new Set());
  const loadGenRef = React.useRef<number>(0);
  const prevMissingFilesReadRef = React.useRef<Map<string, boolean>>(new Map());
  const prevAccountScopesRef = React.useRef<Map<string, string>>(new Map());

  const loadQueueRef = React.useRef<
    Array<{
      subscriptionId: string;
      att: ChannelAttachmentItem;
      msg: ChannelMessageItem;
      refresh: boolean;
    }>
  >([]);
  const inFlightIdsRef = React.useRef<Set<string>>(new Set());
  const inFlightCountRef = React.useRef<number>(0);

  const channelSubs = React.useMemo(
    () =>
      subscriptions.filter((s) =>
        Boolean(s.humanChannel?.enabled && s.humanChannel?.provider && s.humanChannel?.accountId)
      ),
    [subscriptions]
  );

  React.useEffect(() => {
    if (channelSubs.length === 0) {
      setSelectedSubId('');
      return;
    }
    setSelectedSubId((prev) => {
      if (channelSubs.some((s) => s.id === prev)) return prev;
      const readySub = channelSubs.find((s) => Boolean(s.humanChannel?.channelId));
      return readySub ? readySub.id : channelSubs[0].id;
    });
  }, [channelSubs]);

  React.useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(searchInput.trim()), 280);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const selectedSub = React.useMemo(
    () => channelSubs.find((s) => s.id === selectedSubId) || channelSubs[0] || null,
    [channelSubs, selectedSubId]
  );

  const { messages, setNewest, earlier } = useMessageHistory({
    subscriptionId: selectedSub?.id || '',
    accountId: selectedSub?.humanChannel?.accountId,
    channelId: selectedSub?.humanChannel?.channelId || '',
    query: debouncedQuery, limit: 80,
  }, callUiTool);
  const selectedAccount = React.useMemo(() => {
    const acctId = selectedSub?.humanChannel?.accountId || '';
    return channelAccounts.find((a) => a.id === acctId) || null;
  }, [channelAccounts, selectedSub]);

  const [syncedCursorMap, setSyncedCursorMap] = React.useState<Record<string, ChannelCursorInfo>>({});
  const [syncedRuntimeMap, setSyncedRuntimeMap] = React.useState<
    Record<string, ChannelRuntimeStatus>
  >({});

  React.useEffect(() => {
    setSyncedCursorMap({});
  }, [channelCursors]);

  React.useEffect(() => {
    setSyncedRuntimeMap({});
  }, [channelRuntimeStatus]);

  const effectiveChannelCursors = React.useMemo(() => {
    const keys = Object.keys(syncedCursorMap);
    if (keys.length === 0) return channelCursors;
    const merged = new Map<string, ChannelCursorInfo>();
    for (const c of channelCursors) {
      merged.set(`${c.subscription_id}::${c.provider}::${c.channel_id}`, c);
    }
    for (const [k, c] of Object.entries(syncedCursorMap)) {
      merged.set(k, c);
    }
    return Array.from(merged.values());
  }, [channelCursors, syncedCursorMap]);

  const effectiveRuntimeStatus = React.useMemo(() => {
    if (Object.keys(syncedRuntimeMap).length === 0) return channelRuntimeStatus;
    return { ...channelRuntimeStatus, ...syncedRuntimeMap };
  }, [channelRuntimeStatus, syncedRuntimeMap]);

  const effectiveCursorsRef = React.useRef(effectiveChannelCursors);
  effectiveCursorsRef.current = effectiveChannelCursors;
  const effectiveRuntimeRef = React.useRef(effectiveRuntimeStatus);
  effectiveRuntimeRef.current = effectiveRuntimeStatus;
  const onChannelHealthSyncRef = React.useRef(onChannelHealthSync);
  onChannelHealthSyncRef.current = onChannelHealthSync;

  const channelHealth = React.useMemo(
    () =>
      selectedSub
        ? getControlChannelHealth(
            selectedSub,
            effectiveChannelCursors,
            effectiveRuntimeStatus,
            channelAccounts
          )
        : null,
    [selectedSub, effectiveChannelCursors, effectiveRuntimeStatus, channelAccounts]
  );
  const connectionErrorText =
    channelHealth?.healthState === 'error' ? channelHealth.errorText || '连接异常' : '';
  const connectionRecoveryAction = React.useMemo(
    () => getConnectionRecoveryAction(connectionErrorText),
    [connectionErrorText]
  );

  const selfBotAvatarUrl = selectedAccount
    ? channelAccountAvatars[selectedAccount.id] || ''
    : '';
  const selectedBotId = selectedAccount?.botId || selectedAccount?.accountId || '';

  const effectiveChannelId =
    channelMeta.channelId || selectedSub?.humanChannel?.channelId || '';
  const effectiveChannelName =
    channelMeta.channelName || selectedSub?.humanChannel?.channelName || effectiveChannelId;
  const effectiveScopeGap = selectedAccount
    ? channelScopeGaps[selectedAccount.id] || null
    : channelMeta.scopeGap;
  const hasSelectedChannel = Boolean(effectiveChannelId);
  const missingFilesRead = Boolean(effectiveScopeGap?.missing?.includes('files:read'));

  React.useEffect(() => {
    if (!requestedThread) return;
    const targetSub = channelSubs.find((s) => s.id === requestedThread.subscriptionId);
    if (!targetSub) {
      onConsumeRequestedThread?.();
      return;
    }
    setSelectedSubId(targetSub.id);
    setActiveThread({
      subscriptionId: targetSub.id,
      channelId: requestedThread.channelId || targetSub.humanChannel?.channelId || '',
      channelName:
        targetSub.humanChannel?.channelName ||
        requestedThread.channelId ||
        targetSub.humanChannel?.channelId ||
        '',
      threadId: requestedThread.threadId,
    });
    onConsumeRequestedThread?.();
  }, [requestedThread, channelSubs, onConsumeRequestedThread]);

  React.useEffect(() => {
    if (!activeThread) return;
    if (!channelSubs.some((s) => s.id === activeThread.subscriptionId && s.humanChannel?.channelId === activeThread.channelId)) {
      setActiveThread(null);
    }
  }, [activeThread, channelSubs]);

  const drainAttachmentQueue = React.useCallback(() => {
    while (
      inFlightCountRef.current < MAX_CONCURRENT_ATTACHMENT_LOADS &&
      loadQueueRef.current.length > 0
    ) {
      const nextJob = loadQueueRef.current.shift()!;
      const fileId = nextJob.att.id;
      const previewKey = `${nextJob.subscriptionId}::${fileId}`;
      if (inFlightIdsRef.current.has(previewKey)) continue;
      inFlightIdsRef.current.add(previewKey);
      inFlightCountRef.current += 1;

      setPreviews((prev) => {
        const next = {
          ...prev,
          [previewKey]: {
            ...(prev[previewKey] || { fileId }),
            fileId,
            loading: true,
            missingScope: undefined,
            error: undefined,
          },
        };
        previewsRef.current = next;
        return next;
      });

      void callUiTool('ui_channel_read_attachment', {
        subscriptionId: nextJob.subscriptionId,
        fileId,
        channelId: nextJob.msg.channel_id,
        messageId: nextJob.msg.message_id,
        refresh: nextJob.refresh,
      })
        .then((res) => {
          setPreviews((prev) => {
            const nextEntry: ChannelAttachmentPreview = res?.missingScope
              ? {
                  fileId,
                  loading: false,
                  loaded: true,
                  missingScope: true,
                  error: res.error || '缺少 files:read 权限',
                }
              : {
                  fileId,
                  loading: false,
                  loaded: true,
                  name: res?.name || nextJob.att.name,
                  mimeType: res?.mimeType || nextJob.att.mimeType,
                  size: Number(res?.size ?? nextJob.att.size ?? 0),
                  isImage: Boolean(res?.isImage ?? nextJob.att.isImage),
                  localPath: res?.localPath || '',
                  inlineImage: Boolean(res?.inlineImage),
                  dataUrl: res?.dataUrl || '',
                  tooLarge: Boolean(nextJob.att.isImage && !res?.inlineImage),
                };
            const next = { ...prev, [previewKey]: nextEntry };
            previewsRef.current = next;
            return next;
          });
        })
        .catch((err: any) => {
          setPreviews((prev) => {
            const next = {
              ...prev,
              [previewKey]: {
                fileId,
                loading: false,
                loaded: true,
                error: err?.message || '下载附件失败',
              },
            };
            previewsRef.current = next;
            return next;
          });
        })
        .finally(() => {
          inFlightIdsRef.current.delete(previewKey);
          inFlightCountRef.current = Math.max(0, inFlightCountRef.current - 1);
          drainAttachmentQueue();
        });
    }
  }, [callUiTool]);

  const handleLoadAttachment = React.useCallback(
    (att: ChannelAttachmentItem, msg: ChannelMessageItem, refresh = false) => {
      const targetSubId = msg.subscription_id || selectedSub?.id || '';
      if (!targetSubId || !att?.id) return;
      const previewKey = `${targetSubId}::${att.id}`;
      if (!refresh && inFlightIdsRef.current.has(previewKey)) return;
      if (refresh) {
        loadQueueRef.current = loadQueueRef.current.filter(
          (j) => `${j.subscriptionId}::${j.att.id}` !== previewKey
        );
      }
      if (
        !loadQueueRef.current.some(
          (j) => `${j.subscriptionId}::${j.att.id}` === previewKey
        )
      ) {
        loadQueueRef.current.push({
          subscriptionId: targetSubId,
          att,
          msg,
          refresh,
        });
      }
      drainAttachmentQueue();
    },
    [selectedSub, drainAttachmentQueue]
  );

  const ensurePreviews = React.useCallback(
    (list: ChannelMessageItem[]) => {
      if (!selectedSub) return;
      for (const msg of list) {
        const targetSubId = msg.subscription_id || selectedSub.id;
        for (const att of msg.attachments || []) {
          if (!att.isImage || att.size > AUTO_IMAGE_PREVIEW_MAX_BYTES) continue;
          const existing = previewsRef.current[`${targetSubId}::${att.id}`];
          if (existing?.loading || existing?.loaded || existing?.missingScope) continue;
          handleLoadAttachment(att, msg, false);
        }
      }
    },
    [selectedSub, handleLoadAttachment]
  );

  const clearMissingScopePreviewsForSub = React.useCallback((subId: string) => {
    if (!subId) return false;
    const prefix = `${subId}::`;
    let clearedAny = false;
    const prev = previewsRef.current;
    const next: Record<string, ChannelAttachmentPreview> = {};
    for (const [k, v] of Object.entries(prev)) {
      if (k.startsWith(prefix) && v?.missingScope) {
        clearedAny = true;
        continue;
      }
      next[k] = v;
    }
    if (clearedAny) {
      previewsRef.current = next;
      setPreviews(next);
    }
    return clearedAny;
  }, []);

  React.useEffect(() => {
    if (!selectedSub) return;
    const subId = selectedSub.id;
    const prevMissing = prevMissingFilesReadRef.current.get(subId);
    const scopesKey = selectedAccount
      ? [...(selectedAccount.scopes || [])].sort().join(',')
      : '';
    const prevScopes = prevAccountScopesRef.current.get(subId);

    prevMissingFilesReadRef.current.set(subId, missingFilesRead);
    prevAccountScopesRef.current.set(subId, scopesKey);

    if (missingFilesRead) return;
    const recoveredFromMissing = prevMissing === true;
    const scopesChanged = prevScopes !== undefined && prevScopes !== scopesKey;
    if (!recoveredFromMissing && !scopesChanged) return;

    const clearedAny = clearMissingScopePreviewsForSub(subId);
    if (clearedAny && messages.length > 0) {
      ensurePreviews(messages);
    }
  }, [
    selectedSub,
    selectedAccount,
    missingFilesRead,
    messages,
    clearMissingScopePreviewsForSub,
    ensurePreviews,
  ]);

  const loadMessages = React.useCallback(
    async (refresh: boolean, showSkeleton = false) => {
      if (!selectedSub || !selectedSub.humanChannel?.channelId) return null;
      const reqGen = ++loadGenRef.current;
      const reqSubId = selectedSub.id;
      if (showSkeleton) setLoading(true);
      if (refresh) setRefreshing(true);
      try {
        const res = await callUiTool('ui_channel_list_messages', {
          subscriptionId: reqSubId,
          channelId: selectedSub.humanChannel?.channelId || '',
          query: debouncedQuery,
          limit: 80,
          refresh,
        });
        if (reqGen !== loadGenRef.current) return null;
        const list = Array.isArray(res?.messages) ? (res.messages as ChannelMessageItem[]) : [];
        const wrap = feedScrollRef.current;
        if (wrap) {
          wasNearBottomRef.current =
            wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < 90;
        }
        setNewest(list, Boolean(res?.hasMore));
        setKnownUsers(Array.isArray(res?.knownUsers) ? (res.knownUsers as ChannelUserItem[]) : []);
        setChannelMeta({
          channelId: String(res?.channelId || selectedSub.humanChannel?.channelId || ''),
          channelName: String(
            res?.channelName || selectedSub.humanChannel?.channelName || res?.channelId || ''
          ),
          scopeGap: (res?.scopeGap as SlackScopeGap | null) || null,
        });
        if (refresh) {
          setSyncWarning(String(res?.syncWarning || ''));
          if (!missingFilesRead) {
            clearMissingScopePreviewsForSub(reqSubId);
          }
        } else if (res?.syncWarning) {
          setSyncWarning(String(res.syncWarning));
        }

        const nextCursor = (res?.channelCursor as ChannelCursorInfo | null | undefined) ?? undefined;
        const nextRuntime = (res?.accountRuntime as ChannelRuntimeStatus | null | undefined) ?? undefined;
        const respProvider = String(res?.provider || selectedSub.humanChannel?.provider || 'slack');
        const respChannelId = String(res?.channelId || selectedSub.humanChannel?.channelId || '');
        const respAccountId = String(
          nextRuntime?.accountId || selectedSub.humanChannel?.accountId || ''
        );

        let cursorChanged = false;
        if (nextCursor && respChannelId) {
          const cKey = `${reqSubId}::${respProvider}::${respChannelId}`;
          const prevCursor = effectiveCursorsRef.current.find(
            (c) =>
              c.subscription_id === reqSubId &&
              c.provider === respProvider &&
              c.channel_id === respChannelId
          );
          if (
            !prevCursor ||
            (prevCursor.last_error || '') !== (nextCursor.last_error || '') ||
            (prevCursor.cursor || '') !== (nextCursor.cursor || '')
          ) {
            cursorChanged = true;
            setSyncedCursorMap((prev) => ({ ...prev, [cKey]: nextCursor }));
          }
        }

        let runtimeChanged = false;
        if (nextRuntime && respAccountId) {
          const prevRuntime = effectiveRuntimeRef.current?.[respAccountId];
          if (
            !prevRuntime ||
            prevRuntime.status !== nextRuntime.status ||
            (prevRuntime.lastError || '') !== (nextRuntime.lastError || '') ||
            prevRuntime.transportMode !== nextRuntime.transportMode
          ) {
            runtimeChanged = true;
            setSyncedRuntimeMap((prev) => ({ ...prev, [respAccountId]: nextRuntime }));
          }
        }

        if (cursorChanged || runtimeChanged) {
          onChannelHealthSyncRef.current?.({
            subscriptionId: reqSubId,
            provider: respProvider,
            channelId: respChannelId,
            ...(nextCursor ? { channelCursor: nextCursor } : {}),
            ...(respAccountId ? { accountId: respAccountId } : {}),
            ...(nextRuntime ? { accountRuntime: nextRuntime } : {}),
          });
        }

        ensurePreviews(list);
        return list;
      } catch (err: any) {
        if (reqGen !== loadGenRef.current) return null;
        setSyncWarning(err?.message || '拉取消息失败');
        return null;
      } finally {
        if (reqGen === loadGenRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [
      selectedSub,
      debouncedQuery,
      setNewest,
      callUiTool,
      ensurePreviews,
      missingFilesRead,
      clearMissingScopePreviewsForSub,
    ]
  );

  React.useEffect(() => {
    setChannelMeta({
      channelId: selectedSub?.humanChannel?.channelId || '',
      channelName: selectedSub?.humanChannel?.channelName || '',
      scopeGap: null,
    });
  }, [selectedSub?.id, selectedSub?.humanChannel?.channelId, selectedSub?.humanChannel?.channelName]);

  React.useEffect(() => {
    loadGenRef.current += 1;
    if (!selectedSub) return;
    prevLastMsgIdRef.current = '';
    setSyncWarning('');
    setKnownUsers([]);
  }, [selectedSub?.id, selectedSub?.humanChannel?.channelId, selectedSub?.humanChannel?.accountId, debouncedQuery]);

  React.useEffect(() => {
    if (!active || !selectedSub || !selectedSub.humanChannel?.channelId) return;
    let cancelled = false;
    const chKey = `${selectedSub.id}::${selectedSub.humanChannel?.channelId || ''}`;
    let initialDone = false;

    const runInitialOrPoll = () => {
      if (cancelled) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      if (!initialDone) {
        initialDone = true;
        void loadMessages(false, messages.length === 0).then((list) => {
          if (
            !cancelled &&
            list &&
            list.length === 0 &&
            !debouncedQuery &&
            !initialSyncedChannelsRef.current.has(chKey)
          ) {
            initialSyncedChannelsRef.current.add(chKey);
            void loadMessages(true, false);
          }
        });
        return;
      }
      void loadMessages(false, false);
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
      clearInterval(timer);
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [active, selectedSub, debouncedQuery, loadMessages]);

  React.useEffect(() => {
    const lastId = messages[messages.length - 1]?.message_id || '';
    const isInitialFill = !prevLastMsgIdRef.current && Boolean(lastId);
    const hasNewTail = Boolean(lastId && lastId !== prevLastMsgIdRef.current);
    prevLastMsgIdRef.current = lastId;

    if ((isInitialFill || (hasNewTail && wasNearBottomRef.current)) && feedScrollRef.current) {
      requestAnimationFrame(() => {
        const el = feedScrollRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      });
    }
  }, [messages]);

  const dateGroups = React.useMemo(() => {
    const groups: Array<{ label: string; items: ChannelMessageItem[] }> = [];
    for (const msg of messages) {
      const label = formatDateGroupLabel(msg.created_at_ms);
      const last = groups[groups.length - 1];
      if (!last || last.label !== label) {
        groups.push({ label, items: [msg] });
      } else {
        last.items.push(msg);
      }
    }
    return groups;
  }, [messages]);

  const failedInboxCount = React.useMemo(
    () =>
      inboxItems.filter(
        (i) =>
          selectedSub &&
          i.subscription_id === selectedSub.id &&
          (i.status === 'failed' || i.status === 'blocked_hop_limit' || i.status === 'unconfirmed')
      ).length,
    [inboxItems, selectedSub]
  );

  const waitingTargetInboxCount = React.useMemo(
    () =>
      inboxItems.filter(
        (i) =>
          selectedSub &&
          i.subscription_id === selectedSub.id &&
          i.status === 'waiting_target'
      ).length,
    [inboxItems, selectedSub]
  );

  const openTasks = React.useMemo(
    () => tasks.filter((t) => t.state === 'open'),
    [tasks]
  );

  const missingFileScopes = React.useMemo(
    () =>
      (effectiveScopeGap?.missing || []).filter(
        (s) => s === 'files:read' || s === 'files:write'
      ),
    [effectiveScopeGap]
  );

  const otherMissingScopes = React.useMemo(
    () =>
      (effectiveScopeGap?.missing || []).filter(
        (s) => s !== 'files:read' && s !== 'files:write'
      ),
    [effectiveScopeGap]
  );

  if (!selectedSub) {
    return (
      <div className="p-3">
        <EmptyState
          icon={<MessageSquare className="h-7 w-7" />}
          title="尚未连接 Slack"
          description={
            controlSubscriptionId
              ? '连接后可在 Slack 里与 Control 对话、接收阻塞与审批提醒'
              : '当前仓库还没有 Control 角色，请先在团队配置中添加'
          }
          action={
            controlSubscriptionId ? (
              <Button
                type="button"
                size="xs"
                onClick={() => onOpenChannelSettings(controlSubscriptionId, '')}
              >
                连接 Slack
              </Button>
            ) : undefined
          }
        />
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {onBack && (
        <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-2 py-2">
          <Button type="button" variant="ghost" value="tasks" size="sm" onClick={onBack} autoFocus>
            <ArrowLeft className="size-4" />返回看板
          </Button>
          <h2 className="text-[13px] font-semibold">全部对话</h2>
          {selectedSub.humanChannel?.provider === 'slack' && hasSelectedChannel && onOpenExternalUrl ? (
            <Button type="button" variant="ghost" size="sm" className="gap-0.5 px-1 text-[11px] text-primary dark:text-blue-300"
              title="查看 Slack 中有权访问的完整频道历史"
              onClick={() => {
                const target = new URL('https://slack.com/app_redirect');
                target.searchParams.set('channel', effectiveChannelId);
                if (selectedAccount?.workspaceId) target.searchParams.set('team', selectedAccount.workspaceId);
                void onOpenExternalUrl(target.href);
              }}>
              在 Slack 打开<ArrowUpRight className="size-4" />
            </Button>
          ) : <span className="w-16" />}
        </header>
      )}
      {/* Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border bg-muted/20 px-3 py-2">
        <div className="flex w-full min-w-0 items-center gap-1.5">
          {channelSubs.length > 1 ? (
            <Select value={selectedSub.id} onValueChange={setSelectedSubId}>
              <SelectTrigger className="h-7 min-w-0 max-w-[55%] text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {channelSubs.map((sub) => (
                  <SelectItem key={sub.id} value={sub.id}>
                    {sub.humanChannel?.channelId
                      ? `${sub.unit} (#${sub.humanChannel?.channelName || sub.humanChannel?.channelId})`
                      : `${sub.unit} (待选频道)`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <Badge variant="outline" className="h-7 max-w-[55%] min-w-0 gap-1.5 px-2 text-xs font-medium">
              {selfBotAvatarUrl ? (
                <RoleAvatar
                  role="control"
                  size="sm"
                  className="h-4 w-4 [&_span]:h-4 [&_span]:w-4"
                  imageUrl={selfBotAvatarUrl}
                  label={selectedAccount?.accountName || 'Bot'}
                />
              ) : (
                <MessageSquare className="h-3 w-3 text-primary" />
              )}
              <span className="max-w-[140px] truncate">
                {hasSelectedChannel ? `#${effectiveChannelName}` : 'Slack 已连接'}
              </span>
            </Badge>
          )}

          {selectedBotId && (
            <Badge
              variant="secondary"
              className="h-7 min-w-0 max-w-[42%] gap-1 px-2 text-[11px] font-normal text-muted-foreground"
              title={`Bot: ${selectedBotId} | @${selectedAccount?.accountName || 'Bot'}${hasSelectedChannel && effectiveChannelName ? ` | #${effectiveChannelName}` : ''}`}
            >
              <span className="truncate">由 {selectedAccount?.accountName || 'Bot'} 发送</span>
            </Badge>
          )}
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="ml-auto h-7 w-7 shrink-0"
            onClick={() => onOpenChannelSettings(selectedSub.id, '')}
            aria-label="Slack 渠道设置"
            title="Slack 渠道设置"
          >
            <Settings2 className="h-3.5 w-3.5" />
          </Button>
        </div>
        {hasSelectedChannel && (
          <div className="flex w-full items-center gap-1.5">
            <div className="relative min-w-[140px] flex-1">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                aria-label="搜索消息、发送人或回复"
                placeholder="搜索消息、发送人或回复..."
                className="h-7 pl-7 text-xs"
              />
            </div>

            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={refreshing}
              onClick={() => void loadMessages(true, false)}
              title="从 Slack 同步最新消息"
            >
              <RefreshCw className={cn('h-3 w-3', refreshing && 'animate-spin')} />
              <span>刷新</span>
            </Button>
          </div>
        )}
      </div>

      {/* Conditional warning banners */}
      {(Boolean(connectionErrorText) ||
        (Boolean(syncWarning) && syncWarning !== connectionErrorText) ||
        failedInboxCount > 0 ||
        waitingTargetInboxCount > 0 ||
        missingFileScopes.length > 0 ||
        otherMissingScopes.length > 0) && (
        <div className="shrink-0 space-y-1.5 border-b border-border bg-background px-3 py-2">
          {connectionErrorText && selectedSub && (
            <Alert variant="destructive" className="py-2">
              <AlertCircle />
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 flex-1">{connectionErrorText}</span>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    onOpenChannelSettings(selectedSub.id, connectionRecoveryAction.focus)
                  }
                >
                  {connectionRecoveryAction.label}
                </Button>
              </AlertDescription>
            </Alert>
          )}
          {missingFileScopes.length > 0 ? (
            <Alert variant="warning" className="py-2">
              <ShieldAlert />
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 flex-1">
                  当前 Bot 缺少附件权限（{missingFileScopes.join(', ')}），无法查看或发送文件
                  {otherMissingScopes.length > 0
                    ? `；另缺 ${otherMissingScopes.join(', ')}`
                    : ''}
                </span>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => onOpenChannelSettings(selectedSub.id, 'permissions')}
                >
                  补齐权限
                </Button>
              </AlertDescription>
            </Alert>
          ) : (
            otherMissingScopes.length > 0 && (
              <Alert variant="info" className="py-2">
                <Info />
                <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                  <span className="min-w-0 flex-1">
                    当前 Bot 缺少部分能力权限（{otherMissingScopes.join(', ')}）
                    {effectiveScopeGap?.uses?.length
                      ? `：${effectiveScopeGap.uses.join('、')}`
                      : '，部分增强功能（如思考进度提示等）将受限'}
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => onOpenChannelSettings(selectedSub.id, 'permissions')}
                  >
                    补齐权限
                  </Button>
                </AlertDescription>
              </Alert>
            )
          )}
          {failedInboxCount > 0 && (
            <Alert variant="destructive" className="py-2">
              <AlertCircle />
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  当前频道有 {failedInboxCount} 条入站指令需要处理，请前往活动面板查看原因
                </span>
                {onOpenActivity && (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => onOpenActivity()}
                  >
                    前往活动与运行
                  </Button>
                )}
              </AlertDescription>
            </Alert>
          )}
          {waitingTargetInboxCount > 0 && selectedSub && (
            <Alert variant="warning" className="py-2">
              <AlertCircle />
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  有 {waitingTargetInboxCount} 条入站消息正在等待「{selectedSub.name}」绑定接收窗口
                </span>
                {(onBindSubscription || onOpenActivity) && (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() =>
                      onBindSubscription
                        ? onBindSubscription(selectedSub.id)
                        : onOpenActivity?.()
                    }
                  >
                    去绑定窗口
                  </Button>
                )}
              </AlertDescription>
            </Alert>
          )}
          {syncWarning && syncWarning !== connectionErrorText && (
            <Alert variant="warning" className="py-2">
              <AlertCircle />
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 flex-1">{syncWarning}</span>
                {selectedSub &&
                  (() => {
                    const syncAction = getConnectionRecoveryAction(syncWarning);
                    return syncAction.isRecoverable ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => onOpenChannelSettings(selectedSub.id, syncAction.focus)}
                      >
                        {syncAction.label}
                      </Button>
                    ) : null;
                  })()}
              </AlertDescription>
            </Alert>
          )}
        </div>
      )}

      {/* Message Feed */}
      <div data-history-feed="" ref={feedScrollRef} className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5">
        {hasSelectedChannel && earlier}
        {!hasSelectedChannel ? (
          <EmptyState
            icon={<MessageSquare className="h-7 w-7" />}
            title="尚未选择目标频道"
            description="已连接 Slack 机器人，选择目标频道或创建专属私有频道后即可收发消息与接收提醒。"
            action={
              <Button
                type="button"
                size="xs"
                onClick={() => onOpenChannelSettings(selectedSub.id, 'channel')}
              >
                选择目标频道
              </Button>
            }
          />
        ) : loading && messages.length === 0 ? (
          <div className="space-y-2.5">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
          </div>
        ) : messages.length === 0 ? (
          <EmptyState
            icon={<MessageSquare className="h-7 w-7" />}
            title={debouncedQuery ? '没有匹配的消息' : '频道暂无缓存消息'}
            description={
              debouncedQuery
                ? '换个关键词试试，或清空搜索查看完整历史。'
                : '可点击右上角「刷新」从 Slack 拉取历史消息，或直接在下方发送第一条消息。'
            }
            action={
              debouncedQuery ? (
                <Button type="button" size="xs" variant="outline" onClick={() => setSearchInput('')}>
                  清空搜索
                </Button>
              ) : undefined
            }
          />
        ) : (
          <div className="space-y-3">
            {dateGroups.map((group) => (
              <div key={group.label} className="space-y-2">
                <div className="flex items-center gap-2">
                  <Separator className="flex-1" />
                  <span className="shrink-0 text-[10px] font-medium text-muted-foreground">
                    {group.label}
                  </span>
                  <Separator className="flex-1" />
                </div>
                <ItemGroup>
                  {group.items.map((msg) => (
                    <ChannelMessageRow
                      key={`${msg.channel_id}::${msg.message_id}`}
                      message={msg}
                      selfBotAvatarUrl={selfBotAvatarUrl}
                      previews={previews}
                      onLoadAttachment={handleLoadAttachment}
                      onPreviewImage={(att, m) => setLightbox({ att, message: m })}
                      onOpenTask={onOpenTask}
                      onOpenThread={(m) =>
                        setActiveThread({
                          subscriptionId: selectedSub.id,
                          channelId: m.channel_id,
                          channelName: effectiveChannelName,
                          threadId: m.message_id,
                        })
                      }
                      onOpenChannelSettings={() => onOpenChannelSettings(selectedSub.id, 'permissions')}
                      onOpenActivity={onOpenActivity}
                      onBindSubscription={onBindSubscription}
                    />
                  ))}
                </ItemGroup>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Bottom Sticky Composer */}
      {effectiveChannelId && (
        <ChannelComposer
          key={`${selectedSub.id}::${effectiveChannelId}::`}
          subscriptionId={selectedSub.id}
          channelId={effectiveChannelId}
          repo={repo}
          knownUsers={knownUsers}
          openTasks={openTasks}
          scopeGap={effectiveScopeGap}
          callUiTool={callUiTool}
          onStateUpdated={onStateUpdated}
          onOpenChannelSettings={(focus) =>
            onOpenChannelSettings(selectedSub.id, focus ?? 'permissions')
          }
          onSent={(res) => {
            if (res?.state) onStateUpdated(res.state as AppState);
            wasNearBottomRef.current = true;
            void loadMessages(false, false);
          }}
        />
      )}

      {/* Thread Sheet */}
      <ChannelThreadSheet
        open={Boolean(activeThread)}
        onOpenChange={(open) => !open && setActiveThread(null)}
        subscriptionId={activeThread?.subscriptionId || ''}
        channelId={activeThread?.channelId || ''}
        channelName={activeThread?.channelName || effectiveChannelName}
        threadId={activeThread?.threadId || ''}
        repo={repo}
        selfBotAvatarUrl={selfBotAvatarUrl}
        knownUsers={knownUsers}
        scopeGap={effectiveScopeGap}
        previews={previews}
        onLoadAttachment={handleLoadAttachment}
        onPreviewImage={(att, m) => setLightbox({ att, message: m })}
        onEnsurePreviews={ensurePreviews}
        onOpenTask={(r, num) => {
          setActiveThread(null);
          onOpenTask(r, num);
        }}
        onOpenChannelSettings={(focus) =>
          onOpenChannelSettings(selectedSub.id, focus ?? 'permissions')
        }
        onOpenActivity={onOpenActivity}
        onBindSubscription={onBindSubscription}
        onStateUpdated={onStateUpdated}
        onChannelHealthSync={onChannelHealthSync}
        callUiTool={callUiTool}
      />

      {/* Image Lightbox Dialog */}
      <Dialog
        open={Boolean(lightbox)}
        onOpenChange={(open) => {
          if (!open) {
            setLightbox(null);
            setCopiedLightboxPath(false);
          }
        }}
      >
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle className="truncate pr-6 text-sm">
              {lightbox?.att.name || '图片预览'}
            </DialogTitle>
            <DialogDescription className="text-[11px]">
              {lightbox
                ? `${lightbox.att.mimeType} | ${formatFileSize(lightbox.att.size)}`
                : ''}
            </DialogDescription>
          </DialogHeader>
          <div className="flex min-h-0 flex-col gap-3 overflow-y-auto p-4">
            {(() => {
              const lightboxPreview = lightbox
                ? (lightbox.message.subscription_id
                    ? previews[`${lightbox.message.subscription_id}::${lightbox.att.id}`]
                    : undefined) ?? previews[lightbox.att.id]
                : undefined;
              return (
                <>
                  {lightbox && lightboxPreview?.dataUrl && (
                    <div className="flex max-h-[50dvh] items-center justify-center overflow-auto rounded-md border border-border bg-muted/20 p-2">
                      <img
                        src={lightboxPreview.dataUrl}
                        alt={lightbox.att.name}
                        className="max-h-[46dvh] w-auto max-w-full rounded object-contain"
                      />
                    </div>
                  )}
                  {lightbox && lightboxPreview?.localPath && (
                    <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-2.5 py-1.5 text-[11px]">
                      <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">
                        {lightboxPreview.localPath}
                      </span>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={async () => {
                          const p = lightboxPreview?.localPath || '';
                          if (!p) return;
                          try {
                            await copyTextToClipboard(p);
                            setCopiedLightboxPath(true);
                            toast({ title: '已复制本地路径', description: p });
                            setTimeout(() => setCopiedLightboxPath(false), 1800);
                          } catch {
                            toast({ variant: 'destructive', title: '复制失败', description: p });
                          }
                        }}
                      >
                        {copiedLightboxPath ? (
                          <Check className="h-3 w-3" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        <span>{copiedLightboxPath ? '已复制' : '复制路径'}</span>
                      </Button>
                    </div>
                  )}
                </>
              );
            })()}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
