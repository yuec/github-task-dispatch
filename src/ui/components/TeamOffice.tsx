import * as React from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Coffee,
  Layers,
  Pause,
  Pin,
  Plug,
  Users,
  Zap,
} from 'lucide-react';
import type {
  AgentActiveTask,
  AgentPendingTask,
  AgentRoleState,
  AgentRuntimeStatus,
  BindWindowTarget,
  HostRuntimeItem,
  PendingRebindRecord,
  PoolMemberConfig,
  PoolMemberRuntimeState,
  RoleKind,
  SubscriptionConfig,
} from '@/types';
import { findPendingRebind, formatPendingRebindLabel, resolveRoleHostDisplay } from '@/lib/binding-status';
import {
  buildMemberBindTarget,
  buildRoleBindTarget,
  findWindowAssignments,
  isBoundToLocalWindow,
  isMemberWindowBound,
  isRoleWindowBound,
  resolveRoleBotAvatar,
  type TargetHostCheckContext,
  type ThisWindowInfo,
} from '@/lib/status';
import { formatElapsedDuration } from '@/lib/utils';
import { RoleAvatar } from '@/components/RoleAvatar';
import type { UnbindConfirmContext } from '@/lib/per-role-bind-guard';
import { DeskConfirmDialogs, DeskMoreMenu } from '@/components/TeamOfficeMenu';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

export interface OfficeActions {
  thisWindow?: ThisWindowInfo;
  localNodeId?: string;
  localHostId?: string;
  centerNodeId?: string;
  centerHostId?: string;
  controlOnline?: boolean;
  isThinClient?: boolean;
  readonly?: boolean;
  conversationTitles?: Record<string, string>;
  unbindContext?: UnbindConfirmContext;
  pendingRebinds?: PendingRebindRecord[];
  identifying?: boolean;
  onOpenTeam?: () => void;
  onIdentify?: () => void;
  onSwitchRole?: (from: BindWindowTarget | null, to: BindWindowTarget) => Promise<void> | void;
  onUnbind?: (target: BindWindowTarget) => Promise<void> | void;
  onOpenHumanChannel?: (subscription: SubscriptionConfig) => void;
  onOpenRoleDetail?: (subscription: SubscriptionConfig) => void;
  onOpenBindDialog?: (target: BindWindowTarget) => void;
}

const statusMeta = {
  busy: { label: '忙碌', Icon: Zap },
  stalled: { label: '停滞待确认', Icon: AlertTriangle },
  idle: { label: '空闲', Icon: Coffee },
  unbound: { label: '待绑定', Icon: Plug },
  disabled: { label: '已停用', Icon: Pause },
} satisfies Record<AgentRuntimeStatus, { label: string; Icon: typeof Zap }>;

const portraits: Record<RoleKind, number> = {
  control: 0, planner: 1, sensor: 2, worker: 3, judge: 5, custom: 4,
};

function deskFor(agent: AgentRoleState, member?: PoolMemberRuntimeState, index = 0) {
  const tasks = member?.activeTasks ?? agent.activeTasks;
  const status: AgentRuntimeStatus = !agent.enabled || member?.enabled === false
    ? 'disabled'
    : tasks.length
      ? tasks.every(t => t.isStalled)
        ? 'stalled'
        : 'busy'
      : member?.status ?? agent.status;
  const name = member?.unit || agent.name || agent.unit;
  const portrait = member && agent.role === 'worker' ? 3 + index % 2 : portraits[agent.role];
  return { agent, member, status, name, tasks, portrait };
}

// An unassigned pool queue belongs to the role, never to every member.
export function getOfficeDesks(agents: AgentRoleState[]) {
  return agents.flatMap(agent =>
    agent.routeMode === 'pool' && agent.memberStates.length
      ? agent.memberStates.map((member, index) => deskFor(agent, member, index))
      : [deskFor(agent)]
  );
}

type Desk = ReturnType<typeof deskFor>;

interface OfficeProps extends OfficeActions {
  agents: AgentRoleState[];
  blocked: ReadonlySet<number>;
  subscriptions: Map<string, SubscriptionConfig>;
  channelAccountAvatars: Record<string, string>;
  hostRuntimes?: HostRuntimeItem[];
  onInspect: (number: number) => void;
  onQueue: (subscriptionId: string) => void;
  onActivity?: () => void;
}

