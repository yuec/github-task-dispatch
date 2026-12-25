import * as React from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, FilePlus2, Layers, ShieldAlert, Sparkles, X } from 'lucide-react';
import type { BusinessFlowMutationResponse, BusinessFlowValidationFailure } from '@/types';
import { matchesFlowResponseTarget } from '@/lib/scope';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Spinner } from '@/components/ui/spinner';

const FLOW_ID_RE = /^[a-z0-9][a-z0-9_-]{0,79}$/;

export interface BusinessFlowCreateFormProps {
  repo: string;
  scopeKey?: string;
  localPathMissing: boolean;
  existingFlowIds: string[];
  confirmedFlowIds?: string[];
  defaultFlowId?: string;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onSuccess: (res: BusinessFlowMutationResponse, mode: 'draft' | 'init', targetRepo?: string) => void;
  onDraftPartialFailure?: (res: BusinessFlowMutationResponse, targetRepo?: string) => void;
  onCancel?: () => void;
  idPrefix?: string;
}

export function BusinessFlowCreateForm({
  repo,
  scopeKey = '',
  localPathMissing,
  existingFlowIds,
  confirmedFlowIds = [],
  defaultFlowId = 'core-flow',
  callUiTool,
  onSuccess,
  onDraftPartialFailure,
  onCancel,
  idPrefix = 'bf-create',
}: BusinessFlowCreateFormProps) {
  const [flowId, setFlowId] = React.useState(defaultFlowId);
  const [title, setTitle] = React.useState('');
  const [goal, setGoal] = React.useState('');
  const [submittingMode, setSubmittingMode] = React.useState<'' | 'draft' | 'init'>('');
  const [formError, setFormError] = React.useState('');
  const scopeGuard = scopeKey || repo;
  const repoRef = React.useRef(scopeGuard);
  const prevRepoRef = React.useRef(scopeGuard);
  const submitReqRef = React.useRef(0);
  repoRef.current = scopeGuard;
  if (prevRepoRef.current !== scopeGuard) {
    prevRepoRef.current = scopeGuard;
    submitReqRef.current += 1;
  }

  React.useEffect(() => {
    setFlowId(defaultFlowId);
    setTitle('');
    setGoal('');
    setFormError('');
    setSubmittingMode('');
  }, [scopeGuard, defaultFlowId]);

  const submitting = submittingMode !== '';

  const validateInputs = (mode: 'draft' | 'init') => {
    const cleanId = flowId.trim();
    if (!cleanId) {
      return { ok: false as const, error: '请输入业务线 ID（例如 core-flow）' };
    }
    if (!FLOW_ID_RE.test(cleanId)) {
      return {
        ok: false as const,
        error: '业务线 ID 仅支持小写字母、数字、连字符 - 与下划线 _，且须以字母或数字开头',
      };
    }
    if (mode === 'init' && existingFlowIds.includes(cleanId)) {
      return {
        ok: false as const,
        error: `业务线 "${cleanId}" 已存在，请更换新的 flowId`,
      };
    }
    if (mode === 'draft' && confirmedFlowIds.includes(cleanId)) {
      return {
        ok: false as const,
        error: `该业务线 "${cleanId}" 已确认基线，不支持再次发起冷启动起草`,
      };
    }
    return {
      ok: true as const,
      cleanId,
      cleanTitle: title.trim(),
      cleanGoal: goal.trim(),
    };
  };

  const handleSubmit = async (mode: 'draft' | 'init') => {
    const targetRepo = repo;
    const targetGuard = scopeKey || targetRepo;
    if (localPathMissing || submitting || !targetRepo) return;
    const validated = validateInputs(mode);
    if (!validated.ok) {
      setFormError(validated.error);
      return;
    }

    const reqId = ++submitReqRef.current;
    setSubmittingMode(mode);
    setFormError('');
    try {
      const toolName =
        mode === 'draft' ? 'ui_request_business_flow_draft' : 'ui_init_business_flow';
      const payload: Record<string, any> = {
        repo: targetRepo,
        ...(scopeKey ? { scopeKey } : {}),
        flowId: validated.cleanId,
      };
      if (validated.cleanTitle) payload.title = validated.cleanTitle;
      if (validated.cleanGoal) payload.goal = validated.cleanGoal;

      const res = (await callUiTool(toolName, payload)) as BusinessFlowMutationResponse;
      if (reqId !== submitReqRef.current || targetGuard !== repoRef.current) return;
      if (!matchesFlowResponseTarget(res, targetGuard)) return;
      if (res && res.ok === false) {
        const msg = res.error || (mode === 'draft' ? '创建 GitHub 起草单失败' : '创建空白草案失败');
        if (
          mode === 'draft' &&
          res.errorCode !== 'flow_already_confirmed' &&
          (res.localDraftCreated || res.localDraftExisted) &&
          Array.isArray(res.flows) &&
          res.flows.length > 0 &&
          onDraftPartialFailure
        ) {
          onDraftPartialFailure(res, targetGuard);
          return;
        }
        setFormError(msg);
        return;
      }
      onSuccess(res, mode, targetGuard);
    } catch (err: any) {
      if (reqId !== submitReqRef.current || targetGuard !== repoRef.current) return;
      setFormError(err?.message || (mode === 'draft' ? '发起 Control 起草失败' : '创建空白草案失败'));
    } finally {
      if (reqId === submitReqRef.current && targetGuard === repoRef.current) {
        setSubmittingMode('');
      }
    }
  };

  return (
    <div className="space-y-2.5 text-left">
      {localPathMissing && (
        <Alert variant="warning">
          <AlertCircle />
          <AlertDescription className="text-[11px] [overflow-wrap:anywhere]">
            尚未绑定本地仓库目录，请先前往右上角「设置 -&gt; 仓库」配置本地目录后再创建或起草业务地图。
          </AlertDescription>
        </Alert>
      )}

      {formError && (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertDescription className="text-[11px] [overflow-wrap:anywhere]">
            {formError}
          </AlertDescription>
        </Alert>
      )}

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-id`} className="text-[11px] text-foreground">
            业务线 ID (flowId)
          </Label>
          <Input
            id={`${idPrefix}-id`}
            value={flowId}
            disabled={localPathMissing || submitting}
            onChange={(e) => {
              setFlowId(e.target.value);
              if (formError) setFormError('');
            }}
            placeholder="core-flow"
            className="font-mono text-xs"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-title`} className="text-[11px] text-foreground">
            标题
          </Label>
          <Input
            id={`${idPrefix}-title`}
            value={title}
            disabled={localPathMissing || submitting}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="例如：核心交易主流程"
            className="text-xs"
          />
        </div>
      </div>

      <div className="space-y-1">
        <Label htmlFor={`${idPrefix}-goal`} className="text-[11px] text-foreground">
          目标（可选）
        </Label>
        <Input
          id={`${idPrefix}-goal`}
          value={goal}
          disabled={localPathMissing || submitting}
          onChange={(e) => setGoal(e.target.value)}
          placeholder="例如：端到端覆盖下单、风控审批与履约确认"
          className="text-xs"
        />
      </div>

      <div className="flex flex-col gap-2 pt-0.5 sm:flex-row sm:flex-wrap sm:items-center">
        <Button
          type="button"
          size="sm"
          className="w-full sm:w-auto"
          disabled={localPathMissing || submitting}
          onClick={() => void handleSubmit('draft')}
        >
          {submittingMode === 'draft' ? <Spinner className="h-3.5 w-3.5" /> : <Sparkles className="h-3.5 w-3.5" />}
          <span>一键创建并请 Control 起草</span>
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="w-full sm:w-auto"
          disabled={localPathMissing || submitting}
          onClick={() => void handleSubmit('init')}
        >
          {submittingMode === 'init' ? <Spinner className="h-3.5 w-3.5" /> : <FilePlus2 className="h-3.5 w-3.5" />}
          <span>仅创建空白草案</span>
        </Button>
        {onCancel && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="w-full sm:ml-auto sm:w-auto"
            disabled={submitting}
            onClick={onCancel}
          >
            取消
          </Button>
        )}
      </div>
    </div>
  );
}

export interface BusinessFlowCreatePanelProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  repo: string;
  scopeKey?: string;
  localPathMissing: boolean;
  existingFlowIds: string[];
  confirmedFlowIds?: string[];
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onSuccess: (res: BusinessFlowMutationResponse, mode: 'draft' | 'init', targetRepo?: string) => void;
  onDraftPartialFailure?: (res: BusinessFlowMutationResponse, targetRepo?: string) => void;
}

export function BusinessFlowCreatePanel({
  open,
  onOpenChange,
  repo,
  scopeKey = '',
  localPathMissing,
  existingFlowIds,
  confirmedFlowIds = [],
  callUiTool,
  onSuccess,
  onDraftPartialFailure,
}: BusinessFlowCreatePanelProps) {
  const defaultFlowId = existingFlowIds.includes('core-flow') ? '' : 'core-flow';
  const scopeGuard = scopeKey || repo;
  const repoRef = React.useRef(scopeGuard);
  repoRef.current = scopeGuard;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md p-4">
        <DialogHeader className="space-y-1">
          <DialogTitle className="text-sm">新增业务线</DialogTitle>
          <DialogDescription className="text-xs [overflow-wrap:anywhere]">
            在当前仓库生成本地草案并可选发起 stage:spec 起草单，交 Control 梳理真实流程后人工确认基线。
          </DialogDescription>
        </DialogHeader>
        <BusinessFlowCreateForm
          repo={repo}
          scopeKey={scopeKey}
          localPathMissing={localPathMissing}
          existingFlowIds={existingFlowIds}
          confirmedFlowIds={confirmedFlowIds}
          defaultFlowId={defaultFlowId}
          callUiTool={callUiTool}
          onSuccess={(res, mode, targetRepo = scopeGuard) => {
            if (targetRepo !== repoRef.current) return;
            onOpenChange(false);
            onSuccess(res, mode, targetRepo);
          }}
          onDraftPartialFailure={(res, targetRepo = scopeGuard) => {
            if (targetRepo !== repoRef.current) return;
            onOpenChange(false);
            onDraftPartialFailure?.(res, targetRepo);
          }}
          onCancel={() => onOpenChange(false)}
          idPrefix="bf-modal-create"
        />
      </DialogContent>
    </Dialog>
  );
}

