import * as React from 'react';
import { AlertCircle, AlertTriangle, ShieldCheck } from 'lucide-react';
import type { AppState, RepoConfig } from '@/types';
import {
  APPROVAL_MODE_OPTIONS,
  DEFAULT_HARD_FLOOR_ITEMS,
  getApprovalModeMeta,
  getSingleAccountReasonText,
  resolveUiApprovalMode,
  type ApprovalMode,
  type RepoApprovalStateView,
} from '@/types/approval-mode';
import { cn, isControlWritePending, WAVE2_READONLY_HINT } from '@/lib/utils';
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
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { useToast } from '@/components/ui/toaster';

export interface ApprovalModeCardProps {
  repoConfig: RepoConfig;
  approvalState?: RepoApprovalStateView;
  readonly?: boolean;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onStateUpdated: (next: AppState) => void;
}

function isReadonlyPendingFailure(value: any): boolean {
  if (!value) return false;
  if (isControlWritePending(value) || isControlWritePending(value?.cause)) return true;
  return typeof value?.message === 'string' && value.message.includes('CONTROL_WRITE_PENDING');
}

/**
 * Unified repository approval mode card with 4-mode Select, full-auto hard-floor AlertDialog,
 * and inline single-account self-review warning + Checkbox.
 */
export function ApprovalModeCard({
  repoConfig,
  approvalState,
  readonly = false,
  callUiTool,
  onStateUpdated,
}: ApprovalModeCardProps) {
  const { toast } = useToast();
  const checkboxId = React.useId();
  const [saving, setSaving] = React.useState(false);
  const [confirmFullAutoOpen, setConfirmFullAutoOpen] = React.useState(false);
  const [errorMsg, setErrorMsg] = React.useState('');

  React.useEffect(() => {
    setConfirmFullAutoOpen(false);
    setErrorMsg('');
  }, [repoConfig.scopeKey, repoConfig.repo]);

  const currentMode = resolveUiApprovalMode(approvalState?.approvalMode ?? repoConfig.approvalMode);
  const currentMeta = getApprovalModeMeta(currentMode);
  const allowSingleAccount =
    approvalState !== undefined
      ? Boolean(approvalState.allowSingleAccount)
      : Boolean(repoConfig.autoMergeAllowSingleAccount);
  const isSingleAccountRepo = Boolean(approvalState?.isSingleAccountRepo);
  const singleAccountReason = approvalState?.singleAccountReason || '';
  const isNoJudgeAccount = singleAccountReason === 'no_judge_account';
  const showSingleAccountSection =
    (currentMode === 'risk-only' || currentMode === 'full-auto') && isSingleAccountRepo;

  const hardFloorItems =
    Array.isArray(approvalState?.hardFloorItems) && approvalState.hardFloorItems.length > 0
      ? approvalState.hardFloorItems
      : DEFAULT_HARD_FLOOR_ITEMS;

  const notifyReadonlyProjection = () => {
    toast({ title: '当前为只读投影', description: WAVE2_READONLY_HINT });
  };

  const saveRepoApproval = async (
    patch: {
      approvalMode?: ApprovalMode;
      confirmFullAuto?: boolean;
      autoMergeAllowSingleAccount?: boolean;
    },
    successTitle: string
  ) => {
    if (saving || readonly) return false;
    setSaving(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_save_repo', {
        repo: repoConfig.repo,
        ...(repoConfig.scopeKey ? { scopeKey: repoConfig.scopeKey } : {}),
        ...patch,
      });
      if (isReadonlyPendingFailure(res)) {
        notifyReadonlyProjection();
        return false;
      }
      if (res?.ok === false) {
        throw new Error(res?.error || res?.message || '保存审批设置失败');
      }
      if (res?.state) {
        onStateUpdated(res.state);
      }
      toast(successTitle);
      return true;
    } catch (err: any) {
      if (isReadonlyPendingFailure(err)) {
        notifyReadonlyProjection();
        return false;
      }
      const msg = err?.message || '保存审批设置失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '保存审批设置失败', description: msg });
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleModeChange = (nextRaw: string) => {
    const nextMode = resolveUiApprovalMode(nextRaw);
    if (nextMode === currentMode || saving || readonly) return;
    if (currentMode !== 'full-auto' && nextMode === 'full-auto') {
      setConfirmFullAutoOpen(true);
      return;
    }
    void saveRepoApproval({ approvalMode: nextMode }, '已更新审批模式');
  };

  const handleConfirmFullAuto = async () => {
    try {
      await saveRepoApproval(
        { approvalMode: 'full-auto', confirmFullAuto: true },
        '已启用全自动审批模式'
      );
    } finally {
      setConfirmFullAutoOpen(false);
    }
  };

  const handleToggleSingleAccount = (nextChecked: boolean) => {
    if (saving || readonly || isNoJudgeAccount) return;
    void saveRepoApproval(
      { autoMergeAllowSingleAccount: nextChecked },
      nextChecked ? '已允许单账号自审自动合入' : '已关闭单账号自审自动合入'
    );
  };

  return (
    <Card className="min-w-0">
      <CardHeader className="min-w-0 pb-2.5">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <CardTitle className="min-w-0 truncate text-xs font-medium">审批模式与自动合入</CardTitle>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {saving && <Spinner className="h-3 w-3" />}
            <Badge variant={currentMeta.badgeVariant} className="font-mono text-[10px]">
              {currentMeta.badgeText}
            </Badge>
          </div>
        </div>
        <CardDescription className="min-w-0 text-[11px] leading-relaxed break-words">
          控制 PR 自动进入合并队列与人工审批门禁策略
        </CardDescription>
      </CardHeader>

      <CardContent className="min-w-0 space-y-2.5">
        {errorMsg && (
          <Alert variant="destructive" className="min-w-0">
            <AlertCircle />
            <AlertDescription className="min-w-0 break-words">{errorMsg}</AlertDescription>
          </Alert>
        )}

        <div className="min-w-0 space-y-1.5">
          <Select
            value={currentMode}
            onValueChange={handleModeChange}
            disabled={saving || readonly}
          >
            <SelectTrigger className="min-w-0 w-full" aria-label="仓库审批模式">
              <SelectValue placeholder="选择审批模式" />
            </SelectTrigger>
            <SelectContent>
              {APPROVAL_MODE_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <p className="min-w-0 text-[11px] leading-relaxed text-muted-foreground break-words">
            {currentMeta.summary}
          </p>
        </div>

        {showSingleAccountSection && (
          <Alert variant="warning" className="min-w-0">
            <AlertTriangle />
            <AlertDescription className="min-w-0 flex-1 space-y-2 break-words">
              <div>
                {isNoJudgeAccount
                  ? '当前未绑定独立 Judge GitHub 账号，须先在「账户与渠道」绑定独立 Judge 账号才能通过合并门禁；单账号自审勾选已禁用。'
                  : `当前仓库为单账号环境（${getSingleAccountReasonText(singleAccountReason)}），未勾选放行时低风险 PR 仍会被 AUTO_MERGE_SINGLE_ACCOUNT_BLOCKED 阻断。`}
              </div>
              <div className="flex min-w-0 flex-wrap items-center gap-2 pt-0.5">
                <Checkbox
                  id={checkboxId}
                  checked={allowSingleAccount}
                  disabled={saving || readonly || isNoJudgeAccount}
                  onCheckedChange={(checked) => handleToggleSingleAccount(Boolean(checked))}
                />
                <label
                  htmlFor={checkboxId}
                  className={cn(
                    'min-w-0 flex-1 text-[11px] font-medium leading-snug break-words select-none',
                    saving || readonly || isNoJudgeAccount
                      ? 'cursor-not-allowed opacity-70'
                      : 'cursor-pointer'
                  )}
                >
                  允许单账号自审自动合入
                </label>
              </div>
            </AlertDescription>
          </Alert>
        )}

        <AlertDialog open={confirmFullAutoOpen} onOpenChange={setConfirmFullAutoOpen}>
          <AlertDialogContent className="max-w-md">
            <AlertDialogHeader>
              <AlertDialogTitle>确认切换为全自动模式 (full-auto)？</AlertDialogTitle>
              <AlertDialogDescription>
                切换后非硬底线受控路径将由 Judge 验绿后自动合入；以下永久安全硬底线仍始终强制人工审批，不可绕过：
              </AlertDialogDescription>
            </AlertDialogHeader>
            <ul className="min-w-0 space-y-1 rounded-md border border-border bg-muted/40 p-2.5 text-[11px] leading-relaxed text-foreground">
              {hardFloorItems.map((item) => (
                <li key={item} className="min-w-0 break-words">
                  {item}
                </li>
              ))}
            </ul>
            <AlertDialogFooter className="flex-wrap gap-2">
              <AlertDialogCancel disabled={saving} onClick={() => setConfirmFullAutoOpen(false)}>
                取消
              </AlertDialogCancel>
              <AlertDialogAction disabled={saving} onClick={() => void handleConfirmFullAuto()}>
                {saving && <Spinner className="h-3.5 w-3.5" />}
                <span>确认启用 full-auto</span>
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </CardContent>
    </Card>
  );
}