interface DeskMenuHandlers {
  currentTarget: BindWindowTarget | null;
  working: boolean;
  readonly: boolean;
  onRequestSwitch: (from: BindWindowTarget, to: BindWindowTarget) => void;
  onDirectBind: (to: BindWindowTarget) => void;
  onRequestUnbind: (target: BindWindowTarget, isThisWindow?: boolean) => void;
}

function needsAttention(task: Job, blocked: ReadonlySet<number>) {
  return blocked.has(task.number) || task.progress?.isBlocked ||
    task.stage === 'stage:blocked' || task.stage === 'stage:human-gate';
}

export function queueLabel(tasks: AgentPendingTask[], blocked: ReadonlySet<number>, inbox = 0) {
  const held = tasks.filter(task => needsAttention(task, blocked)).length;
  const pending = tasks.length - held;
  return [
    pending && pending + ' 待办',
    held && held + ' 阻塞',
    inbox && inbox + ' 消息',
  ].filter(Boolean).join(' / ');
}

function deskAction(desk: Desk, props: OfficeProps) {
  const { agent, member, status, tasks } = desk;
  const sub = props.subscriptions.get(agent.subscriptionId);
  if (status === 'unbound' && sub && !props.readonly) {
    const target = member && sub.poolMembers?.find(m => m.memberId === member.memberId);
    if ((target || sub.routeMode === 'per-role') && props.onOpenBindDialog) {
      const openBindDialog = props.onOpenBindDialog;
      return {
        label: '绑定对话',
        open: () => openBindDialog(target ? buildMemberBindTarget(sub, target) : buildRoleBindTarget(sub)),
      };
    }
  }
  if (status === 'busy' || status === 'stalled') {
    if (tasks.length === 1) {
      return { label: '查看 #' + tasks[0].number + ' ' + tasks[0].title, open: () => props.onInspect(tasks[0].number) };
    }
    if (props.onActivity) return { label: '查看活动与运行', open: props.onActivity };
  }
  const messages = agent.role === 'control' ? agent.pendingInboxCount : 0;
  if (!member && status !== 'disabled' && (agent.pendingTasks.length || messages)) {
    return { label: '查看 ' + queueLabel(agent.pendingTasks, props.blocked, messages), open: () => props.onQueue(agent.subscriptionId) };
  }
  const openRoleDetail = props.onOpenRoleDetail;
  return { label: '查看角色详情', open: sub && openRoleDetail ? () => openRoleDetail(sub) : undefined };
}

type Job = AgentActiveTask | AgentPendingTask;
type Expansion = { id: string; style: React.CSSProperties; pinned: boolean } | null;
const JobContext = React.createContext<{
  active: Expansion;
  setActive: React.Dispatch<React.SetStateAction<Expansion>>;
} | null>(null);

function JobGroup({ children }: React.PropsWithChildren) {
  const [active, setActive] = React.useState<Expansion>(null);
  return <JobContext.Provider value={{ active, setActive }}>{children}</JobContext.Provider>;
}

