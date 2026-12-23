import * as React from 'react';
import { ChevronDown, MessageCircle, Settings } from 'lucide-react';
import type {
  BindingWaitState,
  BindWindowTarget,
  ChannelAccountConfig,
  ChannelCursorInfo,
  ChannelRuntimeStatus,
  PoolMemberConfig,
  SubscriptionConfig,
} from '@/types';
import {
  buildMemberBindTarget,
  buildRoleBindTarget,
  findWindowAssignments,
  getControlChannelHealth,
  getRoleReadiness,
  resolveRoleBotAccount,
  resolveRoleBotAvatar,
  type ThisWindowInfo,
} from '@/lib/status';
import { cn, formatTimeAgo, ROLE_DESC_FALLBACK } from '@/lib/utils';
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
  identifySlow?: boolean;
  channelCursors?: ChannelCursorInfo[];
  channelRuntimeStatus?: Record<string, ChannelRuntimeStatus>;
  channelAccounts?: ChannelAccountConfig[];
  channelAccountAvatars?: Record<string, string>;
  onIdentify: () => void;
  onSwitchRole: (from: BindWindowTarget | null, to: BindWindowTarget) => Promise<void> | void;
  onUnbind: (target: BindWindowTarget) => Promise<void> | void;
  onOpenRoleDetail: (sub: SubscriptionConfig) => void;
  onOpenHumanChannel: (sub: SubscriptionConfig) => void;
  onOpenTeam: () => void;
}

interface TeamMemberSummary {
  key: string;
  label: string;
  sub: SubscriptionConfig;
  member?: PoolMemberConfig;
  convId: string;
  isEphemeral: boolean;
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
  identifySlow = false,
  channelCursors = [],
  channelRuntimeStatus = {},
  channelAccounts = [],
  channelAccountAvatars = {},
  onIdentify,
  onSwitchRole,
  onUnbind,
  onOpenRoleDetail,
  onOpenHumanChannel,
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

  const primaryChannelHealth = React.useMemo(
    () =>
      primary?.sub.role === 'control'
        ? getControlChannelHealth(
            primary.sub,
            channelCursors,
            channelRuntimeStatus,
            channelAccounts
          )
        : null,
    [primary, channelCursors, channelRuntimeStatus, channelAccounts]
  );

