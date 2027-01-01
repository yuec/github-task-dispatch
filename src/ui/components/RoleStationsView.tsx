import * as React from 'react';
import {
  AlertTriangle,
  Clock,
  ExternalLink,
  Inbox,
  Kanban,
} from 'lucide-react';
import type {
  AgentActiveTask,
  AgentPendingTask,
  AgentRoleState,
  EphemeralSpecialistProjection,
  HostRuntimeItem,
  IdentityMismatchEntry,
  RoleKind,
  SubscriptionConfig,
  TaskItem,
  TaskPipelineProgress,
} from '@/types';
import {
  buildTaskGithubUrl,
  filterMismatchesForTask,
  listRepoIdentityMismatches,
  resolveRoleBotAvatar,
  resolveTaskTerritoryStatus,
  resolveUnmatchedOpenTasks,
} from '@/lib/status';
import { cn, formatElapsedDuration, formatTimeAgo } from '@/lib/utils';
import { RoleAvatar } from '@/components/RoleAvatar';
import { RoleWorkstationSvg } from '@/components/RoleWorkstationSvg';
import { TeamOffice, queueLabel, type OfficeActions } from '@/components/TeamOffice';
import { PriorityBarsIcon, TaskRow } from '@/components/TaskRow';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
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
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { hasActiveLease } from '../../shared/agent-state-leases.mjs';

export interface RoleStationsViewProps {
  officeActions?: OfficeActions;
  blockedTasks?: TaskItem[];
  onResetFilters?: () => void;
  repo: string;
  tasks: TaskItem[];
  subscriptions: SubscriptionConfig[];
  identityMismatches?: Record<string, IdentityMismatchEntry>;
  agentStates: AgentRoleState[];
  /** Sanitized ephemeral specialist projection; in-flight guests join TeamOffice as a regular desk. */
  ephemeralSpecialists?: EphemeralSpecialistProjection[];
  channelAccountAvatars?: Record<string, string>;
  hostRuntimes?: HostRuntimeItem[];
  readonly?: boolean;
  hasActiveFilter?: boolean;
  matchesFilter?: (candidate: {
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
  }) => boolean;
  taskSheetOpen?: boolean;
  onInspectTask: (task: TaskItem) => void;
  onOpenTaskByNumber?: (repo: string, number: number) => void;
  onOpenExternalUrl?: (url: string) => Promise<boolean> | void;
  onOpenMessages?: () => void;
  onOpenActivity?: () => void;
  onReleaseSlot?: (args: { repo?: string; number?: number; memberId?: string; slot?: string }) => void;
  onSyncNow?: () => void;
}

const STATUS_BADGE_MAP: Record<
  AgentRoleState['status'],
  { label: string; variant: 'info' | 'secondary' | 'warning' | 'outline' }
> = {
  busy: { label: '忙碌', variant: 'info' },
  stalled: { label: '停滞待确认', variant: 'warning' },
  idle: { label: '空闲', variant: 'secondary' },
  unbound: { label: '待绑定', variant: 'warning' },
  disabled: { label: '已停用', variant: 'outline' },
};

function resolvePipelineCharacterTarget(progress?: TaskPipelineProgress | null): {
  activeIdx: number;
  total: number;
  leftPercent: number;
} {
  const steps = Array.isArray(progress?.steps) ? progress.steps : [];
  const rawTotalSteps = Number(progress?.totalSteps);
  const total =
    steps.length > 0
      ? steps.length
      : Number.isFinite(rawTotalSteps) && rawTotalSteps > 0
        ? Math.floor(rawTotalSteps)
        : 0;

  if (total <= 0) {
    return { activeIdx: 0, total: 0, leftPercent: 0 };
  }

  let activeIdx = -1;
  if (steps.length > 0) {
    activeIdx = steps.findIndex((step) => step?.state === 'active');
    if (activeIdx < 0) {
      activeIdx = steps.findIndex((step) => step?.state === 'blocked');
    }
    if (activeIdx < 0) {
      for (let i = steps.length - 1; i >= 0; i--) {
        if (steps[i]?.state === 'done') {
          activeIdx = i;
          break;
        }
      }
    }
  }

  if (activeIdx < 0) {
    const rawStepIndex = Number(progress?.stepIndex);
    const safeStepIndex = Number.isFinite(rawStepIndex) ? rawStepIndex : 1;
    activeIdx = Math.max(0, Math.min(total - 1, (safeStepIndex || 1) - 1));
  }

  const rawPercent = ((activeIdx + 0.5) / total) * 100;
  const leftPercent = Number.isFinite(rawPercent) ? Number(rawPercent.toFixed(2)) : 0;

  return { activeIdx, total, leftPercent };
}