// Both controls share one growing surface. Only the explicit action opens a sheet.
function JobBubble({ kind, label, description, number, held, queue, onOpen, children }: {
  kind: 'active' | 'pending' | 'compact' | 'pool';
  label: string;
  description?: string;
  number?: number;
  held?: boolean;
  queue?: boolean;
  onOpen: () => void;
  children: (expanded: boolean) => React.ReactNode;
}) {
  const id = React.useId();
  const { active, setActive } = React.useContext(JobContext)!;
  const expanded = active?.id === id;
  const pinned = expanded && active.pinned;
  const surface = React.useRef<HTMLDivElement>(null);
  const trigger = React.useRef<HTMLButtonElement>(null);
  // Preserve the chosen edge for the reverse transition too.
  const fromTop = React.useRef(false);
  const collapse = React.useCallback(() => setActive(prev => prev?.id === id ? null : prev), [id, setActive]);
  React.useEffect(() => {
    if (!expanded) return;
    const dismiss = (event: PointerEvent) => {
      if (!surface.current?.contains(event.target as Node)) collapse();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (surface.current?.contains(document.activeElement)) trigger.current?.focus({ preventScroll: true });
      collapse();
    };
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('keydown', escape);
    window.addEventListener('resize', collapse);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('keydown', escape);
      window.removeEventListener('resize', collapse);
      // A live refresh may have removed the pinned task altogether.
      collapse();
    };
  }, [expanded, collapse]);
  const grow = (pin = false) => {
    if (expanded) {
      if (pin) setActive({ ...active, pinned: true });
      return;
    }
    const bubble = surface.current;
    if (!bubble) return;
    const slot = bubble.parentElement?.getBoundingClientRect();
    const room = bubble.closest('.gtd-office')?.getBoundingClientRect();
    if (!slot || !room) return;
    const scroll = bubble.closest('[data-board-scroll]')?.getBoundingClientRect();
    const topSpace = slot.bottom - (scroll?.top ?? 0) - 6;
    const bottomSpace = (scroll?.bottom ?? window.innerHeight) - slot.top - 6;
    fromTop.current = topSpace < 158 && bottomSpace > topSpace;
    const width = Math.max(slot.width, Math.min(room.width, 252));
    const left = Math.max(room.left, Math.min(room.right - width, slot.left - (width - slot.width) / 2));
    const style = {
      left: left - slot.left, width,
      '--job-shift': (slot.left - left) + 'px',
      '--job-limit': Math.max(slot.height, fromTop.current ? bottomSpace : topSpace) + 'px',
    } as React.CSSProperties;
    setActive({ id, style, pinned: pin });
  };
  return (
    <div className="gtd-job-slot" data-kind={kind}>
      <div ref={surface} role="group"
        className={'gtd-job-bubble ' + (kind === 'pool' ? 'gtd-pool-queue' :
          kind === 'compact' ? 'gtd-office-extra' : kind === 'active' ? 'gtd-desk-bubble' : 'gtd-desk-bubble gtd-desk-waiting')}
        data-blocked={held} data-anchor={fromTop.current ? 'top' : 'bottom'}
        data-preview={expanded} style={expanded ? active.style : undefined}
        onPointerEnter={e => { if (e.pointerType !== 'touch' && !active?.pinned) grow(); }}
        onPointerLeave={e => {
          if (!pinned && !e.currentTarget.querySelector(':focus-visible')) collapse();
        }}
        onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) collapse(); }}
      >
        <Button ref={trigger} type="button" variant="ghost" className="gtd-job-trigger"
          data-job={number} aria-label={label} aria-expanded={expanded} aria-pressed={pinned}
          aria-description={pinned ? '已固定，再次按下收起' : '按下固定预览'}
          onFocus={e => { if (e.currentTarget.matches(':focus-visible')) grow(); }}
          onClick={() => pinned ? collapse() : grow(true)}>
          {children(expanded)}
        </Button>
        <div className="gtd-job-actions" aria-hidden={!expanded}>
          <div className="gtd-job-row">
            {pinned && <Pin aria-hidden="true" className="size-3 shrink-0 text-primary" />}
            {description && <span className="gtd-job-meta">{description}</span>}
            <Button type="button" variant="link" size="inline"
              className="gtd-job-open" disabled={!expanded}
              aria-label={'查看' + (queue ? '队列' : '任务') + '详情，' + label} aria-haspopup="dialog"
              onClick={() => {
                trigger.current?.focus({ preventScroll: true });
                collapse();
                onOpen();
              }}>
              {queue ? '队列详情' : '详情'}
              <ChevronRight aria-hidden="true" className="size-3" />
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

function phaseText(task: Job, blocked: ReadonlySet<number>) {
  const p = task.progress;
  const label = needsAttention(task, blocked) ? '阻塞' : p?.stageLabel || task.stage;
  const steps = p?.stepIndex > 0 && p.stepIndex <= p.totalSteps ? p.stepIndex + '/' + p.totalSteps : '';
  return [label, steps].filter(Boolean).join(' ');
}

