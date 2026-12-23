import * as React from 'react';
import { CheckCircle2, ChevronRight, Clock, Inbox, MessageSquare } from 'lucide-react';
import {
  getBossTodoStatusLabel,
  type BossTodoCategory,
  type BossTodoItem,
} from '@/lib/boss-todos';
import { formatElapsedDuration } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from '@/components/ui/item';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

type InboxFilterTab = 'all' | BossTodoCategory;

const CATEGORY_SECTIONS: Array<{ key: BossTodoCategory; label: string }> = [
  { key: 'approval', label: '需审批' },
  { key: 'blocked', label: '阻塞与异常' },
  { key: 'delivery', label: '投递异常' },
];

function resolveBadgeVariant(todo: BossTodoItem): 'destructive' | 'warning' | 'info' {
  if (todo.category === 'approval') return 'destructive';
  if (todo.category === 'delivery') {
    return todo.inboxStatus === 'failed' ? 'destructive' : 'warning';
  }
  if (todo.sourceKinds.includes('identity-mismatch')) return 'destructive';
  return 'warning';
}

export interface BossInboxSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  repo: string;
  todos: BossTodoItem[];
  onOpenTodo: (todo: BossTodoItem) => void;
  onOpenTask?: (repo: string, number: number) => void;
  onOpenChannel?: () => void;
  hasChannel?: boolean;
}

