import * as React from 'react';
import { AlertTriangle, Kanban, Search, X } from 'lucide-react';
import type {
  AgentRoleState,
  ChannelCursorInfo,
  ChannelInboxItem,
  ChannelRuntimeStatus,
  DispatchLogItem,
  EphemeralSpecialistProjection,
  HostRuntimeItem,
  IdentityMismatchEntry,
  OccupancyItem,
  RepoConfig,
  RepoSyncSummary,
  SidecarHealth,
  SubscriptionConfig,
  TaskItem,
} from '@/types';
import {
  filterMismatchesForTask,
  listRepoIdentityMismatches,
  resolveRepoAgentStates,
  resolveRepoSyncSummary,
  resolveTaskTerritoryStatus,
} from '@/lib/status';
import {
  cn,
  formatCompactTimeAgo,
  isFactoryConfiguredSubs,
  STAGE_META,
} from '@/lib/utils';
import { RoleStationsView } from '@/components/RoleStationsView';
import type { OfficeActions } from '@/components/TeamOffice';
import { StageStatusIcon, TaskRow } from '@/components/TaskRow';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { hasActiveLease } from '../../shared/agent-state-leases.mjs';

interface TasksViewProps {
  officeActions?: OfficeActions;
  repo: string;
  tasks: TaskItem[];
  subscriptions: SubscriptionConfig[];
  repoConfig?: RepoConfig | null;
  identityMismatches?: Record<string, IdentityMismatchEntry>;
  occupancies?: OccupancyItem[];
  dispatchLogs?: DispatchLogItem[];
  inboxItems?: ChannelInboxItem[];
  syncStates?: Record<string, { repo: string; last_poll_at: number; last_error: string }>;
  sidecar?: SidecarHealth | null;
  channelCursors?: ChannelCursorInfo[];
  channelRuntimeStatus?: Record<string, ChannelRuntimeStatus>;
  channelAccountAvatars?: Record<string, string>;
  hostRuntimes?: HostRuntimeItem[];
  readonly?: boolean;
  agentStates?: AgentRoleState[];
  ephemeralSpecialists?: EphemeralSpecialistProjection[];
  syncSummary?: RepoSyncSummary;
  scopeKey?: string;
  taskSheetOpen?: boolean;
  onInspectTask: (task: TaskItem) => void;
  onOpenTaskByNumber?: (repo: string, number: number) => void;
  onOpenExternalUrl?: (url: string) => Promise<boolean> | void;
  onOpenMessages?: () => void;
  onOpenActivity?: () => void;
  onReleaseSlot?: (args: { repo?: string; number?: number; memberId?: string; slot?: string }) => void;
  onSyncNow?: () => void;
}

type StageSegment = 'all' | 'active' | 'blocked';
type SimpleSegment = 'all' | 'issue' | 'pr' | 'blocked';
type TasksViewMode = 'stations' | 'stages';

const summaryGroups = [
  { key: 'running', label: '执行中', color: 'text-emerald-700 dark:text-emerald-300' },
  { key: 'pending', label: '待办', color: 'text-primary dark:text-blue-300' },
  { key: 'blocked', label: '阻塞', color: 'text-amber-700 dark:text-amber-300' },
  { key: 'unassigned', label: '未分配', color: 'text-foreground' },
] as const;
type SummaryGroup = (typeof summaryGroups)[number]['key'];

function hasStageLabel(labels: unknown): boolean {
  if (!Array.isArray(labels)) return false;
  return labels.some((label) => {
    const name =
      typeof label === 'string'
        ? label
        : label && typeof label === 'object' && 'name' in label
          ? String((label as { name?: unknown }).name ?? '')
          : '';
    return name.trim().startsWith('stage:');
  });
}