function ActiveBubble({ task, name, office }: {
  task: AgentActiveTask;
  name: string;
  office: OfficeProps;
}) {
  const held = needsAttention(task, office.blocked) || Boolean(task.isStalled);
  const stage = task.isStalled ? '停滞待确认' : phaseText(task, office.blocked) || '执行中';
  const progress = task.progress;
  const meta = [
    name,
    task.priority,
    task.isStalled
      ? task.lastActiveAt && task.lastActiveAt > 0
        ? '最后活跃 ' + formatElapsedDuration(task.lastActiveAt) + '前'
        : '会话已停滞'
      : task.acquiredAt
        ? '已耗时 ' + formatElapsedDuration(task.acquiredAt)
        : '',
  ]
    .filter(Boolean).join(' | ');
  return (
    <JobBubble kind="active" number={task.number} held={held} description={meta}
      label={name + (task.isStalled ? ' 停滞待确认 #' : ' 正在处理 #') + task.number + ' ' + task.title + ' ' + stage}
      onOpen={() => office.onInspect(task.number)}>
      {() => (
        <>
          <span className="gtd-job-head font-semibold tabular-nums">
            <span className="truncate">#{task.number}</span>
            <span className="truncate">{stage}</span>
          </span>
          <span className="gtd-job-copy">
            <span className="gtd-job-scroll">
              <span className="gtd-job-title text-foreground">{task.title}</span>
            </span>
          </span>
          {progress?.stepIndex > 0 && progress.stepIndex <= progress.totalSteps && (
            <span className="order-last flex h-[3px] w-full shrink-0 gap-[2px]" aria-hidden="true">
              {progress.steps.map(step => <span key={step.key} className="gtd-desk-step" data-step={held && step.state === 'active' ? 'blocked' : step.state} />)}
            </span>
          )}
        </>
      )}
    </JobBubble>
  );
}

function PendingBubble({ agent, compact = false, shared = false, office }: {
  agent: AgentRoleState;
  compact?: boolean;
  shared?: boolean;
  office: OfficeProps;
}) {
  const tasks = agent.pendingTasks;
  const inbox = agent.role === 'control' ? agent.pendingInboxCount : 0;
  if (!tasks.length && !inbox) return null;
  const single = !shared && tasks.length === 1 && !inbox;
  const name = agent.name || agent.unit;
  const first = tasks[0];
  const summary = first ? '#' + first.number + ' ' + first.title : '查看渠道消息';
  const count = queueLabel(tasks, office.blocked, inbox);
  return (
    <JobBubble kind={shared ? 'pool' : compact ? 'compact' : 'pending'}
      label={name + (shared ? ' 共享' : '') + ' ' + count + ' ' + summary}
      description={tasks.length === 1 ? [first.priority, phaseText(first, office.blocked)].filter(Boolean).join(' | ')
        : tasks.length > 3 ? '还有 ' + (tasks.length - 3) + ' 项' : undefined}
      queue={!single} onOpen={() => single ? office.onInspect(first.number) : office.onQueue(agent.subscriptionId)}>
      {expanded => (
        <>
          <span className="gtd-job-head">
            {shared && <Layers className="size-3.5 shrink-0" />}
            {shared && <span className="truncate font-semibold">{name}</span>}
            <span className="truncate font-semibold">{count}</span>
            {!shared && <span className="gtd-job-more truncate" aria-hidden={!expanded}>{name}</span>}
          </span>
          <span className="gtd-job-copy">
            <span className="gtd-job-scroll">
              <span className="gtd-job-title">{summary}</span>
              <span className="gtd-job-more" aria-hidden={!expanded}>
                {tasks.length > 1 && <span className="gtd-job-meta">{[first.priority, phaseText(first, office.blocked)].filter(Boolean).join(' | ')}</span>}
                {tasks.slice(1, 3).map(task => (
                  <span key={task.number} className="mt-1.5 block">
                    #{task.number} {task.title}
                    <span className="gtd-job-meta">{[task.priority, phaseText(task, office.blocked)].filter(Boolean).join(' | ')}</span>
                  </span>
                ))}
              </span>
            </span>
          </span>
          {shared && <ChevronRight className="ml-auto size-3.5 shrink-0" />}
        </>
      )}
    </JobBubble>
  );
}

