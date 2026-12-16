import * as React from 'react';
import { GitPullRequest, Kanban, Lock, Search, X } from 'lucide-react';
import type { SubscriptionConfig, TaskItem } from '@/types';
import {
  cn,
  formatCompactTimeAgo,
  formatLeaseRemaining,
  getShortUnitCode,
  isFactoryConfiguredSubs,
  STAGE_META,
} from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

interface TasksViewProps {
  repo: string;
  tasks: TaskItem[];
  subscriptions: SubscriptionConfig[];
  onInspectTask: (task: TaskItem) => void;
  onSyncNow: () => void;
}

type StageSegment = 'all' | 'active' | 'blocked';
type SimpleSegment = 'all' | 'issue' | 'pr';

function StageStatusIcon({ stage, className }: { stage: string; className?: string }) {
  if (stage === 'stage:blocked' || stage === 'stage:human-gate') {
    return (
      <svg
        viewBox="0 0 14 14"
        className={cn('h-3.5 w-3.5 shrink-0 text-destructive', className)}
        aria-hidden="true"
      >
        <circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
        <line x1="7" y1="4.2" x2="7" y2="7.6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        <circle cx="7" cy="9.8" r="0.8" fill="currentColor" />
      </svg>
    );
  }

  if (stage === 'stage:judge' || stage === 'stage:merge-queue') {
    return (
      <svg
        viewBox="0 0 14 14"
        className={cn('h-3.5 w-3.5 shrink-0 text-emerald-500', className)}
        aria-hidden="true"
      >
        <circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
        <path d="M7 7 L7 3 A4 4 0 1 1 3 7 Z" fill="currentColor" />
      </svg>
    );
  }

  if (stage === 'stage:sensor' || stage === 'stage:work') {
    return (
      <svg
        viewBox="0 0 14 14"
        className={cn('h-3.5 w-3.5 shrink-0 text-amber-500', className)}
        aria-hidden="true"
      >
        <circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
        <path d="M7 3 A4 4 0 0 1 7 11 Z" fill="currentColor" />
      </svg>
    );
  }

  return (
    <svg
      viewBox="0 0 14 14"
      className={cn('h-3.5 w-3.5 shrink-0 text-muted-foreground/75', className)}
      aria-hidden="true"
    >
      <circle
        cx="7"
        cy="7"
        r="5.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeDasharray={stage === 'stage:plan' ? undefined : '2.2 1.8'}
      />
      {stage === 'stage:plan' && <circle cx="7" cy="7" r="1.5" fill="currentColor" />}
    </svg>
  );
}

function PriorityBarsIcon({ priority }: { priority: string }) {
  const level =
    priority === 'P0' ? 4 : priority === 'P1' ? 3 : priority === 'P2' ? 2 : priority === 'P3' ? 1 : 0;
  if (level === 0) return null;

  const toneClass =
    priority === 'P0'
      ? 'text-destructive'
      : priority === 'P1'
        ? 'text-foreground/75'
        : 'text-muted-foreground';

  const bars = [
    { x: 1, y: 8, h: 3 },
    { x: 4, y: 6, h: 5 },
    { x: 7, y: 4, h: 7 },
    { x: 10, y: 2, h: 9 },
  ];

  return (
    <svg viewBox="0 0 13 12" className={cn('h-3 w-3 shrink-0', toneClass)} aria-hidden="true">
      {bars.map((b, idx) => (
        <rect
          key={b.x}
          x={b.x}
          y={b.y}
          width="1.8"
          height={b.h}
          rx="0.6"
          fill="currentColor"
          opacity={idx < level ? 1 : 0.22}
        />
      ))}
    </svg>
  );
}

