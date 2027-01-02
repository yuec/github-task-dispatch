import * as React from 'react';
import { AlertCircle, AlertTriangle, Cpu, MessageCircle, Monitor } from 'lucide-react';
import type {
  AgentActiveTask,
  AgentRoleState,
  BindingWaitState,
  BindWindowTarget,
  ChannelAccountConfig,
  GithubAccountAuthEntry,
  GithubAccountConfig,
  HostAdapterInfo,
  HostRuntimeItem,
  IdentityMismatchEntry,
  OccupancyItem,
  PendingRebindRecord,
  RepoConfig,
  RepoLabelInfo,
  SubscriptionConfig,
} from '@/types';
import {
  buildMemberBindTarget,
  buildRoleBindTarget,
  filterMismatchesForRole,
  getRoleReadiness,
  isMemberWindowBound,
  isRoleWindowBound,
  listRepoIdentityMismatches,
  resolveEffectiveGithubAccount,
  resolveRoleBotAccount,
  resolveRoleBotAvatar,
} from '@/lib/status';
import {
  findPendingRebind,
  resolveOldHostLivenessProbe,
  summarizePendingRebindsForRole,
} from '@/lib/binding-status';
import { RoleBindingBadge, RoleReadinessBadge } from '@/components/RoleBindingBadge';
import { describeRoleBindingDisplay, bindingWindowTitle } from '@/lib/role-binding-display';
import { getPerRoleBindGuard, type UnbindConfirmContext } from '@/lib/per-role-bind-guard';
import { PendingRebindBlock } from '@/components/PendingRebindBlock';
import { formatTriggerSummary, ROLE_DESC_FALLBACK } from '@/lib/utils';
import { RoleAvatar } from '@/components/RoleAvatar';
import { cleanupPolicyLabel, EPHEMERAL_GUIDANCE, formatSpecialistTriggerPreview, isEphemeralRole } from '@/lib/ephemeral-specialist';
import { RoleSettingsForm } from '@/components/RoleSettingsForm';
import { UnbindConfirmAlertDialog } from '@/components/UnbindConfirmAlertDialog';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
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
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Spinner } from '@/components/ui/spinner';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

interface RoleDetailSheetProps {
  sub: SubscriptionConfig | null;
  repos: string[];
  repoConfig?: RepoConfig | null;
  allRepoSubs?: SubscriptionConfig[];
  githubAccounts?: GithubAccountConfig[];
  githubAccountsAuth?: Record<string, GithubAccountAuthEntry>;
  defaultAuth?: { ok: boolean; login: string; error: string };
  identityMismatches?: Record<string, IdentityMismatchEntry>;
  occupancies: OccupancyItem[];
  agentStates?: AgentRoleState[];
  conversationTitles: Record<string, string>;
  bindingWait: BindingWaitState | null;
  bindingSlow?: boolean;
  hostInfo?: HostAdapterInfo;
  controlNodeId?: string;
  centerNodeId?: string;
  centerHostId?: string;
  localNodeId?: string;
  controlOnline?: boolean;
  isThinClient?: boolean;
  hostRuntimes?: HostRuntimeItem[];
  availableHostAdapters?: HostAdapterInfo[];
  unbindContext?: UnbindConfirmContext;
  pendingRebinds?: PendingRebindRecord[];
  readonly?: boolean;
  thisWindowConvId?: string;
  channelAccounts?: ChannelAccountConfig[];
  channelAccountAvatars?: Record<string, string>;
  repoLabels?: RepoLabelInfo[];
  loadingRepoLabels?: boolean;
  onRefreshRepoLabels?: () => void;
  activeTab: 'overview' | 'settings';
  onTabChange: (tab: 'overview' | 'settings') => void;
  onClose: () => void;
  onOpenBindDialog: (target: BindWindowTarget) => void;
  onUnbind: (target: BindWindowTarget) => Promise<void> | void;
  onResolvePendingRebind?: (record: PendingRebindRecord, action: 'apply' | 'cancel') => Promise<void> | void;
  onOpenHumanChannel: (sub: SubscriptionConfig) => void;
  onSaveSub: (sub: SubscriptionConfig, opts?: { syncMissingLabels?: boolean }) => Promise<void>;
  onDeleteSub: (subscriptionId: string) => Promise<void>;
}

