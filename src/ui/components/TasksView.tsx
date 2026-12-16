import * as React from 'react';
import { GitBranch, GitPullRequest, Kanban, Lock, Search, ShieldAlert } from 'lucide-react';
import type { SubscriptionConfig, TaskItem } from '@/types';
import {
  formatLeaseRemaining,
  isFactoryConfiguredSubs,
  PRIORITY_BADGE,
  STAGE_META,
} from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from '@/components/ui/item';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

interface TasksViewProps {
  repo: string;
  tasks: TaskItem[];
  subscriptions: SubscriptionConfig[];
  onInspectTask: (task: TaskItem) => void;
  onSyncNow: () => void;
}

export function TasksView({
  repo,
  tasks,
  subscriptions,
  onInspectTask,
  onSyncNow,
}: TasksViewProps) {
  const [query, setQuery] = React.useState('');
  const [stageFilter, setStageFilter] = React.useState('__all__');
  const [kindFilter, setKindFilter] = React.useState<'all' | 'issue' | 'pr'>('all');

  const isStageMode = React.useMemo(
    () => isFactoryConfiguredSubs(subscriptions) || tasks.some((t) => Boolean(t.stage)),
    [subscriptions, tasks]
  );

  const stageCounts = React.useMemo(() => {
    const map = new Map<string, number>();
    for (const s of STAGE_META) map.set(s.key, 0);
    map.set('other', 0);
    for (const t of tasks) {
      const key = map.has(t.stage) ? t.stage : 'other';
      map.set(key, (map.get(key) || 0) + 1);
    }
    return map;
  }, [tasks]);

  const filteredTasks = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    return tasks.filter((t) => {
      if (isStageMode && stageFilter !== '__all__') {
        if (stageFilter === 'other') {
          if (STAGE_META.some((s) => s.key === t.stage)) return false;
        } else if (t.stage !== stageFilter) {
          return false;
        }
      }
      if (!isStageMode && kindFilter !== 'all' && t.kind !== kindFilter) return false;
      if (q) {
        const hay = `#${t.number} ${t.title} ${t.stage} ${t.priority} ${t.labels.join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [tasks, isStageMode, stageFilter, kindFilter, query]);

  const tasksByStage = React.useMemo(() => {
    const map = new Map<string, TaskItem[]>();
    for (const s of STAGE_META) map.set(s.key, []);
    map.set('other', []);
    for (const t of filteredTasks) {
      const key = map.has(t.stage) ? t.stage : 'other';
      map.get(key)!.push(t);
    }
    return map;
  }, [filteredTasks]);

  const issueCount = tasks.filter((t) => t.kind === 'issue').length;
  const prCount = tasks.filter((t) => t.kind === 'pr').length;

  const renderTaskRow = (t: TaskItem) => {
    const leaseEntries = Object.entries(t.active_leases || {});
    const leaseSummary = leaseEntries
      .map(([slot, l]) => `${l.unit || 'Locked'} (${slot} ${formatLeaseRemaining(l.expiresAt)})`)
      .join(', ');

    return (
      <Item key={`${t.repo}#${t.number}`} onClick={() => onInspectTask(t)}>
        <ItemMedia>
          {t.kind === 'pr' ? (
            <GitPullRequest className="h-3.5 w-3.5 text-purple-500" />
          ) : (
            <GitBranch className="h-3.5 w-3.5 text-emerald-500" />
          )}
        </ItemMedia>
        <ItemContent>
          <ItemTitle>
            <span className="shrink-0 font-mono text-[11px] text-muted-foreground">#{t.number}</span>
            <span className="min-w-0 flex-1 truncate">{t.title}</span>
          </ItemTitle>
        </ItemContent>
        <ItemActions>
          {t.priority && (
            <span
              className={`rounded px-1.5 py-0.5 text-[10px] font-bold leading-none ${
                PRIORITY_BADGE[t.priority] || 'bg-slate-500 text-white'
              }`}
            >
              {t.priority}
            </span>
          )}
          {t.is_best_of_2 && !t.has_winner && (
            <Badge variant="info" className="text-[10px]">
              Best-of-2
            </Badge>
          )}
          {leaseEntries.length > 0 && (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="inline-flex text-amber-500" aria-label={leaseSummary}>
                  <Lock className="h-3.5 w-3.5" />
                </span>
              </TooltipTrigger>
              <TooltipContent>{leaseSummary}</TooltipContent>
            </Tooltip>
          )}
          {t.has_human_override && (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="inline-flex text-destructive" aria-label="Human Override">
                  <ShieldAlert className="h-3.5 w-3.5" />
                </span>
              </TooltipTrigger>
              <TooltipContent>已标记 Human Override 人工干预</TooltipContent>
            </Tooltip>
          )}
        </ItemActions>
      </Item>
    );
  };

  return (
    <div className="flex flex-col gap-3">
      {/* Toolbar: Search Input + Single Filter Select */}
      <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索 #号 / 标题 / 标签..."
            className="pl-8"
          />
        </div>

        {isStageMode ? (
          <Select value={stageFilter} onValueChange={setStageFilter}>
            <SelectTrigger className="w-[148px] shrink-0">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__all__">全部阶段 ({tasks.length})</SelectItem>
              {[...STAGE_META, { key: 'other', label: '未贴 Stage', tone: '' }].map((s) => {
                const count = stageCounts.get(s.key) || 0;
                if (count === 0 && stageFilter !== s.key) return null;
                return (
                  <SelectItem key={s.key} value={s.key}>
                    {s.label} ({count})
                  </SelectItem>
                );
              })}
            </SelectContent>
          </Select>
        ) : (
          <Select
            value={kindFilter}
            onValueChange={(v) => setKindFilter(v as 'all' | 'issue' | 'pr')}
          >
            <SelectTrigger className="w-[130px] shrink-0">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">全部 ({tasks.length})</SelectItem>
              <SelectItem value="issue">Issue ({issueCount})</SelectItem>
              <SelectItem value="pr">PR ({prCount})</SelectItem>
            </SelectContent>
          </Select>
        )}
      </div>

      {/* Single-column list */}
      {filteredTasks.length === 0 ? (
        <EmptyState
          icon={<Kanban className="h-7 w-7" />}
          title={`${repo} 暂无匹配的开放 Issue 或 PR`}
          description="可点下方立即同步最新状态，或调整搜索筛选条件。"
          action={
            <Button variant="outline" size="sm" onClick={onSyncNow}>
              立即同步
            </Button>
          }
        />
      ) : isStageMode ? (
        <div className="flex flex-col gap-3">
          {[
            ...STAGE_META,
            { key: 'other', label: '未贴 Stage', tone: '' },
          ]
            .filter((col) => (tasksByStage.get(col.key) || []).length > 0)
            .map((col) => {
              const colTasks = tasksByStage.get(col.key) || [];
              return (
                <section key={col.key} className="space-y-1.5">
                  <div className="text-xs font-medium text-muted-foreground">
                    {col.label}（{colTasks.length}）
                  </div>
                  <ItemGroup>{colTasks.map(renderTaskRow)}</ItemGroup>
                </section>
              );
            })}
        </div>
      ) : (
        <ItemGroup>{filteredTasks.map(renderTaskRow)}</ItemGroup>
      )}
    </div>
  );
}