function resolveDeskHostTarget(
  desk: Desk,
  subscriptions: Map<string, SubscriptionConfig>,
  hostRuntimes?: HostRuntimeItem[],
  targetCtx?: TargetHostCheckContext & { centerHostId?: string }
): {
  sub: SubscriptionConfig | undefined;
  memberCfg: PoolMemberConfig | undefined;
  targetHostLabel: string;
  targetOffline: boolean;
} {
  const sub = subscriptions.get(desk.agent.subscriptionId);
  const memberCfg =
    desk.member && sub ? sub.poolMembers?.find((m) => m.memberId === desk.member?.memberId) : undefined;
  if (!sub) {
    return { sub: undefined, memberCfg: undefined, targetHostLabel: '', targetOffline: false };
  }
  const memberForDisplay = desk.member
    ? {
        ...desk.member,
        ...memberCfg,
        windowBound: memberCfg?.windowBound ?? desk.member.windowBound,
        boundNodeId: memberCfg?.boundNodeId || desk.member.boundNodeId,
        boundHostId: memberCfg?.boundHostId || desk.member.boundHostId,
        conversationId: memberCfg?.conversationId || desk.member.conversationId,
        windowMode: memberCfg?.windowMode ?? desk.member.windowMode,
      }
    : undefined;
  const display = resolveRoleHostDisplay({
    sub,
    member: memberForDisplay,
    centerNodeId: targetCtx?.centerNodeId,
    centerHostId: targetCtx?.centerHostId,
    hostRuntimes,
    controlOnline: targetCtx?.controlOnline,
  });
  return {
    sub,
    memberCfg,
    targetHostLabel: display.label,
    targetOffline: Boolean(display.label) && display.offline,
  };
}

