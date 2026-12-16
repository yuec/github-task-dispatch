import { ChevronRight, MessageCircle, Plus, Users } from 'lucide-react';
import type { BindingWaitState, BindWindowTarget, SubscriptionConfig } from '@/types';
import {
  buildRoleBindTarget,
  getRoleReadiness,
  type ThisWindowInfo,
} from '@/lib/status';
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
  bindingWait: BindingWaitState | null;
  thisWindow: ThisWindowInfo;
  thisWindowHasRole: boolean;
  conversationTitles: Record<string, string>;
  onBindThisWindow: (to: BindWindowTarget) => Promise<void> | void;
  onOpenRoleDetail: (sub: SubscriptionConfig) => void;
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
  bindingWait,
  thisWindow,
  thisWindowHasRole,
  conversationTitles,
  onBindThisWindow,
  onOpenRoleDetail,
  onOpenCreateCustom,
}: TeamSheetProps) {
  const convId = thisWindow.convId;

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
                const readiness = getRoleReadiness(sub, bindingWait);
                const ch = sub.humanChannel;
                const chEnabled = Boolean(
                  sub.role === 'control' && ch?.enabled && ch?.provider && ch?.channelId
                );
                const isThisWindow = Boolean(
                  convId &&
                    (sub.routeMode === 'pool'
                      ? (sub.poolMembers || []).some((m) => m.conversationId === convId)
                      : sub.conversationId === convId)
                );
                const destination = getWindowDestination(sub, readiness.ready, readiness.total);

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
                      />
                    </ItemMedia>

                    <ItemContent>
                      <ItemTitle>
                        <span className="truncate font-semibold">{sub.name}</span>
                        {isThisWindow && <Badge variant="info">本窗口</Badge>}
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
                            onOpenChange(false);
                            if (sub.routeMode === 'per-role' && !thisWindowHasRole) {
                              void onBindThisWindow(buildRoleBindTarget(sub));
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
          )}
        </SheetBody>

        <SheetFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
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
