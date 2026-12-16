import { Sparkles } from 'lucide-react';
import type { BindingWaitState, PoolMemberConfig, SubscriptionConfig } from '@/types';
import { computeSetupProgress } from '@/lib/status';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Spinner } from '@/components/ui/spinner';

interface NextStepCardProps {
  subscriptions: SubscriptionConfig[];
  dispatchEnabled: boolean;
  bindingWait: BindingWaitState | null;
  thisWindowHasRole: boolean;
  busy?: boolean;
  onBindRole: (sub: SubscriptionConfig) => void;
  onBindMember: (sub: SubscriptionConfig, member: PoolMemberConfig) => void;
  onOpenRole: (sub: SubscriptionConfig) => void;
  onEnableDispatch: () => void;
}

export function NextStepCard({
  subscriptions,
  dispatchEnabled,
  bindingWait,
  thisWindowHasRole,
  busy = false,
  onBindRole,
  onBindMember,
  onOpenRole,
  onEnableDispatch,
}: NextStepCardProps) {
  const progress = computeSetupProgress(subscriptions, dispatchEnabled, bindingWait);
  if (progress.isComplete || !progress.nextAction) {
    return null;
  }

  const action = progress.nextAction;

  return (
    <Card className="flex flex-wrap items-center justify-between gap-3 bg-muted/30 p-3">
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" />
        <div className="min-w-0 space-y-0.5">
          {action.kind === 'enable_dispatch' ? (
            <>
              <div className="text-xs font-semibold">一切就绪</div>
              <div className="text-[11px] text-muted-foreground">
                全部接收窗口已配置完成，点击右侧即可启动自动派发。
              </div>
            </>
          ) : (
            <>
              <div className="text-xs font-semibold">
                还差 {action.remainingCount} 步即可开始自动派发
              </div>
              <div className="truncate text-[11px] text-muted-foreground">
                {thisWindowHasRole
                  ? `为「${action.label}」绑定接收窗口（请在另一个对话中完成，或设为自动新开）`
                  : `为「${action.label}」绑定接收窗口`}
              </div>
            </>
          )}
        </div>
      </div>

      {action.kind === 'enable_dispatch' ? (
        <Button size="sm" disabled={busy} onClick={onEnableDispatch} className="shrink-0">
          开启自动派发
        </Button>
      ) : action.isBinding ? (
        <Button size="sm" disabled className="shrink-0">
          <Spinner className="h-3.5 w-3.5" />
          <span>等待绑定完成...</span>
        </Button>
      ) : thisWindowHasRole ? (
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => onOpenRole(action.sub)}
          className="shrink-0"
        >
          去设置
        </Button>
      ) : (
        <Button
          size="sm"
          disabled={busy}
          onClick={() => {
            if (action.kind === 'bind_role') {
              onBindRole(action.sub);
            } else {
              onBindMember(action.sub, action.member);
            }
          }}
          className="shrink-0"
        >
          绑定当前窗口
        </Button>
      )}
    </Card>
  );
}