export function BusinessFlowStatusBanners({
  repo,
  loadError,
  actionError,
  actionErrorIssueNumber = 0,
  actionNotice,
  gitError,
  invalidFlows,
  onRetry,
  onClearActionError,
  onOpenTask,
}: {
  repo: string;
  loadError: string;
  actionError: string;
  actionErrorIssueNumber?: number;
  actionNotice: { title: string; detail?: string; issueNumber?: number } | null;
  gitError: string;
  invalidFlows: BusinessFlowValidationFailure[];
  onRetry: () => void;
  onClearActionError: () => void;
  onOpenTask?: (repo: string, number: number) => void;
}) {
  return (
    <>
      {loadError && (
        <Alert variant="destructive">
          <AlertCircle />
          <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
            <AlertDescription className="[overflow-wrap:anywhere]">{loadError}</AlertDescription>
            <Button type="button" size="xs" variant="outline" onClick={onRetry}>
              重试
            </Button>
          </div>
        </Alert>
      )}
      {actionError && (
        <Alert variant="destructive">
          <AlertCircle />
          <div className="flex min-w-0 flex-1 items-start justify-between gap-2">
            <div className="min-w-0 flex-1 space-y-1">
              <AlertDescription className="text-[11px] [overflow-wrap:anywhere]">{actionError}</AlertDescription>
              {actionErrorIssueNumber > 0 && onOpenTask && (
                <Button type="button" size="xs" variant="outline" onClick={() => onOpenTask(repo, actionErrorIssueNumber)}>
                  查看 Issue #{actionErrorIssueNumber}
                </Button>
              )}
            </div>
            <Button type="button" size="xs" variant="ghost" className="h-5 shrink-0 px-1.5" onClick={onClearActionError} aria-label="关闭错误提示">
              <X className="h-3 w-3" />
            </Button>
          </div>
        </Alert>
      )}
      {actionNotice && (
        <Alert variant="default">
          <CheckCircle2 />
          <div className="min-w-0 flex-1 space-y-1">
            <AlertTitle className="text-xs [overflow-wrap:anywhere]">{actionNotice.title}</AlertTitle>
            {actionNotice.detail && <AlertDescription className="text-[11px] [overflow-wrap:anywhere]">{actionNotice.detail}</AlertDescription>}
            {actionNotice.issueNumber && onOpenTask && (
              <Button type="button" size="xs" variant="outline" onClick={() => onOpenTask(repo, actionNotice.issueNumber!)}>
                查看 Issue #{actionNotice.issueNumber}
              </Button>
            )}
          </div>
        </Alert>
      )}
      {gitError && (
        <Alert variant="destructive">
          <AlertTriangle />
          <AlertDescription className="text-[11px] [overflow-wrap:anywhere]">
            Git 状态读取异常（工作区差异暂不可用）: {gitError}
          </AlertDescription>
        </Alert>
      )}
      {invalidFlows.length > 0 && (
        <Alert variant="destructive">
          <ShieldAlert />
          <div className="min-w-0 flex-1 space-y-1">
            <AlertTitle>发现 {invalidFlows.length} 个流程 JSON 校验失败</AlertTitle>
            <AlertDescription className="space-y-1 text-[11px] [overflow-wrap:anywhere]">
              {invalidFlows.map((inv) => (
                <div key={inv.fileName} className="rounded bg-background/80 px-2 py-1">
                  <div className="font-mono font-semibold">{inv.fileName}</div>
                  {inv.errors.map((err, idx) => (
                    <div key={idx}>{err.path}: {err.message}</div>
                  ))}
                </div>
              ))}
            </AlertDescription>
          </div>
        </Alert>
      )}
    </>
  );
}

