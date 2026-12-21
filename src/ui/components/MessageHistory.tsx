import * as React from 'react';
import type { ChannelMessageItem } from '@/types';
import { Button } from '@/components/ui/button';

interface Scope {
  subscriptionId: string;
  channelId: string;
  accountId?: string;
  threadId?: string;
  query?: string;
  limit: number;
}

interface History {
  key: string;
  items: ChannelMessageItem[];
  hasMore: boolean;
  expanded: boolean;
}

function mergeMessages(existing: ChannelMessageItem[], incoming: ChannelMessageItem[]) {
  const items = new Map(existing.map(m => [m.message_id, m]));
  for (const m of incoming) items.set(m.message_id, m);
  return [...items.values()].sort((a, b) =>
    a.created_at_ms - b.created_at_ms ||
    (a.message_id < b.message_id ? -1 : a.message_id > b.message_id ? 1 : 0)
  );
}

// Both the feed and its reply sheet keep polling just the newest page. Older
// pages are cache-only and stay visible when the next poll arrives.
export function useMessageHistory(
  scope: Scope,
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>
) {
  const key = JSON.stringify(scope);
  const [history, setHistory] = React.useState<History | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState(false);
  const generation = React.useRef(0);
  const page = history?.key === key ? history : null;

  React.useEffect(() => {
    setBusy(false);
    setError(false);
    setHistory(null);
    return () => { generation.current++; };
  }, [key]);

  const setNewest = React.useCallback((items: ChannelMessageItem[], hasMore: boolean) => {
    setHistory(prev => {
      if (prev?.key === key && prev.expanded && hasMore) {
        return { ...prev, items: mergeMessages(prev.items, items) };
      }
      return { key, items, hasMore, expanded: false };
    });
  }, [key]);

  const loadEarlier = async (event: React.MouseEvent<HTMLButtonElement>) => {
    const oldest = page?.items[0];
    if (!oldest || busy) return;
    const current = generation.current;
    const feed = event.currentTarget?.closest<HTMLElement>('[data-history-feed]');
    setBusy(true);
    setError(false);
    try {
      const result = await callUiTool('ui_channel_list_messages', {
        subscriptionId: scope.subscriptionId, channelId: scope.channelId,
        threadId: scope.threadId, query: scope.query, refresh: false, limit: scope.limit,
        before: { createdAtMs: oldest.created_at_ms, messageId: oldest.message_id },
      });
      if (generation.current !== current) return;
      const items: ChannelMessageItem[] = Array.isArray(result?.messages) ? result.messages : [];
      const height = feed?.scrollHeight || 0;
      const top = feed?.scrollTop || 0;
      setHistory(prev => prev?.key === key ? {
        key, items: mergeMessages(items, prev.items), expanded: true, hasMore: Boolean(result.hasMore),
      } : prev);
      if (feed && items.length) requestAnimationFrame(() => {
        if (generation.current === current) feed.scrollTop = top + feed.scrollHeight - height;
      });
    } catch {
      if (generation.current === current) setError(true);
    } finally {
      if (generation.current === current) setBusy(false);
    }
  };

  const earlier = page?.hasMore && page.items.length ? (
    <Button type="button" variant="ghost" size="sm" disabled={busy}
      className="mb-2 w-full text-xs text-primary dark:text-blue-300" onClick={loadEarlier}>
      {busy ? '正在加载…' : error ? '读取失败，重试' : '加载更早的消息'}
    </Button>
  ) : null;
  return { messages: page?.items || [], setNewest, earlier };
}
