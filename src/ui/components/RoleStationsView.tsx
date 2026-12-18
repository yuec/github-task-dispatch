import * as React from 'react';
import {
  ChevronRight,
  CircleDot,
  Clock,
  ExternalLink,
  GitPullRequest,
  Inbox,
  Kanban,
} from 'lucide-react';
import type {
  AgentActiveTask,
  AgentPendingTask,
  AgentRoleState,
  PoolMemberRuntimeState,
  SubscriptionConfig,
  TaskItem,
  TaskPipelineProgress,
} from '@/types';
import {
  buildTaskGithubUrl,
  resolveRoleBotAvatar,
  resolveUnmatchedOpenTasks,
} from '@/lib/status';
import { cn, formatElapsedDuration } from '@/lib/utils';
import { RoleAvatar } from '@/components/RoleAvatar';
import { RoleWorkstationSvg } from '@/components/RoleWorkstationSvg';
import { PriorityBarsIcon, StageStatusIcon, TaskRow } from '@/components/TaskRow';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

export interface RoleStationsViewProps {
  repo: string;
  tasks: TaskItem[];
  subscriptions: SubscriptionConfig[];
  agentStates: AgentRoleState[];
  hasActiveFilter?: boolean;
  matchesFilter?: (candidate: {
    number: number;
    kind: 'issue' | 'pr';
    title: string;
    stage: string;
    priority: string;
    labels?: string[];
    hasHumanOverride?: boolean;
    isBlocked?: boolean;
  }) => boolean;
  taskSheetOpen?: boolean;
  onInspectTask: (task: TaskItem) => void;
  onOpenTaskByNumber?: (repo: string, number: number) => void;
  onOpenExternalUrl?: (url: string) => Promise<boolean> | void;
  onSyncNow: () => void;
}

const STATUS_BADGE_MAP: Record<
  AgentRoleState['status'],
  { label: string; variant: 'info' | 'secondary' | 'warning' | 'outline' }
> = {
  busy: { label: '忙碌', variant: 'info' },
  idle: { label: '空闲', variant: 'secondary' },
  unbound: { label: '待绑定', variant: 'warning' },
  disabled: { label: '已停用', variant: 'outline' },
};

function PipelineProgressBar({
  progress,
  acquiredAt = 0,
}: {
  progress: TaskPipelineProgress;
  acquiredAt?: number;
}) {
  const elapsed = acquiredAt > 0 ? formatElapsedDuration(acquiredAt) : '';
  const steps = Array.isArray(progress?.steps) ? progress.steps : [];

  return (
    <div className="mt-1.5 space-y-1">
      <div className="flex items-center gap-1" aria-label={`流水线进度 ${progress.stepIndex}/${progress.totalSteps}`}>
        {steps.map((step) => (
          <Tooltip key={step.key}>
            <TooltipTrigger asChild>
              <span
                className={cn(
                  'h-1.5 flex-1 rounded-full transition-colors',
                  step.state === 'done'
                    ? 'bg-emerald-500'
                    : step.state === 'active'
                      ? 'bg-primary'
                      : step.state === 'blocked'
                        ? 'bg-destructive'
                        : 'bg-muted-foreground/20'
                )}
              />
            </TooltipTrigger>
            <TooltipContent>{step.label}</TooltipContent>
          </Tooltip>
        ))}
      </div>
      <div className="flex min-w-0 items-center justify-between gap-2 text-[10px] text-muted-foreground">
        <span className="min-w-0 truncate font-medium">
          {progress.stepIndex}/{progress.totalSteps} {progress.stageLabel}
        </span>
        {elapsed && (
          <span className="inline-flex shrink-0 items-center gap-0.5 tabular-nums">
            <Clock className="h-2.5 w-2.5" />
            <span>已耗时 {elapsed}</span>
          </span>
        )}
      </div>
    </div>
  );
}