export function TasksView({
  repo,
  tasks,
  subscriptions,
  onInspectTask,
  onSyncNow,
}: TasksViewProps) {
  const [query, setQuery] = React.useState('');
  const [searchOpen, setSearchOpen] = React.useState(false);
  const [stageSeg, setStageSeg] = React.useState<StageSegment>('all');
  const [simpleSeg, setSimpleSeg] = React.useState<SimpleSegment>('all');
  const searchInputRef = React.useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    if (searchOpen) {
      const t = setTimeout(() => searchInputRef.current?.focus(), 20);
      return () => clearTimeout(t);
    }
  }, [searchOpen]);

  const isStageMode = React.useMemo(
    () => isFactoryConfiguredSubs(subscriptions) || tasks.some((t) => Boolean(t.stage)),
    [subscriptions, tasks]
  );

  const isBlockedTask = (t: TaskItem) =>
    t.stage === 'stage:blocked' || t.stage === 'stage:human-gate' || t.has_human_override;

  const isActiveTask = (t: TaskItem) =>
    !isBlockedTask(t) && (Boolean(t.stage) || Object.keys(t.active_leases || {}).length > 0);

  const activeCount = React.useMemo(
    () => tasks.filter(isActiveTask).length,
    [tasks]
  );
  const blockedCount = React.useMemo(
    () => tasks.filter(isBlockedTask).length,
    [tasks]
  );
  const issueCount = React.useMemo(() => tasks.filter((t) => t.kind === 'issue').length, [tasks]);
  const prCount = React.useMemo(() => tasks.filter((t) => t.kind === 'pr').length, [tasks]);

  const filteredTasks = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    return tasks.filter((t) => {
      if (isStageMode) {
        if (stageSeg === 'active' && !isActiveTask(t)) return false;
        if (stageSeg === 'blocked' && !isBlockedTask(t)) return false;
      } else {
        if (simpleSeg !== 'all' && t.kind !== simpleSeg) return false;
      }
      if (q) {
        const hay = `#${t.number} ${t.title} ${t.stage} ${t.priority} ${t.labels.join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [tasks, isStageMode, stageSeg, simpleSeg, query]);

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

  const stageLabelMap = React.useMemo(() => {
    const m = new Map<string, string>();
    for (const s of STAGE_META) m.set(s.key, s.label);
    return m;
  }, []);

  const renderTaskRow = (t: TaskItem) => {
    const leaseEntries = Object.entries(t.active_leases || {});
    const primaryLease = leaseEntries[0];
    const leaseUnitShort = primaryLease
      ? getShortUnitCode(primaryLease[1].unit || primaryLease[0])
      : '';
    const leaseSummary = leaseEntries
      .map(([slot, l]) => `${l.unit || 'Locked'} (${slot} ${formatLeaseRemaining(l.expiresAt)})`)
      .join(', ');
    const stageName = stageLabelMap.get(t.stage) || '未贴阶段';
    const compactTime = formatCompactTimeAgo(t.updated_at_ms);

    return (
      <button
        key={`${t.repo}#${t.number}`}
        type="button"
        onClick={() => onInspectTask(t)}
        className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="inline-flex shrink-0">
              <StageStatusIcon stage={t.stage} />
            </span>
          </TooltipTrigger>
          <TooltipContent>
            {stageName} | {t.kind === 'pr' ? 'PR' : 'Issue'}
          </TooltipContent>
        </Tooltip>

        {t.priority && (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="inline-flex shrink-0">
                <PriorityBarsIcon priority={t.priority} />
              </span>
            </TooltipTrigger>
            <TooltipContent>优先级 {t.priority}</TooltipContent>
          </Tooltip>
        )}

        <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[11px] text-muted-foreground">
          {t.kind === 'pr' && <GitPullRequest className="h-3 w-3 shrink-0" />}
          <span>#{t.number}</span>
        </span>

        <span className="min-w-0 flex-1 truncate text-[12px] text-foreground">{t.title}</span>

        <div className="flex shrink-0 items-center gap-1.5">
          {t.has_human_override && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Badge variant="destructive" className="px-1.5 py-0 text-[11px]">
                  人工
                </Badge>
              </TooltipTrigger>
              <TooltipContent>已标记 Human Override 人工干预</TooltipContent>
            </Tooltip>
          )}

          {leaseEntries.length > 0 ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="inline-flex items-center gap-0.5 font-mono text-[11px] text-muted-foreground">
                  <Lock className="h-3 w-3" />
                  <span>
                    {leaseUnitShort}
                    {leaseEntries.length > 1 ? `+${leaseEntries.length - 1}` : ''}
                  </span>
                </span>
              </TooltipTrigger>
              <TooltipContent>
                {leaseSummary}
                {t.is_best_of_2 && !t.has_winner ? ' | Best-of-2 并行' : ''}
              </TooltipContent>
            </Tooltip>
          ) : t.is_best_of_2 && !t.has_winner ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="font-mono text-[11px] text-muted-foreground">2x</span>
              </TooltipTrigger>
              <TooltipContent>Best-of-2 双方案并行</TooltipContent>
            </Tooltip>
          ) : null}

          {compactTime && (
            <span className="tabular-nums text-[11px] text-muted-foreground/80">{compactTime}</span>
          )}
        </div>
      </button>
    );
  };

  const showingSearch = searchOpen || query.length > 0;

  return (
    <div className="flex flex-col">
      {/* Toolbar: Segmented Filter + Expandable Search */}
      <div className="flex h-10 items-center justify-between gap-2 border-b border-border/60 px-3">
        {showingSearch ? (
          <div className="flex w-full items-center gap-1.5">
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                ref={searchInputRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索 #号 / 标题 / 标签..."
                className="h-7 border-0 bg-muted/60 pl-8 text-[12px] shadow-none"
              />
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-7 w-7 shrink-0"
              aria-label="关闭搜索"
              onClick={() => {
                setQuery('');
                setSearchOpen(false);
              }}
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
        ) : (
          <>
            <div className="inline-flex items-center rounded-md bg-muted/80 p-0.5 text-[11px]">
              {isStageMode ? (
                <>
                  {(
                    [
                      { key: 'all', label: `全部 ${tasks.length}` },
                      { key: 'active', label: `进行中 ${activeCount}` },
                      { key: 'blocked', label: `阻塞 ${blockedCount}` },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() => setStageSeg(item.key)}
                      className={cn(
                        'cursor-pointer rounded-sm px-2 py-1 leading-none transition-colors',
                        stageSeg === item.key
                          ? 'bg-background font-medium text-foreground shadow-xs'
                          : 'text-muted-foreground hover:text-foreground'
                      )}
                    >
                      {item.label}
                    </button>
                  ))}
                </>
              ) : (
                <>
                  {(
                    [
                      { key: 'all', label: `全部 ${tasks.length}` },
                      { key: 'issue', label: `Issue ${issueCount}` },
                      { key: 'pr', label: `PR ${prCount}` },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() => setSimpleSeg(item.key)}
                      className={cn(
                        'cursor-pointer rounded-sm px-2 py-1 leading-none transition-colors',
                        simpleSeg === item.key
                          ? 'bg-background font-medium text-foreground shadow-xs'
                          : 'text-muted-foreground hover:text-foreground'
                      )}
                    >
                      {item.label}
                    </button>
                  ))}
                </>
              )}
            </div>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7 shrink-0"
                  onClick={() => setSearchOpen(true)}
                  aria-label="搜索任务"
                >
                  <Search className="h-3.5 w-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>搜索任务</TooltipContent>
            </Tooltip>
          </>
        )}
      </div>

      {/* Borderless Divider Task List */}
      {filteredTasks.length === 0 ? (
        <div className="p-4">
          <EmptyState
            icon={<Kanban className="h-7 w-7" />}
            title={`${repo} 暂无匹配的开放 Issue 或 PR`}
            description="可点击同步最新状态，或切换筛选项。"
            action={
              <Button variant="outline" size="sm" onClick={onSyncNow}>
                立即同步
              </Button>
            }
          />
        </div>
      ) : isStageMode ? (
        <div>
          {[
            ...STAGE_META,
            { key: 'other', label: '其他', tone: '' },
          ]
            .filter((col) => (tasksByStage.get(col.key) || []).length > 0)
            .map((col) => {
              const colTasks = tasksByStage.get(col.key) || [];
              return (
                <section key={col.key}>
                  <div className="flex items-center gap-1.5 border-b border-border/50 bg-muted/25 px-3 py-1.5 text-[11px] font-medium text-muted-foreground">
                    <StageStatusIcon stage={col.key} className="h-3 w-3" />
                    <span>{col.label}</span>
                    <span className="tabular-nums text-muted-foreground/75">{colTasks.length}</span>
                  </div>
                  <div className="divide-y divide-border/60 border-b border-border/60">
                    {colTasks.map(renderTaskRow)}
                  </div>
                </section>
              );
            })}
        </div>
      ) : (
        <div className="divide-y divide-border/60 border-b border-border/60">
          {filteredTasks.map(renderTaskRow)}
        </div>
      )}
    </div>
  );
}
