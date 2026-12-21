import * as React from 'react';
import { Kanban, Search, X } from 'lucide-react';
import type {
  AgentRoleState,
  ChannelCursorInfo,
  ChannelInboxItem,
  ChannelRuntimeStatus,
  DispatchLogItem,
  OccupancyItem,
  RepoSyncSummary,
  SidecarHealth,
  SubscriptionConfig,
  TaskItem,
} from '@/types';
import {
  resolveRepoAgentStates,
  resolveRepoSyncSummary,
} from '@/lib/status';
import {
  cn,
  formatCompactTimeAgo,
  isFactoryConfiguredSubs,
  STAGE_META,
} from '@/lib/utils';
import { RoleStationsView } from '@/components/RoleStationsView';
import { StageStatusIcon, TaskRow } from '@/components/TaskRow';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

interface TasksViewProps {
  repo: string;
  tasks: TaskItem[];
  subscriptions: SubscriptionConfig[];
  occupancies?: OccupancyItem[];
  dispatchLogs?: DispatchLogItem[];
  inboxItems?: ChannelInboxItem[];
  syncStates?: Record<string, { repo: string; last_poll_at: number; last_error: string }>;
  sidecar?: SidecarHealth | null;
  channelCursors?: ChannelCursorInfo[];
  channelRuntimeStatus?: Record<string, ChannelRuntimeStatus>;
  channelAccountAvatars?: Record<string, string>;
  agentStates?: AgentRoleState[];
  syncSummary?: RepoSyncSummary;
  taskSheetOpen?: boolean;
  onInspectTask: (task: TaskItem) => void;
  onOpenTaskByNumber?: (repo: string, number: number) => void;
  onOpenExternalUrl?: (url: string) => Promise<boolean> | void;
  onOpenMessages?: () => void;
  onOpenActivity?: () => void;
  onReleaseSlot?: (args: { repo?: string; number?: number; memberId?: string; slot?: string }) => void;
  onSyncNow: () => void;
}

type StageSegment = 'all' | 'active' | 'blocked';
type SimpleSegment = 'all' | 'issue' | 'pr';
type TasksViewMode = 'stations' | 'stages';