function MemberDesk({
  desk,
  office,
  menuHandlers,
  reserveHostSlot,
  reservePendingSlot,
}: {
  desk: Desk;
  office: OfficeProps;
  menuHandlers: DeskMenuHandlers;
  reserveHostSlot: boolean;
  reservePendingSlot: boolean;
}) {
  const { agent, member, name, status, portrait, tasks } = desk;
  const { label, Icon } = statusMeta[status];
  const action = deskAction(desk, office);
  const targetCtx = {
    centerNodeId: office.centerNodeId,
    centerHostId: office.centerHostId,
    controlOnline: office.controlOnline,
  };
  const { sub, memberCfg, targetHostLabel, targetOffline } = resolveDeskHostTarget(
    desk,
    office.subscriptions,
    office.hostRuntimes,
    targetCtx
  );
  const isFixedMode = sub
    ? sub.routeMode !== 'active-pane' && sub.routeMode !== 'notify-only'
    : false;
  const isActiveRole = Boolean(sub && sub.enabled !== false && member?.enabled !== false);
  const deskTarget: BindWindowTarget | null = sub
    ? memberCfg
      ? buildMemberBindTarget(sub, memberCfg)
      : sub.routeMode !== 'pool'
        ? buildRoleBindTarget(sub)
        : null
    : null;
  const convId = office.thisWindow?.convId || '';
  const deskBoundRef = member
    ? {
        conversationId: memberCfg?.conversationId ?? member.conversationId ?? '',
        boundNodeId: memberCfg?.boundNodeId || member.boundNodeId || sub?.boundNodeId || '',
        boundHostId: memberCfg?.boundHostId || member.boundHostId || sub?.boundHostId || '',
        hostId: memberCfg?.hostId || sub?.hostId || '',
      }
    : {
        conversationId: sub?.conversationId ?? agent.conversationId ?? '',
        boundNodeId: sub?.boundNodeId ?? agent.boundNodeId ?? '',
        boundHostId: sub?.boundHostId ?? agent.boundHostId ?? '',
        hostId: sub?.hostId ?? '',
      };
  const isThisWindow = Boolean(
    isFixedMode &&
      sub?.routeMode !== 'ephemeral' &&
      (sub?.routeMode !== 'pool' || Boolean(member)) &&
      isBoundToLocalWindow(deskBoundRef, convId, office.localNodeId, office.isThinClient, office.localHostId)
  );

  const hostNote = targetHostLabel
    ? targetOffline
      ? `，目标离线 (${targetHostLabel})`
      : `，目标宿主 ${targetHostLabel}`
    : '';

  const pendingLabel = formatPendingRebindLabel(
    findPendingRebind(office.pendingRebinds, agent.subscriptionId, member?.memberId || '')
  );
  const detail = (isThisWindow ? '当前窗口，' : '') + name + '，' + label + hostNote + (pendingLabel ? `，${pendingLabel}` : '') + '，' + action.label;
  const avatar = resolveRoleBotAvatar(sub, office.channelAccountAvatars);
  const hasQueue = !member && (agent.pendingTasks.length > 0 || (agent.role === 'control' && agent.pendingInboxCount > 0));
  const queue = hasQueue && <PendingBubble agent={agent} compact={tasks.length > 0} office={office} />;

  return (
    <div
      className="gtd-office-station"
      data-this-window={isThisWindow ? 'true' : undefined}
    >
      {queue}
      {tasks.map(task => (
        <ActiveBubble key={task.number + ':' + task.slot} task={task} name={name} office={office} />
      ))}
      <div className="gtd-office-desk-wrap">
        <Button
          type="button"
          variant="ghost"
          data-desk={member?.memberId ?? agent.subscriptionId}
          data-status={status}
          data-this-window={isThisWindow ? 'true' : undefined}
          aria-label={detail}
          aria-haspopup={action.open ? 'dialog' : undefined}
          className="gtd-office-desk"
          disabled={!action.open}
          onClick={action.open}
        >
          <span aria-hidden="true" className="gtd-office-portrait">
            {isThisWindow && <span aria-hidden="true" className="gtd-office-here-glow" />}
            <span
              className="gtd-office-person"
              data-portrait={portrait}
              data-motion={status === 'busy' || status === 'idle' ? `${portrait}-${status}` : undefined}
            />
            {avatar && (
              <span className="absolute -right-0.5 bottom-0 z-[2] inline-flex h-4 w-4 shrink-0 aspect-square items-center justify-center overflow-hidden rounded-full bg-background ring-1 ring-background">
                <RoleAvatar role={agent.role} imageUrl={avatar} label={name} size="sm" className="h-4 w-4" />
              </span>
            )}
          </span>
          <span className="gtd-office-nameplate">
            <span className="block max-w-full truncate font-semibold">{name}</span>
            <span className="gtd-office-state">
              {isThisWindow && (
                <>
                  <span className="gtd-office-here-tag">
                    <span aria-hidden="true" className="gtd-office-here-dot" />
                    <span>本窗</span>
                  </span>
                  <span aria-hidden="true" className="text-muted-foreground/50">|</span>
                </>
              )}
              <Icon aria-hidden="true" className="size-3" />
              {status === 'busy' && !tasks.length ? (agent.claimedInboxCount ? '投递中' : '对话中') : label}
              {tasks.length > 1 && <span>{tasks.length} 项</span>}
            </span>
            {reserveHostSlot && (
              targetHostLabel ? (
                <span className="gtd-office-host-slot mt-0.5 flex h-4 max-w-full min-w-0 items-center justify-center">
                  <Badge
                    variant={targetOffline ? 'warning' : 'outline'}
                    data-target-host={targetHostLabel}
                    data-target-offline={targetOffline ? 'true' : undefined}
                    className="h-4 max-w-full min-w-0 overflow-hidden px-1 py-0 font-mono text-[9px] leading-none"
                  >
                    <span className="min-w-0 truncate">
                      {targetOffline ? '目标离线' : targetHostLabel}
                    </span>
                  </Badge>
                </span>
              ) : (
                <span
                  aria-hidden="true"
                  data-host-slot="placeholder"
                  className="gtd-office-host-slot mt-0.5 block h-4 max-w-full"
                />
              )
            )}
            {reservePendingSlot && (
              pendingLabel ? (
                <span className="gtd-office-host-slot mt-0.5 flex h-4 max-w-full min-w-0 items-center justify-center">
                  <Badge variant="info" title={pendingLabel} data-pending-rebind={pendingLabel} className="h-4 max-w-full min-w-0 overflow-hidden px-1 py-0 text-[9px] leading-none">
                    <span className="min-w-0 truncate">{pendingLabel}</span>
                  </Badge>
                </span>
              ) : (
                <span aria-hidden="true" data-pending-slot="placeholder" className="gtd-office-host-slot mt-0.5 block h-4 max-w-full" />
              )
            )}
          </span>
        </Button>

        {sub && office.onOpenRoleDetail && office.onOpenBindDialog && (
          <DeskMoreMenu
            name={name}
            isUnbound={status === 'unbound'}
            sub={sub}
            deskTarget={deskTarget}
            isThisWindow={isThisWindow}
            isFixedMode={isFixedMode}
            isActiveRole={isActiveRole}
            convId={convId}
            windowTitle={convId ? office.conversationTitles?.[convId] || '' : ''}
            identifying={Boolean(office.identifying)}
            currentTarget={menuHandlers.currentTarget}
            working={menuHandlers.working}
            readonly={menuHandlers.readonly}
            conversationTitles={office.conversationTitles}
            onIdentify={office.onIdentify}
            onOpenHumanChannel={office.onOpenHumanChannel}
            onOpenRoleDetail={office.onOpenRoleDetail}
            onOpenBindDialog={office.onOpenBindDialog}
            onRequestSwitch={menuHandlers.onRequestSwitch}
            onDirectBind={menuHandlers.onDirectBind}
            onRequestUnbind={menuHandlers.onRequestUnbind}
            hasUnbindHandler={Boolean(office.onUnbind)}
          />
        )}
      </div>
    </div>
  );
}

