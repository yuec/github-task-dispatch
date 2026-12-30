import * as React from 'react';
import { MoreHorizontal } from 'lucide-react';
import type { BindWindowTarget, SubscriptionConfig } from '@/types';
import { getPerRoleBindGuard, type UnbindConfirmContext } from '@/lib/per-role-bind-guard';
import { formatBoundWindowLabel, safeConversationTitle } from '@/lib/role-binding-display';
import { UnbindConfirmAlertDialog } from '@/components/UnbindConfirmAlertDialog';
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
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

export interface DeskMoreMenuProps {
  name: string;
  isUnbound: boolean;
  sub: SubscriptionConfig;
  deskTarget: BindWindowTarget | null;
  isThisWindow: boolean;
  isFixedMode: boolean;
  isActiveRole: boolean;
  convId: string;
  windowTitle: string;
  identifying: boolean;
  currentTarget: BindWindowTarget | null;
  working: boolean;
  readonly?: boolean;
  conversationTitles?: Record<string, string>;
  onIdentify?: () => void;
  onOpenHumanChannel?: (subscription: SubscriptionConfig) => void;
  onOpenRoleDetail: (subscription: SubscriptionConfig) => void;
  onOpenBindDialog: (target: BindWindowTarget) => void;
  onRequestSwitch: (from: BindWindowTarget, to: BindWindowTarget) => void;
  onDirectBind: (to: BindWindowTarget) => void;
  onRequestUnbind: (target: BindWindowTarget, isThisWindow?: boolean) => void;
  hasUnbindHandler: boolean;
}