function ActiveWorkstationCard({
  repo,
  role,
  unitLabel,
  model,
  activeTask,
  matchedTask,
  busy,
  onInspect,
  onOpenExternalUrl,
}: {
  repo: string;
  role: AgentRoleState['role'];
  unitLabel?: string;
  model?: string;
  activeTask?: AgentActiveTask | null;
  matchedTask?: TaskItem | null;
  busy: boolean;
  onInspect?: () => void;
  onOpenExternalUrl?: (url: string) => Promise<boolean> | void;
}) {
  const resolvedUrl = activeTask
    ? buildTaskGithubUrl(
        repo,
        activeTask.number,
        activeTask.kind,
        activeTask.htmlUrl || matchedTask?.html_url || ''
      )
    : '';

  return (
    <div
      className={cn(
        'flex min-w-0 items-center gap-2 rounded-md border px-2 py-1.5 transition-colors',
        busy
          ? 'border-primary/30 bg-primary/5'
          : 'border-border/60 bg-muted/25'
      )}
    >
      <RoleWorkstationSvg role={role} busy={busy} />
      <div className="min-w-0 flex-1">
        {unitLabel && (
          <div className="mb-0.5 flex min-w-0 items-center justify-between gap-1.5">
            <span className="truncate text-[11px] font-medium text-foreground">
              {unitLabel}
            </span>
            {model && (
              <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                {model}
              </span>
            )}
          </div>
        )}
        {activeTask ? (
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-1">
              <button
                type="button"
                onClick={onInspect}
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-sm text-left hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <StageStatusIcon stage={activeTask.stage} className="h-3 w-3" />
                {activeTask.priority && <PriorityBarsIcon priority={activeTask.priority} />}
                <span className="inline-flex shrink-0 items-center gap-0.5 font-mono text-[11px] text-muted-foreground">
                  {activeTask.kind === 'pr' ? (
                    <GitPullRequest className="h-3 w-3 text-purple-600 dark:text-purple-400" />
                  ) : (
                    <CircleDot className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                  )}
                  <span>#{activeTask.number}</span>
                </span>
                <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-foreground">
                  {activeTask.title}
                </span>
              </button>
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
            <PipelineProgressBar
              progress={activeTask.progress}
              acquiredAt={activeTask.acquiredAt}
            />
          </div>
        ) : (
          <div className="truncate text-[11px] font-medium text-foreground">
            运行中
          </div>
        )}
      </div>
    </div>
  );
}

