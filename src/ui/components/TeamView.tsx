import { Bot, ChevronRight, MessageCircle, Plus } from 'lucide-react';
import type { BindingWaitState, BindWindowTarget, SubscriptionConfig } from '@/types';
import { getRoleReadiness } from '@/lib/status';
import { ThisWindowCard, type ThisWindowInfo } from '@/components/ThisWindowCard';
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
import { Spinner } from '@/components/ui/spinner';

interface TeamViewProps {
  subscriptions: SubscriptionConfig[];
  bindingWait: BindingWaitState | null;
  thisWindow: ThisWindowInfo;
  conversationTitles: Record<string, string>;
  identifying: boolean;
  onIdentify: () => void;
  onUnbind: (target: BindWindowTarget) => Promise<void> | void;
  onSwitchRole: (from: BindWindowTarget | null, to: BindWindowTarget) => Promise<void> | void;
  onBindThisWindow: (to: BindWindowTarget) => Promise<void> | void;
  onOpenRoleDetail: (sub: SubscriptionConfig) => void;
  onBindCurrentWindow: (sub: SubscriptionConfig) => void;
  onOpenCreateCustom: () => void;
}

export function TeamView({
  subscriptions,
  bindingWait,
  thisWindow,
  conversationTitles,
  identifying,
  onIdentify,
  onUnbind,
  onSwitchRole,
  onBindThisWindow,
  onOpenRoleDetail,
  onBindCurrentWindow,
  onOpenCreateCustom,
}: TeamViewProps) {
  const hasIdentified = Boolean(thisWindow.convId);

  const visibleSubs = hasIdentified
    ? subscriptions.filter((sub) => {
        if (sub.routeMode === 'pool') {
          const members = sub.poolMembers || [];
          if (members.length === 0) return true;
          return members.some((m) => m.conversationId !== thisWindow.convId);
        }
        return sub.conversationId !== thisWindow.convId;
      })
    : subscriptions;

  const listTitle = hasIdentified ? '其他角色' : '全部角色';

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
    return '待绑定窗口';
  };

  return (
    <div className="flex flex-col gap-3">
      <ThisWindowCard
        thisWindow={thisWindow}
        subscriptions={subscriptions}
        conversationTitles={conversationTitles}
        bindingWait={bindingWait}
        identifying={identifying}
        onIdentify={onIdentify}
        onUnbind={onUnbind}
        onSwitchRole={onSwitchRole}
        onBindThisWindow={onBindThisWindow}
        onOpenRoleDetail={onOpenRoleDetail}
      />

      {subscriptions.length === 0 ? (
        <EmptyState
          icon={<Bot className="h-7 w-7" />}
          title="尚未配置协作角色"
          description="点击下方按钮添加一个自定义角色，或通过仓库设置导入预设。"
        />
      ) : visibleSubs.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-[11px] text-muted-foreground">
          本仓库所有角色均已由上方本窗口承担。
        </div>
      ) : (
        <div className="space-y-1.5">
          <div className="px-0.5 text-[11px] font-medium text-muted-foreground">
            {listTitle} ({visibleSubs.length})
          </div>
          <ItemGroup>
            {visibleSubs.map((sub) => {
              const readiness = getRoleReadiness(sub, bindingWait);
              const ch = sub.humanChannel;
              const chEnabled = Boolean(
                sub.role === 'control' && ch?.enabled && ch?.provider && ch?.channelId
              );
              const destination = getWindowDestination(sub, readiness.ready, readiness.total);

              return (
                <Item
                  key={sub.id}
                  onClick={() => onOpenRoleDetail(sub)}
                  className={
                    hasIdentified ? 'opacity-60 transition-opacity hover:opacity-100' : ''
                  }
                >
                  <ItemMedia>
                    <Bot className="h-3.5 w-3.5" />
                  </ItemMedia>

                  <ItemContent>
                    <ItemTitle>
                      <span className="truncate font-semibold">{sub.name}</span>
                      <Badge
                        variant={readiness.variant}
                        className={readiness.state === 'binding' ? 'animate-pulse' : ''}
                      >
                        {readiness.state === 'binding' && <Spinner className="h-2.5 w-2.5" />}
                        <span>{readiness.label}</span>
                      </Badge>
                    </ItemTitle>

                    <ItemDescription>
                      {chEnabled && ch && (
                        <span className="mr-1.5 inline-flex items-center gap-0.5 font-medium text-foreground/80">
                          <MessageCircle className="inline h-3 w-3" />
                          <span>{ch.channelName ? `#${ch.channelName}` : ch.channelId}</span>
                        </span>
                      )}
                      <span>{destination}</span>
                    </ItemDescription>
                  </ItemContent>

                  <ItemActions>
                    {readiness.state === 'needs_bind' ? (
                      <Button
                        size="xs"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (sub.routeMode === 'per-role') {
                            onBindCurrentWindow(sub);
                          } else {
                            onOpenRoleDetail(sub);
                          }
                        }}
                      >
                        绑定
                      </Button>
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                    )}
                  </ItemActions>
                </Item>
              );
            })}
          </ItemGroup>
        </div>
      )}

      <div>
        <Button variant="ghost" size="xs" onClick={onOpenCreateCustom} className="text-muted-foreground">
          <Plus className="h-3.5 w-3.5" />
          <span>新增自定义角色</span>
        </Button>
      </div>
    </div>
  );
}