function PipelineProgressBar({
  role,
  busy = false,
  progress,
  acquiredAt = 0,
}: {
  role?: RoleKind;
  busy?: boolean;
  progress: TaskPipelineProgress;
  acquiredAt?: number;
}) {
  const elapsed = acquiredAt > 0 ? formatElapsedDuration(acquiredAt) : '';
  const steps = Array.isArray(progress?.steps) ? progress.steps : [];
  const stepIndex = Number.isFinite(Number(progress?.stepIndex)) ? Number(progress?.stepIndex) : 0;
  const totalSteps = Number.isFinite(Number(progress?.totalSteps)) ? Number(progress?.totalSteps) : 0;
  const stageLabel = progress?.stageLabel || '';
  const { activeIdx, total, leftPercent } = resolvePipelineCharacterTarget(progress);
  const characterLeft = `clamp(24px, ${leftPercent}%, calc(100% - 24px))`;

  return (
    <div className="mt-0">
      {role && (
        <div
          className="relative -mb-0.5 h-7 w-full overflow-hidden"
          data-pipeline-character-track="true"
          data-active-step-index={activeIdx}
          data-total-steps={total}
        >
          <div
            className="pointer-events-none absolute bottom-0 -translate-x-1/2 transition-[left] duration-500 ease-out motion-reduce:transition-none"
            style={{ left: characterLeft }}
            data-pipeline-character-pos={String(leftPercent)}
          >
            <RoleWorkstationSvg role={role} busy={busy} />
          </div>
        </div>
      )}
      <div
        className="flex items-center gap-1"
        aria-label={`流水线进度 ${stepIndex}/${totalSteps}`}
      >
        {steps.map((step) => (
          <Tooltip key={step.key}>
            <TooltipTrigger asChild>
              <span
                tabIndex={0}
                aria-label={step.label}
                className={cn(
                  'relative h-1.5 flex-1 overflow-hidden rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  step.state === 'done'
                    ? 'bg-emerald-500'
                    : step.state === 'active'
                      ? 'bg-primary'
                      : step.state === 'blocked'
                        ? 'bg-destructive'
                        : 'bg-muted-foreground/20'
                )}
              >
                {step.state === 'active' && (
                  <span className="gtd-pipe-shimmer pointer-events-none absolute inset-y-0 left-0 w-1/2 rounded-full bg-white/45" />
                )}
              </span>
            </TooltipTrigger>
            <TooltipContent>{step.label}</TooltipContent>
          </Tooltip>
        ))}
      </div>
      <div className="mt-0.5 flex min-w-0 items-center justify-between gap-2 text-[10px] leading-tight text-muted-foreground">
        <span className="min-w-0 truncate font-medium">
          {stepIndex}/{totalSteps} {stageLabel}
        </span>
        {elapsed && (
          <span className="inline-flex shrink-0 items-center gap-0.5 font-mono tabular-nums">
            <Clock className="h-2.5 w-2.5" />
            <span>已耗时 {elapsed}</span>
          </span>
        )}
      </div>
    </div>
  );
}

function resolveFallbackMemberId(agent: AgentRoleState, task?: AgentActiveTask): string {
  if (agent.routeMode === 'pool') return task?.memberId || '';
  if (agent.routeMode === 'ephemeral') return `ephemeral:${agent.subscriptionId}`;
  if (agent.routeMode === 'per-role') return agent.subscriptionId;
  return '';
}

