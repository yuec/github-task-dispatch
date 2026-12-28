import { ChevronRight, MessageCircle, Plus, Users } from 'lucide-react';
import type {
  BindingWaitState,
  BindWindowTarget,
  ChannelAccountConfig,
  ChannelCursorInfo,
  ChannelRuntimeStatus,
  GithubAccountAuthEntry,
  GithubAccountConfig,
  HostRuntimeItem,
  IdentityMismatchEntry,
  PendingRebindRecord,
  RepoConfig,
  SubscriptionConfig,
} from '@/types';
import {
  buildMemberBindTarget,
  buildRoleBindTarget,
  filterMismatchesForRole,
  getControlChannelHealth,
  getRoleReadiness,
  isBoundToLocalWindow,
  isMemberWindowBound,
  isRoleWindowBound,
  listRepoIdentityMismatches,
  resolveEffectiveGithubAccount,
  resolveRoleBotAvatar,
  type ThisWindowInfo,
} from '@/lib/status';
import { resolveRoleHostDisplay, summarizePendingRebindsForRole } from '@/lib/binding-status';
import { cn } from '@/lib/utils';
import { RoleAvatar, type AvatarStatus } from '@/components/RoleAvatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from '@/components/ui/item';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Spinner } from '@/components/ui/spinner';

interface TeamSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  subscriptions: SubscriptionConfig[];
  repoConfig?: RepoConfig | null;
  githubAccounts?: GithubAccountConfig[];
  githubAccountsAuth?: Record<string, GithubAccountAuthEntry>;
  defaultAuth?: { ok: boolean; login: string; error: string };
  identityMismatches?: Record<string, IdentityMismatchEntry>;
  bindingWait: BindingWaitState | null;
  thisWindow: ThisWindowInfo;
  thisWindowHasRole: boolean;
  conversationTitles: Record<string, string>;
  channelCursors?: ChannelCursorInfo[];
  channelRuntimeStatus?: Record<string, ChannelRuntimeStatus>;
  channelAccounts?: ChannelAccountConfig[];
  channelAccountAvatars?: Record<string, string>;
  hostRuntimes?: HostRuntimeItem[];
  pendingRebinds?: PendingRebindRecord[];
  controlNodeId?: string;
  centerNodeId?: string;
  centerHostId?: string;
  localNodeId?: string;
  localHostId?: string;
  controlOnline?: boolean;
  isThinClient?: boolean;
  readonly?: boolean;
  onBindThisWindow: (to: BindWindowTarget) => Promise<void> | void;
  onOpenBindDialog: (target: BindWindowTarget) => void;
  onOpenRoleDetail: (sub: SubscriptionConfig) => void;
  onOpenHumanChannel?: (sub: SubscriptionConfig) => void;
  onOpenCreateCustom: () => void;
}

function toAvatarStatus(state: string): AvatarStatus {
  if (state === 'ready' || state === 'needs_bind' || state === 'binding') {
    return state;
  }
  return 'none';
}

