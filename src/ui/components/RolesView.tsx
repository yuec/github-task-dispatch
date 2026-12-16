import {
  Bot,
  CheckCircle2,
  Cpu,
  MessageCircle,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Settings2,
} from 'lucide-react';
import type {
  BindingWaitState,
  BindWindowTarget,
  OccupancyItem,
  PoolMemberConfig,
  SubscriptionConfig,
} from '@/types';
import { formatTriggerSummary, ROLE_DESC_FALLBACK } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';

interface RolesViewProps {
  subscriptions: SubscriptionConfig[];
  occupancies: OccupancyItem[];
  conversationTitles: Record<string, string>;
  bindingWait: BindingWaitState | null;
  onBindCurrentWindow: (sub: SubscriptionConfig, member?: PoolMemberConfig) => void;
  onOpenBindDialog: (target: BindWindowTarget) => void;
  onOpenHumanChannel: (sub: SubscriptionConfig) => void;
  onOpenRoleSettings: (sub: SubscriptionConfig) => void;
  onOpenCreateCustom: () => void;
}

export function RolesView({
  subscriptions,
  occupancies,
  conversationTitles,
  bindingWait,
  onBindCurrentWindow,
  onOpenBindDialog,
  onOpenHumanChannel,
  onOpenRoleSettings,
  onOpenCreateCustom,
}: RolesViewProps) {
  const unboundCount = subscriptions.reduce((acc, s) => {
    if (!s.enabled) return acc;
    if (s.routeMode === 'per-role') return acc + (s.conversationId ? 0 : 1);
    if (s.routeMode === 'pool') {
      return (
        acc +
        s.poolMembers.filter((m) => m.enabled && m.windowMode !== 'ephemeral' && !m.conversationId)
          .length
      );
    }
    return acc;
  }, 0);

  const getTitle = (convId?: string) => {
    if (!convId) return '';
    return conversationTitles?.[convId] || '';
  };

  return (
    <div className="flex flex-col gap-3">
      {unboundCount > 0 && (
        <div className="rounded-md border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
          有 <strong>{unboundCount}</strong> 个固定角色待绑定接收窗口，其余角色已就绪可直接派发。
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
        {subscriptions.map((sub) => {
          const isBindingRole =
            bindingWait?.subscriptionId === sub.id && !bindingWait.memberId;
          const roleDesc = sub.description || ROLE_DESC_FALLBACK[sub.role] || '';
          const roleTitle = getTitle(sub.conversationId);

          let statusBadge: { label: string; variant: 'info' | 'success' | 'warning' | 'secondary' };
          if (!sub.enabled) {
            statusBadge = { label: '已禁用', variant: 'secondary' };
          } else if (sub.routeMode === 'per-role') {
            if (isBindingRole) {
              statusBadge = { label: '绑定中...', variant: 'info' };
            } else if (sub.conversationId) {
              statusBadge = { label: '✓ 已绑定', variant: 'success' };
            } else {
              statusBadge = { label: '待绑定', variant: 'warning' };
            }
          } else if (sub.routeMode === 'ephemeral') {
            statusBadge = { label: '✓ 自动新开', variant: 'success' };
          } else if (sub.routeMode === 'pool') {
            statusBadge = { label: `多人池 (${sub.poolMembers.length})`, variant: 'secondary' };
          } else {
            statusBadge = { label: sub.routeMode, variant: 'secondary' };
          }

          return (
            <Card key={sub.id} className="flex flex-col justify-between gap-2.5 p-3.5">
              {/* Header + Description */}
              <div className="space-y-1.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <Bot className="h-4 w-4 shrink-0 text-primary" />
                    <span className="font-semibold">{sub.name}</span>
                    <Badge variant={statusBadge.variant} className={isBindingRole ? 'animate-pulse' : ''}>
                      {statusBadge.label}
                    </Badge>
                  </div>

                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => onOpenRoleSettings(sub)}
                    className="h-6 shrink-0 px-1.5 text-muted-foreground hover:text-foreground"
                  >
                    <Settings2 className="h-3.5 w-3.5" />
                    <span>设置</span>
                  </Button>
                </div>

                {roleDesc && (
                  <p className="text-[11px] leading-relaxed text-foreground/90">{roleDesc}</p>
                )}

                <div className="text-[11px] text-muted-foreground">
                  触发: {formatTriggerSummary(sub)}
                </div>
              </div>

              {/* Single clear window bar */}
              {sub.routeMode === 'per-role' && (
                <div
                  className={`flex items-center justify-between gap-2 rounded-md border px-2.5 py-2 text-xs ${
                    isBindingRole
                      ? 'border-sky-500/40 bg-sky-500/10'
                      : sub.conversationId
                        ? 'border-emerald-500/35 bg-emerald-500/10'
                        : 'border-amber-500/35 bg-amber-500/10'
                  }`}
                >
                  {isBindingRole ? (
                    <div className="flex items-center gap-1.5 text-sky-700 dark:text-sky-300">
                      <RefreshCw className="h-3.5 w-3.5 animate-spin shrink-0" />
                      <span>正在等待当前对话完成绑定...</span>
                    </div>
                  ) : sub.conversationId ? (
                    <>
                      <div className="flex min-w-0 flex-1 items-center gap-1.5" title={sub.conversationId}>
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                        <span className="truncate font-medium text-emerald-800 dark:text-emerald-200">
                          已绑定: {roleTitle || sub.conversationId.slice(0, 14)}
                        </span>
                        {roleTitle && (
                          <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                            {sub.conversationId.slice(0, 8)}
                          </span>
                        )}
                      </div>
                      <Button
                        variant="outline"
                        size="xs"
                        onClick={() =>
                          onOpenBindDialog({
                            subscriptionId: sub.id,
                            memberId: '',
                            label: sub.name,
                            currentMode: 'bound',
                            currentConvId: sub.conversationId,
                          })
                        }
                        className="shrink-0 bg-background"
                      >
                        更换窗口
                      </Button>
                    </>
                  ) : (
                    <>
                      <span className="text-[11px] font-medium text-amber-800 dark:text-amber-200">
                        待绑定接收窗口
                      </span>
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          size="xs"
                          onClick={() => onBindCurrentWindow(sub)}
                        >
                          绑定当前窗口
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-6 w-6"
                          title="更多窗口选项"
                          onClick={() =>
                            onOpenBindDialog({
                              subscriptionId: sub.id,
                              memberId: '',
                              label: sub.name,
                              currentMode: 'bound',
                              currentConvId: '',
                            })
                          }
                        >
                          <MoreHorizontal className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </>
                  )}
                </div>
              )}

              {sub.routeMode === 'ephemeral' && (
                <div className="flex items-center justify-between gap-2 rounded-md border border-emerald-500/25 bg-emerald-500/5 px-2.5 py-2 text-xs">
                  <div className="flex items-center gap-1.5 text-emerald-700 dark:text-emerald-300">
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                    <span>自动新开窗口（免绑定）</span>
                  </div>
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() =>
                      onOpenBindDialog({
                        subscriptionId: sub.id,
                        memberId: '',
                        label: sub.name,
                        currentMode: 'ephemeral',
                        currentConvId: '',
                      })
                    }
                    className="shrink-0"
                  >
                    指定窗口
                  </Button>
                </div>
              )}

              {/* Control-only opt-in External Human Channel Strip */}
              {sub.role === 'control' && (() => {
                const ch = sub.humanChannel;
                const chEnabled = Boolean(ch?.enabled && ch?.provider && ch?.channelId);
                const triggerLabel =
                  ch?.triggerMode === 'all'
                    ? '全部消息'
                    : ch?.triggerMode === 'keyword'
                      ? '关键词'
                      : '@提及';
                return (
                  <div
                    className={`flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs ${
                      chEnabled
                        ? 'border-indigo-500/30 bg-indigo-500/5'
                        : 'border-dashed border-border'
                    }`}
                  >
                    {chEnabled && ch ? (
                      <div className="flex min-w-0 flex-1 items-center gap-1.5">
                        <MessageCircle className="h-3.5 w-3.5 shrink-0 text-indigo-500" />
                        <Badge variant="info" className="shrink-0 uppercase">
                          {ch.provider}
                        </Badge>
                        <span className="truncate font-medium">
                          {ch.channelName ? `#${ch.channelName}` : ch.channelId}
                        </span>
                        <span className="shrink-0 text-[10px] text-muted-foreground">
                          {triggerLabel}
                        </span>
                      </div>
                    ) : (
                      <div className="flex min-w-0 flex-1 items-center gap-1.5 text-[11px] text-muted-foreground">
                        <MessageCircle className="h-3.5 w-3.5 shrink-0" />
                        <span className="truncate">人类沟通: 仅本地对话</span>
                      </div>
                    )}
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() => onOpenHumanChannel(sub)}
                      className="shrink-0 bg-background"
                    >
                      {chEnabled ? '管理渠道' : '接入渠道'}
                    </Button>
                  </div>
                );
              })()}

              {sub.routeMode === 'pool' && (
                <div className="space-y-1.5">
                  {sub.poolMembers.map((m) => {
                    const busyOcc = occupancies.filter(
                      (o) => o.subscription_id === sub.id && o.member_id === m.memberId
                    );
                    const isBindingMember =
                      bindingWait?.subscriptionId === sub.id &&
                      bindingWait.memberId === m.memberId;
                    const isEphemMember = m.windowMode === 'ephemeral' && !m.conversationId;
                    const isBoundMember = Boolean(m.conversationId);
                    const memberTitle = getTitle(m.conversationId);

                    return (
                      <div
                        key={m.memberId}
                        className={`flex items-center justify-between gap-2 rounded-md border px-2.5 py-2 text-xs ${
                          isBindingMember
                            ? 'border-sky-500/40 bg-sky-500/10'
                            : isBoundMember
                              ? 'border-emerald-500/30 bg-emerald-500/5'
                              : 'border-border bg-muted/40'
                        }`}
                      >
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Cpu className="h-3.5 w-3.5 shrink-0 text-indigo-500" />
                            <span className="font-medium">{m.unit}</span>
                            <Badge variant={busyOcc.length >= m.maxConcurrent ? 'warning' : 'success'}>
                              {busyOcc.length >= m.maxConcurrent
                                ? `忙碌 (${busyOcc.map((o) => `#${o.number}`).join(',')})`
                                : `空闲 ${busyOcc.length}/${m.maxConcurrent}`}
                            </Badge>
                            {m.modelFamily && (
                              <span className="text-[10px] text-muted-foreground">{m.modelFamily}</span>
                            )}
                          </div>

                          <div className="truncate text-[11px]" title={m.conversationId || undefined}>
                            {isBindingMember ? (
                              <span className="inline-flex items-center gap-1 text-sky-600 dark:text-sky-300">
                                <RefreshCw className="h-3 w-3 animate-spin" />
                                正在等待对话完成绑定...
                              </span>
                            ) : isBoundMember ? (
                              <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-300">
                                <CheckCircle2 className="h-3 w-3 shrink-0" />
                                <span>已绑定: {memberTitle || m.conversationId.slice(0, 12)}</span>
                                {memberTitle && (
                                  <span className="font-mono text-[10px] text-muted-foreground">
                                    {m.conversationId.slice(0, 8)}
                                  </span>
                                )}
                              </span>
                            ) : isEphemMember ? (
                              <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-300">
                                <CheckCircle2 className="h-3 w-3 shrink-0" />
                                自动新开窗口（免绑定）
                              </span>
                            ) : (
                              <span className="text-amber-700 dark:text-amber-300">待绑定窗口</span>
                            )}
                          </div>
                        </div>

                        <Button
                          size="xs"
                          variant={isBoundMember || isEphemMember ? 'outline' : 'default'}
                          onClick={() =>
                            onOpenBindDialog({
                              subscriptionId: sub.id,
                              memberId: m.memberId,
                              label: m.unit,
                              currentMode: isEphemMember ? 'ephemeral' : 'bound',
                              currentConvId: m.conversationId,
                            })
                          }
                          className="shrink-0"
                        >
                          {isBoundMember || isEphemMember ? '更换' : '绑定窗口'}
                        </Button>
                      </div>
                    );
                  })}
                </div>
              )}
            </Card>
          );
        })}
      </div>

      <div>
        <Button variant="outline" size="sm" onClick={onOpenCreateCustom}>
          <Plus className="h-3.5 w-3.5" />
          <span>新增自定义角色</span>
        </Button>
      </div>
    </div>
  );
}