export function BossInboxSheet({
  open,
  onOpenChange,
  repo,
  todos,
  onOpenTodo,
  onOpenTask,
  onOpenChannel,
  hasChannel = false,
}: BossInboxSheetProps) {
  const [tab, setTab] = React.useState<InboxFilterTab>('all');

  React.useEffect(() => {
    if (!open) setTab('all');
  }, [open]);

  const approvalTodos = React.useMemo(
    () => todos.filter((t) => t.category === 'approval'),
    [todos]
  );
  const blockedTodos = React.useMemo(
    () => todos.filter((t) => t.category === 'blocked'),
    [todos]
  );
  const deliveryTodos = React.useMemo(
    () => todos.filter((t) => t.category === 'delivery'),
    [todos]
  );

  const visibleTodos = React.useMemo(() => {
    if (tab === 'approval') return approvalTodos;
    if (tab === 'blocked') return blockedTodos;
    if (tab === 'delivery') return deliveryTodos;
    return todos;
  }, [tab, todos, approvalTodos, blockedTodos, deliveryTodos]);

  const sharedThreadGroups = React.useMemo(() => {
    const groups = new Map<string, BossTodoItem[]>();
    for (const item of todos) {
      if (!item.thread?.channelId || !item.thread?.threadId) continue;
      const key = `${item.thread.channelId}::${item.thread.threadId}`;
      const bucket = groups.get(key);
      if (bucket) {
        bucket.push(item);
      } else {
        groups.set(key, [item]);
      }
    }
    return groups;
  }, [todos]);

  const renderTodoItem = (todo: BossTodoItem) => {
    const statusLabel = getBossTodoStatusLabel(todo);
    const waiting = todo.waitingSinceMs > 0 ? formatElapsedDuration(todo.waitingSinceMs) : '';
    const relatedExtra =
      todo.relatedNumbers && todo.relatedNumbers.length > 1
        ? todo.relatedNumbers.filter((n) => n !== todo.number)
        : [];
    const threadKey =
      todo.thread?.channelId && todo.thread?.threadId
        ? `${todo.thread.channelId}::${todo.thread.threadId}`
        : '';
    const threadGroup = threadKey ? sharedThreadGroups.get(threadKey) || [] : [];
    const isSharedThread = threadGroup.length > 1;
    const ownNumbers = new Set(
      todo.relatedNumbers && todo.relatedNumbers.length > 0
        ? todo.relatedNumbers
        : todo.number
          ? [todo.number]
          : []
    );
    const sharedPeerNumbers = isSharedThread
      ? Array.from(
          new Set(
            threadGroup
              .filter((other) => other.id !== todo.id)
              .flatMap((other) =>
                other.relatedNumbers && other.relatedNumbers.length > 0
                  ? other.relatedNumbers
                  : other.number
                    ? [other.number]
                    : []
              )
          )
        )
          .filter((n) => !ownNumbers.has(n))
          .sort((a, b) => a - b)
      : [];
    const actionText = todo.thread
      ? '打开 Thread'
      : todo.category === 'delivery'
        ? '去处理'
        : '查看任务';

    return (
      <Item key={todo.id} interactive onClick={() => onOpenTodo(todo)}>
        <ItemContent className="space-y-1">
          <ItemTitle className="flex-wrap">
            <Badge variant={resolveBadgeVariant(todo)} className="shrink-0">
              {statusLabel}
            </Badge>
            {todo.priority && (
              <Badge variant="outline" className="shrink-0 font-mono text-[10px]">
                {todo.priority}
              </Badge>
            )}
            {todo.number ? (
              <span className="shrink-0 font-mono text-[11px] font-semibold text-foreground">
                {todo.kind === 'pr' ? 'PR ' : ''}#{todo.number}
              </span>
            ) : null}
            <span className="min-w-0 flex-1 truncate">{todo.title}</span>
          </ItemTitle>
          <ItemDescription className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="min-w-0 truncate">{todo.reason}</span>
            {relatedExtra.length > 0 && (
              <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                含 {relatedExtra.map((n) => `#${n}`).join(', ')}
              </span>
            )}
            {waiting && (
              <span className="inline-flex shrink-0 items-center gap-0.5 text-[10px] tabular-nums">
                <Clock className="h-2.5 w-2.5" />
                <span>已等 {waiting}</span>
              </span>
            )}
            {todo.thread ? (
              <>
                <Badge variant="info" className="px-1.5 py-0 text-[10px]">
                  <MessageSquare className="h-2.5 w-2.5" />
                  <span>Slack Thread</span>
                </Badge>
                {isSharedThread && (
                  <Badge
                    variant="outline"
                    className="px-1.5 py-0 text-[10px] text-primary dark:text-blue-300"
                  >
                    {sharedPeerNumbers.length > 0
                      ? `共享线程 | 同线程含 ${sharedPeerNumbers.map((n) => `#${n}`).join('、')}`
                      : `共享线程 (${threadGroup.length})`}
                  </Badge>
                )}
              </>
            ) : todo.category === 'delivery' ? (
              <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                活动与重试
              </Badge>
            ) : (
              <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                GitHub 任务
              </Badge>
            )}
          </ItemDescription>
        </ItemContent>
        <ItemActions>
          {isSharedThread && todo.number && onOpenTask && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  className="shrink-0 px-1.5 text-[11px]"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenTask(todo.repo, todo.number!);
                  }}
                >
                  <span>查看 #{todo.number}</span>
                </Button>
              </TooltipTrigger>
              <TooltipContent>直接打开 #{todo.number} 的 GitHub 任务详情</TooltipContent>
            </Tooltip>
          )}
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                className="shrink-0 gap-0.5 px-1.5 text-[11px] text-primary dark:text-blue-300"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenTodo(todo);
                }}
              >
                <span>{actionText}</span>
                <ChevronRight className="h-3.5 w-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              {todo.thread
                ? isSharedThread
                  ? '打开共享 Slack Thread 上下文并快速回复'
                  : '直达 Slack Thread 上下文并快速回复'
                : todo.category === 'delivery'
                  ? '打开活动与重试视图处理投递异常'
                  : '打开任务详情查看时间线与评论'}
            </TooltipContent>
          </Tooltip>
        </ItemActions>
      </Item>
    );
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent variant="thread">
        <SheetHeader>
          <SheetTitle className="flex items-center gap-1.5 text-sm">
            <Inbox className="h-3.5 w-3.5 text-primary" />
            <span>老板待办收件箱</span>
            <Badge variant={todos.length > 0 ? 'destructive' : 'secondary'}>
              {todos.length}
            </Badge>
          </SheetTitle>
          <SheetDescription className="text-[11px]">
            {repo
              ? `${repo} | 聚合人工审批、阻塞停滞与渠道投递异常，处理后自动消退`
              : '聚合人工审批、阻塞停滞与渠道投递异常，处理后自动消退'}
          </SheetDescription>
        </SheetHeader>

        <Tabs value={tab} onValueChange={(v) => setTab(v as InboxFilterTab)} className="flex min-h-0 flex-1 flex-col">
          <TabsList variant="underline" className="shrink-0">
            <TabsTrigger value="all" variant="underline">
              全部 ({todos.length})
            </TabsTrigger>
            <TabsTrigger value="approval" variant="underline">
              需审批 ({approvalTodos.length})
            </TabsTrigger>
            <TabsTrigger value="blocked" variant="underline">
              阻塞 ({blockedTodos.length})
            </TabsTrigger>
            <TabsTrigger value="delivery" variant="underline">
              投递异常 ({deliveryTodos.length})
            </TabsTrigger>
          </TabsList>

          <SheetBody className="space-y-3 p-3">
            {visibleTodos.length === 0 ? (
              <EmptyState
                icon={<CheckCircle2 className="h-6 w-6 text-emerald-600 dark:text-emerald-400" />}
                title={todos.length === 0 ? '暂无待我处理事项' : '当前分类暂无待办'}
                description={
                  todos.length === 0
                    ? '当前仓库没有需要人工审批、解阻或重试的事项。'
                    : '切换到「全部」可查看其他待办分类。'
                }
              />
            ) : tab === 'all' ? (
              CATEGORY_SECTIONS.map((sec) => {
                const items =
                  sec.key === 'approval'
                    ? approvalTodos
                    : sec.key === 'blocked'
                      ? blockedTodos
                      : deliveryTodos;
                if (items.length === 0) return null;
                return (
                  <section key={sec.key} className="space-y-1.5">
                    <div className="flex items-center justify-between px-1 text-[11px] font-medium text-muted-foreground">
                      <span>{sec.label}</span>
                      <span className="tabular-nums">{items.length}</span>
                    </div>
                    <ItemGroup>{items.map(renderTodoItem)}</ItemGroup>
                  </section>
                );
              })
            ) : (
              <ItemGroup>{visibleTodos.map(renderTodoItem)}</ItemGroup>
            )}
          </SheetBody>
        </Tabs>

        {hasChannel && onOpenChannel && (
          <SheetFooter className="justify-between">
            <span className="text-[11px] text-muted-foreground">需要查看完整聊天记录？</span>
            <Button type="button" size="xs" variant="outline" onClick={onOpenChannel}>
              打开全部频道对话
            </Button>
          </SheetFooter>
        )}
      </SheetContent>
    </Sheet>
  );
}
