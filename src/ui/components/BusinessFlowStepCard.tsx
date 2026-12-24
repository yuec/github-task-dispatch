import * as React from 'react';
import {
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  GitFork,
  Play,
} from 'lucide-react';
import type {
  BusinessFlowActor,
  BusinessFlowDiff,
  BusinessFlowEdge,
  BusinessFlowImpactChange,
  BusinessFlowImpactItemRef,
  BusinessFlowNode,
  BusinessFlowNodeEval,
  BusinessFlowNodeType,
  BusinessFlowReceiptState,
  BusinessFlowViewItem,
} from '@/types';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';

export const RECEIPT_BADGE_META: Record<
  BusinessFlowReceiptState,
  { label: string; variant: 'success' | 'destructive' | 'warning' | 'secondary' }
> = {
  verified: { label: '已验证', variant: 'success' },
  failed: { label: '验真失败', variant: 'destructive' },
  stale: { label: '已过期', variant: 'warning' },
  unverified: { label: '未验证', variant: 'secondary' },
};

export const IMPACT_META: Record<
  BusinessFlowImpactChange,
  { label: string; variant: 'success' | 'warning' | 'destructive'; cardClass: string }
> = {
  add: {
    label: '新增',
    variant: 'success',
    cardClass: 'border-dashed border-emerald-500/70 bg-emerald-500/[0.04] dark:bg-emerald-500/10',
  },
  modify: {
    label: '修改',
    variant: 'warning',
    cardClass: 'border-amber-500/70 bg-amber-500/[0.04] dark:bg-amber-500/10',
  },
  remove: {
    label: '下线',
    variant: 'destructive',
    cardClass: 'border-dashed border-red-500/70 bg-red-500/[0.04] dark:bg-red-500/10',
  },
  conflict: {
    label: '冲突',
    variant: 'destructive',
    cardClass: 'border-red-600/80 bg-red-500/10 ring-1 ring-red-500/35 dark:bg-red-500/15',
  },
};

const NODE_TYPE_META: Record<
  BusinessFlowNodeType,
  { label: string; Icon: React.ComponentType<{ className?: string }> }
> = {
  action: { label: '动作', Icon: Play },
  decision: { label: '判断', Icon: GitFork },
  wait: { label: '等待', Icon: Clock },
  outcome: { label: '结果', Icon: CheckCircle2 },
};

export function resolveActorLabel(actors: BusinessFlowActor[], actorId: string): string {
  const hit = actors.find((a) => (typeof a === 'string' ? a === actorId : a.id === actorId));
  if (!hit) return actorId;
  return typeof hit === 'string' ? hit : hit.label || hit.name || hit.id;
}

export function doesDiffTouchNode(diff: BusinessFlowDiff | null | undefined, nodeId: string): boolean {
  if (!diff || !nodeId) return false;
  if (diff.nodes.added.some((n) => n.id === nodeId)) return true;
  if (diff.nodes.modified.some((n) => n.id === nodeId)) return true;
  if (diff.nodes.removed.some((n) => n.id === nodeId)) return true;
  if (diff.edges.added.some((e) => e.after.from === nodeId || e.after.to === nodeId)) return true;
  if (
    diff.edges.modified.some(
      (e) =>
        e.before.from === nodeId ||
        e.before.to === nodeId ||
        e.after.from === nodeId ||
        e.after.to === nodeId
    )
  ) {
    return true;
  }
  if (diff.edges.removed.some((e) => e.before.from === nodeId || e.before.to === nodeId)) return true;
  return false;
}

export function getWorkingNodeChange(
  diff: BusinessFlowDiff | null,
  nodeId: string
): BusinessFlowImpactChange | null {
  if (!diff || !diff.hasChanges) return null;
  if (diff.nodes.added.some((n) => n.id === nodeId)) return 'add';
  if (diff.nodes.modified.some((n) => n.id === nodeId)) return 'modify';
  if (diff.nodes.removed.some((n) => n.id === nodeId)) return 'remove';
  return null;
}

export function getWorkingEdgeChange(
  diff: BusinessFlowDiff | null,
  edgeId: string
): BusinessFlowImpactChange | null {
  if (!diff || !diff.hasChanges) return null;
  if (diff.edges.added.some((e) => e.id === edgeId)) return 'add';
  if (diff.edges.modified.some((e) => e.id === edgeId)) return 'modify';
  if (diff.edges.removed.some((e) => e.id === edgeId)) return 'remove';
  return null;
}

