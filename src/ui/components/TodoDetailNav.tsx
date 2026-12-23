import * as React from 'react';
import { ArrowLeft, ChevronLeft, ChevronRight } from 'lucide-react';
import type { BossTodoItem } from '@/lib/boss-todos';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

export interface TodoDetailNavProps {
  todos: BossTodoItem[];
  currentTodoId: string;
  onBackToList: () => void;
  onSelectTodo: (todo: BossTodoItem) => void;
  variant?: 'default' | 'inline';
  className?: string;
}

function formatTodoPreview(todo: BossTodoItem): string {
  return todo.number ? `#${todo.number} ${todo.title}` : todo.title;
}

export function TodoDetailNav({
  todos,
  currentTodoId,
  onBackToList,
  onSelectTodo,
  variant = 'default',
  className,
}: TodoDetailNavProps) {
  const isInline = variant === 'inline';
  const total = todos.length;
  const currentIndex = todos.findIndex((t) => t.id === currentTodoId);
  const isDismissed = currentIndex === -1;

  const prevTodo = !isDismissed && currentIndex > 0 ? todos[currentIndex - 1] : null;
  const nextTodo =
    !isDismissed && currentIndex < total - 1 ? todos[currentIndex + 1] : null;
  const dismissedNextTodo = isDismissed && total > 0 ? todos[0] : null;

  const prevButton = (
    <Button
      type="button"
      size="icon-xs"
      variant="outline"
      className="h-6 w-6"
      disabled={!prevTodo}
      onClick={() => prevTodo && onSelectTodo(prevTodo)}
      aria-label="上一条待办"
    >
      <ChevronLeft className="h-3.5 w-3.5" />
    </Button>
  );

  const nextButton = (
    <Button
      type="button"
      size="icon-xs"
      variant="outline"
      className="h-6 w-6"
      disabled={!nextTodo}
      onClick={() => nextTodo && onSelectTodo(nextTodo)}
      aria-label="下一条待办"
    >
      <ChevronRight className="h-3.5 w-3.5" />
    </Button>
  );

  const backButton = isInline ? (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          className="h-6 w-6 shrink-0 text-muted-foreground hover:text-foreground"
          onClick={onBackToList}
          aria-label="返回待办列表"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>返回待办列表</TooltipContent>
    </Tooltip>
  ) : (
    <Button
      type="button"
      size="xs"
      variant="ghost"
      className="h-6 shrink-0 gap-1 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
      onClick={onBackToList}
      aria-label="返回待办列表"
    >
      <ArrowLeft className="h-3 w-3" />
      <span>待办列表</span>
    </Button>
  );

  return (
    <div
      data-slot="todo-detail-nav"
      data-variant={variant}
      className={cn(
        isInline
          ? 'flex min-w-0 flex-1 flex-nowrap items-center gap-1.5 text-[11px]'
          : 'flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-border/60 bg-muted/20 px-4 py-1.5 text-[11px]',
        className
      )}
    >
      {backButton}

      {isDismissed ? (
        dismissedNextTodo ? (
          <div className="flex min-w-0 flex-nowrap items-center gap-1">
            <span className="truncate text-[11px] text-muted-foreground">
              已处理 | 剩余 {total} 项
            </span>
            <Tooltip>
              <TooltipTrigger asChild>
                {isInline ? (
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="outline"
                    className="h-6 w-6 shrink-0"
                    onClick={() => onSelectTodo(dismissedNextTodo)}
                    aria-label="下一条待办"
                  >
                    <ChevronRight className="h-3.5 w-3.5" />
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    className="h-6 shrink-0 gap-0.5 px-1.5 text-[11px]"
                    onClick={() => onSelectTodo(dismissedNextTodo)}
                    aria-label="下一条待办"
                  >
                    <span>下一条</span>
                    <ChevronRight className="h-3 w-3" />
                  </Button>
                )}
              </TooltipTrigger>
              <TooltipContent>{`下一条: ${formatTodoPreview(dismissedNextTodo)}`}</TooltipContent>
            </Tooltip>
          </div>
        ) : (
          <span className="truncate text-[11px] text-muted-foreground">已全部处理</span>
        )
      ) : total >= 2 ? (
        <div className="flex shrink-0 flex-nowrap items-center gap-1">
          {prevTodo ? (
            <Tooltip>
              <TooltipTrigger asChild>{prevButton}</TooltipTrigger>
              <TooltipContent>{`上一条: ${formatTodoPreview(prevTodo)}`}</TooltipContent>
            </Tooltip>
          ) : (
            prevButton
          )}
          <span className="min-w-[2rem] text-center font-mono text-[11px] tabular-nums text-muted-foreground">
            {currentIndex + 1}/{total}
          </span>
          {nextTodo ? (
            <Tooltip>
              <TooltipTrigger asChild>{nextButton}</TooltipTrigger>
              <TooltipContent>{`下一条: ${formatTodoPreview(nextTodo)}`}</TooltipContent>
            </Tooltip>
          ) : (
            nextButton
          )}
        </div>
      ) : null}
    </div>
  );
}
