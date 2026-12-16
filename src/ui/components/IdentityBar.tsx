import * as React from 'react';
import { ChevronDown, Users } from 'lucide-react';
import type {
  BindingWaitState,
  BindWindowTarget,
  PoolMemberConfig,
  SubscriptionConfig,
} from '@/types';
import {
  buildMemberBindTarget,
  buildRoleBindTarget,
  findWindowAssignments,
  getRoleReadiness,
  type ThisWindowInfo,
} from '@/lib/status';
import { formatTimeAgo, ROLE_DESC_FALLBACK } from '@/lib/utils';
import { RoleAvatar, type AvatarStatus } from '@/components/RoleAvatar';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

interface IdentityBarProps {
  thisWindow: ThisWindowInfo;
  subscriptions: SubscriptionConfig[];
  conversationTitles: Record<string, string>;
  bindingWait: BindingWaitState | null;
  identifying: boolean;
  onIdentify: () => void;
  onSwitchRole: (from: BindWindowTarget | null, to: BindWindowTarget) => Promise<void> | void;
  onUnbind: (target: BindWindowTarget) => Promise<void> | void;
  onOpenRoleDetail: (sub: SubscriptionConfig) => void;
  onOpenTeam: () => void;
}

interface TeamMemberSummary {
  key: string;
  label: string;
  sub: SubscriptionConfig;
  member?: PoolMemberConfig;
  ready: boolean;
  convId: string;
  isEphemeral: boolean;
  isBinding: boolean;
}

function toAvatarStatus(state: string): AvatarStatus {
  if (state === 'ready' || state === 'needs_bind' || state === 'binding') {
    return state;
  }
  return 'none';
}