export function RoleDetailSheet({
  sub,
  repos,
  repoConfig = null,
  allRepoSubs,
  githubAccounts = [],
  githubAccountsAuth = {},
  defaultAuth,
  identityMismatches = {},
  occupancies,
  agentStates,
  conversationTitles,
  bindingWait,
  bindingSlow = false,
  hostInfo,
  controlNodeId = '',
  centerNodeId = '',
  centerHostId = '',
  localNodeId = '',
  controlOnline,
  isThinClient = false,
  hostRuntimes = [],
  availableHostAdapters = [],
  unbindContext,
  pendingRebinds = [],
  readonly = false,
  thisWindowConvId = '',
  channelAccounts = [],
  channelAccountAvatars = {},
  repoLabels = [],
  loadingRepoLabels = false,
  onRefreshRepoLabels,
  activeTab,
  onTabChange,
  onClose,
  onOpenBindDialog,
  onUnbind,
  onResolvePendingRebind,
  onOpenHumanChannel,
  onSaveSub,
  onDeleteSub,
}: RoleDetailSheetProps) {
  const [confirmUnbind, setConfirmUnbind] = React.useState<BindWindowTarget | null>(null);
  const [unbinding, setUnbinding] = React.useState(false);
  const [resolvingKey, setResolvingKey] = React.useState('');
  React.useEffect(() => {
    if (readonly) setConfirmUnbind(null);
  }, [readonly]);
  const triggerResolvePending = (record: PendingRebindRecord, action: 'apply' | 'cancel') => {
    if (!onResolvePendingRebind || readonly || resolvingKey) return;
    const key = `${record.subscriptionId}:${record.memberId || ''}`;
    setResolvingKey(key);
    Promise.resolve(onResolvePendingRebind(record, action)).finally(() => setResolvingKey(''));
  };
  const isNewRole = Boolean(sub && !sub.id);
  const ephemeral = isEphemeralRole(sub);
  const effectiveCenterNodeId = centerNodeId || controlNodeId || '';
  const effectiveCenterHostId = centerHostId || (!isThinClient ? hostInfo?.id || '' : '');
  const targetCtx = { centerNodeId: effectiveCenterNodeId, centerHostId: effectiveCenterHostId, controlOnline };
  const readiness = sub ? getRoleReadiness(sub, bindingWait, hostRuntimes, targetCtx) : null;
  const bindingContext = {
    ...targetCtx, hostRuntimes, localNodeId, localHostId: hostInfo?.id,
    isThinClient, thisWindowConvId,
  };
  const display = sub && describeRoleBindingDisplay({ sub, ...bindingContext });
  const roleDesc = sub ? sub.description || ROLE_DESC_FALLBACK[sub.role] || '' : '';
  const roleEffectiveAccount = sub
    ? resolveEffectiveGithubAccount({
        repoConfig,
        subscription: sub,
        githubAccounts,
        githubAccountsAuth,
        defaultAuth,
      })
    : null;
  const repoMismatchList = listRepoIdentityMismatches(identityMismatches);
  const roleMismatches = sub ? filterMismatchesForRole(repoMismatchList, sub) : [];
  const headerPending = sub ? summarizePendingRebindsForRole(pendingRebinds, sub.id) : null;
  const roleAgentState =
    sub && Array.isArray(agentStates)
      ? agentStates.find((a) => a.subscriptionId === sub.id)
      : undefined;
  const renderTaskSourceBadges = (tasks: Array<Pick<AgentActiveTask, 'number' | 'slot' | 'source'>>) =>
    tasks.length > 0 ? (
      <div className="mt-1 flex flex-wrap gap-1">
        {tasks.map((task) => {
          const isLease = task.source === 'github_lease';
          const slotSuffix = task.slot && task.slot !== 'default' ? ` (${task.slot})` : '';
          return (
            <Badge
              key={`${task.number}:${task.slot || 'default'}:${task.source || 'occupancy'}`}
              variant={isLease ? 'info' : 'outline'}
              className="shrink-0 text-[10px]"
            >
              #{task.number}{slotSuffix} {isLease ? 'GitHub 租约' : '本地占用'}
            </Badge>
          );
        })}
      </div>
    ) : null;

  return (
    <Sheet open={Boolean(sub)} onOpenChange={(open) => !open && onClose()}>
      <SheetContent variant="settings">
        <SheetHeader>
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            {ephemeral && sub && <RoleAvatar role={sub.role} lifecycle="ephemeral" label={sub.name} size="md" />}
            <SheetTitle className="min-w-0 max-w-full truncate">
              {isNewRole ? '新增自定义角色' : sub?.name}
            </SheetTitle>
            {!isNewRole && (
              <div className="flex min-w-0 flex-wrap items-center gap-1">
                {ephemeral && <Badge variant="info" className="shrink-0 text-[10px]">临时</Badge>}
                {readiness && display && (
                  <RoleReadinessBadge readiness={readiness} display={display} pool={sub?.routeMode === 'pool'} />
                )}
                {display && <RoleBindingBadge display={display} />}
                {headerPending?.label && (
                  <Badge
                    variant="info"
                    title={headerPending.label}
                    data-pending-rebind={headerPending.label}
                    className="max-w-full min-w-0 shrink-0 overflow-hidden text-[10px]"
                  >
                    <span className="min-w-0 truncate">{headerPending.label}</span>
                  </Badge>
                )}
                {roleEffectiveAccount && (roleEffectiveAccount.authFailed ? (
                  <Badge variant="destructive" className="shrink-0">
                    鉴权失效
                  </Badge>
                ) : roleEffectiveAccount.login ? (
                  <Badge variant="outline" className="shrink-0 font-mono">
                    @{roleEffectiveAccount.login}
                  </Badge>
                ) : null)}
              </div>
            )}
          </div>
          <SheetDescription>
            {isNewRole
              ? '配置新角色的岗位类型、所属仓库与标签匹配规则。'
              : roleDesc || '查看窗口绑定、触发条件与角色设置。'}
          </SheetDescription>
        </SheetHeader>

        {sub && isNewRole && (
          <RoleSettingsForm
            sub={sub}
            repos={repos}
            repoConfig={repoConfig}
            allRepoSubs={allRepoSubs}
            githubAccounts={githubAccounts}
            githubAccountsAuth={githubAccountsAuth}
            defaultAuth={defaultAuth}
            identityMismatches={identityMismatches}
            hostInfo={hostInfo}
            controlNodeId={controlNodeId}
            centerHostId={effectiveCenterHostId}
            hostRuntimes={hostRuntimes}
            availableHostAdapters={availableHostAdapters}
            readonly={readonly}
            repoLabels={repoLabels}
            loadingRepoLabels={loadingRepoLabels}
            onRefreshRepoLabels={onRefreshRepoLabels}
            onSave={onSaveSub}
            onDelete={onDeleteSub}
          />
        )}

        {sub && !isNewRole && (
          <Tabs
            value={activeTab}
            onValueChange={(v) => onTabChange(v as 'overview' | 'settings')}
            className="flex min-h-0 flex-1 flex-col"
          >
            <TabsList>
              <TabsTrigger value="overview">概览</TabsTrigger>
              <TabsTrigger value="settings">设置</TabsTrigger>
            </TabsList>

            <TabsContent value="overview" className="flex flex-1 flex-col overflow-hidden">
              <SheetBody className="space-y-4 text-xs">
                {roleEffectiveAccount?.authFailed && (
                  <Alert variant="destructive">
                    <AlertCircle />
                    <div>
                      <AlertTitle>GitHub 账户鉴权失效</AlertTitle>
                      <AlertDescription>{roleEffectiveAccount.error}</AlertDescription>
                    </div>
                  </Alert>
                )}
                {roleMismatches.length > 0 && (
                  <Alert variant="destructive">
                    <AlertTriangle />
                    <div>
                      <AlertTitle>身份回读串号告警 ({roleMismatches.length})</AlertTitle>
                      <AlertDescription className="space-y-0.5 font-mono text-[11px]">
                        {roleMismatches.slice(0, 3).map((m) => (
                          <div key={m.dedupKey}>
                            #{m.number} ({m.actionType}) 预期 @{m.expectedLogin} | 实际 @{m.actualLogin}
                          </div>
                        ))}
                      </AlertDescription>
                    </div>
                  </Alert>
                )}
                {/* Section 1: Receive Window */}
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-muted-foreground">接收窗口</div>

                  {ephemeral ? (
                    <ItemGroup>
                      <Item className="flex-wrap gap-2 sm:flex-nowrap sm:gap-3">
                        <ItemMedia>
                          <Monitor className="h-3.5 w-3.5" />
                        </ItemMedia>
                        <ItemContent>
                          <ItemTitle>临时岗位（禁绑固定窗口）</ItemTitle>
                          {renderTaskSourceBadges(roleAgentState?.activeTasks || [])}
                          <ItemDescription className="whitespace-normal">{EPHEMERAL_GUIDANCE}</ItemDescription>
                          {sub.isTemplate && <ItemDescription className="whitespace-normal text-amber-600 dark:text-amber-400">当前为内置只读模板，请前往「设置」开启订阅并保存以启用。</ItemDescription>}
                        </ItemContent>
                      </Item>
                    </ItemGroup>
                  ) : sub.routeMode === 'pool' ? (
                    <ItemGroup>
                      {sub.poolMembers.map((m) => {
                        const busyOcc = occupancies.filter(
                          (o) => o.subscription_id === sub.id && o.member_id === m.memberId
                        );
                        const memberState = roleAgentState?.memberStates?.find(
                          (ms) => ms.memberId === m.memberId
                        );
                        const memberTasks: Array<Pick<AgentActiveTask, 'number' | 'slot' | 'source'>> =
                          roleAgentState
                            ? memberState?.activeTasks || []
                            : busyOcc.map((o) => ({
                                number: o.number,
                                slot: o.slot,
                                source: 'occupancy',
                              }));
                        const isBindingMember =
                          bindingWait?.subscriptionId === sub.id &&
                          bindingWait.memberId === m.memberId;
                        const isEphemMember = m.windowMode === 'ephemeral';
                        const isBoundMember = !isEphemMember && isMemberWindowBound(m);
                        const disabled = !sub.enabled || m.enabled === false;
                        const needsBind =
                          m.enabled !== false && !isEphemMember && !isBoundMember;
                        const memberEff = resolveEffectiveGithubAccount({
                          repoConfig,
                          subscription: sub,
                          member: m,
                          githubAccounts,
                          githubAccountsAuth,
                          defaultAuth,
                        });
                        const memberMismatches = filterMismatchesForRole(repoMismatchList, sub, m);
                        const memberDisplay = describeRoleBindingDisplay({ sub, member: m, ...bindingContext });
                        const memberPending = findPendingRebind(pendingRebinds, sub.id, m.memberId);
                        const memberProbe = memberPending
                          ? resolveOldHostLivenessProbe({
                              sub,
                              member: m,
                              pendingRebind: memberPending,
                              hostRuntimes,
                              hostInfo,
                              availableHostAdapters,
                              centerNodeId: effectiveCenterNodeId,
                              centerHostId: effectiveCenterHostId,
                            })
                          : '';

                        return (
                          <Item key={m.memberId} className="flex-wrap gap-2 sm:flex-nowrap sm:gap-3">
                            <ItemMedia>
                              <Cpu className="h-3.5 w-3.5" />
                            </ItemMedia>
                            <ItemContent>
                              <ItemTitle className="flex-wrap">
                                <span className="truncate">{m.unit}</span>
                                {memberEff.authFailed ? (
                                  <Badge variant="destructive" className="shrink-0">
                                    鉴权失效
                                  </Badge>
                                ) : memberMismatches.length > 0 ? (
                                  <Badge variant="destructive" className="shrink-0">
                                    串号告警
                                  </Badge>
                                ) : memberEff.login ? (
                                  <Badge variant="outline" className="shrink-0 font-mono">
                                    @{memberEff.login}
                                  </Badge>
                                ) : null}
                                <Badge
                                  variant={
                                    disabled
                                      ? 'secondary'
                                      : memberTasks.length === 0
                                        ? 'success'
                                        : memberTasks.length >= m.maxConcurrent
                                          ? 'warning'
                                          : 'info'
                                  }
                                  className="shrink-0"
                                >
                                  {disabled
                                    ? '已停用'
                                    : memberTasks.length === 0
                                      ? `空闲 0/${m.maxConcurrent}`
                                      : `忙碌 (${memberTasks.map((t) => `#${t.number}`).join(',')})`}
                                </Badge>
                                {!disabled && memberTasks.length > 0 && m.maxConcurrent > 1 && (
                                  <Badge variant="outline" className="shrink-0 tabular-nums">
                                    并发 {memberTasks.length}/{m.maxConcurrent}
                                  </Badge>
                                )}
                                <RoleBindingBadge display={memberDisplay} />
                              </ItemTitle>
                              {roleAgentState && renderTaskSourceBadges(memberTasks)}
                              <ItemDescription>
                                {isBindingMember ? (
                                  <span className="inline-flex items-center gap-1">
                                    <Spinner className="h-3 w-3" />
                                    <span>
                                      {bindingSlow
                                        ? '当前模型耗时较长，完成后将自动刷新进入'
                                        : '等待绑定完成...'}
                                    </span>
                                  </span>
                                ) : isBoundMember ? (
                                  bindingWindowTitle(m.conversationId, conversationTitles)
                                ) : isEphemMember ? (
                                  '自动新开窗口（免绑定）'
                                ) : (
                                  '待绑定窗口'
                                )}
                              </ItemDescription>
                              {memberPending && (
                                <PendingRebindBlock
                                  record={memberPending}
                                  livenessProbe={memberProbe}
                                  readonly={readonly}
                                  resolving={resolvingKey === `${sub.id}:${m.memberId}`}
                                  onResolve={(action) => triggerResolvePending(memberPending, action)}
                                />
                              )}
                            </ItemContent>
                            <ItemActions className="ml-auto shrink-0">
                              <div className="flex items-center gap-1">
                                <Button
                                  size="xs"
                                  variant={needsBind ? 'default' : 'outline'}
                                  disabled={readonly}
                                  onClick={() => onOpenBindDialog(buildMemberBindTarget(sub, m))}
                                >
                                  {needsBind ? '绑定' : '更换'}
                                </Button>
                                {isBoundMember && (
                                  <Button
                                    size="xs"
                                    variant="ghost"
                                    disabled={readonly || unbinding}
                                    onClick={() => {
                                      if (!readonly) setConfirmUnbind(buildMemberBindTarget(sub, m));
                                    }}
                                  >
                                    解除
                                  </Button>
                                )}
                              </div>
                            </ItemActions>
                          </Item>
                        );
                      })}
                    </ItemGroup>
                  ) : (() => {
                    const isBoundRole = isRoleWindowBound(sub);
                    const bindGuard = getPerRoleBindGuard(sub, { conversationTitles });
                    const roleTasks: Array<Pick<AgentActiveTask, 'number' | 'slot' | 'source'>> =
                      roleAgentState
                        ? roleAgentState.activeTasks || []
                        : occupancies
                            .filter((o) => o.subscription_id === sub.id)
                            .map((o) => ({
                              number: o.number,
                              slot: o.slot,
                              source: 'occupancy',
                            }));
                    const rolePending = findPendingRebind(pendingRebinds, sub.id, '');
                    const roleProbe = rolePending
                      ? resolveOldHostLivenessProbe({
                          sub,
                          pendingRebind: rolePending,
                          hostRuntimes,
                          hostInfo,
                          availableHostAdapters,
                          centerNodeId: effectiveCenterNodeId,
                          centerHostId: effectiveCenterHostId,
                        })
                      : '';
                    return (
                    <div className="space-y-1.5">
                    <ItemGroup>
                      <Item className="flex-wrap gap-2 sm:flex-nowrap sm:gap-3">
                        <ItemMedia>
                          <Monitor className="h-3.5 w-3.5" />
                        </ItemMedia>
                        <ItemContent>
                          <ItemTitle className="flex-wrap">
                            <span>
                              {sub.routeMode === 'ephemeral'
                                ? '自动新开窗口（免绑定）'
                                : sub.routeMode === 'active-pane'
                                  ? '当前侧栏认领 (active-pane)'
                                  : sub.routeMode === 'notify-only'
                                    ? '仅桌面通知 (notify-only)'
                                    : isBoundRole
                                      ? '固定对话窗口'
                                      : '待绑定接收窗口'}
                            </span>
                          </ItemTitle>
                          {renderTaskSourceBadges(roleTasks)}
                          <ItemDescription>
                            {bindingWait?.subscriptionId === sub.id && !bindingWait.memberId ? (
                              <span className="inline-flex items-center gap-1">
                                <Spinner className="h-3 w-3" />
                                <span>
                                  {bindingSlow
                                    ? '当前模型耗时较长，完成后将自动刷新进入'
                                    : '等待当前对话完成绑定...'}
                                </span>
                              </span>
                            ) : sub.routeMode === 'per-role' && isBoundRole ? (
                              bindingWindowTitle(sub.conversationId, conversationTitles)
                            ) : sub.routeMode === 'ephemeral' ? (
                              '每次来活自动创建独立对话'
                            ) : (
                              '点击右侧设置或更换目标窗口'
                            )}
                          </ItemDescription>
                          {rolePending && (
                            <PendingRebindBlock
                              record={rolePending}
                              livenessProbe={roleProbe}
                              readonly={readonly}
                              resolving={resolvingKey === `${sub.id}:`}
                              onResolve={(action) => triggerResolvePending(rolePending, action)}
                            />
                          )}
                        </ItemContent>
                        {(sub.routeMode === 'per-role' || sub.routeMode === 'ephemeral') && (
                          <ItemActions className="ml-auto shrink-0">
                            <div className="flex items-center gap-1">
                              <Button
                                size="xs"
                                disabled={readonly || bindGuard.isBoundPerRole}
                                variant={
                                  sub.routeMode === 'per-role' && !isBoundRole
                                    ? 'default'
                                    : 'outline'
                                }
                                onClick={() => onOpenBindDialog(buildRoleBindTarget(sub))}
                              >
                                {sub.routeMode === 'per-role' && !isBoundRole
                                  ? '绑定'
                                  : '更换'}
                              </Button>
                              {sub.routeMode === 'per-role' && isBoundRole && (
                                <Button
                                  size="xs"
                                  variant="ghost"
                                  disabled={readonly || unbinding}
                                  onClick={() => {
                                    if (!readonly) setConfirmUnbind(buildRoleBindTarget(sub));
                                  }}
                                >
                                  解除
                                </Button>
                              )}
                            </div>
                          </ItemActions>
                        )}
                      </Item>
                    </ItemGroup>
                    {bindGuard.isBoundPerRole && (
                      <p className="text-[11px] text-muted-foreground">
                        {bindGuard.guidanceDetail}
                      </p>
                    )}
                    </div>
                    );
                  })()}
                </div>

                {/* Section 2: Trigger Summary */}
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-muted-foreground">触发条件</div>
                  <div className="space-y-1.5 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                    <div>{ephemeral ? formatSpecialistTriggerPreview(sub) : formatTriggerSummary(sub)}</div>
                    {!ephemeral && ((sub.rules?.excludeLabels?.length ?? 0) > 0 ||
                      (sub.rules?.assignees?.length ?? 0) > 0 ||
                      sub.rules?.unassignedOnly ||
                      sub.rules?.respectLeases ||
                      sub.rules?.bestOf2Enabled) && (
                      <div className="flex flex-wrap gap-1">
                        {(sub.rules?.excludeLabels?.length ?? 0) > 0 && (
                          <Badge variant="secondary" className="text-[10px] font-normal">
                            排除: {sub.rules.excludeLabels.join(', ')}
                          </Badge>
                        )}
                        {(sub.rules?.assignees?.length ?? 0) > 0 && (
                          <Badge variant="info" className="font-mono text-[10px] font-normal">
                            Assignee: {sub.rules.assignees!.map((a) => `@${a}`).join(', ')}
                          </Badge>
                        )}
                        {sub.rules?.unassignedOnly && (
                          <Badge variant="secondary" className="text-[10px] font-normal">
                            {(sub.rules?.assignees?.length ?? 0) > 0 ? '含未指派任务' : '仅未指派任务'}
                          </Badge>
                        )}
                        {sub.rules?.respectLeases && (
                          <Badge variant="secondary" className="text-[10px] font-normal">
                            识别 factory:lease
                          </Badge>
                        )}
                        {sub.rules?.bestOf2Enabled && (
                          <Badge variant="secondary" className="text-[10px] font-normal">
                            Best-of-2 双槽调度
                          </Badge>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {/* Section 3: Control-only External Human Channel */}
                {ephemeral && (
                  <div className="space-y-1.5">
                    <div className="text-xs font-medium text-muted-foreground">执行与回收策略</div>
                    <div className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                      {[display?.host.label && `目标端: @${display.host.label}`, sub.model && `主模型: ${sub.model}`,
                        `会话回收: ${cleanupPolicyLabel(sub.specialist?.cleanupPolicy)}`, '权限: 仅只读评审'].filter(Boolean).join(' | ')}
                    </div>
                  </div>
                )}
                {sub.role === 'control' && (() => {
                  const ch = sub.humanChannel;
                  const chEnabled = Boolean(ch?.enabled && ch?.provider && ch?.channelId);
                  const botAccount = resolveRoleBotAccount(sub, channelAccounts);
                  const botAvatar = resolveRoleBotAvatar(sub, channelAccountAvatars);
                  const botIdText = botAccount?.botId || botAccount?.accountId || '';
                  const triggerLabel =
                    ch?.triggerMode === 'all'
                      ? '全部消息'
                      : ch?.triggerMode === 'keyword'
                        ? '关键词'
                        : '@提及';

                  return (
                    <div className="space-y-1.5">
                      <div className="text-xs font-medium text-muted-foreground">人类沟通渠道</div>
                      <ItemGroup>
                        <Item>
                          <ItemMedia>
                            {chEnabled ? (
                              <RoleAvatar
                                role="control"
                                size="sm"
                                imageUrl={botAvatar}
                                label={botAccount?.accountName || 'Slack Bot'}
                              />
                            ) : (
                              <MessageCircle className="h-3.5 w-3.5" />
                            )}
                          </ItemMedia>
                          <ItemContent>
                            {chEnabled && ch ? (
                              <>
                                <ItemTitle>
                                  <Badge variant="info" className="uppercase">
                                    {ch.provider}
                                  </Badge>
                                  <span className="truncate font-mono">
                                    {ch.channelName ? `#${ch.channelName}` : ch.channelId}
                                  </span>
                                </ItemTitle>
                                <ItemDescription>
                                  <span>唤醒方式: {triggerLabel}</span>
                                  {botAccount && (
                                    <span className="block truncate font-mono text-[11px]">
                                      Bot: @{botAccount.accountName || botAccount.label}
                                      {botIdText ? ` | Bot ID: ${botIdText}` : ''}
                                    </span>
                                  )}
                                </ItemDescription>
                              </>
                            ) : (
                              <>
                                <ItemTitle>仅本地对话</ItemTitle>
                                <ItemDescription>
                                  尚未连接 Slack 等外部人类沟通渠道
                                </ItemDescription>
                              </>
                            )}
                          </ItemContent>
                          <ItemActions>
                            <Button
                              size="xs"
                              variant="outline"
                              onClick={() => onOpenHumanChannel(sub)}
                            >
                              配置
                            </Button>
                          </ItemActions>
                        </Item>
                      </ItemGroup>
                    </div>
                  );
                })()}
              </SheetBody>
            </TabsContent>

            <TabsContent value="settings" className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <RoleSettingsForm
                sub={sub}
                repos={repos}
                repoConfig={repoConfig}
                allRepoSubs={allRepoSubs}
                githubAccounts={githubAccounts}
                githubAccountsAuth={githubAccountsAuth}
                defaultAuth={defaultAuth}
                identityMismatches={identityMismatches}
                hostInfo={hostInfo}
                controlNodeId={controlNodeId}
                centerHostId={effectiveCenterHostId}
                hostRuntimes={hostRuntimes}
                availableHostAdapters={availableHostAdapters}
                readonly={readonly}
                repoLabels={repoLabels}
                loadingRepoLabels={loadingRepoLabels}
                onRefreshRepoLabels={onRefreshRepoLabels}
                onSave={onSaveSub}
                onDelete={onDeleteSub}
              />
            </TabsContent>
          </Tabs>
        )}
      </SheetContent>

      <UnbindConfirmAlertDialog
        target={confirmUnbind}
        conversationTitles={conversationTitles}
        unbindContext={unbindContext ?? { centerNodeId: effectiveCenterNodeId, centerHostId: effectiveCenterHostId, hostRuntimes, availableHostAdapters, hostInfo, isThinClient }}
        disabled={readonly || unbinding}
        onCancel={() => setConfirmUnbind(null)}
        onOpenChange={(open) => !open && setConfirmUnbind(null)}
        onConfirm={(target) => {
          if (readonly) {
            setConfirmUnbind(null);
            return;
          }
          setConfirmUnbind(null);
          setUnbinding(true);
          Promise.resolve(onUnbind(target)).finally(() => setUnbinding(false));
        }}
      />
    </Sheet>
  );
}