export function TeamSheet({
  open,
  onOpenChange,
  subscriptions,
  repoConfig = null,
  githubAccounts = [],
  githubAccountsAuth = {},
  defaultAuth,
  identityMismatches = {},
  bindingWait,
  thisWindow,
  thisWindowHasRole,
  conversationTitles,
  channelCursors = [],
  channelRuntimeStatus = {},
  channelAccounts = [],
  channelAccountAvatars = {},
  hostRuntimes = [],
  pendingRebinds = [],
  controlNodeId = '',
  centerNodeId = '',
  centerHostId = '',
  localNodeId = '',
  localHostId = '',
  controlOnline,
  isThinClient = false,
  readonly = false,
  onBindThisWindow,
  onOpenBindDialog,
  onOpenRoleDetail,
  onOpenHumanChannel,
  onOpenCreateCustom,
}: TeamSheetProps) {
  const convId = thisWindow.convId;
  const effectiveCenterNodeId = centerNodeId || controlNodeId || '';
  const targetCtx = { centerNodeId: effectiveCenterNodeId, controlOnline };
  const repoMismatchList = listRepoIdentityMismatches(identityMismatches);

  const getWindowDestination = (sub: SubscriptionConfig, ready: number, total: number): string => {
    if (sub.routeMode === 'pool') {
      return `${ready}/${total} 个成员已就绪`;
    }
    if (sub.routeMode === 'ephemeral') {
      return '自动新开窗口';
    }
    if (sub.routeMode === 'active-pane') {
      return '当前侧栏认领';
    }
    if (sub.routeMode === 'notify-only') {
      return '仅桌面通知';
    }
    if (sub.conversationId) {
      const title = conversationTitles?.[sub.conversationId] || sub.conversationId.slice(0, 8);
      return `窗口: ${title}`;
    }
    if (isRoleWindowBound(sub)) {
      return '固定窗口（远端节点）';
    }
    return '待绑定窗口';
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent>
        <SheetHeader>
          <SheetTitle>团队成员</SheetTitle>
          <SheetDescription>本仓库的全部角色与窗口去向，点击查看详情与设置</SheetDescription>
        </SheetHeader>

        <SheetBody>
          {subscriptions.length === 0 ? (
            <EmptyState
              icon={<Users className="h-7 w-7" />}
              title="尚未配置协作角色"
              description="点击下方按钮添加一个自定义角色。"
            />
          ) : (
            <ItemGroup>
              {subscriptions.map((sub) => {
                const readiness = getRoleReadiness(sub, bindingWait, hostRuntimes, targetCtx);
                const hostDisplay = resolveRoleHostDisplay({
                  sub,
                  centerNodeId: effectiveCenterNodeId,
                  centerHostId,
                  hostRuntimes,
                  controlOnline,
                });
                const pendingSummary = summarizePendingRebindsForRole(pendingRebinds, sub.id);
                const chHealth =
                  sub.role === 'control'
                    ? getControlChannelHealth(
                        sub,
                        channelCursors,
                        channelRuntimeStatus,
                        channelAccounts
                      )
                    : null;
                const isThisWindow = Boolean(
                  sub.routeMode !== 'ephemeral' &&
                    sub.routeMode !== 'active-pane' &&
                    sub.routeMode !== 'notify-only' &&
                    (sub.routeMode === 'pool'
                      ? (sub.poolMembers || []).some((m) =>
                          isBoundToLocalWindow(
                            {
                              conversationId: m.conversationId,
                              boundNodeId: m.boundNodeId || sub.boundNodeId,
                              boundHostId: m.boundHostId || sub.boundHostId,
                              hostId: m.hostId || sub.hostId,
                            },
                            convId,
                            localNodeId,
                            isThinClient,
                            localHostId
                          )
                        )
                      : isBoundToLocalWindow(sub, convId, localNodeId, isThinClient, localHostId))
                );
                const destination = getWindowDestination(sub, readiness.ready, readiness.total);
                const roleEff = resolveEffectiveGithubAccount({
                  repoConfig,
                  subscription: sub,
                  githubAccounts,
                  githubAccountsAuth,
                  defaultAuth,
                });
                const roleMismatches = filterMismatchesForRole(repoMismatchList, sub);

                return (
                  <Item
                    key={sub.id}
                    onClick={() => {
                      onOpenChange(false);
                      onOpenRoleDetail(sub);
                    }}
                  >
                    <ItemMedia>
                      <RoleAvatar
                        label={sub.name}
                        role={sub.role}
                        size="sm"
                        status={toAvatarStatus(readiness.state)}
                        imageUrl={resolveRoleBotAvatar(sub, channelAccountAvatars)}
                      />
                    </ItemMedia>

                    <ItemContent>
                      <ItemTitle className="flex-wrap">
                        <span className="truncate font-semibold">{sub.name}</span>
                        {isThisWindow && (
                          <Badge variant="info" className="shrink-0">
                            本窗口
                          </Badge>
                        )}
                        <Badge
                          variant={readiness.variant}
                          className={cn('shrink-0', readiness.state === 'binding' && 'animate-pulse')}
                        >
                          {readiness.state === 'binding' && <Spinner className="h-2.5 w-2.5" />}
                          <span>{readiness.label}</span>
                        </Badge>
                        {hostDisplay.label && (
                          <Badge
                            variant={hostDisplay.offline ? 'warning' : 'outline'}
                            data-target-host={hostDisplay.label}
                            data-target-offline={hostDisplay.offline ? 'true' : undefined}
                            className="max-w-full min-w-0 shrink-0 overflow-hidden font-mono text-[10px]"
                          >
                            <span className="min-w-0 truncate">
                              {hostDisplay.offline ? `离线: ${hostDisplay.label}` : hostDisplay.label}
                            </span>
                          </Badge>
                        )}
                        {pendingSummary.label && (
                          <Badge
                            variant="info"
                            title={pendingSummary.label}
                            data-pending-rebind={pendingSummary.label}
                            className="max-w-full min-w-0 shrink-0 overflow-hidden text-[10px]"
                          >
                            <span className="min-w-0 truncate">{pendingSummary.label}</span>
                          </Badge>
                        )}
                        {roleEff.authFailed ? (
                          <Badge variant="destructive" className="shrink-0">
                            鉴权失效
                          </Badge>
                        ) : roleMismatches.length > 0 ? (
                          <Badge variant="destructive" className="shrink-0">
                            串号告警
                          </Badge>
                        ) : roleEff.login && (githubAccounts.length > 0 || roleEff.scope !== 'default') ? (
                          <Badge variant="outline" className="shrink-0 font-mono">
                            @{roleEff.login}
                          </Badge>
                        ) : null}
                      </ItemTitle>

                      <ItemDescription>
                        {chHealth?.enabled && (
                          <span
                            className={cn(
                              'mr-1.5 inline-flex items-center gap-1 font-medium',
                              chHealth.healthState === 'error'
                                ? 'text-destructive'
                                : 'text-foreground/80'
                            )}
                          >
                            <span
                              className={cn(
                                'h-1.5 w-1.5 shrink-0 rounded-full',
                                chHealth.healthState === 'error'
                                  ? 'bg-destructive'
                                  : chHealth.healthState === 'reconnecting'
                                    ? 'bg-amber-500'
                                    : 'bg-emerald-500'
                              )}
                            />
                            <span className="font-mono">
                              {chHealth.healthState === 'error'
                                ? `${chHealth.channelDisplay} (异常)`
                                : chHealth.channelDisplay}
                            </span>
                          </span>
                        )}
                        <span>{destination}</span>
                      </ItemDescription>
                    </ItemContent>

                    <ItemActions>
                      {sub.role === 'control' && onOpenHumanChannel && (
                        <Button
                          size="xs"
                          variant="ghost"
                          title="配置外部沟通渠道"
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenChange(false);
                            onOpenHumanChannel(sub);
                          }}
                        >
                          <MessageCircle className="h-3.5 w-3.5" />
                          <span>{chHealth?.enabled ? '渠道' : '接 Slack'}</span>
                        </Button>
                      )}
                      {readiness.state === 'needs_bind' ? (
                        (() => {
                          const isDirectBindThisWindow =
                            sub.routeMode === 'per-role' && !thisWindowHasRole;
                          const pendingMember =
                            sub.routeMode === 'pool'
                              ? (sub.poolMembers || []).find(
                                  (m) =>
                                    m.enabled !== false &&
                                    m.windowMode !== 'ephemeral' &&
                                    !isMemberWindowBound(m)
                                )
                              : undefined;
                          const isDialogBind =
                            (sub.routeMode === 'per-role' && thisWindowHasRole) ||
                            (sub.routeMode === 'pool' && Boolean(pendingMember));
                          const actionLabel = isDirectBindThisWindow
                            ? '绑本窗口'
                            : isDialogBind
                              ? '绑定'
                              : '去设置';

                          return (
                            <Button
                              size="xs"
                              disabled={readonly}
                              onClick={(e) => {
                                e.stopPropagation();
                                onOpenChange(false);
                                if (isDirectBindThisWindow) {
                                  void onBindThisWindow(buildRoleBindTarget(sub));
                                } else if (sub.routeMode === 'per-role') {
                                  onOpenBindDialog(buildRoleBindTarget(sub));
                                } else if (pendingMember) {
                                  onOpenBindDialog(buildMemberBindTarget(sub, pendingMember));
                                } else {
                                  onOpenRoleDetail(sub);
                                }
                              }}
                            >
                              {actionLabel}
                            </Button>
                          );
                        })()
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                      )}
                    </ItemActions>
                  </Item>
                );
              })}
            </ItemGroup>
          )}
        </SheetBody>

        <SheetFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={readonly}
            className="w-full"
            onClick={() => {
              onOpenChange(false);
              onOpenCreateCustom();
            }}
          >
            <Plus className="h-3.5 w-3.5" />
            <span>新增自定义角色</span>
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