export function BusinessFlowEmptyState({
  repo,
  scopeKey = '',
  localPathMissing,
  existingFlowIds,
  confirmedFlowIds = [],
  callUiTool,
  onSuccess,
  onDraftPartialFailure,
}: {
  repo: string;
  scopeKey?: string;
  localPathMissing: boolean;
  existingFlowIds: string[];
  confirmedFlowIds?: string[];
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onSuccess: (res: BusinessFlowMutationResponse, mode: 'draft' | 'init', targetRepo?: string) => void;
  onDraftPartialFailure?: (res: BusinessFlowMutationResponse, targetRepo?: string) => void;
}) {
  return (
    <div className="space-y-3">
      <EmptyState
        className="px-3 py-5"
        icon={<Layers className="h-7 w-7 text-muted-foreground" />}
        title={localPathMissing ? '尚未绑定本地仓库目录' : '暂无业务流程地图'}
        description={
          localPathMissing
            ? '请先在右上角「设置 -> 仓库」绑定本地目录，再一键创建或请 Control 起草业务地图。'
            : '输入业务线 ID 与名称，一键在本地创建草案并请 Control 梳理真实主流程与验收场景。'
        }
      />
      <Card className="p-3.5">
        <BusinessFlowCreateForm
          repo={repo}
          scopeKey={scopeKey}
          localPathMissing={localPathMissing}
          existingFlowIds={existingFlowIds}
          confirmedFlowIds={confirmedFlowIds}
          defaultFlowId="core-flow"
          callUiTool={callUiTool}
          onSuccess={onSuccess}
          onDraftPartialFailure={onDraftPartialFailure}
          idPrefix="bf-empty-create"
        />
      </Card>
    </div>
  );
}