function TaskSummary({ tasks, agents, isBlocked, renderRow }: {
  tasks: Map<number, TaskItem>;
  agents: AgentRoleState[];
  isBlocked: (task: TaskItem) => boolean;
  renderRow: (task: TaskItem) => React.ReactNode;
}) {
  // A GitHub item can match multiple subscriptions or occupy two slots.
  // Count it once, with human attention taking precedence over a running lease.
  const groups = React.useMemo(() => {
    const active = new Set(agents.flatMap(a => a.activeTasks.map(t => t.number)));
    const queued = new Set(agents.flatMap(a => a.pendingTasks.map(t => t.number)));
    const result: Record<SummaryGroup, TaskItem[]> = { running: [], pending: [], blocked: [], unassigned: [] };
    for (const task of tasks.values()) {
      if (isBlocked(task)) result.blocked.push(task);
      else if (active.has(task.number) || hasActiveLease(task.active_leases)) result.running.push(task);
      else if (queued.has(task.number)) result.pending.push(task);
      else result.unassigned.push(task);
    }
    return result;
  }, [tasks, agents, isBlocked]);
  const [selected, setSelected] = React.useState<SummaryGroup | null>(() =>
    groups.unassigned.length && groups.unassigned.length <= 3 ? 'unassigned' : null
  );
  const visible = selected ? groups[selected] : [];
  const section = React.useRef<HTMLElement | null>(null);
  return (
    <section ref={section} aria-label="任务总览" className="min-w-0 px-2.5 pb-3">
      <div className="mb-1.5 flex items-center justify-between px-1 text-[12px]">
        <h3 className="font-semibold">任务总览</h3>
        <span className="text-[11px] text-muted-foreground">共 {tasks.size} 项</span>
      </div>
      <div className="grid grid-cols-4 gap-1 rounded-lg border border-border bg-card p-1">
        {summaryGroups.map(({ key, label, color }) => {
          const count = groups[key].length;
          const open = selected === key && count > 0;
          return (
            <Button type="button" key={key} variant="ghost" disabled={!count}
              aria-expanded={open} aria-label={label + ' ' + count + ' 项'}
              className={cn('h-auto flex-col gap-0.5 py-1.5 text-[11px] font-normal', open && 'bg-accent')}
              onClick={() => {
                setSelected(open ? null : key);
                if (!open && section.current) requestAnimationFrame(() => {
                  section.current?.scrollIntoView({ block: 'nearest' });
                });
              }}>
              <span className={cn('text-[16px] leading-tight font-semibold tabular-nums', color)}>{count}</span>
              {label}
            </Button>
          );
        })}
      </div>
      {selected === 'unassigned' && visible.length > 0 && (
        <p className="mt-1.5 px-1 text-[11px] leading-snug font-normal break-words text-muted-foreground">
          未命中角色规则或无 stage:* 阶段标签，不会自动派发
        </p>
      )}
      {visible.length > 0 && (
        <div className="mt-1.5 divide-y divide-border overflow-hidden rounded-lg border border-border">
          {visible.map((task) => {
            if (selected !== 'unassigned' || hasStageLabel(task.labels)) {
              return renderRow(task);
            }
            return (
              <div
                key={`${task.repo}#${task.number}`}
                className="flex min-w-0 items-center gap-1 pr-2.5"
              >
                <div className="min-w-0 flex-1">{renderRow(task)}</div>
                <Badge
                  variant="secondary"
                  className="shrink-0 whitespace-nowrap font-normal text-muted-foreground"
                >
                  无阶段
                </Badge>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

export function TasksView({
  officeActions,
  repo,
  tasks,
  subscriptions,
  repoConfig = null,
  identityMismatches = {},
  occupancies = [],
  dispatchLogs = [],
  inboxItems = [],
  syncStates,
  sidecar,
  channelCursors = [],
  channelRuntimeStatus = {},
  channelAccountAvatars = {},
  hostRuntimes = [],
  readonly = false,
  agentStates,
  ephemeralSpecialists,
  syncSummary,
  scopeKey = '',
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
  const activeScopeGuard = scopeKey || repo;
  const prevRepoRef = React.useRef(activeScopeGuard);

  React.useEffect(() => {
    if (prevRepoRef.current !== activeScopeGuard) {
      prevRepoRef.current = activeScopeGuard;
      setQuery('');
      setSearchOpen(false);
      setStageSeg('all');
      setSimpleSeg('all');
    }
  }, [activeScopeGuard]);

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
      assignees?: string[];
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
      !isBlockedTask(t) && (Boolean(t.stage) || hasActiveLease(t.active_leases)),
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
      assignees?: string[];
      hasHumanOverride?: boolean;
      isBlocked?: boolean;
      hasLeases?: boolean;
    }) => {
      const hasLeases =
        c.hasLeases !== undefined
          ? Boolean(c.hasLeases)
          : hasActiveLease(taskByNumber.get(Number(c.number))?.active_leases);
      if (isStageMode) {
        if (stageSeg === 'blocked' && !isBlockedCandidate(c)) return false;
        if (stageSeg === 'active' && (isBlockedCandidate(c) || (!Boolean(c.stage) && !hasLeases))) {
          return false;
        }
      } else {
        if (simpleSeg === 'blocked' ? !isBlockedCandidate(c) : simpleSeg !== 'all' && c.kind !== simpleSeg) return false;
      }

      const q = query.trim().toLowerCase();
      if (q) {
        const hay = `#${c.number} ${c.title} ${c.stage} ${c.priority} ${(c.labels || []).join(' ')} ${(c.assignees || []).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    },
    [isStageMode, stageSeg, simpleSeg, query, isBlockedCandidate, taskByNumber]
  );

  const activeCount = React.useMemo(() => tasks.filter(isActiveTask).length, [tasks, isActiveTask]);
  const blockedTasks = React.useMemo(() => tasks.filter(isBlockedTask), [tasks, isBlockedTask]);
  const cycleTasks = React.useMemo(
    () => tasks.filter((t) => t.dependencyState === 'cycle'),
    [tasks]
  );
  const blockedCount = blockedTasks.length;
  const issueCount = React.useMemo(() => tasks.filter((t) => t.kind === 'issue').length, [tasks]);
  const prCount = React.useMemo(() => tasks.filter((t) => t.kind === 'pr').length, [tasks]);

  const filteredTasks = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    return tasks.filter((t) => {
      if (isStageMode) {
        if (stageSeg === 'active' && !isActiveTask(t)) return false;
        if (stageSeg === 'blocked' && !isBlockedTask(t)) return false;
      } else {
        if (simpleSeg === 'blocked' ? !isBlockedTask(t) : simpleSeg !== 'all' && t.kind !== simpleSeg) return false;
      }
      if (q) {
        const hay = `#${t.number} ${t.title} ${t.stage} ${t.priority} ${t.labels.join(' ')} ${(t.assignees || []).join(' ')}`.toLowerCase();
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
        scopeKey: scopeKey || repoConfig?.scopeKey,
        subscriptions,
        tasks,
        occupancies,
        dispatchLogs,
        inboxItems,
        agentStates,
      }),
    [
      repo,
      scopeKey,
      repoConfig?.scopeKey,
      subscriptions,
      tasks,
      occupancies,
      dispatchLogs,
      inboxItems,
      agentStates,
    ]
  );

  const resolvedSyncSummary = React.useMemo(
    () =>
      resolveRepoSyncSummary({
        repo,
        scopeKey: scopeKey || repoConfig?.scopeKey,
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
      scopeKey,
      repoConfig?.scopeKey,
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
  const resetFilters = () => {
    setQuery('');
    setSearchOpen(false);
    setStageSeg('all');
    setSimpleSeg('all');
  };

  const deskMode = officeActions && viewMode === 'stations' && !hasActiveFilter && resolvedAgentStates.length > 0;
  const openSearch = (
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
  );

  const repoMismatchList = React.useMemo(
    () => listRepoIdentityMismatches(identityMismatches),
    [identityMismatches]
  );

  const renderTaskRow = (t: TaskItem) => {
    const territory = resolveTaskTerritoryStatus(t, subscriptions);
    return (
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
        dependencyState={t.dependencyState}
        blockedByOpen={t.blockedByOpen}
        assignees={t.assignees}
        territoryMatched={territory.matched}
        territoryUnits={territory.matchedUnits}
        identityMismatches={filterMismatchesForTask(repoMismatchList, t.number)}
        onInspect={() => onInspectTask(t)}
        onOpenExternalUrl={onOpenExternalUrl}
      />
    );
  };

  return (
    <div className="flex min-w-0 flex-col">
      {/* Row 1: Readonly Sync Summary Bar + View Mode Switcher */}
      <div className="flex min-w-0 items-center justify-between gap-2 border-b border-border/50 bg-muted/20 px-3 py-1.5">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 text-[11px] text-muted-foreground">
          <span className="truncate">GitHub {ghSyncText}</span>
          {(!officeActions || onOpenMessages) && (
            <>
              <span aria-hidden="true">|</span>
              <span className="truncate">Slack {slackSyncText}</span>
            </>
          )}
          {(!officeActions || viewMode === 'stages') && (
            <span className="shrink-0 tabular-nums">
              {resolvedSyncSummary.activeAgentCount}/{resolvedSyncSummary.totalAgentCount} 忙碌
            </span>
          )}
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
            onClick={() => {
              setViewMode('stations');
              setStageSeg('all');
              setSimpleSeg('all');
            }}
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
        {deskMode && !showingSearch && openSearch}
      </div>

      {/* Row 2: Segmented Filter Tabs + Expandable Search */}
      {(!deskMode || showingSearch) && (
        <div className="flex h-10 min-w-0 items-center justify-between gap-2 border-b border-border/60 px-3">
          {showingSearch ? (
            <div className="flex w-full min-w-0 items-center gap-1.5">
              <div className="relative min-w-0 flex-1">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  ref={searchInputRef}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  aria-label="搜索任务编号、标题或标签"
                  onKeyDown={(e) => {
                    if (e.key === 'Escape' && !e.nativeEvent?.isComposing) resetFilters();
                  }}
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
                        ...(blockedCount || simpleSeg === 'blocked' ? [{ key: 'blocked', label: `阻塞 ${blockedCount}` }] : []),
                      ]
                  ).map((item) => (
                    <TabsTrigger key={item.key} value={item.key} variant="pill">
                      {item.label}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>

              {openSearch}
            </>
          )}
        </div>
      )}

      {/* Main Content */}
      {cycleTasks.length > 0 && (
        <div className="px-2.5 pt-2">
          <Alert variant="destructive">
            <AlertTriangle />
            <div>
              <AlertTitle>循环依赖告警</AlertTitle>
              <AlertDescription>
                检测到循环依赖 ({cycleTasks.map((t) => `#${t.number}`).join(', ')})，相关任务已暂停自动派发，请在 GitHub 解除循环 blocked_by 边。
              </AlertDescription>
            </div>
          </Alert>
        </div>
      )}

      {viewMode === 'stations' ? (
        <>
          <RoleStationsView
            officeActions={officeActions}
            blockedTasks={blockedTasks}
            onResetFilters={resetFilters}
            repo={repo}
            tasks={tasks}
            subscriptions={subscriptions}
            identityMismatches={identityMismatches}
            agentStates={resolvedAgentStates}
            ephemeralSpecialists={ephemeralSpecialists}
            channelAccountAvatars={channelAccountAvatars}
            hostRuntimes={hostRuntimes}
            readonly={readonly}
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
          {deskMode && tasks.length > 0 && (
            <TaskSummary key={repo} tasks={taskByNumber} agents={resolvedAgentStates} isBlocked={isBlockedTask} renderRow={renderTaskRow} />
          )}
        </>
      ) : filteredTasks.length === 0 ? (
        <div className="p-4">
          <EmptyState
            icon={<Kanban className="h-7 w-7" />}
            title={`${repo} 暂无匹配的开放 Issue 或 PR`}
            description={hasActiveFilter ? '当前筛选没有匹配结果，清除后可查看全部任务。' : '同步 GitHub 后，开放的任务会出现在这里。'}
            action={
              <Button
                variant="outline"
                size="sm"
                disabled={!hasActiveFilter && (readonly || !onSyncNow)}
                onClick={hasActiveFilter ? resetFilters : onSyncNow}
              >
                {hasActiveFilter ? '清除筛选' : '立即同步'}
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
