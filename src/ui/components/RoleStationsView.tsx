import * as React from 'react';
import {
  AlertTriangle,
  CircleAlert,
  ChevronRight,
  Clock,
  ExternalLink,
  Inbox,
  Kanban,
} from 'lucide-react';
import type {
  AgentActiveTask,
  AgentPendingTask,
  AgentRoleState,
  GithubAccountAuthEntry,
  GithubAccountConfig,
  IdentityMismatchEntry,
  PoolMemberRuntimeState,
  RepoConfig,
  RoleKind,
  SubscriptionConfig,
  TaskItem,
  TaskPipelineProgress,
} from '@/types';
import {
  buildTaskGithubUrl,
  filterMismatchesForRole,
  filterMismatchesForTask,
  listRepoIdentityMismatches,
  resolveEffectiveGithubAccount,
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

export interface RoleStationsViewProps {
  officeActions?: OfficeActions;
  blockedTasks?: TaskItem[];
  onReviewBlocked?: () => void;
  onResetFilters?: () => void;
  repo: string;
  tasks: TaskItem[];
  subscriptions: SubscriptionConfig[];
  repoConfig?: RepoConfig | null;
  githubAccounts?: GithubAccountConfig[];
  githubAccountsAuth?: Record<string, GithubAccountAuthEntry>;
  defaultAuth?: { ok: boolean; login: string; error: string };
  identityMismatches?: Record<string, IdentityMismatchEntry>;
  agentStates: AgentRoleState[];
  channelAccountAvatars?: Record<string, string>;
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
  onSyncNow: () => void;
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

const ROLE_STALLED_ACCENT_CLASS =
  'border-l-[3px] border-l-amber-500 bg-amber-500/[0.04] dark:bg-amber-500/[0.08]';

const ROLE_BUSY_ACCENT_CLASSES: Record<RoleKind, string> = {
  control:
    'border-l-[3px] border-l-indigo-500 bg-indigo-500/[0.04] dark:bg-indigo-500/[0.08]',
  planner:
    'border-l-[3px] border-l-sky-500 bg-sky-500/[0.04] dark:bg-sky-500/[0.08]',
  sensor:
    'border-l-[3px] border-l-amber-500 bg-amber-500/[0.04] dark:bg-amber-500/[0.08]',
  worker:
    'border-l-[3px] border-l-emerald-500 bg-emerald-500/[0.04] dark:bg-emerald-500/[0.08]',
  judge:
    'border-l-[3px] border-l-rose-500 bg-rose-500/[0.04] dark:bg-rose-500/[0.08]',
  custom:
    'border-l-[3px] border-l-cyan-500 bg-cyan-500/[0.04] dark:bg-cyan-500/[0.08]',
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
  const stepIndex = Number.isFinite(Number(progress?.stepIndex)) ? Number(progress.stepIndex) : 0;
  const totalSteps = Number.isFinite(Number(progress?.totalSteps)) ? Number(progress.totalSteps) : 0;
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
  unitLabel,
  model,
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
  unitLabel?: string;
  model?: string;
  memberId?: string;
  activeTask?: AgentActiveTask | null;
  owner?: string;
  matchedTask?: TaskItem | null;
  busy: boolean;
  stalled?: boolean;
  onInspect?: () => void;
  onOpenExternalUrl?: (url: string) => Promise<boolean> | void;
  onOpenActivity?: () => void;
  onReleaseSlot?: (args: { repo?: string; number?: number; memberId?: string; slot?: string }) => void;
}) {
  const isCardStalled = Boolean(stalled || activeTask?.isStalled);
  const stalledNoticeText = isCardStalled
    ? `持有租约但会话已停滞${
        activeTask?.lastActiveAt && activeTask.lastActiveAt > 0
          ? ` | 最后活跃 ${formatTimeAgo(activeTask.lastActiveAt)}`
          : ' | 请核查或释放占用'
      }`
    : '';
  const resolvedUrl = activeTask
    ? buildTaskGithubUrl(
        repo,
        activeTask.number,
        activeTask.kind,
        activeTask.htmlUrl || matchedTask?.html_url || ''
      )
    : '';

  const unitHeader = unitLabel ? (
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
  ) : null;

  if (!activeTask) {
    return (
      <div className="flex min-w-0 items-center gap-2 py-0.5 transition-colors">
        <RoleWorkstationSvg role={role} busy={busy && !isCardStalled} />
        <div className="min-w-0 flex-1">
          {unitHeader}
          <div className="truncate text-[11px] font-medium text-foreground">
            {isCardStalled ? '持有租约但会话已停滞' : '运行中'}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-w-0 transition-colors">
      {unitHeader}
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
          role={owner ? undefined : role}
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
  onReviewBlocked,
  onResetFilters,
  repo,
  tasks,
  subscriptions,
  repoConfig = null,
  githubAccounts = [],
  githubAccountsAuth = {},
  defaultAuth,
  identityMismatches = {},
  agentStates,
  channelAccountAvatars = {},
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
  const [officeExpanded, setOfficeExpanded] = React.useState(true);
  const showOffice = officeActions && !hasActiveFilter && agentStates.length > 0;
  const blocked = React.useMemo(() => new Set(blockedTasks.map(t => t.number)), [blockedTasks]);
  const showResults = Boolean(officeActions && hasActiveFilter);
  const showList = !officeActions || (!hasActiveFilter && !officeExpanded);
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
      const hasTaskLeases =
        Boolean((t as AgentActiveTask).slot) ||
        Object.keys(matched?.active_leases || {}).length > 0;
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
        hasLeases: Object.keys(t.active_leases || {}).length > 0,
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
            <Button variant="outline" size="sm" onClick={hasActiveFilter && onResetFilters ? onResetFilters : onSyncNow}>
              {hasActiveFilter && onResetFilters ? '清除筛选' : '立即同步'}
            </Button>
          }
        />
      </div>
    );
  }

  const isPoolMemberActive = (agent: AgentRoleState, member: PoolMemberRuntimeState) => {
    const visibleActive = member.activeTasks.filter(filterTaskCandidate);
    const isMemberStalled = member.enabled && agent.enabled && member.status === 'stalled';
    const isMemberBusy =
      member.enabled &&
      agent.enabled &&
      (member.status === 'busy' || (!isMemberStalled && visibleActive.length > 0));
    const showMemberActiveStrip =
      visibleActive.length > 0 || ((isMemberBusy || isMemberStalled) && !hasActiveFilter);
    return { visibleActive, isMemberBusy, isMemberStalled, showMemberActiveStrip };
  };

  const renderBusyPoolMember = (
    agent: AgentRoleState,
    member: PoolMemberRuntimeState,
    visibleActive: AgentActiveTask[],
    isMemberBusy: boolean,
    isMemberStalled: boolean
  ) => {
    const memberKey = `${agent.subscriptionId}:member:${member.memberId}`;
    const statusInfo = STATUS_BADGE_MAP[member.status] || STATUS_BADGE_MAP.idle;
    const sub = subById.get(agent.subscriptionId);
    const memberCfg = sub?.poolMembers?.find((m) => m.memberId === member.memberId) || null;
    const memberEff = resolveEffectiveGithubAccount({
      repoConfig,
      subscription: sub,
      member: memberCfg,
      githubAccounts,
      githubAccountsAuth,
      defaultAuth,
    });
    const memberMismatches = filterMismatchesForRole(repoMismatchList, sub, memberCfg);

    return (
      <div
        key={memberKey}
        className={cn(
          'min-w-0 transition-colors',
          isMemberStalled
            ? 'bg-amber-500/[0.05] dark:bg-amber-500/[0.08]'
            : isMemberBusy
              ? 'bg-emerald-500/[0.04] dark:bg-emerald-500/[0.07]'
              : ''
        )}
      >
        <div className="flex min-h-[32px] w-full min-w-0 items-center justify-between gap-2 px-2.5 py-1">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <RoleAvatar
              role={agent.role}
              size="sm"
              status={member.enabled && member.status === 'unbound' ? 'needs_bind' : 'none'}
              label={member.unit}
            />
            <span className="min-w-0 truncate text-[12px] font-medium text-foreground">
              {member.unit}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {memberEff.authFailed ? (
              <Badge variant="destructive" className="px-1.5 py-0 text-[10px]">
                鉴权失效
              </Badge>
            ) : memberMismatches.length > 0 ? (
              <Badge variant="destructive" className="px-1.5 py-0 text-[10px]">
                串号告警
              </Badge>
            ) : memberEff.login && (githubAccounts.length > 0 || memberEff.scope !== 'default') ? (
              <Badge variant="outline" className="px-1.5 py-0 font-mono text-[10px]">
                @{memberEff.login}
              </Badge>
            ) : null}
            <Badge variant={statusInfo.variant}>{statusInfo.label}</Badge>
          </div>
        </div>

        <div className="min-w-0 space-y-1 px-2.5 pb-1 pt-0">
          {visibleActive.length > 0 ? (
            visibleActive.map((at) => (
              <ActiveWorkstationCard
                key={`${memberKey}:active:${at.number}`}
                repo={repo}
                role={agent.role}
                model={member.model}
                memberId={member.memberId}
                activeTask={at}
                matchedTask={taskByNumber.get(Number(at.number))}
                busy={isMemberBusy}
                stalled={Boolean(isMemberStalled || at.isStalled)}
                onInspect={() => inspectByNumber(at.number)}
                onOpenExternalUrl={onOpenExternalUrl}
                onOpenActivity={onOpenActivity}
                onReleaseSlot={onReleaseSlot}
              />
            ))
          ) : (
            <ActiveWorkstationCard
              repo={repo}
              role={agent.role}
              model={member.model}
              memberId={member.memberId}
              busy={isMemberBusy}
              stalled={isMemberStalled}
              onOpenActivity={onOpenActivity}
              onReleaseSlot={onReleaseSlot}
            />
          )}
        </div>
      </div>
    );
  };

  const renderIdlePoolPills = (
    agent: AgentRoleState,
    members: PoolMemberRuntimeState[],
    hasBusySiblings: boolean
  ) => (
    <div
      className={cn(
        'flex flex-wrap items-center gap-1.5 px-2.5',
        hasBusySiblings ? 'bg-muted/10 py-1.5' : 'pb-1.5 pt-0.5'
      )}
      data-pool-idle-pills="true"
    >
      {members.map((member) => {
        const memberKey = `${agent.subscriptionId}:pill:${member.memberId}`;
        const statusInfo =
          STATUS_BADGE_MAP[member.enabled ? member.status : 'disabled'] || STATUS_BADGE_MAP.idle;
        const isUnbound = member.enabled && member.status === 'unbound';
        const sub = subById.get(agent.subscriptionId);
        const memberCfg = sub?.poolMembers?.find((m) => m.memberId === member.memberId) || null;
        const memberEff = resolveEffectiveGithubAccount({
          repoConfig,
          subscription: sub,
          member: memberCfg,
          githubAccounts,
          githubAccountsAuth,
          defaultAuth,
        });
        const memberMismatches = filterMismatchesForRole(repoMismatchList, sub, memberCfg);
        const hasGhAlert = memberEff.authFailed || memberMismatches.length > 0;
        return (
          <span
            key={memberKey}
            className={cn(
              'inline-flex items-center gap-1 rounded-md border px-1.5 py-0 text-[10px] leading-none',
              hasGhAlert
                ? 'border-destructive/50 bg-destructive/10 text-destructive'
                : isUnbound
                  ? 'border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                  : member.enabled
                    ? 'border-border/70 bg-muted/40 text-muted-foreground'
                    : 'border-border/50 bg-transparent text-muted-foreground/60'
            )}
          >
            <RoleWorkstationSvg
              role={agent.role}
              busy={false}
              size="xs"
              className={!member.enabled ? 'opacity-45' : undefined}
            />
            <span
              className={cn(
                'h-1.5 w-1.5 shrink-0 rounded-full',
                hasGhAlert
                  ? 'bg-destructive'
                  : isUnbound
                    ? 'bg-amber-500'
                    : member.enabled
                      ? 'bg-emerald-500/75'
                      : 'bg-muted-foreground/35'
              )}
            />
            <span className="font-medium text-foreground/85">{member.unit}</span>
            {memberEff.login && (githubAccounts.length > 0 || memberEff.scope !== 'default') && (
              <span className="font-mono text-[10px]">@{memberEff.login}</span>
            )}
            <span>
              {memberEff.authFailed
                ? '鉴权失效'
                : memberMismatches.length > 0
                  ? '串号告警'
                  : statusInfo.label}
            </span>
          </span>
        );
      })}
    </div>
  );

  type PreparedAgent = {
    agent: AgentRoleState;
    sub: SubscriptionConfig | undefined;
    isPool: boolean;
    visibleActive: AgentActiveTask[];
    visiblePending: AgentPendingTask[];
    isBusy: boolean;
    isStalled: boolean;
    hasControlInbox: boolean;
    canOpenDrawer: boolean;
    statusInfo: { label: string; variant: 'info' | 'secondary' | 'warning' | 'outline' };
    botAvatar: string;
    showControlBusyStrip: boolean;
    showRoleActiveStrip: boolean;
    isElevated: boolean;
  };

  const preparedAgents: PreparedAgent[] = [];
  for (const agent of agentStates) {
    const sub = subById.get(agent.subscriptionId);
    const isPool = agent.routeMode === 'pool' && agent.memberStates.length > 0;
    const visibleActive = agent.activeTasks.filter(filterTaskCandidate);
    const visiblePending = agent.pendingTasks.filter(filterTaskCandidate);
    const isBusy = agent.enabled && agent.status === 'busy';
    const isStalled = agent.enabled && agent.status === 'stalled';
    const hasControlInbox = agent.role === 'control' && agent.pendingInboxCount > 0 && !hasActiveFilter;
    const hasWork = visibleActive.length > 0 || visiblePending.length > 0;

    if (hasActiveFilter && !hasWork) {
      continue;
    }

    const canOpenDrawer = visiblePending.length > 0 || hasControlInbox;
    const statusInfo =
      STATUS_BADGE_MAP[agent.enabled ? agent.status : 'disabled'] || STATUS_BADGE_MAP.idle;
    const botAvatar = resolveRoleBotAvatar(sub, channelAccountAvatars);
    const showControlBusyStrip =
      !isPool && agent.role === 'control' && isBusy && visibleActive.length === 0 && !hasActiveFilter;
    const showRoleActiveStrip =
      !isPool &&
      (visibleActive.length > 0 || showControlBusyStrip || ((isBusy || isStalled) && !hasActiveFilter));
    const isElevated = isPool || showRoleActiveStrip;

    preparedAgents.push({
      agent,
      sub,
      isPool,
      visibleActive,
      visiblePending,
      isBusy,
      isStalled,
      hasControlInbox,
      canOpenDrawer,
      statusInfo,
      botAvatar,
      showControlBusyStrip,
      showRoleActiveStrip,
      isElevated,
    });
  }

  const elevatedAgents = preparedAgents.filter((item) => item.isElevated);
  const idleAgents = preparedAgents.filter((item) => !item.isElevated);
  const queues = preparedAgents.filter(item => item.canOpenDrawer);
  const running = preparedAgents.filter(item => item.visibleActive.length);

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

  const renderRoleHeaderButton = (
    item: PreparedAgent,
    compactRow = false,
    poolExpanded = false
  ) => {
    const {
      agent,
      sub,
      isPool,
      visiblePending,
      hasControlInbox,
      canOpenDrawer,
      statusInfo,
      botAvatar,
    } = item;
    const roleEff = resolveEffectiveGithubAccount({
      repoConfig,
      subscription: sub,
      githubAccounts,
      githubAccountsAuth,
      defaultAuth,
    });
    const roleMismatches = filterMismatchesForRole(repoMismatchList, sub);

    return (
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
          'flex w-full min-w-0 items-center justify-between gap-2 px-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
          compactRow ? 'min-h-[34px] py-1' : 'py-0.5',
          canOpenDrawer ? 'cursor-pointer hover:bg-muted/40' : 'cursor-default',
          isPool && poolExpanded && 'border-b border-border/50 bg-muted/20'
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <RoleAvatar
            role={agent.role}
            size="sm"
            imageUrl={botAvatar}
            status={agent.enabled && agent.status === 'unbound' ? 'needs_bind' : 'none'}
            label={agent.name || agent.unit}
          />
          <span className="min-w-0 truncate text-[12px] font-semibold text-foreground">
            {agent.name || agent.unit}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {compactRow && (
            <RoleWorkstationSvg
              role={agent.role}
              busy={false}
              size="xs"
              className={!agent.enabled ? 'opacity-45' : undefined}
            />
          )}
          {roleEff.authFailed ? (
            <Badge variant="destructive" className="px-1.5 py-0 text-[10px]">
              鉴权失效
            </Badge>
          ) : roleMismatches.length > 0 ? (
            <Badge variant="destructive" className="px-1.5 py-0 text-[10px]">
              串号告警
            </Badge>
          ) : !isPool && roleEff.login && (githubAccounts.length > 0 || roleEff.scope !== 'default') ? (
            <Badge variant="outline" className="px-1.5 py-0 font-mono text-[10px]">
              @{roleEff.login}
            </Badge>
          ) : null}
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
      {showOffice && blockedTasks.length > 0 && (
        <Button
          variant="ghost"
          className="h-auto min-h-[34px] w-full justify-start gap-2 bg-amber-500/10 px-2.5 text-[12px] text-amber-900 hover:bg-amber-500/20 hover:text-amber-950 dark:text-amber-200 dark:hover:text-amber-100"
          onClick={() => blockedTasks.length > 1 && onReviewBlocked ? onReviewBlocked() : onInspectTask(blockedTasks[0])}
        >
          <CircleAlert className="size-4" />
          <span className="shrink-0 font-semibold">{blockedTasks.length} 项阻塞</span>
          <span className="min-w-0 truncate font-normal">
            {blockedTasks.length > 1 && onReviewBlocked ? '查看全部阻塞任务' : '#' + blockedTasks[0].number + ' ' + blockedTasks[0].title}
          </span>
          <ChevronRight className="ml-auto size-4" />
        </Button>
      )}
      {showOffice && (
        <TeamOffice
          {...officeActions}
          blocked={blocked}
          expanded={officeExpanded}
          onToggle={() => setOfficeExpanded(value => !value)}
          agents={agentStates}
          subscriptions={subById}
          channelAccountAvatars={channelAccountAvatars}
          onInspect={inspectByNumber}
          onQueue={subscriptionId => setDrawerTarget({ subscriptionId })}
          onActivity={onOpenActivity}
        />
      )}
      {showResults && running.length > 0 && (
        <section className="min-w-0">
          <h3 className="px-1 py-1.5 text-[12px] font-semibold">正在执行</h3>
          <ItemGroup className="min-w-0">
            {running.map(({ agent, visibleActive }) => visibleActive.map(task => (
              <div className="min-w-0 px-2.5 py-2" key={JSON.stringify([agent.subscriptionId, task.number, task.memberId, task.slot])}>
                <ActiveWorkstationCard
                  repo={repo}
                  role={agent.role}
                  busy
                  memberId={resolveFallbackMemberId(agent, task)}
                  owner={agent.memberStates.find(member => member.memberId === task.memberId)?.unit
                    || task.unit || agent.name || agent.unit}
                  activeTask={task}
                  matchedTask={taskByNumber.get(task.number)}
                  onInspect={() => inspectByNumber(task.number)}
                  onOpenExternalUrl={onOpenExternalUrl}
                />
              </div>
            )))}
          </ItemGroup>
        </section>
      )}
      {showResults && queues.length > 0 && (
        <section className="min-w-0">
          <h3 className="px-1 py-1.5 text-[12px] font-semibold">匹配的待办</h3>
          <ItemGroup>
            {queues.map(item => (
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
      {showList && elevatedAgents.map((item) => {
        const {
          agent,
          isPool,
          visibleActive,
          isBusy,
          isStalled,
          showControlBusyStrip,
          showRoleActiveStrip,
        } = item;
        const roleKey = agent.subscriptionId;
        const poolMembersEval = isPool
          ? agent.memberStates.map((m) => ({ member: m, ...isPoolMemberActive(agent, m) }))
          : [];
        const activePoolMembers = poolMembersEval.filter((m) => m.showMemberActiveStrip);
        const idlePoolMembers = poolMembersEval.filter((m) => !m.showMemberActiveStrip);
        const poolExpanded = activePoolMembers.length > 0;
        const poolHasVisibleWork =
          isPool && (visibleActive.length > 0 || ((isBusy || isStalled) && !hasActiveFilter));
        const poolHasStalledOnly = isPool && !isBusy && isStalled && !hasActiveFilter;
        const accentClass =
          (!isPool && isStalled) || poolHasStalledOnly
            ? ROLE_STALLED_ACCENT_CLASS
            : (!isPool && showRoleActiveStrip) || poolHasVisibleWork
              ? ROLE_BUSY_ACCENT_CLASSES[agent.role] || ROLE_BUSY_ACCENT_CLASSES.custom
              : '';

        return (
          <Card key={roleKey} className={cn('min-w-0 overflow-hidden shadow-none', accentClass)}>
            {renderRoleHeaderButton(item, false, poolExpanded)}

            {showRoleActiveStrip && (
              <div className="min-w-0 space-y-1 px-2.5 pb-1 pt-0">
                {showControlBusyStrip ? (
                  <div className="flex min-w-0 items-center gap-2 py-0.5">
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
                      memberId={resolveFallbackMemberId(agent, at)}
                      activeTask={at}
                      matchedTask={taskByNumber.get(Number(at.number))}
                      busy={isBusy}
                      stalled={Boolean(isStalled || at.isStalled)}
                      onInspect={() => inspectByNumber(at.number)}
                      onOpenExternalUrl={onOpenExternalUrl}
                      onOpenActivity={onOpenActivity}
                      onReleaseSlot={onReleaseSlot}
                    />
                  ))
                ) : (
                  <ActiveWorkstationCard
                    repo={repo}
                    role={agent.role}
                    model={agent.model}
                    memberId={resolveFallbackMemberId(agent)}
                    busy={isBusy}
                    stalled={isStalled}
                    onOpenActivity={onOpenActivity}
                    onReleaseSlot={onReleaseSlot}
                  />
                )}
              </div>
            )}

            {isPool &&
              (poolExpanded ? (
                <div className="min-w-0 divide-y divide-border/50">
                  {activePoolMembers.map((entry) =>
                    renderBusyPoolMember(
                      agent,
                      entry.member,
                      entry.visibleActive,
                      entry.isMemberBusy,
                      entry.isMemberStalled
                    )
                  )}
                  {idlePoolMembers.length > 0 &&
                    renderIdlePoolPills(
                      agent,
                      idlePoolMembers.map((entry) => entry.member),
                      true
                    )}
                </div>
              ) : (
                renderIdlePoolPills(
                  agent,
                  idlePoolMembers.map((entry) => entry.member),
                  false
                )
              ))}
          </Card>
        );
      })}

      {showList && idleAgents.length > 0 && (
        <Card className="min-w-0 divide-y divide-border/50 overflow-hidden shadow-none">
          {idleAgents.map((item) => (
            <div key={item.agent.subscriptionId} className="min-w-0">
              {renderRoleHeaderButton(item, true)}
            </div>
          ))}
        </Card>
      )}

      {!showOffice && unmatchedOpenTasks.length > 0 && (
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
