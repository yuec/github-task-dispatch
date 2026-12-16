import { Bot, ChevronRight, MessageCircle, Plus } from 'lucide-react';
import type { BindingWaitState, SubscriptionConfig } from '@/types';
import { getRoleReadiness } from '@/lib/status';
import { ROLE_DESC_FALLBACK } from '@/lib/utils';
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
  onOpenRoleDetail: (sub: SubscriptionConfig) => void;
  onBindCurrentWindow: (sub: SubscriptionConfig) => void;
  onOpenCreateCustom: () => void;
}

export function TeamView({
  subscriptions,
  bindingWait,
  onOpenRoleDetail,
  onBindCurrentWindow,
  onOpenCreateCustom,
}: TeamViewProps) {
  return (
    <div className="flex flex-col gap-3">
      {subscriptions.length === 0 ? (
        <EmptyState
          icon={<Bot className="h-7 w-7" />}
          title="尚未配置协作角色"
          description="点击下方按钮添加一个自定义角色，或通过仓库设置导入预设。"
        />
      ) : (
        <ItemGroup>
          {subscriptions.map((sub) => {
            const readiness = getRoleReadiness(sub, bindingWait);
            const roleDesc = sub.description || ROLE_DESC_FALLBACK[sub.role] || '';
            const ch = sub.humanChannel;
            const chEnabled = Boolean(
              sub.role === 'control' && ch?.enabled && ch?.provider && ch?.channelId
            );

            return (
              <Item key={sub.id} onClick={() => onOpenRoleDetail(sub)}>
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
                    <span>{roleDesc}</span>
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
