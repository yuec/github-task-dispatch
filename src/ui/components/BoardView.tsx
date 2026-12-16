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
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';

interface BoardViewProps {
  repo: string;
  tasks: TaskItem[];
  subscriptions: SubscriptionConfig[];
  onInspectTask: (task: TaskItem) => void;
  onSyncNow: () => void;
}

export function BoardView({
  repo,
  tasks,
  subscriptions,
  onInspectTask,
  onSyncNow,
}: BoardViewProps) {
  const [query, setQuery] = React.useState('');
  const [stageFilter, setStageFilter] = React.useState('');
  const [kindFilter, setKindFilter] = React.useState<'all' | 'issue' | 'pr'>('all');

  const isStageMode = React.useMemo(
    () => isFactoryConfiguredSubs(subscriptions) || tasks.some((t) => Boolean(t.stage)),
    [subscriptions, tasks]
  );

  const filteredTasks = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    return tasks.filter((t) => {
      if (isStageMode && stageFilter && t.stage !== stageFilter) return false;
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

  const renderTaskCard = (t: TaskItem) => {
    const leaseEntries = Object.entries(t.active_leases || {});
    return (
      <button
        key={`${t.repo}#${t.number}`}
        onClick={() => onInspectTask(t)}
        className="flex w-full cursor-pointer flex-col gap-1.5 rounded-md border border-border bg-card p-2.5 text-left transition-colors hover:border-primary/60 hover:bg-muted/30"
      >
        <div className="flex items-center justify-between gap-1">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
            {t.kind === 'pr' ? (
              <GitPullRequest className="h-3.5 w-3.5 text-purple-500" />
            ) : (
              <GitBranch className="h-3.5 w-3.5 text-emerald-500" />
            )}
            <span className="font-mono">#{t.number}</span>
            <span>{t.kind === 'pr' ? 'PR' : 'Issue'}</span>
          </div>

          <div className="flex items-center gap-1">
            {t.priority && (
              <span
                className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                  PRIORITY_BADGE[t.priority] || 'bg-slate-500 text-white'
                }`}
              >
                {t.priority}
              </span>
            )}
            {t.is_best_of_2 && !t.has_winner && (
              <Badge className="bg-fuchsia-600 text-white">Best-of-2</Badge>
            )}
          </div>
        </div>

        <div className="line-clamp-2 text-xs font-medium">{t.title}</div>

        {t.has_human_override && (
          <Badge variant="destructive" className="w-fit">
            <ShieldAlert className="h-3 w-3" />
            <span>Human Override</span>
          </Badge>
        )}

        {leaseEntries.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {leaseEntries.map(([slot, lease]) => (
              <Badge key={slot} variant="warning">
                <Lock className="h-2.5 w-2.5" />
                <span>
                  {lease.unit || 'Locked'} ({slot} {formatLeaseRemaining(lease.expiresAt)})
                </span>
              </Badge>
            ))}
          </div>
        )}
      </button>
    );
  };

  return (
    <div className="flex h-full flex-col gap-3">
      {/* Search & Clean Filter Bar */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[160px] flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索 #号 / 标题 / 标签..."
            className="pl-8"
          />
        </div>

        {isStageMode ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              onClick={() => setStageFilter('')}
              className={`cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                !stageFilter ? 'bg-primary text-primary-foreground' : 'bg-secondary text-secondary-foreground hover:bg-secondary/80'
              }`}
            >
              全部阶段
            </button>
            {STAGE_META.map((s) => {
              const count = (tasksByStage.get(s.key) || []).length;
              if (count === 0 && stageFilter !== s.key) return null;
              return (
                <button
                  key={s.key}
                  onClick={() => setStageFilter(stageFilter === s.key ? '' : s.key)}
                  className={`cursor-pointer rounded-full border px-2 py-0.5 text-[11px] font-medium transition ${
                    stageFilter === s.key ? 'ring-2 ring-ring' : ''
                  } ${s.tone}`}
                >
                  {s.label} ({count})
                </button>
              );
            })}
          </div>
        ) : (
          <div className="flex items-center gap-1.5">
            {(
              [
                { id: 'all', label: `全部 (${tasks.length})` },
                { id: 'issue', label: `Issue (${issueCount})` },
                { id: 'pr', label: `PR (${prCount})` },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                onClick={() => setKindFilter(opt.id)}
                className={`cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                  kindFilter === opt.id
                    ? 'bg-primary text-primary-foreground'
                    : 'bg-secondary text-secondary-foreground hover:bg-secondary/80'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Empty or Content */}
      {filteredTasks.length === 0 ? (
        <Card className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          <Kanban className="h-8 w-8 text-muted-foreground/50" />
          <div className="space-y-1">
            <div className="text-sm font-medium">{repo} 暂无匹配的开放 Issue 或 PR</div>
            <p className="text-xs text-muted-foreground">
              可点右上角同步最新状态，或调整搜索筛选条件。
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={onSyncNow}>
            立即同步仓库
          </Button>
        </Card>
      ) : isStageMode ? (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
          {[
            ...STAGE_META,
            { key: 'other', label: '未贴 Stage', tone: 'border-border bg-muted text-foreground' },
          ]
            .filter((col) => (tasksByStage.get(col.key) || []).length > 0)
            .map((col) => {
              const colTasks = tasksByStage.get(col.key) || [];
              return (
                <section
                  key={col.key}
                  className="flex flex-col gap-2 rounded-lg border border-border bg-muted/40 p-2.5"
                >
                  <div className="flex items-center justify-between border-b border-border pb-1.5">
                    <span className={`rounded border px-2 py-0.5 text-[11px] font-semibold ${col.tone}`}>
                      {col.label}
                    </span>
                    <span className="text-xs font-medium text-muted-foreground">
                      {colTasks.length}
                    </span>
                  </div>
                  <div className="flex flex-col gap-2">{colTasks.map(renderTaskCard)}</div>
                </section>
              );
            })}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-3">
          {filteredTasks.map(renderTaskCard)}
        </div>
      )}
    </div>
  );
}