export function RoleStationsView({
  repo,
  tasks,
  subscriptions,
  agentStates,
  hasActiveFilter = false,
  matchesFilter,
  taskSheetOpen = false,
  onInspectTask,
  onOpenTaskByNumber,
  onOpenExternalUrl,
  onSyncNow,
}: RoleStationsViewProps) {
  const [drawerTarget, setDrawerTarget] = React.useState<{ subscriptionId: string } | null>(null);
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
  const subById = React.useMemo(
    () => new Map(subscriptions.map((s) => [s.id, s])),
    [subscriptions]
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
      return matchesFilter({
        number: Number(t.number),
        kind: t.kind,
        title: t.title,
        stage: matched?.stage ?? t.stage,
        priority: matched?.priority ?? t.priority,
        labels: matched?.labels,
        hasHumanOverride: matched?.has_human_override,
        isBlocked: t.progress?.isBlocked,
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
        hasHumanOverride: t.has_human_override,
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
      count += agent.activeTasks.filter(filterTaskCandidate).length;
      count += agent.pendingTasks.filter(filterTaskCandidate).length;
    }
    return count;
  }, [agentStates, unmatchedOpenTasks, filterTaskCandidate]);

  const drawerData = React.useMemo(() => {
    if (!drawerTarget) return null;
    const agent = agentStates.find((a) => a.subscriptionId === drawerTarget.subscriptionId);
    if (!agent) return null;
    const visiblePending = agent.pendingTasks.filter(filterTaskCandidate);
    const hasControlInbox = agent.role === 'control' && agent.pendingInboxCount > 0;
    const canOpen = visiblePending.length > 0 || hasControlInbox;
    return {
      agent,
      sub: subById.get(agent.subscriptionId),
      visiblePending,
      hasControlInbox,
      canOpen,
    };
  }, [drawerTarget, agentStates, filterTaskCandidate, subById]);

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
          description="可点击同步最新状态，或切换筛选项。"
          action={
            <Button variant="outline" size="sm" onClick={onSyncNow}>
              立即同步
            </Button>
          }
        />
      </div>
    );
  }

  const renderPoolMember = (agent: AgentRoleState, member: PoolMemberRuntimeState) => {
    const memberKey = `${agent.subscriptionId}:member:${member.memberId}`;
    const visibleActive = member.activeTasks.filter(filterTaskCandidate);
    const isMemberBusy = member.enabled && agent.enabled && (member.status === 'busy' || visibleActive.length > 0);
    const showMemberActiveStrip = visibleActive.length > 0 || (isMemberBusy && !hasActiveFilter);
    const statusInfo = STATUS_BADGE_MAP[member.status] || STATUS_BADGE_MAP.idle;

    return (
      <div
        key={memberKey}
        className={cn(
          'min-w-0 overflow-hidden rounded-md border transition-colors',
          isMemberBusy
            ? 'border-primary/35 bg-primary/5'
            : 'border-border/60 bg-muted/20'
        )}
      >
        <button
          type="button"
          disabled
          className="flex min-h-[38px] w-full min-w-0 cursor-default items-center justify-between gap-2 px-2.5 py-1.5 text-left"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <RoleAvatar
              role={agent.role}
              size="sm"
              status={
                !member.enabled
                  ? 'none'
                  : member.status === 'unbound'
                    ? 'needs_bind'
                    : 'ready'
              }
              label={member.unit}
            />
            <span className="min-w-0 truncate text-[12px] font-medium text-foreground">
              {member.unit}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Badge variant={statusInfo.variant}>{statusInfo.label}</Badge>
          </div>
        </button>

        {showMemberActiveStrip && (
          <div className="min-w-0 space-y-1.5 px-2 pb-2 pt-0.5">
            {visibleActive.length > 0 ? (
              visibleActive.map((at) => (
                <ActiveWorkstationCard
                  key={`${memberKey}:active:${at.number}`}
                  repo={repo}
                  role={agent.role}
                  model={member.model}
                  activeTask={at}
                  matchedTask={taskByNumber.get(Number(at.number))}
                  busy={isMemberBusy}
                  onInspect={() => inspectByNumber(at.number)}
                  onOpenExternalUrl={onOpenExternalUrl}
                />
              ))
            ) : (
              <ActiveWorkstationCard
                repo={repo}
                role={agent.role}
                model={member.model}
                busy={isMemberBusy}
              />
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="flex min-w-0 flex-col gap-2 p-2.5">
      {agentStates.map((agent) => {
        const sub = subById.get(agent.subscriptionId);
        const isPool = agent.routeMode === 'pool' && agent.memberStates.length > 0;
        const visibleActive = agent.activeTasks.filter(filterTaskCandidate);
        const visiblePending = agent.pendingTasks.filter(filterTaskCandidate);
        const isBusy = agent.enabled && agent.status === 'busy';
        const hasBlocked =
          visibleActive.some((t) => t.progress?.isBlocked) ||
          visiblePending.some((t) => t.progress?.isBlocked);
        const hasControlInbox = agent.role === 'control' && agent.pendingInboxCount > 0;
        const hasWork =
          isBusy ||
          hasBlocked ||
          visibleActive.length > 0 ||
          visiblePending.length > 0 ||
          agent.pendingInboxCount > 0;

        if (hasActiveFilter && !hasWork && !isPool) {
          return null;
        }

        const roleKey = agent.subscriptionId;
        const canOpenDrawer = visiblePending.length > 0 || hasControlInbox;
        const statusInfo =
          STATUS_BADGE_MAP[agent.enabled ? agent.status : 'disabled'] || STATUS_BADGE_MAP.idle;
        const botAvatar = resolveRoleBotAvatar(sub);
        const showControlBusyStrip =
          !isPool && agent.role === 'control' && isBusy && visibleActive.length === 0 && !hasActiveFilter;
        const showRoleActiveStrip =
          !isPool && (visibleActive.length > 0 || showControlBusyStrip || (isBusy && !hasActiveFilter));

        return (
          <Card key={roleKey} className="min-w-0 overflow-hidden shadow-none">
            <button
              type="button"
              disabled={!canOpenDrawer}
              aria-haspopup={canOpenDrawer ? 'dialog' : undefined}
              onClick={
                canOpenDrawer
                  ? () => setDrawerTarget({ subscriptionId: agent.subscriptionId })
                  : undefined
              }
              className={cn(
                'flex min-h-[40px] w-full min-w-0 items-center justify-between gap-2 px-3 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
                canOpenDrawer ? 'cursor-pointer hover:bg-muted/40' : 'cursor-default',
                isPool && 'border-b border-border/50 bg-muted/20'
              )}
            >
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <RoleAvatar
                  role={agent.role}
                  size="sm"
                  imageUrl={botAvatar}
                  status={
                    !agent.enabled
                      ? 'none'
                      : agent.status === 'unbound'
                        ? 'needs_bind'
                        : 'ready'
                  }
                  label={agent.name || agent.unit}
                />
                <span className="min-w-0 truncate text-[12px] font-semibold text-foreground">
                  {agent.name || agent.unit}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {visiblePending.length > 0 ? (
                  <span className="tabular-nums text-[11px] text-muted-foreground">
                    {visiblePending.length} 待办
                  </span>
                ) : hasControlInbox ? (
                  <span className="tabular-nums text-[11px] text-amber-700 dark:text-amber-300">
                    {agent.pendingInboxCount} 消息
                  </span>
                ) : null}
                <Badge variant={statusInfo.variant}>{statusInfo.label}</Badge>
                {canOpenDrawer && (
                  <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                )}
              </div>
            </button>

            {showRoleActiveStrip && (
              <div className="min-w-0 space-y-1.5 px-2.5 pb-2 pt-0.5">
                {showControlBusyStrip ? (
                  <div className="flex min-w-0 items-center gap-2 rounded-md border border-primary/30 bg-primary/5 px-2 py-1.5">
                    <RoleWorkstationSvg role={agent.role} busy={true} />
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="truncate text-[12px] font-medium text-foreground">
                        {(agent.claimedInboxCount || 0) > 0
                          ? '正在投递渠道消息'
                          : '窗口对话运行中'}
                      </div>
                      {agent.pendingInboxCount > 0 && (
                        <div className="inline-flex items-center gap-1 text-[11px] text-amber-700 dark:text-amber-300">
                          <Inbox className="h-3 w-3 shrink-0" />
                          <span>{agent.pendingInboxCount} 条渠道消息待处理</span>
                        </div>
                      )}
                    </div>
                  </div>
                ) : visibleActive.length > 0 ? (
                  visibleActive.map((at) => (
                    <ActiveWorkstationCard
                      key={`${roleKey}:active:${at.number}`}
                      repo={repo}
                      role={agent.role}
                      model={agent.model}
                      activeTask={at}
                      matchedTask={taskByNumber.get(Number(at.number))}
                      busy={isBusy}
                      onInspect={() => inspectByNumber(at.number)}
                      onOpenExternalUrl={onOpenExternalUrl}
                    />
                  ))
                ) : (
                  <ActiveWorkstationCard
                    repo={repo}
                    role={agent.role}
                    model={agent.model}
                    busy={isBusy}
                  />
                )}
              </div>
            )}

            {isPool && (
              <div className="min-w-0 space-y-1.5 p-2.5">
                {agent.memberStates.map((m) => renderPoolMember(agent, m))}
              </div>
            )}
          </Card>
        );
      })}

      {unmatchedOpenTasks.length > 0 && (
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
            {unmatchedOpenTasks.map((t) => (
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
                compact
                onInspect={() => onInspectTask(t)}
                onOpenExternalUrl={onOpenExternalUrl}
              />
            ))}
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
                      imageUrl={resolveRoleBotAvatar(drawerData.sub)}
                      status={
                        !drawerData.agent.enabled
                          ? 'none'
                          : drawerData.agent.status === 'unbound'
                            ? 'needs_bind'
                            : 'ready'
                      }
                      label={drawerData.agent.name || drawerData.agent.unit}
                    />
                    <SheetTitle className="truncate">
                      {drawerData.agent.name || drawerData.agent.unit}
                    </SheetTitle>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <span className="tabular-nums text-[11px] text-muted-foreground">
                      {drawerData.visiblePending.length} 待办
                    </span>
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
                  {repo} | 待处理任务列表
                  {drawerData.hasControlInbox
                    ? ` | ${drawerData.agent.pendingInboxCount} 条渠道消息待处理`
                    : ''}
                </SheetDescription>
              </SheetHeader>

              <SheetBody className="space-y-2.5">
                {drawerData.hasControlInbox && (
                  <div className="flex items-center gap-1.5 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-700 dark:text-amber-300">
                    <Inbox className="h-3.5 w-3.5 shrink-0" />
                    <span>{drawerData.agent.pendingInboxCount} 条渠道消息待处理</span>
                  </div>
                )}

                {drawerData.visiblePending.length > 0 && (
                  <div className="divide-y divide-border/50 overflow-hidden rounded-md border border-border/60 bg-background">
                    {drawerData.visiblePending.map((pt) => {
                      const matched = taskByNumber.get(Number(pt.number));
                      return (
                        <TaskRow
                          key={`${drawerData.agent.subscriptionId}:${repo}#${pt.number}`}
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
                          onInspect={() => inspectByNumber(pt.number)}
                          onOpenExternalUrl={onOpenExternalUrl}
                        />
                      );
                    })}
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
