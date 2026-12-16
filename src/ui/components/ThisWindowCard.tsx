import * as React from 'react';
import {
  ChevronDown,
  ChevronRight,
  Monitor,
  Radar,
  RefreshCw,
  Unlink,
} from 'lucide-react';
import type {
  BindingWaitState,
  BindWindowTarget,
  SubscriptionConfig,
} from '@/types';
import {
  buildMemberBindTarget,
  buildRoleBindTarget,
  findWindowAssignments,
  getRoleReadiness,
} from '@/lib/status';
import { formatTimeAgo, ROLE_DESC_FALLBACK } from '@/lib/utils';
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
import { Card } from '@/components/ui/card';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Spinner } from '@/components/ui/spinner';

export interface ThisWindowInfo {
  convId: string;
  source: 'host' | 'identified' | '';
  identifiedAt: number;
}

interface ThisWindowCardProps {
  thisWindow: ThisWindowInfo;
  subscriptions: SubscriptionConfig[];
  conversationTitles: Record<string, string>;
  bindingWait: BindingWaitState | null;
  identifying: boolean;
  onIdentify: () => void;
  onUnbind: (target: BindWindowTarget) => Promise<void> | void;
  onSwitchRole: (from: BindWindowTarget | null, to: BindWindowTarget) => Promise<void> | void;
  onBindThisWindow: (to: BindWindowTarget) => Promise<void> | void;
  onOpenRoleDetail?: (sub: SubscriptionConfig) => void;
}