  const primaryBotAccount = primary ? resolveRoleBotAccount(primary.sub, channelAccounts) : null;
  const primaryBotAvatar = primary ? resolveRoleBotAvatar(primary.sub, channelAccountAvatars) : '';
  const primaryBotIdText = primaryBotAccount?.botId || primaryBotAccount?.accountId || '';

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
          if (isReady) {
            ready.push({
              key: `${sub.id}:${m.memberId}`,
              label: m.unit,
              sub,
              member: m,
              convId: m.conversationId,
              isEphemeral: isEphem,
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
        if (isReady) {
          ready.push({
            key: sub.id,
            label: sub.name,
            sub,
            convId: sub.conversationId,
            isEphemeral: isEphem,
          });
        } else {
          pending += 1;
        }
      }
    }

    ready.sort((a, b) => {
      const aCtrl = a.sub.role === 'control' ? 0 : 1;
      const bCtrl = b.sub.role === 'control' ? 0 : 1;
      return aCtrl - bCtrl;
    });

    return { readyMembers: ready, pendingCount: pending };
  }, [subscriptions, convId]);

  const buildMenuGroups = () => {
    const groups: Array<{
      sub: SubscriptionConfig;
      roleTarget?: BindWindowTarget;
      members?: Array<{ unit: string; target: BindWindowTarget; statusHint: string }>;
    }> = [];

    for (const sub of subscriptions) {
      if (!sub.enabled) continue;
      if (sub.routeMode === 'active-pane' || sub.routeMode === 'notify-only') continue;
      if (sub.routeMode === 'pool') {
        const members = (sub.poolMembers || [])
          .filter((m) => m.enabled !== false && m.conversationId !== convId)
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

  const [isNarrowWidth, setIsNarrowWidth] = React.useState(false);
  React.useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 440px)');
    const update = () => setIsNarrowWidth(Boolean(mq.matches));
    update();
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', update);
      return () => mq.removeEventListener('change', update);
    }
    if (typeof mq.addListener === 'function') {
      mq.addListener(update);
      return () => mq.removeListener(update);
    }
  }, []);

  const menuGroups = convId ? buildMenuGroups() : [];
  const maxVisibleAvatars =
    isNarrowWidth || (primary && primaryChannelHealth?.enabled) ? 2 : 3;
  const visibleAvatars = readyMembers.slice(0, maxVisibleAvatars);
  const overflowCount = Math.max(0, readyMembers.length - maxVisibleAvatars);

  const handleSelectTarget = (to: BindWindowTarget) => {
    if (currentTarget) {
      setPendingSwitch({ from: currentTarget, to });
    } else {
      setWorking(true);
      Promise.resolve(onSwitchRole(null, to)).finally(() => setWorking(false));
    }
  };

  const manageTeamButton = (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="relative h-7 w-7 shrink-0"
          onClick={onOpenTeam}
          aria-label={
            pendingCount > 0 ? `管理团队（${pendingCount} 个待绑定）` : '管理团队'
          }
        >
          <Settings className="h-3.5 w-3.5" />
          {pendingCount > 0 && (
            <span className="absolute -top-0.5 -right-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500 px-1 text-[10px] font-semibold leading-none text-white ring-2 ring-background">
              {pendingCount}
            </span>
          )}
        </Button>
      </TooltipTrigger>
      <TooltipContent>
        {pendingCount > 0 ? `管理团队（${pendingCount} 个待绑定）` : '管理团队'}
      </TooltipContent>
    </Tooltip>
  );

  return (
    <>
      <div
        role="region"
        aria-label="当前窗口身份与团队"
        className={cn(
          'flex shrink-0 items-center gap-2 border-b px-3 py-1.5',
          !convId
            ? 'border-primary/25 bg-primary/[0.06]'
            : 'border-border bg-muted/25'
        )}
      >
        {/* Left: Current Window Identity */}
        {!convId ? (
          <>
            <button
              type="button"
              disabled={identifying}
              onClick={onIdentify}
              className="-m-1 flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-md p-1 text-left transition-colors hover:bg-primary/[0.08] disabled:cursor-default disabled:opacity-75"
            >
              <RoleAvatar role="custom" size="lg" dashed dashedIcon="radar" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-semibold leading-tight text-foreground">
                  尚未识别本窗口
                </div>
                <div className="mt-0.5 truncate text-[11px] leading-tight text-muted-foreground">
                  {identifying && identifySlow
                    ? '当前模型耗时较长，完成后将自动刷新进入'
                    : '点击自报身份'}
                </div>
              </div>
            </button>

            <div className="ml-auto flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                disabled={identifying}
                onClick={onIdentify}
                className="shrink-0"
              >
                {identifying ? (
                  <>
                    <Spinner className="h-3 w-3" />
                    <span>识别中...</span>
                  </>
                ) : (
                  '识别本窗口'
                )}
              </Button>
              {manageTeamButton}
            </div>
          </>
        ) : (
          <>
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    disabled={working}
                    className={cn(
                      '-m-1 flex min-w-0 cursor-pointer items-center gap-2.5 rounded-md p-1 text-left transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      !(primary && primaryChannelHealth?.enabled) && 'flex-1'
                    )}
                  >
                    {primary ? (
                      <>
                        <RoleAvatar
                          role={primary.sub.role}
                          size="lg"
                          status={primaryAvatarStatus}
                          imageUrl={primaryBotAvatar}
                          label={primary.label}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1">
                            <span className="truncate text-[13px] font-semibold leading-tight text-foreground">
                              {primary.label}
                            </span>
                            <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
                          </div>
                          <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] leading-tight text-muted-foreground">
                            <span className="truncate">{windowTitle}</span>
                          </div>
                        </div>
                      </>
                    ) : (
                      <>
                        <RoleAvatar role="custom" size="lg" dashed dashedIcon="plus" />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1">
                            <span className="truncate text-[13px] font-semibold leading-tight text-foreground">
                              本窗口未承担角色
                            </span>
                            <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
                          </div>
                          <div className="mt-0.5 truncate text-[11px] leading-tight text-muted-foreground">
                            点击选择角色
                          </div>
                        </div>
                      </>
                    )}
                  </button>
                </DropdownMenuTrigger>

                <DropdownMenuContent
                  side="bottom"
                  align="start"
                  sideOffset={6}
                  className="max-h-80 w-64 overflow-y-auto"
                >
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
                      {primary.sub.role === 'control' && (
                        <DropdownMenuItem
                          className="justify-between"
                          onSelect={() => onOpenHumanChannel(primary.sub)}
                        >
                          <span className="flex items-center gap-1.5">
                            <MessageCircle className="h-3.5 w-3.5 text-muted-foreground" />
                            <span>外部沟通渠道</span>
                          </span>
                          {primaryChannelHealth?.enabled ? (
                            <span
                              className={cn(
                                'ml-2 flex max-w-[108px] items-center gap-1 text-[10px]',
                                primaryChannelHealth.healthState === 'error'
                                  ? 'font-medium text-destructive'
                                  : 'text-muted-foreground'
                              )}
                            >
                              <span
                                className={cn(
                                  'h-1.5 w-1.5 shrink-0 rounded-full',
                                  primaryChannelHealth.healthState === 'error'
                                    ? 'bg-destructive'
                                    : primaryChannelHealth.healthState === 'reconnecting'
                                      ? 'bg-amber-500'
                                      : 'bg-emerald-500'
                                )}
                              />
                              <span className="truncate font-mono">
                                {primaryChannelHealth.healthState === 'error'
                                  ? '连接异常'
                                  : primaryChannelHealth.channelDisplay}
                              </span>
                            </span>
                          ) : (
                            <span className="ml-2 shrink-0 text-[10px] text-muted-foreground">
                              未配置
                            </span>
                          )}
                        </DropdownMenuItem>
                      )}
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

              {primary && primaryChannelHealth?.enabled && (
                <button
                  type="button"
                  onClick={() => onOpenHumanChannel(primary.sub)}
                  title={`${primaryChannelHealth.providerLabel} ${primaryChannelHealth.channelDisplay} (${primaryChannelHealth.statusLabel})${primaryBotIdText ? ` | Bot ID: ${primaryBotIdText}` : ''}${primaryChannelHealth.errorText ? `: ${primaryChannelHealth.errorText}` : ''}`}
                  aria-label={
                    primaryChannelHealth.healthState === 'error'
                      ? 'Slack 异常，点击打开渠道设置'
                      : `Slack 渠道 ${primaryChannelHealth.channelDisplay}，点击打开渠道设置`
                  }
                  className={cn(
                    'inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    primaryChannelHealth.healthState === 'error'
                      ? 'bg-destructive/10 text-destructive hover:bg-destructive/15'
                      : 'text-foreground/80 hover:bg-muted'
                  )}
                >
                  <span
                    className={cn(
                      'h-1.5 w-1.5 shrink-0 rounded-full',
                      primaryChannelHealth.healthState === 'error'
                        ? 'bg-destructive'
                        : primaryChannelHealth.healthState === 'reconnecting'
                          ? 'bg-amber-500'
                          : 'bg-emerald-500'
                    )}
                  />
                  <span className="max-w-[64px] truncate font-mono sm:max-w-[96px]">
                    {primaryChannelHealth.healthState === 'error'
                      ? 'Slack 异常'
                      : primaryChannelHealth.channelDisplay}
                  </span>
                </button>
              )}
            </div>

            {/* Right: Team Ready Role Icons + Gear Manager */}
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

                    const itemBotAvatar = resolveRoleBotAvatar(item.sub, channelAccountAvatars);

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
                              role={item.sub.role}
                              size="md"
                              status="none"
                              imageUrl={itemBotAvatar}
                              label={item.label}
                            />
                          </button>
                        </PopoverTrigger>
                        <PopoverContent
                          side="bottom"
                          align="end"
                          sideOffset={6}
                          className="w-64 space-y-2.5 p-3 text-xs"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-2">
                              <RoleAvatar
                                role={item.sub.role}
                                size="sm"
                                imageUrl={itemBotAvatar}
                                label={item.label}
                              />
                              <span className="truncate font-semibold">{item.label}</span>
                            </div>
                            <Badge
                              variant={
                                item.sub.routeMode === 'active-pane' ||
                                item.sub.routeMode === 'notify-only'
                                  ? 'secondary'
                                  : 'success'
                              }
                              className="shrink-0"
                            >
                              {item.sub.routeMode === 'active-pane'
                                ? '侧栏认领'
                                : item.sub.routeMode === 'notify-only'
                                  ? '仅通知'
                                  : '已就位'}
                            </Badge>
                          </div>
                          <p className="line-clamp-3 text-[11px] leading-relaxed text-muted-foreground">
                            {desc}
                          </p>
                          <div className="truncate rounded bg-muted/50 px-2 py-1 text-[11px] text-muted-foreground">
                            {bindInfo}
                          </div>
                          {item.sub.role === 'control' && (() => {
                            const itemChHealth = getControlChannelHealth(
                              item.sub,
                              channelCursors,
                              channelRuntimeStatus,
                              channelAccounts
                            );
                            const itemBotId =
                              itemChHealth.account?.botId ||
                              itemChHealth.account?.accountId ||
                              '';
                            return (
                              <div className="space-y-1">
                                <div className="flex items-center justify-between gap-2 rounded border border-border bg-muted/30 px-2 py-1 text-[11px]">
                                  <span className="flex items-center gap-1 text-muted-foreground">
                                    <MessageCircle className="h-3 w-3 shrink-0" />
                                    <span>外部渠道</span>
                                  </span>
                                  {itemChHealth.enabled ? (
                                    <span
                                      className={cn(
                                        'flex min-w-0 items-center gap-1 font-medium',
                                        itemChHealth.healthState === 'error'
                                          ? 'text-destructive'
                                          : 'text-foreground'
                                      )}
                                    >
                                      <span
                                        className={cn(
                                          'h-1.5 w-1.5 shrink-0 rounded-full',
                                          itemChHealth.healthState === 'error'
                                            ? 'bg-destructive'
                                            : itemChHealth.healthState === 'reconnecting'
                                              ? 'bg-amber-500'
                                              : 'bg-emerald-500'
                                        )}
                                      />
                                      <span className="truncate font-mono">
                                        {itemChHealth.healthState === 'error'
                                          ? '连接异常'
                                          : itemChHealth.channelDisplay}
                                      </span>
                                    </span>
                                  ) : (
                                    <span className="text-muted-foreground">未配置</span>
                                  )}
                                </div>
                                {itemChHealth.enabled && itemChHealth.account && (
                                  <div className="truncate px-0.5 font-mono text-[10px] text-muted-foreground">
                                    Slack Bot: @{itemChHealth.account.accountName || itemChHealth.account.label}
                                    {itemBotId ? ` | ID: ${itemBotId}` : ''}
                                  </div>
                                )}
                              </div>
                            );
                          })()}
                          <div className="flex items-center justify-end gap-1.5">
                            {item.sub.role === 'control' && (
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                onClick={() => {
                                  setOpenPopoverKey('');
                                  onOpenHumanChannel(item.sub);
                                }}
                              >
                                沟通渠道
                              </Button>
                            )}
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
                      className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full bg-muted text-[11px] font-semibold text-muted-foreground ring-2 ring-background hover:bg-muted/80"
                    >
                      +{overflowCount}
                    </button>
                  )}
                </div>
              )}

              {manageTeamButton}
            </div>
          </>
        )}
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