export function DiffLinesBlock({ diff }: { diff: BusinessFlowDiff }) {
  if (!diff.hasChanges) {
    return <p className="text-[11px] text-muted-foreground">无结构变更</p>;
  }
  return (
    <div className="space-y-1.5 text-[11px]">
      {diff.metaChanges.map((m) => (
        <div
          key={m.field}
          className="rounded border border-border/70 bg-muted/40 px-2 py-1 [overflow-wrap:anywhere]"
        >
          <span className="font-medium text-foreground">属性 {m.field}: </span>
          <span className="line-through text-destructive">{String(m.before ?? '')}</span>
          <span className="mx-1 text-muted-foreground">-&gt;</span>
          <span className="font-medium text-emerald-700 dark:text-emerald-300">
            {String(m.after ?? '')}
          </span>
        </div>
      ))}
      {diff.nodes.added.map((n) => (
        <div
          key={`na-${n.id}`}
          className="rounded border border-emerald-500/35 bg-emerald-500/10 px-2 py-1 text-emerald-800 dark:text-emerald-200 [overflow-wrap:anywhere]"
        >
          + 节点 <span className="font-mono">{n.id}</span> ({n.after.label})
        </div>
      ))}
      {diff.nodes.removed.map((n) => (
        <div
          key={`nr-${n.id}`}
          className="rounded border border-destructive/35 bg-destructive/10 px-2 py-1 text-destructive [overflow-wrap:anywhere]"
        >
          - 节点 <span className="font-mono">{n.id}</span> ({n.before.label})
        </div>
      ))}
      {diff.nodes.modified.map((n) => (
        <div
          key={`nm-${n.id}`}
          className="space-y-1 rounded border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-amber-900 dark:text-amber-200 [overflow-wrap:anywhere]"
        >
          <div>
            ~ 节点 <span className="font-mono">{n.id}</span> ({n.changedFields.join(', ')})
          </div>
          {n.before.label !== n.after.label && (
            <div className="text-[10px]">
              Before: {n.before.label} -&gt; After: {n.after.label}
            </div>
          )}
          {n.ruleChanges.added.map((r, i) => (
            <div key={`ra-${i}`} className="text-[10px] text-emerald-700 dark:text-emerald-300">
              + 规则: {r}
            </div>
          ))}
          {n.ruleChanges.removed.map((r, i) => (
            <div key={`rr-${i}`} className="text-[10px] text-destructive">
              - 规则: {r}
            </div>
          ))}
        </div>
      ))}
      {diff.edges.added.map((e) => (
        <div
          key={`ea-${e.id}`}
          className="rounded border border-emerald-500/35 bg-emerald-500/10 px-2 py-1 text-emerald-800 dark:text-emerald-200 [overflow-wrap:anywhere]"
        >
          + 路径 <span className="font-mono">{e.after.from}</span> -&gt;{' '}
          <span className="font-mono">{e.after.to}</span>
          {e.after.condition ? ` (条件: ${e.after.condition})` : ''}
        </div>
      ))}
      {diff.edges.removed.map((e) => (
        <div
          key={`er-${e.id}`}
          className="rounded border border-destructive/35 bg-destructive/10 px-2 py-1 text-destructive [overflow-wrap:anywhere]"
        >
          - 路径 <span className="font-mono">{e.before.from}</span> -&gt;{' '}
          <span className="font-mono">{e.before.to}</span>
          {e.before.condition ? ` (条件: ${e.before.condition})` : ''}
        </div>
      ))}
      {diff.edges.modified.map((e) => (
        <div
          key={`em-${e.id}`}
          className="rounded border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-amber-900 dark:text-amber-200 [overflow-wrap:anywhere]"
        >
          ~ 路径 <span className="font-mono">{e.id}</span>: Before [{e.before.from}-&gt;{e.before.to}
          {e.before.condition ? ` | ${e.before.condition}` : ''}] -&gt; After [{e.after.from}-&gt;
          {e.after.to}
          {e.after.condition ? ` | ${e.after.condition}` : ''}]
        </div>
      ))}
    </div>
  );
}

export interface FlowStepCardProps {
  index: number;
  node: BusinessFlowNode;
  actorLabel: string;
  nodeEval?: BusinessFlowNodeEval;
  highlightChange: BusinessFlowImpactChange | null;
  highlightItems: BusinessFlowImpactItemRef[];
  outgoingEdges: BusinessFlowEdge[];
  nodeLabelMap: Map<string, string>;
  inFlightEdges: BusinessFlowViewItem['inFlight']['edges'];
  workingDiff: BusinessFlowDiff | null;
  receiptCommitSha: string | null;
  expanded: boolean;
  onToggleExpand: () => void;
  onOpenTask?: (repo: string, number: number) => void;
  repo: string;
}