export function DeskMoreMenu({
  name,
  isUnbound,
  sub,
  deskTarget,
  isThisWindow,
  isFixedMode,
  isActiveRole,
  convId,
  windowTitle,
  identifying,
  currentTarget,
  working,
  readonly = false,
  conversationTitles,
  onIdentify,
  onOpenHumanChannel,
  onOpenRoleDetail,
  onOpenBindDialog,
  onRequestSwitch,
  onDirectBind,
  onRequestUnbind,
  hasUnbindHandler,
}: DeskMoreMenuProps) {
  const safeWindowTitle =
    safeConversationTitle(convId, conversationTitles) ||
    (windowTitle && (!convId || !windowTitle.includes(convId.trim())) ? windowTitle.trim() : '');
  const thisWindowHeader =
    formatBoundWindowLabel(
      convId,
      safeWindowTitle ? { [convId]: safeWindowTitle } : conversationTitles,
      'pipe'
    ) ||
    safeWindowTitle ||
    '固定窗口';
  const canSwitch = Boolean(isFixedMode && isActiveRole && deskTarget);
  const bindGuard = deskTarget ? getPerRoleBindGuard(deskTarget, { conversationTitles }) : null;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={`${name} 操作菜单`}
          className="gtd-office-more-btn h-5 w-5 rounded-full bg-background/85 text-muted-foreground hover:bg-background hover:text-foreground"
        >
          <MoreHorizontal className="size-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="bottom" align="end" sideOffset={4} className="w-56">
        {isThisWindow ? (
          <>
            <DropdownMenuLabel className="space-y-0.5">
              <div className="truncate font-semibold text-foreground">{name}</div>
              <div className="truncate font-mono text-[10px] font-normal text-muted-foreground">
                {thisWindowHeader}
              </div>
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
            {sub.role === 'control' && onOpenHumanChannel && (
              <DropdownMenuItem onSelect={() => onOpenHumanChannel(sub)}>
                外部沟通渠道设置
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onSelect={() => onOpenRoleDetail(sub)}>
              查看角色详情与设置
            </DropdownMenuItem>
            {onIdentify && (
              <DropdownMenuItem
                disabled={readonly || identifying}
                onSelect={() => {
                  if (!readonly && !identifying) onIdentify();
                }}
              >
                {identifying ? '重新识别中...' : '重新识别本窗口'}
              </DropdownMenuItem>
            )}
            {deskTarget && hasUnbindHandler && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  className="text-destructive focus:text-destructive"
                  disabled={readonly || working}
                  onSelect={() => {
                    if (!readonly) onRequestUnbind(deskTarget, true);
                  }}
                >
                  解除本窗口绑定
                </DropdownMenuItem>
              </>
            )}
          </>
        ) : (
          <>
            {bindGuard?.isBoundPerRole && deskTarget ? (
              <>
                <DropdownMenuLabel className="whitespace-normal text-[11px] font-normal leading-snug text-muted-foreground">
                  {bindGuard.guidanceShort}
                </DropdownMenuLabel>
                {hasUnbindHandler && (
                  <DropdownMenuItem
                    className="text-destructive focus:text-destructive"
                    disabled={readonly || working}
                    onSelect={() => {
                      if (!readonly) onRequestUnbind(deskTarget, false);
                    }}
                  >
                    解除绑定
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
              </>
            ) : canSwitch && deskTarget && (
              <>
                {convId && currentTarget ? (
                  <>
                    <DropdownMenuItem
                      disabled={readonly || working}
                      onSelect={() => {
                        if (!readonly) onRequestSwitch(currentTarget, deskTarget);
                      }}
                    >
                      {`切换本窗口为 ${name}`}
                    </DropdownMenuItem>
                    {isUnbound && (
                      <DropdownMenuItem
                        disabled={readonly}
                        onSelect={() => {
                          if (!readonly) onOpenBindDialog(deskTarget);
                        }}
                      >
                        绑定其他对话
                      </DropdownMenuItem>
                    )}
                  </>
                ) : convId && !currentTarget ? (
                  <>
                    <DropdownMenuItem
                      disabled={readonly || working}
                      onSelect={() => {
                        if (!readonly && !working) onDirectBind(deskTarget);
                      }}
                    >
                      {`绑定本窗口为 ${name}`}
                    </DropdownMenuItem>
                    {isUnbound && (
                      <DropdownMenuItem
                        disabled={readonly}
                        onSelect={() => {
                          if (!readonly) onOpenBindDialog(deskTarget);
                        }}
                      >
                        绑定其他对话
                      </DropdownMenuItem>
                    )}
                  </>
                ) : (
                  <DropdownMenuItem
                    disabled={readonly}
                    onSelect={() => {
                      if (!readonly) onOpenBindDialog(deskTarget);
                    }}
                  >
                    绑定其他对话
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
              </>
            )}
            <DropdownMenuItem onSelect={() => onOpenRoleDetail(sub)}>
              查看角色详情与设置
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function DeskConfirmDialogs({
  pendingSwitch,
  pendingUnbind,
  disabled = false,
  conversationTitles,
  unbindContext,
  onClearSwitch,
  onClearUnbind,
  onConfirmSwitch,
  onConfirmUnbind,
}: {
  pendingSwitch: { from: BindWindowTarget; to: BindWindowTarget } | null;
  pendingUnbind: { target: BindWindowTarget; isThisWindow: boolean } | null;
  disabled?: boolean;
  conversationTitles?: Record<string, string>;
  unbindContext?: UnbindConfirmContext;
  onClearSwitch: () => void;
  onClearUnbind: () => void;
  onConfirmSwitch: (pair: { from: BindWindowTarget; to: BindWindowTarget }) => void;
  onConfirmUnbind: (target: BindWindowTarget) => void;
}) {
  return (
    <>
      <AlertDialog
        open={Boolean(pendingSwitch)}
        onOpenChange={(open) => !open && onClearSwitch()}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>切换本窗口角色？</AlertDialogTitle>
            <AlertDialogDescription>
              本窗口将从「{pendingSwitch?.from.label}」切换为「{pendingSwitch?.to.label}」，「
              {pendingSwitch?.from.label}」将变为待绑定
              {pendingSwitch?.to.currentConvId || pendingSwitch?.to.windowBound
                ? `，「${pendingSwitch?.to.label}」原绑定的窗口将被解除`
                : ''}
              。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              disabled={disabled}
              onClick={() => {
                if (!pendingSwitch || disabled) return;
                onConfirmSwitch(pendingSwitch);
              }}
            >
              确认切换
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <UnbindConfirmAlertDialog
        target={pendingUnbind?.target ?? null}
        conversationTitles={conversationTitles}
        unbindContext={unbindContext}
        isThisWindow={Boolean(pendingUnbind?.isThisWindow)}
        disabled={disabled}
        onCancel={onClearUnbind}
        onOpenChange={(open) => !open && onClearUnbind()}
        onConfirm={(target) => {
          if (!disabled) onConfirmUnbind(target);
        }}
      />
    </>
  );
}