function ActiveWorkstationCard({
  repo,
  role,
  memberId,
  activeTask,
  owner,
  matchedTask,
  busy,
  stalled = false,
  onInspect,
  onOpenExternalUrl,
  onOpenActivity,
  onReleaseSlot,
}: {
  repo: string;
  role: AgentRoleState['role'];
  memberId?: string;
  activeTask: AgentActiveTask;
  owner?: string;
  matchedTask?: TaskItem | null;
  busy: boolean;
  stalled?: boolean;
  onInspect?: () => void;
  onOpenExternalUrl?: (url: string) => Promise<boolean> | void;
  onOpenActivity?: () => void;
  onReleaseSlot?: (args: { repo?: string; number?: number; memberId?: string; slot?: string }) => void;
}) {
  const isLeaseTask = activeTask.source === 'github_lease';
  const isCardStalled = !isLeaseTask && Boolean(stalled || activeTask.isStalled);
  const stalledNoticeText = isCardStalled
    ? `持有租约但会话已停滞${
        activeTask.lastActiveAt && activeTask.lastActiveAt > 0
          ? ` | 最后活跃 ${formatTimeAgo(activeTask.lastActiveAt)}`
          : ' | 请核查或释放占用'
      }`
    : '';
  const resolvedUrl = buildTaskGithubUrl(
    repo,
    activeTask.number,
    activeTask.kind,
    activeTask.htmlUrl || matchedTask?.html_url || ''
  );

  return (
    <div className="min-w-0 transition-colors">
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            onClick={onInspect}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-sm text-left hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {owner && (
              <span className="max-w-[28%] truncate text-[11px] font-semibold text-foreground">{owner}</span>
            )}
            <span className="inline-flex shrink-0 items-center rounded bg-muted/80 px-1.5 py-0 font-mono text-[10px] font-medium leading-4 text-foreground/85 tabular-nums">
              #{activeTask.number}
            </span>
            <span className="min-w-0 flex-1 truncate text-[12px] font-medium leading-4 text-foreground">
              {activeTask.title}
            </span>
          </button>
          <div className="flex shrink-0 items-center gap-1">
            {activeTask.priority && <PriorityBarsIcon priority={activeTask.priority} />}
            {onOpenExternalUrl && resolvedUrl && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="shrink-0 text-muted-foreground hover:text-foreground"
                    aria-label={`在 GitHub 打开 #${activeTask.number}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      void onOpenExternalUrl(resolvedUrl);
                    }}
                  >
                    <ExternalLink className="h-3 w-3" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>在 GitHub 打开</TooltipContent>
              </Tooltip>
            )}
          </div>
        </div>
        <PipelineProgressBar
          role={role}
          busy={busy && !isCardStalled}
          progress={activeTask.progress}
          acquiredAt={activeTask.acquiredAt}
        />
        {isCardStalled && (
          <div
            className="mt-1 flex min-w-0 items-center justify-between gap-1.5 rounded border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-[10px] leading-tight text-amber-800 dark:text-amber-200"
            data-stalled-notice="true"
          >
            <div className="flex min-w-0 flex-1 items-center gap-1">
              <AlertTriangle className="h-3 w-3 shrink-0 text-amber-600 dark:text-amber-400" />
              <Tooltip>
                <TooltipTrigger asChild>
                  <span
                    tabIndex={0}
                    aria-label={stalledNoticeText}
                    className="min-w-0 truncate focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {stalledNoticeText}
                  </span>
                </TooltipTrigger>
                <TooltipContent>{stalledNoticeText}</TooltipContent>
              </Tooltip>
            </div>
            {onReleaseSlot ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="h-5 shrink-0 border-amber-500/40 bg-background/80 px-1.5 text-[10px] text-amber-800 hover:bg-amber-500/15 dark:text-amber-200"
                onClick={(e) => {
                  e.stopPropagation();
                  onReleaseSlot({
                    repo,
                    number: activeTask.number,
                    memberId: activeTask.memberId || memberId,
                    slot: activeTask.slot,
                  });
                }}
              >
                释放占用
              </Button>
            ) : onOpenActivity ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="h-5 shrink-0 border-amber-500/40 bg-background/80 px-1.5 text-[10px] text-amber-800 hover:bg-amber-500/15 dark:text-amber-200"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenActivity();
                }}
              >
                去处理
              </Button>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}

export function RoleStationsView({
  officeActions,
  blockedTasks = [],
  onResetFilters,
  repo,
  tasks,
  subscriptions,
  identityMismatches = {},
  agentStates,
  ephemeralSpecialists,
  channelAccountAvatars = {},
  hostRuntimes = [],
  readonly = false,
  hasActiveFilter = false,
  matchesFilter,
  taskSheetOpen = false,
  onInspectTask,
  onOpenTaskByNumber,
  onOpenExternalUrl,
  onOpenMessages,
  onOpenActivity,
  onReleaseSlot,
  onSyncNow,
}: RoleStationsViewProps) {
  const [drawerTarget, setDrawerTarget] = React.useState<{ subscriptionId: string } | null>(null);
  const showOffice = !hasActiveFilter && agentStates.length > 0;
  const blocked = React.useMemo(() => new Set(blockedTasks.map((t) => t.number)), [blockedTasks]);
  const showResults = Boolean(hasActiveFilter);
  const prevRepoRef = React.useRef(repo);

  React.useEffect(() => {
    if (prevRepoRef.current !== repo) {
      prevRepoRef.current = repo;
      setDrawerTarget(null);
    }
  }, [repo]);

  const taskByNumber = React.useMemo(
    () => new Map(tasks.map((t) => [Number(t.number), t])),
    [tasks]
  );
  const guestTaskTitles = React.useMemo(
    () => Object.fromEntries(tasks.map((t) => [Number(t.number), t.title])) as Record<number, string>,
    [tasks]
  );
  const subById = React.useMemo(
    () => new Map(subscriptions.map((s) => [s.id, s])),
    [subscriptions]
  );
  const repoMismatchList = React.useMemo(
    () => listRepoIdentityMismatches(identityMismatches),
    [identityMismatches]
  );

  const inspectByNumber = React.useCallback(
    (num: number) => {
      const matched = taskByNumber.get(Number(num));
      if (matched) {
        onInspectTask(matched);
        return;
      }
      if (onOpenTaskByNumber) {
        onOpenTaskByNumber(repo, Number(num));
      }
    },
    [taskByNumber, onInspectTask, onOpenTaskByNumber, repo]
  );

  const filterTaskCandidate = React.useCallback(
    (t: AgentActiveTask | AgentPendingTask) => {
      if (!matchesFilter) return true;
      const matched = taskByNumber.get(Number(t.number));
      const hasTaskLeases = hasActiveLease(matched?.active_leases);
      return matchesFilter({
        number: Number(t.number),
        kind: t.kind,
        title: t.title,
        stage: matched?.stage ?? t.stage,
        priority: matched?.priority ?? t.priority,
        labels: matched?.labels,
        assignees: matched?.assignees ?? t.assignees,
        hasHumanOverride: matched?.has_human_override,
        isBlocked: t.progress?.isBlocked,
        hasLeases: hasTaskLeases,
      });
    },
    [matchesFilter, taskByNumber]
  );

  const unmatchedOpenTasks = React.useMemo(() => {
    const rawUnmatched = resolveUnmatchedOpenTasks(tasks, agentStates);
    if (!matchesFilter) return rawUnmatched;
    return rawUnmatched.filter((t) =>
      matchesFilter({
        number: t.number,
        kind: t.kind,
        title: t.title,
        stage: t.stage,
        priority: t.priority,
        labels: t.labels,
        assignees: t.assignees,
        hasHumanOverride: t.has_human_override,
        hasLeases: hasActiveLease(t.active_leases),
        isBlocked:
          t.stage === 'stage:blocked' ||
          t.stage === 'stage:human-gate' ||
          t.has_human_override ||
          t.labels.includes('stage:blocked') ||
          t.labels.includes('叫停'),
      })
    );
  }, [tasks, agentStates, matchesFilter]);

  const totalFilteredCount = React.useMemo(() => {
    let count = unmatchedOpenTasks.length;
    for (const agent of agentStates) {
      const rawActive =
        agent.activeTasks.length > 0
          ? agent.activeTasks
          : agent.memberStates.flatMap((m) => m.activeTasks || []);
      count += rawActive.filter(filterTaskCandidate).length;
      count += agent.pendingTasks.filter(filterTaskCandidate).length;
    }
    return count;
  }, [agentStates, unmatchedOpenTasks, filterTaskCandidate]);

  const drawerData = React.useMemo(() => {
    if (!drawerTarget) return null;
    const agent = agentStates.find((a) => a.subscriptionId === drawerTarget.subscriptionId);
    if (!agent) return null;
    const visiblePending = agent.pendingTasks.filter(filterTaskCandidate);
    const hasControlInbox = agent.role === 'control' && agent.pendingInboxCount > 0 && !hasActiveFilter;
    const canOpen = visiblePending.length > 0 || hasControlInbox;
    return {
      agent,
      sub: subById.get(agent.subscriptionId),
      visiblePending,
      hasControlInbox,
      canOpen,
    };
  }, [drawerTarget, agentStates, filterTaskCandidate, subById, hasActiveFilter]);

  React.useEffect(() => {
    if (drawerTarget && (!drawerData || !drawerData.canOpen)) {
      setDrawerTarget(null);
    }
  }, [drawerTarget, drawerData]);

  if (
    (agentStates.length === 0 && unmatchedOpenTasks.length === 0) ||
    (hasActiveFilter && totalFilteredCount === 0)
  ) {
    return (
      <div className="p-4">
        <EmptyState
          icon={<Kanban className="h-7 w-7" />}
          title={`${repo} 暂无匹配的开放 Issue 或 PR`}
          description={hasActiveFilter ? '当前筛选没有匹配结果，清除后可查看全部任务。' : '同步 GitHub 后，开放的任务会出现在这里。'}
          action={
            <Button
              variant="outline"
              size="sm"
              disabled={!(hasActiveFilter && onResetFilters) && (readonly || !onSyncNow)}
              onClick={hasActiveFilter && onResetFilters ? onResetFilters : onSyncNow}
            >
              {hasActiveFilter && onResetFilters ? '清除筛选' : '立即同步'}
            </Button>
          }
        />
      </div>
    );
  }

  const preparedAgents = agentStates.map((agent) => {
    const rawActive =
      agent.activeTasks.length > 0
        ? agent.activeTasks
        : agent.memberStates.flatMap((m) => m.activeTasks || []);
    const visibleActive = rawActive.filter(filterTaskCandidate);
    const visiblePending = agent.pendingTasks.filter(filterTaskCandidate);
    return {
      agent,
      visibleActive,
      visiblePending,
    };
  });

  const queues = preparedAgents.filter((item) => item.visiblePending.length > 0);
  const running = preparedAgents.filter((item) => item.visibleActive.length > 0);

  const renderPending = (pt: AgentPendingTask) => {
    const matched = taskByNumber.get(Number(pt.number));
    const itemAssignees = matched?.assignees ?? pt.assignees ?? [];
    const territory = resolveTaskTerritoryStatus(matched || { assignees: itemAssignees }, subscriptions);
    return (
      <TaskRow
        key={`${pt.kind}:${repo}#${pt.number}`}
        repo={repo}
        number={pt.number}
        kind={pt.kind}
        title={pt.title}
        stage={matched?.stage ?? pt.stage}
        priority={matched?.priority ?? pt.priority}
        htmlUrl={pt.htmlUrl || matched?.html_url || ''}
        updatedAtMs={matched?.updated_at_ms ?? pt.updatedAtMs}
        hasHumanOverride={matched?.has_human_override}
        activeLeases={matched?.active_leases}
        isBestOf2={matched?.is_best_of_2}
        hasWinner={matched?.has_winner}
        queuedBusy={pt.queuedBusy}
        dependencyState={pt.dependencyState ?? matched?.dependencyState}
        blockedByOpen={pt.blockedByOpen ?? matched?.blockedByOpen}
        assignees={itemAssignees}
        territoryMatched={territory.matched}
        territoryUnits={territory.matchedUnits}
        identityMismatches={filterMismatchesForTask(repoMismatchList, pt.number)}
        onInspect={() => inspectByNumber(pt.number)}
        onOpenExternalUrl={onOpenExternalUrl}
      />
    );
  };

  return (
    <div className="flex min-w-0 flex-col gap-2 p-2.5">
      {repoMismatchList.length > 0 && (
        <Alert variant="destructive" className="items-center justify-between gap-2 py-2">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <AlertDescription className="min-w-0 truncate font-medium">
              身份回读串号告警 ({repoMismatchList.length}): #{repoMismatchList[0].number} 预期 @
              {repoMismatchList[0].expectedLogin} | 实际 @{repoMismatchList[0].actualLogin}
            </AlertDescription>
          </div>
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="shrink-0"
            onClick={() => inspectByNumber(repoMismatchList[0].number)}
          >
            查看 #{repoMismatchList[0].number}
          </Button>
        </Alert>
      )}
      {showOffice && (
        <TeamOffice
          {...officeActions}
          readonly={Boolean(readonly || officeActions?.readonly)}
          blocked={blocked}
          agents={agentStates}
          subscriptions={subById}
          ephemeralSpecialists={ephemeralSpecialists}
          guestTaskTitles={guestTaskTitles}
          channelAccountAvatars={channelAccountAvatars}
          hostRuntimes={hostRuntimes}
          onInspect={inspectByNumber}
          onQueue={(subscriptionId) => setDrawerTarget({ subscriptionId })}
          onActivity={onOpenActivity}
        />
      )}
      {showResults && running.length > 0 && (
        <section className="min-w-0">
          <h3 className="px-1 py-1.5 text-[12px] font-semibold">正在执行</h3>
          <ItemGroup className="min-w-0">
            {running.map(({ agent, visibleActive }) =>
              visibleActive.map((task) => (
                <div
                  className="min-w-0 px-2.5 py-2"
                  key={JSON.stringify([agent.subscriptionId, task.number, task.memberId, task.slot])}
                >
                  <ActiveWorkstationCard
                    repo={repo}
                    role={agent.role}
                    busy={agent.enabled && (agent.status === 'busy' || task.source === 'github_lease')}
                    stalled={
                      task.source !== 'github_lease' &&
                      Boolean(task.isStalled || (agent.enabled && agent.status === 'stalled'))
                    }
                    memberId={resolveFallbackMemberId(agent, task)}
                    owner={
                      agent.memberStates.find((member) => member.memberId === task.memberId)?.unit ||
                      task.unit ||
                      agent.name ||
                      agent.unit
                    }
                    activeTask={task}
                    matchedTask={taskByNumber.get(task.number)}
                    onInspect={() => inspectByNumber(task.number)}
                    onOpenExternalUrl={onOpenExternalUrl}
                    onOpenActivity={onOpenActivity}
                    onReleaseSlot={onReleaseSlot}
                  />
                </div>
              ))
            )}
          </ItemGroup>
        </section>
      )}
      {showResults && queues.length > 0 && (
        <section className="min-w-0">
          <h3 className="px-1 py-1.5 text-[12px] font-semibold">匹配的待办</h3>
          <ItemGroup>
            {queues.map((item) => (
              <div key={item.agent.subscriptionId}>
                <div className="bg-muted/40 px-2.5 py-1.5 text-[11px] font-medium text-muted-foreground">
                  {item.agent.name || item.agent.unit}
                </div>
                {item.visiblePending.map(renderPending)}
              </div>
            ))}
          </ItemGroup>
        </section>
      )}
      {(showResults || agentStates.length === 0) && unmatchedOpenTasks.length > 0 && (
        <Card className="min-w-0 overflow-hidden shadow-none">
          <div className="flex items-center justify-between gap-2 border-b border-border/50 bg-muted/20 px-3 py-2">
            <span className="min-w-0 truncate text-[12px] font-semibold text-foreground">
              其他 / 未匹配角色
            </span>
            <span className="shrink-0 tabular-nums text-[11px] text-muted-foreground">
              {unmatchedOpenTasks.length}
            </span>
          </div>
          <div className="divide-y divide-border/50">
            {unmatchedOpenTasks.map((t) => {
              const territory = resolveTaskTerritoryStatus(t, subscriptions);
              return (
                <TaskRow
                  key={`unmatched:${t.repo}#${t.number}`}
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
                  compact
                  onInspect={() => onInspectTask(t)}
                  onOpenExternalUrl={onOpenExternalUrl}
                />
              );
            })}
          </div>
        </Card>
      )}

      <Sheet
        open={Boolean(drawerData?.canOpen) && !taskSheetOpen}
        onOpenChange={(open) => {
          if (!open) setDrawerTarget(null);
        }}
      >
        <SheetContent>
          {drawerData && (
            <>
              <SheetHeader>
                <div className="flex min-w-0 items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <RoleAvatar
                      role={drawerData.agent.role}
                      size="sm"
                      imageUrl={resolveRoleBotAvatar(drawerData.sub, channelAccountAvatars)}
                      status={
                        drawerData.agent.enabled && drawerData.agent.status === 'unbound'
                          ? 'needs_bind'
                          : 'none'
                      }
                      label={drawerData.agent.name || drawerData.agent.unit}
                    />
                    <SheetTitle className="truncate">
                      {drawerData.agent.name || drawerData.agent.unit}
                    </SheetTitle>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {drawerData.visiblePending.length > 0 ? (
                      <span className="tabular-nums text-[11px] text-muted-foreground">
                        {queueLabel(drawerData.visiblePending, blocked)}
                      </span>
                    ) : drawerData.hasControlInbox ? (
                      <span className="tabular-nums text-[11px] text-amber-700 dark:text-amber-300">
                        {drawerData.agent.pendingInboxCount} 消息
                      </span>
                    ) : (
                      <span className="tabular-nums text-[11px] text-muted-foreground">
                        0 待办
                      </span>
                    )}
                    <Badge
                      variant={
                        (
                          STATUS_BADGE_MAP[
                            drawerData.agent.enabled ? drawerData.agent.status : 'disabled'
                          ] || STATUS_BADGE_MAP.idle
                        ).variant
                      }
                    >
                      {
                        (
                          STATUS_BADGE_MAP[
                            drawerData.agent.enabled ? drawerData.agent.status : 'disabled'
                          ] || STATUS_BADGE_MAP.idle
                        ).label
                      }
                    </Badge>
                  </div>
                </div>
                <SheetDescription className="truncate">
                  {drawerData.visiblePending.length > 0
                    ? `${repo} | 待处理任务列表${drawerData.hasControlInbox ? ` | ${drawerData.agent.pendingInboxCount} 条渠道消息待处理` : ''}`
                    : drawerData.hasControlInbox
                      ? `${repo} | 待处理渠道消息`
                      : `${repo} | 待处理任务列表`}
                </SheetDescription>
              </SheetHeader>

              <SheetBody className="space-y-2.5">
                {drawerData.hasControlInbox && (
                  <Alert variant="warning" className="items-center justify-between gap-2 py-2">
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      <Inbox className="h-3.5 w-3.5 shrink-0" />
                      <AlertDescription className="min-w-0 truncate font-medium">
                        {drawerData.agent.pendingInboxCount} 条渠道消息待处理
                      </AlertDescription>
                    </div>
                    {(onOpenMessages || onOpenActivity) && (
                      <div className="flex shrink-0 items-center gap-1">
                        {onOpenMessages && (
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            onClick={() => {
                              setDrawerTarget(null);
                              onOpenMessages();
                            }}
                          >
                            前往消息
                          </Button>
                        )}
                        {onOpenActivity && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            onClick={() => {
                              setDrawerTarget(null);
                              onOpenActivity();
                            }}
                          >
                            查看活动
                          </Button>
                        )}
                      </div>
                    )}
                  </Alert>
                )}

                {drawerData.visiblePending.length > 0 && (
                  <div className="divide-y divide-border/50 overflow-hidden rounded-md border border-border/60 bg-background">
                    {drawerData.visiblePending.map(renderPending)}
                  </div>
                )}
              </SheetBody>
            </>
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}
