import * as React from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Code2,
  Copy,
  GitBranch,
  History,
  Plus,
  RefreshCw,
  Sparkles,
  X,
  XCircle,
} from 'lucide-react';
import type {
  BusinessFlowDetailResponse,
  BusinessFlowHistoryEntry,
  BusinessFlowMutationResponse,
  BusinessFlowsListResponse,
} from '@/types';
import { matchesFlowResponseTarget } from '@/lib/scope';
import { cn, copyTextToClipboard } from '@/lib/utils';
import {
  BusinessFlowCreatePanel,
  BusinessFlowEmptyState,
  BusinessFlowStatusBanners,
} from '@/components/BusinessFlowCreatePanel';
import {
  BusinessFlowHistoryPanel,
  DiffLinesBlock,
  FlowStepCard,
  RECEIPT_BADGE_META,
  VirtualAddedNodeCard,
  doesDiffTouchNode,
  getWorkingEdgeChange,
  getWorkingNodeChange,
  resolveActorLabel,
} from '@/components/BusinessFlowStepCard';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useToast } from '@/components/ui/toaster';

export interface BusinessFlowSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  repo: string;
  scopeKey?: string;
  readonly?: boolean;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onOpenTask?: (repo: string, number: number) => void;
}

export function BusinessFlowSheet({
  open,
  onOpenChange,
  repo,
  scopeKey = '',
  readonly = false,
  callUiTool,
  onOpenTask,
}: BusinessFlowSheetProps) {
  const { toast } = useToast();
  const [loading, setLoading] = React.useState(false);
  const [loadError, setLoadError] = React.useState('');
  const [listData, setListData] = React.useState<BusinessFlowsListResponse | null>(null);
  const [selectedFlowId, setSelectedFlowId] = React.useState('');
  const [activeTab, setActiveTab] = React.useState<'journey' | 'history'>('journey');
  const [onlyInFlight, setOnlyInFlight] = React.useState(false);
  const [showMermaid, setShowMermaid] = React.useState(false);
  const [mermaidCopied, setMermaidCopied] = React.useState(false);
  const [createOpen, setCreateOpen] = React.useState(false);
  const [confirmingFlowId, setConfirmingFlowId] = React.useState('');
  const [actionError, setActionError] = React.useState('');
  const [actionErrorIssueNumber, setActionErrorIssueNumber] = React.useState(0);
  const [actionNotice, setActionNotice] = React.useState<{
    title: string;
    detail?: string;
    issueNumber?: number;
  } | null>(null);
  const [expandedNodes, setExpandedNodes] = React.useState<Record<string, boolean>>({});
  const [historyNodeFilter, setHistoryNodeFilter] = React.useState('all');
  const [detailLoading, setDetailLoading] = React.useState(false);
  const [detailError, setDetailError] = React.useState('');
  const [detailMap, setDetailMap] = React.useState<Record<string, BusinessFlowDetailResponse>>({});

  const listReqRef = React.useRef(0);
  const detailReqRef = React.useRef(0);
  const mutationReqRef = React.useRef(0);
  const scopeGuard = scopeKey || repo;
  const repoRef = React.useRef(scopeGuard);
  const prevRepoRef = React.useRef(scopeGuard);
  repoRef.current = scopeGuard;

  const loadFlows = React.useCallback(async () => {
    const targetRepo = repo;
    const targetGuard = scopeKey || targetRepo;
    if (!targetRepo) return;
    const reqId = ++listReqRef.current;
    detailReqRef.current += 1;
    setLoading(true);
    setDetailLoading(false);
    setLoadError('');
    setDetailError('');
    try {
      const res = (await callUiTool('ui_get_business_flows', {
        repo: targetRepo,
        ...(scopeKey ? { scopeKey } : {}),
      })) as BusinessFlowsListResponse;
      if (reqId !== listReqRef.current || targetGuard !== repoRef.current) return;
      if (!matchesFlowResponseTarget(res, targetGuard)) return;
      setListData(res);
      setDetailMap({});
      setSelectedFlowId((prev) => {
        if (prev && (res.flows || []).some((f) => f.flow.id === prev)) return prev;
        return res.flows?.[0]?.flow.id || '';
      });
    } catch (err: any) {
      if (reqId !== listReqRef.current || targetGuard !== repoRef.current) return;
      setLoadError(err?.message || '读取业务地图失败');
    } finally {
      if (reqId === listReqRef.current && targetGuard === repoRef.current) setLoading(false);
    }
  }, [repo, scopeKey, callUiTool]);

  const loadFlowDetail = React.useCallback(
    async (flowId: string, force = false) => {
      const targetRepo = repo;
      const targetGuard = scopeKey || targetRepo;
      if (!targetRepo || !flowId) return;
      const cacheKey = `${targetGuard}::${flowId}`;
      if (!force && detailMap[cacheKey]) return;
      const reqId = ++detailReqRef.current;
      setDetailLoading(true);
      setDetailError('');
      try {
        const res = (await callUiTool('ui_get_business_flow_detail', {
          repo: targetRepo,
          ...(scopeKey ? { scopeKey } : {}),
          flowId,
          limit: 50,
        })) as BusinessFlowDetailResponse;
        if (reqId !== detailReqRef.current || targetGuard !== repoRef.current) return;
        if (!matchesFlowResponseTarget(res, targetGuard)) return;
        setDetailMap((prev) => ({ ...prev, [cacheKey]: res }));
      } catch (err: any) {
        if (reqId !== detailReqRef.current || targetGuard !== repoRef.current) return;
        setDetailError(err?.message || '加载变更历史失败');
      } finally {
        if (reqId === detailReqRef.current && targetGuard === repoRef.current) {
          setDetailLoading(false);
        }
      }
    },
    [repo, scopeKey, callUiTool, detailMap]
  );

  React.useEffect(() => {
    if (prevRepoRef.current === scopeGuard) return;
    prevRepoRef.current = scopeGuard;
    repoRef.current = scopeGuard;
    listReqRef.current += 1;
    detailReqRef.current += 1;
    mutationReqRef.current += 1;
    setLoading(false);
    setDetailLoading(false);
    setListData(null);
    setSelectedFlowId('');
    setDetailMap({});
    setExpandedNodes({});
    setHistoryNodeFilter('all');
    setOnlyInFlight(false);
    setShowMermaid(false);
    setCreateOpen(false);
    setConfirmingFlowId('');
    setActionError('');
    setActionErrorIssueNumber(0);
    setActionNotice(null);
    setLoadError('');
    setDetailError('');
  }, [scopeGuard]);

  React.useEffect(() => {
    if (!open) {
      listReqRef.current += 1;
      detailReqRef.current += 1;
      setLoading(false);
      setDetailLoading(false);
      return;
    }
    if (repo) {
      void loadFlows();
    }
  }, [open, repo, scopeGuard, loadFlows]);

  React.useEffect(() => {
    if (open && activeTab === 'history' && selectedFlowId) {
      void loadFlowDetail(selectedFlowId);
    }
  }, [open, activeTab, selectedFlowId, loadFlowDetail]);

  const flows = listData?.flows || [];
  const invalidFlows = listData?.invalidFlows || [];
  const selectedFlow = React.useMemo(
    () => flows.find((f) => f.flow.id === selectedFlowId) || flows[0] || null,
    [flows, selectedFlowId]
  );

  const selectedDetail =
    selectedFlow && scopeGuard ? detailMap[`${scopeGuard}::${selectedFlow.flow.id}`] || null : null;
  const activeHistory = selectedDetail?.history || null;

  const handleCopyMermaid = React.useCallback(
    async (text: string) => {
      try {
        await copyTextToClipboard(text);
        setMermaidCopied(true);
        toast({ title: '已复制 Mermaid 导图文本' });
        setTimeout(() => setMermaidCopied(false), 1600);
      } catch (err: any) {
        toast({
          variant: 'destructive',
          title: '复制失败',
          description: err?.message || '剪贴板不可用',
        });
      }
    },
    [toast]
  );

  const handleCreateSuccess = React.useCallback(
    (res: BusinessFlowMutationResponse, mode: 'draft' | 'init', targetRepo = repoRef.current) => {
      if (targetRepo !== repoRef.current) return;
      if (!matchesFlowResponseTarget(res, targetRepo)) return;
      listReqRef.current += 1;
      setActionError('');
      setActionErrorIssueNumber(0);
      if (Array.isArray(res?.flows)) {
        setListData(res);
        setDetailMap({});
      }
      const nextId = res?.createdFlowId || res?.flowId || res?.flows?.[0]?.flow.id || '';
      if (nextId) setSelectedFlowId(nextId);
      setActiveTab('journey');
      setHistoryNodeFilter('all');
      if (mode === 'draft' && res?.issueCreated && res.issue) {
        setActionNotice({
          title: `已创建业务线草案并向 Control 发起起草单 Issue #${res.issue.number}`,
          detail: `本地文件 docs/flows/${nextId}.json 已就绪，待 Control 完善并人工确认基线。`,
          issueNumber: res.issue.number,
        });
        toast({
          title: `已发起起草单 Issue #${res.issue.number}`,
          description: res.issue.title,
        });
      } else {
        setActionNotice({
          title: `已创建空白业务线草案 ${nextId}`,
          detail: `已写入 docs/flows/${nextId}.json 与 .md（状态：草稿）。`,
        });
        toast({ title: `已创建业务线草案 ${nextId}` });
      }
    },
    [toast]
  );

  const handleDraftPartialFailure = React.useCallback(
    (res: BusinessFlowMutationResponse, targetRepo = repoRef.current) => {
      if (targetRepo !== repoRef.current) return;
      if (!matchesFlowResponseTarget(res, targetRepo)) return;
      listReqRef.current += 1;
      if (Array.isArray(res?.flows)) {
        setListData(res);
        setDetailMap({});
      }
      const nextId = res?.flowId || res?.flows?.[0]?.flow.id || '';
      if (nextId) setSelectedFlowId(nextId);
      setActiveTab('journey');
      const prefix = res?.localDraftCreated
        ? `本地草案 docs/flows/${nextId}.json 已创建，但未能创建 GitHub 起草单`
        : res?.localDraftExisted
          ? `本地草案 docs/flows/${nextId}.json 已存在，但未能创建 GitHub 起草单`
          : '未能创建 GitHub 起草单';
      const detailMsg = `${prefix}：${res?.error || '未知错误'}`;
      setActionNotice(null);
      setActionError(detailMsg);
      setActionErrorIssueNumber(
        res?.errorCode === 'duplicate_draft_issue' && res?.existingIssue?.number
          ? Number(res.existingIssue.number)
          : 0
      );
      toast({
        variant: 'destructive',
        title: '创建 GitHub 起草单失败',
        description: detailMsg,
      });
    },
    [toast]
  );

  const handleConfirmBaseline = React.useCallback(
    async (flowId: string) => {
      const targetRepo = repo;
      const targetGuard = scopeKey || targetRepo;
      if (readonly || !targetRepo || !flowId || confirmingFlowId) return;
      const reqId = ++mutationReqRef.current;
      setConfirmingFlowId(flowId);
      setActionError('');
      setActionErrorIssueNumber(0);
      try {
        const res = (await callUiTool('ui_confirm_business_flow', {
          repo: targetRepo,
          ...(scopeKey ? { scopeKey } : {}),
          flowId,
        })) as BusinessFlowMutationResponse;
        if (reqId !== mutationReqRef.current || targetGuard !== repoRef.current) return;
        if (!matchesFlowResponseTarget(res, targetGuard)) return;
        if (res && res.ok === false) {
          throw new Error(res.error || '确认基线失败');
        }
        listReqRef.current += 1;
        if (Array.isArray(res?.flows)) {
          setListData(res);
          setDetailMap({});
        }
        setActionNotice({
          title: `已确认业务线 ${flowId} 基线`,
          detail: `docs/flows/${flowId}.json 与 .md 已升级为已确认（confirmed）。`,
        });
        toast({ title: `已确认业务线 ${flowId} 基线` });
      } catch (err: any) {
        if (reqId !== mutationReqRef.current || targetGuard !== repoRef.current) return;
        const msg = err?.message || '确认基线失败';
        setActionError(msg);
        toast({
          variant: 'destructive',
          title: '确认基线失败',
          description: msg,
        });
      } finally {
        if (reqId === mutationReqRef.current && targetGuard === repoRef.current) {
          setConfirmingFlowId('');
        }
      }
    },
    [repo, scopeKey, readonly, confirmingFlowId, callUiTool, toast]
  );

  const nodeLabelMap = React.useMemo(() => {
    const map = new Map<string, string>();
    if (selectedFlow) {
      for (const n of selectedFlow.flow.nodes) map.set(n.id, n.label);
      for (const v of selectedFlow.inFlight.virtualAddedNodes) map.set(v.id, v.id);
    }
    return map;
  }, [selectedFlow]);

  const nodeIndexMap = React.useMemo(() => {
    const map = new Map<string, number>();
    if (selectedFlow) {
      selectedFlow.flow.nodes.forEach((n, idx) => map.set(n.id, idx));
    }
    return map;
  }, [selectedFlow]);

  const visibleNodes = React.useMemo(() => {
    if (!selectedFlow) return [];
    if (!onlyInFlight) return selectedFlow.flow.nodes;
    return selectedFlow.flow.nodes.filter((n) => {
      if (selectedFlow.inFlight.nodes[n.id]) return true;
      if (getWorkingNodeChange(selectedFlow.workingDiff, n.id)) return true;
      return selectedFlow.flow.edges.some(
        (e) =>
          (e.from === n.id || e.to === n.id) &&
          Boolean(selectedFlow.inFlight.edges[e.id] || getWorkingEdgeChange(selectedFlow.workingDiff, e.id))
      );
    });
  }, [selectedFlow, onlyInFlight]);

  const historyNodeOptions = React.useMemo(() => {
    const map = new Map<string, string>();
    if (selectedFlow) {
      for (const n of selectedFlow.flow.nodes) map.set(n.id, n.label);
    }
    for (const entry of activeHistory?.entries || []) {
      const d = entry.diff;
      if (!d) continue;
      for (const n of d.nodes.added) if (!map.has(n.id)) map.set(n.id, n.after.label || n.id);
      for (const n of d.nodes.modified) if (!map.has(n.id)) map.set(n.id, n.after.label || n.id);
      for (const n of d.nodes.removed) if (!map.has(n.id)) map.set(n.id, n.before.label || n.id);
    }
    return Array.from(map.entries());
  }, [selectedFlow, activeHistory]);

  const filteredHistoryEntries: BusinessFlowHistoryEntry[] = React.useMemo(() => {
    const list = activeHistory?.entries || [];
    if (historyNodeFilter === 'all') return list;
    return list.filter((entry) => doesDiffTouchNode(entry.diff, historyNodeFilter));
  }, [activeHistory, historyNodeFilter]);

  const overallBadge = selectedFlow
    ? RECEIPT_BADGE_META[selectedFlow.receiptEvaluation.status]
    : null;
  const existingFlowIds = React.useMemo(() => flows.map((f) => f.flow.id), [flows]);
  const confirmedFlowIds = React.useMemo(
    () => flows.filter((f) => f.flow.status === 'confirmed').map((f) => f.flow.id),
    [flows]
  );

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent variant="thread" className="max-w-xl" hideClose>
        <SheetHeader className="space-y-1.5 pr-4">
          <div className="flex items-start justify-between gap-2">
            <SheetTitle className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 pt-0.5">
              <GitBranch className="h-4 w-4 shrink-0 text-primary" />
              <span>业务地图</span>
              {repo && (
                <Badge variant="outline" className="max-w-[180px] truncate font-mono text-[10px]">
                  {repo}
                </Badge>
              )}
              {overallBadge && <Badge variant={overallBadge.variant}>{overallBadge.label}</Badge>}
              {selectedFlow?.inFlight.hasConflicts && <Badge variant="destructive">并发冲突</Badge>}
            </SheetTitle>
            <div className="flex shrink-0 flex-nowrap items-center gap-1">
              {flows.length > 0 && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7"
                      disabled={loading}
                      onClick={() => setCreateOpen(true)}
                      aria-label="新增业务线"
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>新增业务线</TooltipContent>
                </Tooltip>
              )}
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7"
                    disabled={loading}
                    onClick={() => void loadFlows()}
                    aria-label="刷新业务地图"
                  >
                    <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>刷新业务地图</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7 text-muted-foreground hover:text-foreground"
                    onClick={() => onOpenChange(false)}
                    aria-label="关闭"
                  >
                    <X className="h-3.5 w-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>关闭</TooltipContent>
              </Tooltip>
            </div>
          </div>
          <SheetDescription className="[overflow-wrap:anywhere]">
            {selectedFlow
              ? `${selectedFlow.flow.goal} (${selectedFlow.flow.status === 'confirmed' ? '已确认' : '草稿'}${listData?.currentCommitSha ? ` | ${listData.currentCommitSha.slice(0, 7)}` : ''})`
              : '查看业务流程步骤、4 态机器验真回执、在途改动高亮与变更历史。'}
          </SheetDescription>
        </SheetHeader>

        <SheetBody className="flex flex-col gap-3 p-3">
          <BusinessFlowStatusBanners
            repo={repo}
            loadError={loadError}
            actionError={actionError}
            actionErrorIssueNumber={actionErrorIssueNumber}
            actionNotice={actionNotice}
            gitError={selectedFlow?.gitError || listData?.gitError || ''}
            invalidFlows={invalidFlows}
            onRetry={() => void loadFlows()}
            onClearActionError={() => {
              setActionError('');
              setActionErrorIssueNumber(0);
            }}
            onOpenTask={onOpenTask}
          />

          {loading && !listData ? (
            <div className="space-y-2">
              <Skeleton className="h-9 w-full" />
              <Skeleton className="h-24 w-full" />
              <Skeleton className="h-24 w-full" />
            </div>
          ) : flows.length === 0 ? (
            <BusinessFlowEmptyState
              repo={repo}
              scopeKey={scopeKey}
              localPathMissing={Boolean(listData?.localPathMissing)}
              existingFlowIds={existingFlowIds}
              confirmedFlowIds={confirmedFlowIds}
              callUiTool={callUiTool}
              onSuccess={handleCreateSuccess}
              onDraftPartialFailure={handleDraftPartialFailure}
            />
          ) : selectedFlow ? (
            <>
              <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between">
                {flows.length > 1 ? (
                  <div className="min-w-0 flex-1">
                    <Select
                      value={selectedFlow.flow.id}
                      onValueChange={(val) => {
                        setSelectedFlowId(val);
                        setHistoryNodeFilter('all');
                      }}
                    >
                      <SelectTrigger aria-label="选择业务流程" className="h-8 text-xs">
                        <SelectValue placeholder="选择业务流程" />
                      </SelectTrigger>
                      <SelectContent>
                        {flows.map((f) => (
                          <SelectItem key={f.flow.id} value={f.flow.id}>
                            {f.flow.title} ({f.flow.nodes.length} 步)
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                ) : (
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                    <span className="text-xs font-semibold text-foreground [overflow-wrap:anywhere]">
                      {selectedFlow.flow.title}
                    </span>
                    <Badge variant="outline" className="shrink-0 font-mono text-[10px]">
                      {selectedFlow.flow.id}
                    </Badge>
                  </div>
                )}

                <div className="flex shrink-0 flex-wrap items-center gap-1">
                  <Badge variant={selectedFlow.flow.status === 'confirmed' ? 'success' : 'warning'}>
                    {selectedFlow.flow.status === 'confirmed' ? '已确认' : '草稿'}
                  </Badge>
                  {selectedFlow.flow.status === 'draft' && (
                    <Button
                      type="button"
                      size="xs"
                      disabled={Boolean(readonly) || confirmingFlowId === selectedFlow.flow.id || Boolean(listData?.localPathMissing)}
                      onClick={() => void handleConfirmBaseline(selectedFlow.flow.id)}
                    >
                      {confirmingFlowId === selectedFlow.flow.id ? (
                        <Spinner className="h-3 w-3" />
                      ) : (
                        <CheckCircle2 className="h-3 w-3" />
                      )}
                      <span>确认基线</span>
                    </Button>
                  )}
                  <Badge variant="success">已验证 {selectedFlow.receiptEvaluation.counts.verified}</Badge>
                  {selectedFlow.receiptEvaluation.counts.failed > 0 && (
                    <Badge variant="destructive">
                      失败 {selectedFlow.receiptEvaluation.counts.failed}
                    </Badge>
                  )}
                  {selectedFlow.receiptEvaluation.counts.stale > 0 && (
                    <Badge variant="warning">过期 {selectedFlow.receiptEvaluation.counts.stale}</Badge>
                  )}
                  {selectedFlow.receiptEvaluation.counts.unverified > 0 && (
                    <Badge variant="secondary">
                      未验证 {selectedFlow.receiptEvaluation.counts.unverified}
                    </Badge>
                  )}
                </div>
              </div>

              {selectedFlow.receiptError && (
                <Alert variant="warning">
                  <AlertTriangle />
                  <AlertDescription className="text-[11px] [overflow-wrap:anywhere]">
                    回执校验失败 ({selectedFlow.receiptPath}): {selectedFlow.receiptError}
                  </AlertDescription>
                </Alert>
              )}

              <Tabs
                value={activeTab}
                onValueChange={(v) => setActiveTab(v as 'journey' | 'history')}
                className="flex min-h-0 flex-1 flex-col"
              >
                <TabsList variant="underline" className="shrink-0 px-0">
                  <TabsTrigger value="journey" variant="underline">
                    <Sparkles className="h-3.5 w-3.5" />
                    <span>业务旅程 ({selectedFlow.flow.nodes.length})</span>
                  </TabsTrigger>
                  <TabsTrigger value="history" variant="underline">
                    <History className="h-3.5 w-3.5" />
                    <span>
                      变更历史{activeHistory ? ` (${activeHistory.totalEntries})` : ''}
                    </span>
                  </TabsTrigger>
                </TabsList>

                <TabsContent value="journey" className="mt-2.5 space-y-2.5 overflow-visible">
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/80 bg-muted/40 px-2.5 py-1.5">
                    <Label
                      htmlFor="bf-only-inflight"
                      className="inline-flex cursor-pointer items-center gap-1.5 text-[11px]"
                    >
                      <Switch
                        id="bf-only-inflight"
                        checked={onlyInFlight}
                        onCheckedChange={setOnlyInFlight}
                        aria-label="只看在途/差异"
                        className="h-4 w-7 [&>span]:h-3 [&>span]:w-3 [&>span]:data-[state=checked]:translate-x-3"
                      />
                      <span>只看在途/差异</span>
                      {selectedFlow.inFlight.hasInFlight && (
                        <Badge variant="warning" className="px-1 py-0 text-[10px]">
                          在途
                        </Badge>
                      )}
                    </Label>

                    <div className="flex flex-wrap items-center gap-1">
                      <Button
                        type="button"
                        size="xs"
                        variant={showMermaid ? 'secondary' : 'outline'}
                        onClick={() => setShowMermaid((v) => !v)}
                      >
                        <Code2 className="h-3 w-3" />
                        <span>{showMermaid ? '隐藏 Mermaid' : 'Mermaid 预览'}</span>
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => void handleCopyMermaid(selectedFlow.mermaid)}
                      >
                        {mermaidCopied ? (
                          <Check className="h-3 w-3" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        <span>复制 Mermaid</span>
                      </Button>
                    </div>
                  </div>

                  {showMermaid && (
                    <pre className="max-h-52 overflow-auto rounded-md border border-border bg-muted/70 p-2.5 font-mono text-[10px] leading-relaxed text-foreground">
                      {selectedFlow.mermaid}
                    </pre>
                  )}

                  {selectedFlow.workingDiff?.hasChanges && (
                    <Card className="space-y-1.5 border-amber-500/40 bg-amber-500/[0.04] p-2.5 dark:bg-amber-500/10">
                      <div className="flex flex-wrap items-center justify-between gap-1 text-[11px]">
                        <span className="font-semibold text-foreground">Before / After 路径差异</span>
                        <Badge variant="warning">{selectedFlow.workingDiff.summary}</Badge>
                      </div>
                      <DiffLinesBlock diff={selectedFlow.workingDiff} />
                    </Card>
                  )}

                  {visibleNodes.length === 0 && selectedFlow.inFlight.virtualAddedNodes.length === 0 ? (
                    <EmptyState
                      icon={<XCircle className="h-6 w-6 text-muted-foreground" />}
                      title="当前没有在途改动或路径差异"
                      description="所有节点与分支均处于基线稳定状态，无 open Issue/PR 的 Flow-Impact 变更。"
                      action={
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() => setOnlyInFlight(false)}
                        >
                          查看全部节点
                        </Button>
                      }
                    />
                  ) : (
                    <div className="space-y-2">
                      {visibleNodes.map((node, idx) => {
                        const inFlightNode = selectedFlow.inFlight.nodes[node.id];
                        const highlightChange =
                          inFlightNode?.change ||
                          getWorkingNodeChange(selectedFlow.workingDiff, node.id);
                        return (
                          <FlowStepCard
                            key={node.id}
                            index={nodeIndexMap.get(node.id) ?? idx}
                            node={node}
                            actorLabel={resolveActorLabel(selectedFlow.flow.actors, node.actor)}
                            nodeEval={selectedFlow.receiptEvaluation.nodes[node.id]}
                            highlightChange={highlightChange}
                            highlightItems={inFlightNode?.items || []}
                            outgoingEdges={selectedFlow.flow.edges.filter((e) => e.from === node.id)}
                            nodeLabelMap={nodeLabelMap}
                            inFlightEdges={selectedFlow.inFlight.edges}
                            workingDiff={selectedFlow.workingDiff}
                            receiptCommitSha={selectedFlow.receiptEvaluation.receiptCommitSha}
                            expanded={Boolean(expandedNodes[node.id])}
                            onToggleExpand={() =>
                              setExpandedNodes((prev) => ({ ...prev, [node.id]: !prev[node.id] }))
                            }
                            onOpenTask={onOpenTask}
                            repo={repo}
                          />
                        );
                      })}

                      {selectedFlow.inFlight.virtualAddedNodes.map((vNode) => (
                        <VirtualAddedNodeCard
                          key={`virtual-${vNode.id}`}
                          vNode={vNode}
                          repo={repo}
                          onOpenTask={onOpenTask}
                        />
                      ))}
                    </div>
                  )}
                </TabsContent>

                <TabsContent value="history" className="mt-2.5 space-y-2.5 overflow-visible">
                  <BusinessFlowHistoryPanel
                    repo={repo}
                    flowId={selectedFlow.flow.id}
                    historyNodeFilter={historyNodeFilter}
                    onHistoryNodeFilterChange={setHistoryNodeFilter}
                    historyNodeOptions={historyNodeOptions}
                    detailLoading={detailLoading}
                    detailError={detailError}
                    activeHistory={activeHistory}
                    filteredHistoryEntries={filteredHistoryEntries}
                    onRefresh={() => void loadFlowDetail(selectedFlow.flow.id, true)}
                    onOpenTask={onOpenTask}
                  />
                </TabsContent>
              </Tabs>
            </>
          ) : null}
        </SheetBody>
      </SheetContent>
      <BusinessFlowCreatePanel
        open={createOpen}
        onOpenChange={setCreateOpen}
        repo={repo}
        scopeKey={scopeKey}
        localPathMissing={Boolean(listData?.localPathMissing)}
        existingFlowIds={existingFlowIds}
        confirmedFlowIds={confirmedFlowIds}
        callUiTool={callUiTool}
        onSuccess={handleCreateSuccess}
        onDraftPartialFailure={handleDraftPartialFailure}
      />
    </Sheet>
  );
}