export function TasksView({
  repo,
  tasks,
  subscriptions,
  occupancies = [],
  dispatchLogs = [],
  inboxItems = [],
  syncStates,
  sidecar,
  channelCursors = [],
  channelRuntimeStatus = {},
  channelAccountAvatars = {},
  agentStates,
  syncSummary,
  taskSheetOpen = false,
  onInspectTask,
  onOpenTaskByNumber,
  onOpenExternalUrl,
  onOpenMessages,
  onOpenActivity,
  onReleaseSlot,
  onSyncNow,
}: TasksViewProps) {
  const [viewMode, setViewMode] = React.useState<TasksViewMode>('stations');
  const [query, setQuery] = React.useState('');
  const [searchOpen, setSearchOpen] = React.useState(false);
  const [stageSeg, setStageSeg] = React.useState<StageSegment>('all');
  const [simpleSeg, setSimpleSeg] = React.useState<SimpleSegment>('all');
  const searchInputRef = React.useRef<HTMLInputElement | null>(null);
  const prevRepoRef = React.useRef(repo);

  React.useEffect(() => {
    if (prevRepoRef.current !== repo) {
      prevRepoRef.current = repo;
      setQuery('');
      setSearchOpen(false);
      setStageSeg('all');
      setSimpleSeg('all');
    }
  }, [repo]);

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

  const isBlockedCandidate = React.useCallback(
    (c: {
      stage?: string;
      labels?: string[];
      hasHumanOverride?: boolean;
      isBlocked?: boolean;
    }) => {
      const labels = c.labels || [];
      return (
        c.stage === 'stage:blocked' ||
        c.stage === 'stage:human-gate' ||
        Boolean(c.hasHumanOverride) ||
        labels.includes('stage:blocked') ||
        labels.includes('叫停') ||
        Boolean(c.isBlocked)
      );
    },
    []
  );

  const isBlockedTask = React.useCallback(
    (t: TaskItem) =>
      isBlockedCandidate({
        stage: t.stage,
        labels: t.labels,
        hasHumanOverride: t.has_human_override,
      }),
    [isBlockedCandidate]
  );

  const taskByNumber = React.useMemo(
    () => new Map(tasks.map((t) => [Number(t.number), t])),
    [tasks]
  );

  const isActiveTask = React.useCallback(
    (t: TaskItem) =>
      !isBlockedTask(t) && (Boolean(t.stage) || Object.keys(t.active_leases || {}).length > 0),
    [isBlockedTask]
  );

  const matchesFilterCandidate = React.useCallback(
    (c: {
      number: number;
      kind: 'issue' | 'pr';
      title: string;
      stage: string;
      priority: string;
      labels?: string[];
      hasHumanOverride?: boolean;
      isBlocked?: boolean;
      hasLeases?: boolean;
    }) => {
      const hasLeases =
        c.hasLeases !== undefined
          ? Boolean(c.hasLeases)
          : Object.keys(taskByNumber.get(Number(c.number))?.active_leases || {}).length > 0;
      if (isStageMode) {
        if (stageSeg === 'blocked' && !isBlockedCandidate(c)) return false;
        if (stageSeg === 'active' && (isBlockedCandidate(c) || (!Boolean(c.stage) && !hasLeases))) {
          return false;
        }
      } else {
        if (simpleSeg !== 'all' && c.kind !== simpleSeg) return false;
      }

      const q = query.trim().toLowerCase();
      if (q) {
        const hay = `#${c.number} ${c.title} ${c.stage} ${c.priority} ${(c.labels || []).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    },
    [isStageMode, stageSeg, simpleSeg, query, isBlockedCandidate, taskByNumber]
  );

  const activeCount = React.useMemo(() => tasks.filter(isActiveTask).length, [tasks, isActiveTask]);
  const blockedCount = React.useMemo(() => tasks.filter(isBlockedTask).length, [tasks, isBlockedTask]);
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
  }, [tasks, isStageMode, stageSeg, simpleSeg, query, isActiveTask, isBlockedTask]);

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

  const resolvedAgentStates = React.useMemo(
    () =>
      resolveRepoAgentStates({
        repo,
        subscriptions,
        tasks,
        occupancies,
        dispatchLogs,
        inboxItems,
        agentStates,
      }),
    [repo, subscriptions, tasks, occupancies, dispatchLogs, inboxItems, agentStates]
  );

  const resolvedSyncSummary = React.useMemo(
    () =>
      resolveRepoSyncSummary({
        repo,
        agentStates: resolvedAgentStates,
        subscriptions,
        syncStates,
        sidecar,
        channelCursors,
        channelRuntimeStatus,
        syncSummary,
      }),
    [
      repo,
      resolvedAgentStates,
      subscriptions,
      syncStates,
      sidecar,
      channelCursors,
      channelRuntimeStatus,
      syncSummary,
    ]
  );

  const stalledAgentCount = React.useMemo(
    () =>
      resolvedAgentStates.filter(
        (a) =>
          a.enabled &&
          (a.status === 'stalled' ||
            a.memberStates.some((m) => m.enabled && m.status === 'stalled'))
      ).length,
    [resolvedAgentStates]
  );

  const ghSyncText = resolvedSyncSummary.githubLastPollAt
    ? formatCompactTimeAgo(resolvedSyncSummary.githubLastPollAt)
    : '未同步';
  const slackSyncText = resolvedSyncSummary.channelLastPollAt
    ? formatCompactTimeAgo(resolvedSyncSummary.channelLastPollAt)
    : '未同步';

  const showingSearch = searchOpen || query.length > 0;
  const hasActiveFilter =
    Boolean(query.trim()) ||
    (isStageMode ? stageSeg !== 'all' : simpleSeg !== 'all');

  const renderTaskRow = (t: TaskItem) => (
    <TaskRow
      key={`${t.repo}#${t.number}`}
      repo={t.repo}
      number={t.number}
      kind={t.kind}
      title={t.title}
      stage={t.stage}
      priority={t.priority}
      htmlUrl={t.html_url}
      updatedAtMs={t.updated_at_ms}
      hasHumanOverride={t.has_human_override}
      activeLeases={t.active_leases}
      isBestOf2={t.is_best_of_2}
      hasWinner={t.has_winner}
      onInspect={() => onInspectTask(t)}
      onOpenExternalUrl={onOpenExternalUrl}
    />
  );

  return (
    <div className="flex min-w-0 flex-col">
      {/* Row 1: Readonly Sync Summary Bar + View Mode Switcher */}
      <div className="flex min-w-0 items-center justify-between gap-2 border-b border-border/50 bg-muted/20 px-3 py-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-[11px] text-muted-foreground">
          <span className="truncate">GH {ghSyncText}</span>
          <span aria-hidden="true">|</span>
          <span className="truncate">Slack {slackSyncText}</span>
          <span aria-hidden="true">|</span>
          <span className="shrink-0 tabular-nums">
            {resolvedSyncSummary.activeAgentCount}/{resolvedSyncSummary.totalAgentCount} 忙碌
          </span>
          {stalledAgentCount > 0 && (
            <>
              <span aria-hidden="true">|</span>
              <span className="shrink-0 tabular-nums text-amber-700 dark:text-amber-300">
                {stalledAgentCount} 停滞
              </span>
            </>
          )}
        </div>

        <div
          role="group"
          aria-label="任务视图切换"
          className="inline-flex h-auto w-auto shrink-0 items-center gap-0.5 rounded-md border-0 bg-muted/80 p-0.5 text-[11px]"
        >
          <button
            type="button"
            aria-pressed={viewMode === 'stations'}
            onClick={() => setViewMode('stations')}
            className={cn(
              'inline-flex cursor-pointer items-center justify-center whitespace-nowrap rounded-sm border-b-0 px-2 py-1 text-[11px] leading-none transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              viewMode === 'stations'
                ? 'bg-background font-medium text-foreground shadow-xs'
                : 'font-normal text-muted-foreground hover:text-foreground'
            )}
          >
            角色工位
          </button>
          <button
            type="button"
            aria-pressed={viewMode === 'stages'}
            onClick={() => setViewMode('stages')}
            className={cn(
              'inline-flex cursor-pointer items-center justify-center whitespace-nowrap rounded-sm border-b-0 px-2 py-1 text-[11px] leading-none transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              viewMode === 'stages'
                ? 'bg-background font-medium text-foreground shadow-xs'
                : 'font-normal text-muted-foreground hover:text-foreground'
            )}
          >
            阶段列表
          </button>
        </div>
      </div>

      {/* Row 2: Segmented Filter Tabs + Expandable Search */}
      <div className="flex h-10 min-w-0 items-center justify-between gap-2 border-b border-border/60 px-3">
        {showingSearch ? (
          <div className="flex w-full min-w-0 items-center gap-1.5">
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
            <Tabs
              value={isStageMode ? stageSeg : simpleSeg}
              onValueChange={(v) =>
                isStageMode
                  ? setStageSeg(v as StageSegment)
                  : setSimpleSeg(v as SimpleSegment)
              }
            >
              <TabsList variant="pill">
                {(isStageMode
                  ? [
                      { key: 'all', label: `全部 ${tasks.length}` },
                      { key: 'active', label: `进行中 ${activeCount}` },
                      { key: 'blocked', label: `阻塞 ${blockedCount}` },
                    ]
                  : [
                      { key: 'all', label: `全部 ${tasks.length}` },
                      { key: 'issue', label: `Issue ${issueCount}` },
                      { key: 'pr', label: `PR ${prCount}` },
                    ]
                ).map((item) => (
                  <TabsTrigger key={item.key} value={item.key} variant="pill">
                    {item.label}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>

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

      {/* Main Content */}
      {viewMode === 'stations' ? (
        <RoleStationsView
          repo={repo}
          tasks={tasks}
          subscriptions={subscriptions}
          agentStates={resolvedAgentStates}
          channelAccountAvatars={channelAccountAvatars}
          hasActiveFilter={hasActiveFilter}
          matchesFilter={matchesFilterCandidate}
          taskSheetOpen={taskSheetOpen}
          onInspectTask={onInspectTask}
          onOpenTaskByNumber={onOpenTaskByNumber}
          onOpenExternalUrl={onOpenExternalUrl}
          onOpenMessages={onOpenMessages}
          onOpenActivity={onOpenActivity}
          onReleaseSlot={onReleaseSlot}
          onSyncNow={onSyncNow}
        />
      ) : filteredTasks.length === 0 ? (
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