export function FlowStepCard({
  index,
  node,
  actorLabel,
  nodeEval,
  highlightChange,
  highlightItems,
  outgoingEdges,
  nodeLabelMap,
  inFlightEdges,
  workingDiff,
  receiptCommitSha,
  expanded,
  onToggleExpand,
  onOpenTask,
  repo,
}: FlowStepCardProps) {
  const receiptStatus: BusinessFlowReceiptState = nodeEval?.status || 'unverified';
  const receiptMeta = RECEIPT_BADGE_META[receiptStatus];
  const impactMeta = highlightChange ? IMPACT_META[highlightChange] : null;
  const typeMeta = NODE_TYPE_META[node.type] || NODE_TYPE_META.action;
  const TypeIcon = typeMeta.Icon;

  const workingModifiedNode = workingDiff?.nodes.modified.find((m) => m.id === node.id) || null;
  const edgeItems: BusinessFlowImpactItemRef[] = [];
  for (const edge of outgoingEdges) {
    const info = inFlightEdges[edge.id];
    if (info?.items) edgeItems.push(...info.items);
  }
  const allLinkedItems = [...highlightItems, ...edgeItems].filter(
    (item, idx, arr) => arr.findIndex((x) => x.sourceKey === item.sourceKey) === idx
  );

  return (
    <Card className={cn('p-0 transition-colors', impactMeta ? impactMeta.cardClass : 'border-border bg-card')}>
      <Collapsible open={expanded} onOpenChange={onToggleExpand}>
        <CollapsibleTrigger asChild>
          <button
            type="button"
            className="flex w-full cursor-pointer items-start gap-2.5 px-3 py-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-border bg-muted text-[10px] font-semibold tabular-nums text-foreground">
              {index + 1}
            </span>
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="flex flex-wrap items-center gap-1">
                <Badge variant="outline" className="max-w-full truncate">
                  {actorLabel}
                </Badge>
                <Badge variant="secondary" className="gap-0.5">
                  <TypeIcon className="h-2.5 w-2.5" />
                  <span>{typeMeta.label}</span>
                </Badge>
                <Badge variant={receiptMeta.variant}>{receiptMeta.label}</Badge>
                {impactMeta && <Badge variant={impactMeta.variant}>{impactMeta.label}</Badge>}
              </div>

              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="text-xs font-semibold leading-snug text-foreground [overflow-wrap:anywhere]">
                    {node.label}
                  </div>
                  {node.description && (
                    <p className="text-[11px] leading-snug text-muted-foreground [overflow-wrap:anywhere]">
                      {node.description}
                    </p>
                  )}
                </div>
                <span className="mt-0.5 shrink-0 text-muted-foreground">
                  {expanded ? (
                    <ChevronDown className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5" />
                  )}
                </span>
              </div>

              {outgoingEdges.length > 0 && (
                <div className="flex flex-wrap items-center gap-1 pt-0.5">
                  {outgoingEdges.map((edge) => {
                    const edgeChange =
                      inFlightEdges[edge.id]?.change || getWorkingEdgeChange(workingDiff, edge.id);
                    const edgeMeta = edgeChange ? IMPACT_META[edgeChange] : null;
                    return (
                      <span
                        key={edge.id}
                        className={cn(
                          'inline-flex max-w-full flex-wrap items-center gap-1 rounded border px-1.5 py-0.5 text-[10px]',
                          edgeMeta
                            ? 'border-amber-500/45 bg-amber-500/10 text-foreground'
                            : 'border-border/80 bg-muted/60 text-muted-foreground'
                        )}
                      >
                        <ArrowRight className="h-2.5 w-2.5 shrink-0" />
                        <span className="font-medium text-foreground [overflow-wrap:anywhere]">
                          {nodeLabelMap.get(edge.to) || edge.to}
                        </span>
                        {edge.condition && (
                          <span className="rounded bg-background/80 px-1 py-0 text-[10px] text-primary [overflow-wrap:anywhere]">
                            条件: {edge.condition}
                          </span>
                        )}
                        {edgeMeta && <Badge variant={edgeMeta.variant}>{edgeMeta.label}</Badge>}
                      </span>
                    );
                  })}
                </div>
              )}
            </div>
          </button>
        </CollapsibleTrigger>

        <CollapsibleContent>
          <div className="space-y-2.5 border-t border-border/70 px-3 py-2.5 text-[11px]">
            {node.rules && node.rules.length > 0 && (
              <div className="space-y-1">
                <div className="font-medium text-foreground">业务规则</div>
                <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
                  {node.rules.map((rule, rIdx) => (
                    <li key={rIdx} className="[overflow-wrap:anywhere]">
                      {rule}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-1">
                <span className="font-medium text-foreground">正/反业务例子与回执证据</span>
                {nodeEval && (
                  <span className="text-[10px] text-muted-foreground">
                    通过 {nodeEval.passedCount}/{nodeEval.scenarioCount}
                    {receiptCommitSha ? ` | 回执 ${receiptCommitSha.slice(0, 7)}` : ''}
                  </span>
                )}
              </div>
              {node.scenarios && node.scenarios.length > 0 ? (
                <div className="space-y-1.5">
                  {node.scenarios.map((sc) => {
                    const scEval = nodeEval?.scenarios.find((s) => s.id === sc.id);
                    const scStatus = scEval?.status || 'unverified';
                    const scBadge =
                      scStatus === 'passed'
                        ? { label: '通过', variant: 'success' as const }
                        : scStatus === 'failed'
                          ? { label: '失败', variant: 'destructive' as const }
                          : { label: '未验证', variant: 'secondary' as const };
                    return (
                      <div
                        key={sc.id}
                        className="space-y-1 rounded-md border border-border/70 bg-muted/35 p-2"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-1">
                          <span className="font-medium text-foreground [overflow-wrap:anywhere]">
                            {sc.title}
                          </span>
                          <Badge variant={scBadge.variant}>{scBadge.label}</Badge>
                        </div>
                        <div className="space-y-0.5 text-[10px] text-muted-foreground [overflow-wrap:anywhere]">
                          <div>
                            <span className="font-semibold text-foreground">假如：</span>
                            {sc.given}
                          </div>
                          <div>
                            <span className="font-semibold text-foreground">当：</span>
                            {sc.when}
                          </div>
                          <div>
                            <span className="font-semibold text-foreground">那么：</span>
                            {sc.then}
                          </div>
                        </div>
                        {(scEval?.message || scEval?.evidence) && (
                          <div className="rounded bg-background/80 px-1.5 py-1 font-mono text-[10px] text-foreground [overflow-wrap:anywhere]">
                            {scEval.message ? <div>结果: {scEval.message}</div> : null}
                            {scEval.evidence ? <div>证据: {scEval.evidence}</div> : null}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p className="text-[10px] text-muted-foreground">
                  暂无绑定业务例子（需补充 scenarios 才可验真）
                </p>
              )}
            </div>

            {allLinkedItems.length > 0 && (
              <div className="space-y-1">
                <div className="font-medium text-foreground">关联在途 Issue / PR</div>
                <div className="flex flex-wrap gap-1.5">
                  {allLinkedItems.map((item) => (
                    <Button
                      key={item.sourceKey}
                      type="button"
                      size="xs"
                      variant="outline"
                      className="h-auto max-w-full whitespace-normal py-1 text-left"
                      onClick={() => onOpenTask?.(repo, item.number)}
                    >
                      <span className="font-mono font-semibold">
                        {item.kind === 'pr' ? `PR #${item.number}` : `Issue #${item.number}`}
                      </span>
                      <span className="truncate">{item.title}</span>
                      {item.note && <span className="text-muted-foreground">({item.note})</span>}
                    </Button>
                  ))}
                </div>
              </div>
            )}

            {workingModifiedNode && (
              <div className="space-y-1">
                <div className="font-medium text-foreground">工作区 Before / After 差异</div>
                <div className="rounded border border-amber-500/35 bg-amber-500/10 p-2 text-[10px] [overflow-wrap:anywhere]">
                  <div>变更字段: {workingModifiedNode.changedFields.join(', ')}</div>
                  {workingModifiedNode.ruleChanges.added.map((r, idx) => (
                    <div key={`wa-${idx}`} className="text-emerald-700 dark:text-emerald-300">
                      + 规则: {r}
                    </div>
                  ))}
                  {workingModifiedNode.ruleChanges.removed.map((r, idx) => (
                    <div key={`wr-${idx}`} className="text-destructive">
                      - 规则: {r}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </Card>
  );
}