export function TeamOffice(props: OfficeProps) {
  const { agents } = props;
  const readonly = Boolean(props.readonly) || props.controlOnline === false;
  const desks = React.useMemo(() => getOfficeDesks(agents), [agents]);
  const [showAll, setShowAll] = React.useState(false);
  const [pendingSwitch, setPendingSwitch] = React.useState<{ from: BindWindowTarget; to: BindWindowTarget } | null>(null);
  const [pendingUnbind, setPendingUnbind] = React.useState<{ target: BindWindowTarget; isThisWindow: boolean } | null>(null);
  const [working, setWorking] = React.useState(false);
  React.useEffect(() => {
    if (readonly) { setPendingSwitch(null); setPendingUnbind(null); }
  }, [readonly]);

  const visible = showAll ? desks : desks.slice(0, 6);
  const targetCtx = {
    centerNodeId: props.centerNodeId,
    centerHostId: props.centerHostId,
    controlOnline: props.controlOnline,
  };
  const hasAnyTargetHost = visible.some((desk) =>
    Boolean(resolveDeskHostTarget(desk, props.subscriptions, props.hostRuntimes, targetCtx).targetHostLabel)
  );
  const hasAnyPendingRebind = visible.some((desk) =>
    Boolean(findPendingRebind(props.pendingRebinds, desk.agent.subscriptionId, desk.member?.memberId || ''))
  );
  const counts = (Object.keys(statusMeta) as AgentRuntimeStatus[])
    .map(status => ({ status, count: desks.filter(d => d.status === status).length }))
    .filter(item => item.count);

  const pendingTeamCount = React.useMemo(() => {
    let pending = 0;
    for (const sub of props.subscriptions.values()) {
      if (!sub.enabled) continue;
      if (sub.routeMode === 'pool') {
        for (const m of sub.poolMembers || []) {
          if (m.enabled !== false && !isMemberWindowBound(m) && m.windowMode !== 'ephemeral') {
            pending += 1;
          }
        }
      } else if (sub.routeMode === 'per-role' && !isRoleWindowBound(sub)) {
        pending += 1;
      }
    }
    return pending;
  }, [props.subscriptions]);

  const currentTarget = React.useMemo(() => {
    const convId = props.thisWindow?.convId || '';
    if (!convId) return null;
    const primary = findWindowAssignments(
      Array.from(props.subscriptions.values()),
      convId,
      props.localNodeId,
      props.isThinClient,
      props.localHostId
    )[0];
    if (!primary) return null;
    return primary.member
      ? buildMemberBindTarget(primary.sub, primary.member)
      : buildRoleBindTarget(primary.sub);
  }, [props.subscriptions, props.thisWindow?.convId, props.localNodeId, props.isThinClient, props.localHostId]);

  const runWorking = (fn?: () => Promise<void> | void) => {
    if (!fn || readonly) return;
    setWorking(true);
    Promise.resolve(fn()).finally(() => setWorking(false));
  };

  const menuHandlers: DeskMenuHandlers = {
    currentTarget,
    working,
    readonly,
    onRequestSwitch: (from, to) => { if (!readonly) setPendingSwitch({ from, to }); },
    onDirectBind: (to) => runWorking(() => props.onSwitchRole?.(null, to)),
    onRequestUnbind: (target, isThisWindow = false) => { if (!readonly) setPendingUnbind({ target, isThisWindow }); },
  };

  return (
    <>
      <section className="gtd-office min-w-0" aria-label="团队工位">
        <div className="flex items-center gap-1">
          <div className="flex min-h-[32px] min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 px-1 py-1 text-[12px]">
            <h3 className="font-semibold text-foreground">团队工位</h3>
            <span className="inline-flex flex-wrap items-center gap-2 text-[11px] font-normal tabular-nums text-muted-foreground">
              {counts.map(({ status, count }) => (
                <span key={status} className="inline-flex items-center gap-1">
                  <span className="gtd-office-dot" data-state={status} />
                  {count} {statusMeta[status].label}
                </span>
              ))}
            </span>
          </div>
          {props.onOpenTeam && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="relative h-7 shrink-0 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                  onClick={props.onOpenTeam}
                  aria-label={
                    pendingTeamCount > 0 ? `管理团队（${pendingTeamCount} 个待绑定）` : '管理团队'
                  }
                >
                  <Users className="size-3.5" />
                  <span>管理团队</span>
                  {pendingTeamCount > 0 && (
                    <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500 px-1 text-[10px] font-semibold leading-none text-white">
                      {pendingTeamCount}
                    </span>
                  )}
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                {pendingTeamCount > 0 ? `管理团队（${pendingTeamCount} 个待绑定）` : '管理团队'}
              </TooltipContent>
            </Tooltip>
          )}
        </div>
        <JobGroup>
          {agents.filter(a => a.routeMode === 'pool' && a.memberStates.length > 0).map(agent => {
            // A lease can outlive the worker that held it. Keep its task reachable.
            const assigned = new Set(agent.memberStates.flatMap(m => m.activeTasks.map(t => t.number)));
            return (
              <React.Fragment key={agent.subscriptionId}>
                <PendingBubble agent={agent} shared office={props} />
                {agent.activeTasks.filter(t => !assigned.has(t.number)).map(task => (
                  <ActiveBubble key={task.number + ':' + task.slot} task={task} name={agent.name} office={props} />
                ))}
              </React.Fragment>
            );
          })}
          <div className="gtd-office-room" data-seats={visible.length} role="group" aria-label="成员工位">
            {visible.map(desk => (
              <MemberDesk
                key={JSON.stringify([desk.agent.subscriptionId, desk.member?.memberId])}
                desk={desk}
                office={props}
                menuHandlers={menuHandlers}
                reserveHostSlot={hasAnyTargetHost}
                reservePendingSlot={hasAnyPendingRebind}
              />
            ))}
          </div>
          {desks.length > 6 && (
            <Button variant="ghost" size="sm" className="mt-1 w-full text-muted-foreground" onClick={() => setShowAll(!showAll)}>
              {showAll ? '仅显示前 6 个工位' : '再看 ' + (desks.length - 6) + ' 个工位'}
              {showAll ? <ChevronUp className="size-4" /> : <ChevronDown className="size-4" />}
            </Button>
          )}
        </JobGroup>
      </section>

      <DeskConfirmDialogs
        pendingSwitch={pendingSwitch}
        pendingUnbind={pendingUnbind}
        disabled={readonly}
        conversationTitles={props.conversationTitles}
        unbindContext={props.unbindContext}
        onClearSwitch={() => setPendingSwitch(null)}
        onClearUnbind={() => setPendingUnbind(null)}
        onConfirmSwitch={(pair) => {
          setPendingSwitch(null);
          if (!readonly && props.onSwitchRole) runWorking(() => props.onSwitchRole!(pair.from, pair.to));
        }}
        onConfirmUnbind={(target) => {
          setPendingUnbind(null);
          if (!readonly && props.onUnbind) runWorking(() => props.onUnbind!(target));
        }}
      />
    </>
  );
}
