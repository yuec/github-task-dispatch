import * as React from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  Code2,
  Copy,
  GitBranch,
  GitCommitHorizontal,
  History,
  Layers,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  X,
  XCircle,
} from 'lucide-react';
import type {
  BusinessFlowDetailResponse,
  BusinessFlowHistoryEntry,
  BusinessFlowsListResponse,
} from '@/types';
import { cn, copyTextToClipboard } from '@/lib/utils';
import {
  DiffLinesBlock,
  FlowStepCard,
  IMPACT_META,
  RECEIPT_BADGE_META,
  doesDiffTouchNode,
  getWorkingEdgeChange,
  getWorkingNodeChange,
  resolveActorLabel,
} from '@/components/BusinessFlowStepCard';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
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
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useToast } from '@/components/ui/toaster';

export interface BusinessFlowSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  repo: string;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onOpenTask?: (repo: string, number: number) => void;
}

function formatCommitTime(iso: string): string {
  if (!iso) return '未知时间';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function BusinessFlowSheet({
  open,
  onOpenChange,
  repo,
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
  const [copiedKey, setCopiedKey] = React.useState<'' | 'mermaid' | 'init'>('');
  const [expandedNodes, setExpandedNodes] = React.useState<Record<string, boolean>>({});
  const [historyNodeFilter, setHistoryNodeFilter] = React.useState('all');
  const [detailLoading, setDetailLoading] = React.useState(false);
  const [detailError, setDetailError] = React.useState('');
  const [detailMap, setDetailMap] = React.useState<Record<string, BusinessFlowDetailResponse>>({});

  const listReqRef = React.useRef(0);
  const detailReqRef = React.useRef(0);

  const loadFlows = React.useCallback(async () => {
    if (!repo) return;
    const reqId = ++listReqRef.current;
    setLoading(true);
    setLoadError('');
    try {
      const res = (await callUiTool('ui_get_business_flows', { repo })) as BusinessFlowsListResponse;
      if (reqId !== listReqRef.current) return;
      setListData(res);
      setDetailMap({});
      setSelectedFlowId((prev) => {
        if (prev && (res.flows || []).some((f) => f.flow.id === prev)) return prev;
        return res.flows?.[0]?.flow.id || '';
      });
    } catch (err: any) {
      if (reqId !== listReqRef.current) return;
      setLoadError(err?.message || '读取业务地图失败');
    } finally {
      if (reqId === listReqRef.current) setLoading(false);
    }
  }, [repo, callUiTool]);

  const loadFlowDetail = React.useCallback(
    async (flowId: string, force = false) => {
      if (!repo || !flowId) return;
      if (!force && detailMap[flowId]) return;
      const reqId = ++detailReqRef.current;
      setDetailLoading(true);
      setDetailError('');
      try {
        const res = (await callUiTool('ui_get_business_flow_detail', {
          repo,
          flowId,
          limit: 50,
        })) as BusinessFlowDetailResponse;
        if (reqId !== detailReqRef.current) return;
        setDetailMap((prev) => ({ ...prev, [flowId]: res }));
      } catch (err: any) {
        if (reqId !== detailReqRef.current) return;
        setDetailError(err?.message || '加载变更历史失败');
      } finally {
        if (reqId === detailReqRef.current) setDetailLoading(false);
      }
    },
    [repo, callUiTool, detailMap]
  );

  React.useEffect(() => {
    if (!open || !repo) return;
    void loadFlows();
  }, [open, repo, loadFlows]);

  React.useEffect(() => {
    setListData(null);
    setSelectedFlowId('');
    setDetailMap({});
    setExpandedNodes({});
    setHistoryNodeFilter('all');
    setOnlyInFlight(false);
    setShowMermaid(false);
    setLoadError('');
    setDetailError('');
  }, [repo]);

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

  const selectedDetail = selectedFlow ? detailMap[selectedFlow.flow.id] || null : null;
  const activeHistory = selectedDetail?.history || null;

  const handleCopy = React.useCallback(
    async (text: string, key: 'mermaid' | 'init', successTitle: string) => {
      try {
        await copyTextToClipboard(text);
        setCopiedKey(key);
        toast({ title: successTitle });
        setTimeout(() => setCopiedKey((cur) => (cur === key ? '' : cur)), 1600);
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

  const nodeLabelMap = React.useMemo(() => {
    const map = new Map<string, string>();
    if (selectedFlow) {
      for (const n of selectedFlow.flow.nodes) map.set(n.id, n.label);
      for (const v of selectedFlow.inFlight.virtualAddedNodes) map.set(v.id, v.id);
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
  const initCommand =
    listData?.initCommand || `npx github-task-dispatch flow init core-flow --repo ${repo}`;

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
          {loadError && (
            <Alert variant="destructive">
              <AlertCircle />
              <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
                <AlertDescription className="[overflow-wrap:anywhere]">{loadError}</AlertDescription>
                <Button type="button" size="xs" variant="outline" onClick={() => void loadFlows()}>
                  重试
                </Button>
              </div>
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
                        <div key={idx}>
                          {err.path}: {err.message}
                        </div>
                      ))}
                    </div>
                  ))}
                </AlertDescription>
              </div>
            </Alert>
          )}

          {loading && !listData ? (
            <div className="space-y-2">
              <Skeleton className="h-9 w-full" />
              <Skeleton className="h-24 w-full" />
              <Skeleton className="h-24 w-full" />
            </div>
          ) : flows.length === 0 ? (
            <EmptyState
              icon={<Layers className="h-7 w-7 text-muted-foreground" />}
              title={listData?.localPathMissing ? '尚未绑定本地仓库目录' : '暂无业务流程地图'}
              description={
                listData?.localPathMissing
                  ? '请先在仓库设置中配置本地目录，再通过 flow init 创建 docs/flows/*.json。'
                  : '当前仓库 docs/flows/ 下尚无有效流程 JSON，可复制以下命令快速初始化草案：'
              }
              action={
                <div className="w-full max-w-[280px] space-y-2 sm:max-w-md">
                  <pre className="w-full overflow-x-auto whitespace-pre rounded-md border border-border bg-muted px-2.5 py-1.5 text-left font-mono text-[10px] text-foreground">
                    {initCommand}
                  </pre>
                  <Button
                    type="button"
                    size="xs"
                    onClick={() => void handleCopy(initCommand, 'init', '已复制 flow init 命令')}
                  >
                    {copiedKey === 'init' ? (
                      <Check className="h-3.5 w-3.5" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                    <span>复制 flow init 命令</span>
                  </Button>
                </div>
              }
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
                        onClick={() =>
                          void handleCopy(selectedFlow.mermaid, 'mermaid', '已复制 Mermaid 导图文本')
                        }
                      >
                        {copiedKey === 'mermaid' ? (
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
                            index={idx}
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

                      {selectedFlow.inFlight.virtualAddedNodes.map((vNode) => {
                        const meta = IMPACT_META[vNode.change];
                        return (
                          <Card key={`virtual-${vNode.id}`} className={cn('space-y-1.5 p-2.5', meta.cardClass)}>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge variant={meta.variant}>{meta.label}（规划中节点）</Badge>
                              <span className="font-mono text-xs font-semibold text-foreground">
                                {vNode.id}
                              </span>
                            </div>
                            {vNode.note && (
                              <p className="text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                                {vNode.note}
                              </p>
                            )}
                            <div className="flex flex-wrap gap-1.5">
                              {vNode.items.map((item) => (
                                <Button
                                  key={item.sourceKey}
                                  type="button"
                                  size="xs"
                                  variant="outline"
                                  onClick={() => onOpenTask?.(repo, item.number)}
                                >
                                  {item.kind === 'pr' ? `PR #${item.number}` : `Issue #${item.number}`}{' '}
                                  {item.title}
                                </Button>
                              ))}
                            </div>
                          </Card>
                        );
                      })}
                    </div>
                  )}
                </TabsContent>

                <TabsContent value="history" className="mt-2.5 space-y-2.5 overflow-visible">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <Select value={historyNodeFilter} onValueChange={setHistoryNodeFilter}>
                        <SelectTrigger aria-label="按节点筛选历史" className="h-8 text-xs">
                          <SelectValue placeholder="按节点筛选历史" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="all">全部节点</SelectItem>
                          {historyNodeOptions.map(([id, label]) => (
                            <SelectItem key={id} value={id}>
                              {label} ({id})
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={detailLoading}
                      onClick={() => void loadFlowDetail(selectedFlow.flow.id, true)}
                    >
                      <RefreshCw className={cn('h-3 w-3', detailLoading && 'animate-spin')} />
                      <span>刷新历史</span>
                    </Button>
                  </div>

                  {detailError && (
                    <Alert variant="destructive">
                      <AlertCircle />
                      <AlertDescription className="text-[11px] [overflow-wrap:anywhere]">
                        {detailError}
                      </AlertDescription>
                    </Alert>
                  )}

                  {activeHistory?.isShallow && (
                    <Alert variant="warning">
                      <AlertTriangle />
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <AlertTitle>浅克隆历史可能不完整</AlertTitle>
                        <AlertDescription className="text-[11px] [overflow-wrap:anywhere]">
                          检测到浅克隆仓库（shallow clone），历史提交可能被截断；请运行{' '}
                          <code className="rounded bg-background/80 px-1 font-mono">
                            git fetch --unshallow
                          </code>{' '}
                          获取完整历史。
                        </AlertDescription>
                      </div>
                    </Alert>
                  )}

                  {detailLoading && !activeHistory ? (
                    <div className="space-y-2">
                      <Skeleton className="h-20 w-full" />
                      <Skeleton className="h-20 w-full" />
                    </div>
                  ) : filteredHistoryEntries.length === 0 ? (
                    <EmptyState
                      icon={<GitCommitHorizontal className="h-6 w-6 text-muted-foreground" />}
                      title="暂无匹配的变更历史"
                      description={
                        historyNodeFilter === 'all'
                          ? '该业务流程尚未在 git 历史中提交记录。'
                          : '所选节点在当前历史窗口内没有关联变更。'
                      }
                    />
                  ) : (
                    <div className="space-y-2">
                      {filteredHistoryEntries.map((entry) => {
                        const sha = entry.shortSha || entry.commitSha.slice(0, 7);
                        return (
                          <Card key={entry.commitSha} className="space-y-2 p-2.5">
                            <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge variant="outline" className="font-mono text-[10px]">
                                  {sha}
                                </Badge>
                                <span className="text-muted-foreground tabular-nums">
                                  {formatCommitTime(entry.committedAt)}
                                </span>
                                {entry.author && (
                                  <span className="text-muted-foreground">{entry.author}</span>
                                )}
                              </div>
                              {entry.diff && (
                                <Badge variant="secondary" className="font-mono text-[10px]">
                                  {entry.diff.summary}
                                </Badge>
                              )}
                            </div>

                            <div className="text-xs font-medium text-foreground [overflow-wrap:anywhere]">
                              {entry.subject}
                            </div>

                            {(entry.prs.length > 0 || entry.issues.length > 0) && (
                              <div className="flex flex-wrap gap-1.5">
                                {entry.prs.map((prNum) => (
                                  <Button
                                    key={`pr-${prNum}`}
                                    type="button"
                                    size="xs"
                                    variant="outline"
                                    onClick={() => onOpenTask?.(repo, prNum)}
                                  >
                                    PR #{prNum}
                                  </Button>
                                ))}
                                {entry.issues.map((issueNum) => (
                                  <Button
                                    key={`issue-${issueNum}`}
                                    type="button"
                                    size="xs"
                                    variant="outline"
                                    onClick={() => onOpenTask?.(repo, issueNum)}
                                  >
                                    Issue #{issueNum}
                                  </Button>
                                ))}
                              </div>
                            )}

                            {entry.parseError && (
                              <Alert variant="destructive">
                                <AlertCircle />
                                <AlertDescription className="text-[11px] [overflow-wrap:anywhere]">
                                  {entry.parseError}
                                </AlertDescription>
                              </Alert>
                            )}

                            {entry.diff && <DiffLinesBlock diff={entry.diff} />}
                          </Card>
                        );
                      })}
                    </div>
                  )}
                </TabsContent>
              </Tabs>
            </>
          ) : null}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
