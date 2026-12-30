import { AlertCircle, Sparkles } from 'lucide-react';
import type {
  BindingWaitState,
  BindWindowTarget,
  PoolMemberConfig,
  SubscriptionConfig,
} from '@/types';
import {
  buildMemberBindTarget,
  buildRoleBindTarget,
  computeSetupProgress,
} from '@/lib/status';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';

interface NextStepCardProps {
  subscriptions: SubscriptionConfig[];
  dispatchEnabled: boolean;
  bindingWait: BindingWaitState | null;
  bindingSlow?: boolean;
  thisWindowHasRole: boolean;
  busy?: boolean;
  readonly?: boolean;
  onBindRole: (sub: SubscriptionConfig) => void;
  onBindMember: (sub: SubscriptionConfig, member: PoolMemberConfig) => void;
  onOpenBindDialog: (target: BindWindowTarget) => void;
}

export function NextStepCard({
  subscriptions,
  dispatchEnabled,
  bindingWait,
  bindingSlow = false,
  thisWindowHasRole,
  busy = false,
  readonly = false,
  onBindRole,
  onBindMember,
  onOpenBindDialog,
}: NextStepCardProps) {
  const progress = computeSetupProgress(subscriptions, dispatchEnabled, bindingWait);
  if (progress.isComplete || !progress.nextAction) {
    return null;
  }

  const action = progress.nextAction;

  if (action.kind === 'enable_dispatch') {
    if (readonly) return null;
    return (
      <div className="flex shrink-0 items-center gap-2 border-b border-border bg-emerald-500/[0.06] px-3 py-1.5 text-[11px] text-emerald-800 dark:bg-emerald-500/[0.09] dark:text-emerald-200">
        <Sparkles className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
        <span className="min-w-0 truncate">
          全部窗口已就绪，打开右上角「自动派发」开关即可开始
        </span>
      </div>
    );
  }

  return (
    <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-amber-500/[0.07] px-3 py-1.5 text-[11px] text-amber-900 dark:bg-amber-500/[0.1] dark:text-amber-200">
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <AlertCircle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
        <span className="min-w-0 truncate">
          {action.isBinding && bindingSlow
            ? '当前模型耗时较长，完成后将自动刷新进入'
            : `还差 ${action.remainingCount} 步：为 ${action.label} 绑定窗口`}
        </span>
      </div>

      {action.isBinding ? (
        <span className="inline-flex shrink-0 items-center gap-1 font-medium text-primary">
          <Spinner className="h-3 w-3" />
          <span>绑定中</span>
        </span>
      ) : thisWindowHasRole ? (
        <Button
          type="button"
          variant="link"
          size="inline"
          disabled={busy}
          onClick={() =>
            onOpenBindDialog(
              action.kind === 'bind_role'
                ? buildRoleBindTarget(action.sub)
                : buildMemberBindTarget(action.sub, action.member)
            )
          }
          className="shrink-0"
        >
          去设置 &gt;
        </Button>
      ) : (
        <Button
          type="button"
          variant="link"
          size="inline"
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
          绑定本窗口 &gt;
        </Button>
      )}
    </div>
  );
}