export function IdentityBar({
  thisWindow,
  subscriptions,
  conversationTitles,
  bindingWait,
  identifying,
  onIdentify,
  onSwitchRole,
  onUnbind,
  onOpenRoleDetail,
  onOpenTeam,
}: IdentityBarProps) {
  const [pendingSwitch, setPendingSwitch] = React.useState<{
    from: BindWindowTarget;
    to: BindWindowTarget;
  } | null>(null);
  const [pendingUnbind, setPendingUnbind] = React.useState<BindWindowTarget | null>(null);
  const [openPopoverKey, setOpenPopoverKey] = React.useState<string>('');
  const [working, setWorking] = React.useState(false);

  const convId = thisWindow.convId;
  const assignments = React.useMemo(
    () => findWindowAssignments(subscriptions, convId),
    [subscriptions, convId]
  );
  const primary = assignments[0] || null;
  const windowTitle = convId
    ? conversationTitles?.[convId] || convId.slice(0, 8)
    : '';

  const currentTarget = primary
    ? primary.member
      ? buildMemberBindTarget(primary.sub, primary.member)
      : buildRoleBindTarget(primary.sub)
    : null;

  const primaryAvatarStatus: AvatarStatus = primary
    ? primary.member
      ? bindingWait?.subscriptionId === primary.sub.id &&
        bindingWait.memberId === primary.member.memberId
        ? 'binding'
        : 'ready'
      : toAvatarStatus(getRoleReadiness(primary.sub, bindingWait).state)
    : 'none';

  // Expand team members (excluding current window's own assignment)
  const { readyMembers, pendingCount } = React.useMemo(() => {
    const ready: TeamMemberSummary[] = [];
    let pending = 0;

    for (const sub of subscriptions) {
      if (!sub.enabled) continue;
      if (sub.routeMode === 'pool') {
        for (const m of sub.poolMembers || []) {
          if (m.enabled === false) continue;
          if (convId && m.conversationId === convId) continue;
          const isEphem = m.windowMode === 'ephemeral' && !m.conversationId;
          const isReady = Boolean(m.conversationId) || isEphem;
          const isBinding =
            bindingWait?.subscriptionId === sub.id && bindingWait.memberId === m.memberId;
          if (isReady) {
            ready.push({
              key: `${sub.id}:${m.memberId}`,
              label: m.unit,
              sub,
              member: m,
              ready: true,
              convId: m.conversationId,
              isEphemeral: isEphem,
              isBinding,
            });
          } else {
            pending += 1;
          }
        }
      } else {
        if (convId && sub.conversationId === convId) continue;
        const isEphem = sub.routeMode === 'ephemeral';
        const isOtherReady = sub.routeMode === 'active-pane' || sub.routeMode === 'notify-only';
        const isReady = Boolean(sub.conversationId) || isEphem || isOtherReady;
        const isBinding = bindingWait?.subscriptionId === sub.id && !bindingWait.memberId;
        if (isReady) {
          ready.push({
            key: sub.id,
            label: sub.name,
            sub,
            ready: true,
            convId: sub.conversationId,
            isEphemeral: isEphem,
            isBinding,
          });
        } else {
          pending += 1;
        }
      }
    }

    return { readyMembers: ready, pendingCount: pending };
  }, [subscriptions, convId, bindingWait]);

  const buildMenuGroups = () => {
    const groups: Array<{
      sub: SubscriptionConfig;
      roleTarget?: BindWindowTarget;
      members?: Array<{ unit: string; target: BindWindowTarget; statusHint: string }>;
    }> = [];

    for (const sub of subscriptions) {
      if (sub.routeMode === 'active-pane' || sub.routeMode === 'notify-only') continue;
      if (sub.routeMode === 'pool') {
        const members = (sub.poolMembers || [])
          .filter((m) => m.conversationId !== convId)
          .map((m) => ({
            unit: m.unit,
            target: buildMemberBindTarget(sub, m),
            statusHint: m.conversationId
              ? conversationTitles?.[m.conversationId] || '已绑其他窗口'
              : m.windowMode === 'ephemeral'
                ? '自动新开'
                : '待绑定',
          }));
        if (members.length > 0) {
          groups.push({ sub, members });
        }
      } else if (sub.conversationId !== convId) {
        groups.push({ sub, roleTarget: buildRoleBindTarget(sub) });
      }
    }
    return groups;
  };

  const menuGroups = convId ? buildMenuGroups() : [];
  const visibleAvatars = readyMembers.slice(0, 4);
  const overflowCount = Math.max(0, readyMembers.length - 4);

  const handleSelectTarget = (to: BindWindowTarget) => {
    if (currentTarget) {
      setPendingSwitch({ from: currentTarget, to });
    } else {
      setWorking(true);
      Promise.resolve(onSwitchRole(null, to)).finally(() => setWorking(false));
    }
  };

  return (
    <>
      <div className="flex items-center gap-3 border-b border-border px-3 py-2.5">
        {/* Left: Current Window Identity */}
        {!convId ? (
          <button
            type="button"
            disabled={identifying}
            onClick={onIdentify}
            className="-m-1 flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-md p-1 text-left transition-colors hover:bg-muted/50 disabled:cursor-default disabled:opacity-70"
          >
            <RoleAvatar label="?" role="custom" size="lg" dashed />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                {identifying && <Spinner className="h-3 w-3 shrink-0 text-primary" />}
                <span className="truncate">
                  {identifying ? '识别本窗口中...' : '尚未识别本窗口'}
                </span>
              </div>
              <div className="truncate text-[11px] text-muted-foreground">
                点击后由当前对话自报身份
              </div>
            </div>
          </button>
        ) : (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                disabled={working}
                className="-m-1 flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-md p-1 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {primary ? (
                  <>
                    <RoleAvatar
                      label={primary.member?.unit || primary.sub.name}
                      role={primary.sub.role}
                      size="lg"
                      status={primaryAvatarStatus}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="text-[10px] leading-none text-muted-foreground">本窗口</div>
                      <div className="mt-0.5 flex items-center gap-1">
                        <span className="truncate text-sm font-semibold leading-tight text-foreground">
                          {primary.label}
                        </span>
                        <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
                      </div>
                      <div className="mt-0.5 truncate text-[11px] leading-tight text-muted-foreground">
                        {windowTitle}
                      </div>
                    </div>
                  </>
                ) : (
                  <>
                    <RoleAvatar label="+" role="custom" size="lg" dashed />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1">
                        <span className="truncate text-xs font-medium text-foreground">
                          本窗口未承担角色
                        </span>
                        <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
                      </div>
                      <div className="truncate text-[11px] text-muted-foreground">
                        点击选择角色
                      </div>
                    </div>
                  </>
                )}
              </button>
            </DropdownMenuTrigger>

            <DropdownMenuContent align="start" className="max-h-80 w-64 overflow-y-auto">
              <DropdownMenuLabel>切换本窗口角色</DropdownMenuLabel>
              {menuGroups.length === 0 ? (
                <DropdownMenuItem disabled>暂无其他可切换角色</DropdownMenuItem>
              ) : (
                menuGroups.map((group, idx) =>
                  group.members ? (
                    <React.Fragment key={group.sub.id}>
                      {idx > 0 && <DropdownMenuSeparator />}
                      <DropdownMenuLabel>{group.sub.name}</DropdownMenuLabel>
                      {group.members.map((m) => (
                        <DropdownMenuItem
                          key={m.target.memberId}
                          className="justify-between pl-4"
                          onSelect={() => handleSelectTarget(m.target)}
                        >
                          <span className="truncate font-medium">{m.unit}</span>
                          <span className="ml-2 shrink-0 text-[10px] text-muted-foreground">
                            {m.statusHint}
                          </span>
                        </DropdownMenuItem>
                      ))}
                    </React.Fragment>
                  ) : group.roleTarget ? (
                    <DropdownMenuItem
                      key={group.sub.id}
                      className="justify-between"
                      onSelect={() => handleSelectTarget(group.roleTarget!)}
                    >
                      <span className="truncate font-medium">{group.sub.name}</span>
                      <span className="ml-2 shrink-0 text-[10px] text-muted-foreground">
                        {group.sub.conversationId
                          ? conversationTitles?.[group.sub.conversationId] || '已绑其他窗口'
                          : group.sub.routeMode === 'ephemeral'
                            ? '自动新开'
                            : '待绑定'}
                      </span>
                    </DropdownMenuItem>
                  ) : null
                )
              )}

              <DropdownMenuSeparator />

              {primary && currentTarget && (
                <>
                  <DropdownMenuItem onSelect={() => onOpenRoleDetail(primary.sub)}>
                    查看角色详情
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className="text-destructive focus:text-destructive"
                    onSelect={() => setPendingUnbind(currentTarget)}
                  >
                    解除绑定
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                </>
              )}

              <DropdownMenuItem
                disabled={identifying}
                className="justify-between"
                onSelect={() => onIdentify()}
              >
                <span>{identifying ? '重新识别中...' : '重新识别本窗口'}</span>
                {thisWindow.source === 'identified' && (
                  <span className="ml-2 shrink-0 text-[10px] text-muted-foreground">
                    识别于 {formatTimeAgo(thisWindow.identifiedAt)}
                  </span>
                )}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}

        {/* Right: Team Ready Avatars + Pending Count + Team Manager */}
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {visibleAvatars.length > 0 && (
            <div className="flex items-center -space-x-1.5">
              {visibleAvatars.map((item) => {
                const desc =
                  item.sub.description || ROLE_DESC_FALLBACK[item.sub.role] || '协作角色';
                const bindInfo = item.isEphemeral
                  ? '自动新开窗口'
                  : item.convId
                    ? `窗口: ${conversationTitles?.[item.convId] || item.convId.slice(0, 8)}`
                    : item.sub.routeMode === 'active-pane'
                      ? '当前侧栏认领'
                      : '仅桌面通知';

                return (
                  <Popover
                    key={item.key}
                    open={openPopoverKey === item.key}
                    onOpenChange={(open) => setOpenPopoverKey(open ? item.key : '')}
                  >
                    <PopoverTrigger asChild>
                      <button
                        type="button"
                        aria-label={item.label}
                        className="cursor-pointer rounded-full ring-2 ring-background transition-transform hover:z-10 hover:scale-105 focus-visible:outline-none focus-visible:ring-ring"
                      >
                        <RoleAvatar
                          label={item.label}
                          role={item.sub.role}
                          size="md"
                          status={item.isBinding ? 'binding' : 'ready'}
                        />
                      </button>
                    </PopoverTrigger>
                    <PopoverContent align="end" className="w-64 space-y-2.5 p-3 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <RoleAvatar label={item.label} role={item.sub.role} size="sm" />
                          <span className="truncate font-semibold">{item.label}</span>
                        </div>
                        <Badge variant="success" className="shrink-0">
                          已就位
                        </Badge>
                      </div>
                      <p className="line-clamp-3 text-[11px] leading-relaxed text-muted-foreground">
                        {desc}
                      </p>
                      <div className="truncate rounded bg-muted/50 px-2 py-1 text-[11px] text-muted-foreground">
                        {bindInfo}
                      </div>
                      <div className="flex justify-end">
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() => {
                            setOpenPopoverKey('');
                            onOpenRoleDetail(item.sub);
                          }}
                        >
                          详情与设置
                        </Button>
                      </div>
                    </PopoverContent>
                  </Popover>
                );
              })}
              {overflowCount > 0 && (
                <button
                  type="button"
                  onClick={onOpenTeam}
                  title={`还有 ${overflowCount} 个已就位成员`}
                  className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full bg-muted text-[10px] font-semibold text-muted-foreground ring-2 ring-background hover:bg-muted/80"
                >
                  +{overflowCount}
                </button>
              )}
            </div>
          )}

          {pendingCount > 0 && (
            <button type="button" onClick={onOpenTeam} className="shrink-0 cursor-pointer">
              <Badge variant="warning" className="whitespace-nowrap">
                {pendingCount} 待绑定
              </Badge>
            </button>
          )}

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7 shrink-0"
                onClick={onOpenTeam}
                aria-label="管理团队"
              >
                <Users className="h-3.5 w-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>管理团队</TooltipContent>
          </Tooltip>
        </div>
      </div>

      {/* Switch Role Confirm Dialog */}
      <AlertDialog
        open={Boolean(pendingSwitch)}
        onOpenChange={(open) => !open && setPendingSwitch(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>切换本窗口角色？</AlertDialogTitle>
            <AlertDialogDescription>
              本窗口将从「{pendingSwitch?.from.label}」切换为「{pendingSwitch?.to.label}」，「
              {pendingSwitch?.from.label}」将变为待绑定
              {pendingSwitch?.to.currentConvId
                ? `，「${pendingSwitch?.to.label}」原绑定的窗口将被解除`
                : ''}
              。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (!pendingSwitch) return;
                const pair = pendingSwitch;
                setPendingSwitch(null);
                setWorking(true);
                Promise.resolve(onSwitchRole(pair.from, pair.to)).finally(() =>
                  setWorking(false)
                );
              }}
            >
              确认切换
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Unbind Confirm Dialog */}
      <AlertDialog
        open={Boolean(pendingUnbind)}
        onOpenChange={(open) => !open && setPendingUnbind(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>解除本窗口绑定？</AlertDialogTitle>
            <AlertDialogDescription>
              解除后「{pendingUnbind?.label}」将变为待绑定状态，不再向当前对话派发新任务。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (!pendingUnbind) return;
                const target = pendingUnbind;
                setPendingUnbind(null);
                setWorking(true);
                Promise.resolve(onUnbind(target)).finally(() => setWorking(false));
              }}
            >
              确认解除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