export function ThisWindowCard({
  thisWindow,
  subscriptions,
  conversationTitles,
  bindingWait,
  identifying,
  onIdentify,
  onUnbind,
  onSwitchRole,
  onBindThisWindow,
  onOpenRoleDetail,
}: ThisWindowCardProps) {
  const [pendingSwitch, setPendingSwitch] = React.useState<{
    from: BindWindowTarget;
    to: BindWindowTarget;
  } | null>(null);
  const [pendingUnbind, setPendingUnbind] = React.useState<BindWindowTarget | null>(null);
  const [working, setWorking] = React.useState(false);

  const convId = thisWindow.convId;
  const assignments = React.useMemo(
    () => findWindowAssignments(subscriptions, convId),
    [subscriptions, convId]
  );

  const windowTitle = convId
    ? conversationTitles?.[convId] || convId.slice(0, 8)
    : '';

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

  const menuGroups = buildMenuGroups();

  const renderRoleDropdownMenu = (
    triggerLabel: string,
    triggerVariant: 'default' | 'outline',
    onPick: (to: BindWindowTarget) => void
  ) => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          size="xs"
          variant={triggerVariant}
          disabled={working || menuGroups.length === 0}
        >
          <span>{triggerLabel}</span>
          <ChevronDown className="h-3 w-3 opacity-70" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-72 overflow-y-auto">
        {menuGroups.map((group, idx) =>
          group.members ? (
            <React.Fragment key={group.sub.id}>
              {idx > 0 && <DropdownMenuSeparator />}
              <DropdownMenuLabel>{group.sub.name}</DropdownMenuLabel>
              {group.members.map((m) => (
                <DropdownMenuItem
                  key={m.target.memberId}
                  className="justify-between pl-4"
                  onSelect={() => onPick(m.target)}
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
              onSelect={() => onPick(group.roleTarget!)}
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
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  // State C: Unknown window
  if (!convId) {
    return (
      <Card className="bg-muted/30 p-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-1.5 text-xs font-semibold">
              <Monitor className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <span>尚未识别本窗口</span>
            </div>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              面板无法直接读取当前对话，点击后由当前对话自报身份（约 10 秒）。
            </p>
          </div>
          <Button
            type="button"
            size="xs"
            variant="outline"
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
              <>
                <Radar className="h-3 w-3" />
                <span>识别本窗口</span>
              </>
            )}
          </Button>
        </div>
      </Card>
    );
  }

  // State B: Identified, no role assigned
  if (assignments.length === 0) {
    return (
      <Card className="space-y-2 p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <Badge variant="secondary">本窗口</Badge>
            <span className="truncate text-xs font-medium">{windowTitle}</span>
          </div>
          {renderRoleDropdownMenu('选择角色', 'default', (to) => {
            setWorking(true);
            Promise.resolve(onBindThisWindow(to)).finally(() => setWorking(false));
          })}
        </div>

        <p className="text-[11px] text-muted-foreground">
          本窗口尚未承担角色，可从右上角直接指定一个角色或池成员。
        </p>

        {thisWindow.source === 'identified' && (
          <div className="flex items-center gap-1 text-[10px] text-muted-foreground">
            <span>
              识别于 {formatTimeAgo(thisWindow.identifiedAt)}，切换对话后请
            </span>
            <button
              type="button"
              disabled={identifying}
              onClick={onIdentify}
              className="inline-flex cursor-pointer items-center gap-0.5 font-medium text-primary hover:underline disabled:opacity-50"
            >
              {identifying ? '重新识别中...' : '重新识别'}
            </button>
          </div>
        )}
      </Card>
    );
  }

  // State A: Identified AND assigned
  const primary = assignments[0];
  const fromTarget = primary.member
    ? buildMemberBindTarget(primary.sub, primary.member)
    : buildRoleBindTarget(primary.sub);
  const readiness = getRoleReadiness(primary.sub, bindingWait);
  const roleDesc = primary.sub.description || ROLE_DESC_FALLBACK[primary.sub.role] || '';

  return (
    <>
      <Card className="space-y-2 border-primary bg-primary/5 p-3 ring-1 ring-primary/30">
        {/* Row 1: Badge + window title + actions */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <Badge variant="info">本窗口</Badge>
            <span className="truncate text-xs font-medium">{windowTitle}</span>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {renderRoleDropdownMenu('更换角色', 'outline', (to) =>
              setPendingSwitch({ from: fromTarget, to })
            )}
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={working}
              onClick={() => setPendingUnbind(fromTarget)}
              title="解除本窗口绑定"
            >
              <Unlink className="h-3 w-3" />
              <span>解除绑定</span>
            </Button>
          </div>
        </div>

        {/* Row 2: Role name + readiness + description (clickable to inspect/configure) */}
        <div className="space-y-1">
          {assignments.map((assign, index) => {
            const assignReadiness = getRoleReadiness(assign.sub, bindingWait);
            const assignDesc =
              assign.sub.description || ROLE_DESC_FALLBACK[assign.sub.role] || '';
            return (
              <div
                key={`${assign.sub.id}:${assign.member?.memberId || ''}`}
                role={onOpenRoleDetail ? 'button' : undefined}
                tabIndex={onOpenRoleDetail ? 0 : undefined}
                onClick={() => onOpenRoleDetail?.(assign.sub)}
                onKeyDown={(e) => {
                  if (!onOpenRoleDetail) return;
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onOpenRoleDetail(assign.sub);
                  }
                }}
                className={
                  onOpenRoleDetail
                    ? 'flex cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1 -mx-2 transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
                    : 'flex items-center justify-between gap-2'
                }
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-xs font-semibold text-foreground">
                      {assign.label}
                    </span>
                    <Badge variant={assignReadiness.variant}>{assignReadiness.label}</Badge>
                    {index === 0 && readiness.state === 'binding' && (
                      <Spinner className="h-3 w-3 text-primary" />
                    )}
                  </div>
                  {(assignDesc || roleDesc) && (
                    <p className="truncate text-[11px] text-muted-foreground">
                      {assignDesc || roleDesc}
                    </p>
                  )}
                </div>
                {onOpenRoleDetail && (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                )}
              </div>
            );
          })}
        </div>

        {/* Footer for self-identified source */}
        {thisWindow.source === 'identified' && (
          <div className="flex items-center gap-1 border-t border-primary/15 pt-1.5 text-[10px] text-muted-foreground">
            <RefreshCw className="h-2.5 w-2.5 shrink-0" />
            <span>
              识别于 {formatTimeAgo(thisWindow.identifiedAt)}，切换对话后请
            </span>
            <button
              type="button"
              disabled={identifying}
              onClick={onIdentify}
              className="cursor-pointer font-medium text-primary hover:underline disabled:opacity-50"
            >
              {identifying ? '重新识别中...' : '重新识别'}
            </button>
          </div>
        )}
      </Card>

      {/* Switch Role Confirm Dialog */}
      <AlertDialog
        open={Boolean(pendingSwitch)}
        onOpenChange={(open) => !open && setPendingSwitch(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>更换本窗口角色？</AlertDialogTitle>
            <AlertDialogDescription>
              将本窗口从「{pendingSwitch?.from.label}」切换为「{pendingSwitch?.to.label}」？「
              {pendingSwitch?.from.label}」将变为待绑定。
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
              确认更换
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
            <AlertDialogTitle>解除窗口绑定？</AlertDialogTitle>
            <AlertDialogDescription>
              解除后「{pendingUnbind?.label}」将变为待绑定状态，无法自动接收新任务通知。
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
