import * as React from 'react';
import { AlertTriangle } from 'lucide-react';
import type { BindWindowTarget } from '@/types';
import { buildUnbindConfirmCopy, type UnbindConfirmContext } from '@/lib/per-role-bind-guard';
import { Alert, AlertDescription } from '@/components/ui/alert';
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

export interface UnbindConfirmAlertDialogProps {
  target: BindWindowTarget | null;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onCancel?: () => void;
  onConfirm: (target: BindWindowTarget) => void;
  conversationTitles?: Record<string, string>;
  unbindContext?: UnbindConfirmContext;
  isThisWindow?: boolean;
  confirmLabel?: string;
  disabled?: boolean;
}

export function UnbindConfirmAlertDialog({
  target,
  open,
  onOpenChange,
  onCancel,
  onConfirm,
  conversationTitles,
  unbindContext,
  isThisWindow = false,
  confirmLabel,
  disabled = false,
}: UnbindConfirmAlertDialogProps) {
  const isOpen = open !== undefined ? open : Boolean(target);
  const copy = buildUnbindConfirmCopy(target, {
    ...unbindContext,
    conversationTitles,
    isThisWindow,
    confirmLabel,
  });

  return (
    <AlertDialog
      open={isOpen}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          onOpenChange?.(false);
        }
      }}
    >
      <AlertDialogContent className="sm:max-w-md">
        <AlertDialogHeader>
          <AlertDialogTitle>{copy.title}</AlertDialogTitle>
          <AlertDialogDescription>{copy.description}</AlertDialogDescription>
        </AlertDialogHeader>

        {target && (
          <div className="space-y-2 text-xs">
            <div className="space-y-1 rounded-md border border-border bg-muted/40 px-3 py-2">
              <div className="flex items-center justify-between gap-2">
                <span className="shrink-0 text-muted-foreground">目标角色</span>
                <span className="truncate font-medium text-foreground">{target.label}</span>
              </div>
              {copy.boundSummary && (
                <div className="flex items-center justify-between gap-2">
                  <span className="shrink-0 text-muted-foreground">当前绑定</span>
                  <span
                    className={`min-w-0 truncate text-[11px] text-foreground${
                      /[\u4e00-\u9fff]/.test(copy.boundSummary) ? '' : ' font-mono'
                    }`}
                  >
                    {copy.boundSummary}
                  </span>
                </div>
              )}
              {copy.resetTargetSummary && (
                <div className="flex items-center justify-between gap-2">
                  <span className="shrink-0 text-muted-foreground">解绑去向</span>
                  <span className="min-w-0 break-words text-right text-[11px] text-foreground">
                    {copy.resetTargetSummary}
                  </span>
                </div>
              )}
              {copy.cleanupPolicySummary && (
                <div className="flex items-center justify-between gap-2">
                  <span className="shrink-0 text-muted-foreground">清理策略</span>
                  <span className="min-w-0 break-words text-right text-[11px] text-foreground">
                    {copy.cleanupPolicySummary}
                  </span>
                </div>
              )}
            </div>

            {copy.cleanupWarning && (
              <Alert variant="warning">
                <AlertTriangle />
                <AlertDescription className="text-[11px] leading-snug">
                  {copy.cleanupWarning}
                </AlertDescription>
              </Alert>
            )}

            {copy.controlWarning && (
              <Alert variant="warning">
                <AlertTriangle />
                <AlertDescription className="text-[11px] leading-snug">
                  {copy.controlWarning}
                </AlertDescription>
              </Alert>
            )}
          </div>
        )}

        <AlertDialogFooter>
          <AlertDialogCancel onClick={() => onCancel?.()}>
            {copy.cancelLabel}
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={disabled || !target}
            onClick={() => {
              if (!target) return;
              onConfirm(target);
            }}
          >
            {copy.confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
