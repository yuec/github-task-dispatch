import * as React from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  GitCommitHorizontal,
  GitFork,
  Play,
  RefreshCw,
} from 'lucide-react';
import type {
  BusinessFlowActor,
  BusinessFlowDiff,
  BusinessFlowEdge,
  BusinessFlowHistoryEntry,
  BusinessFlowHistoryPayload,
  BusinessFlowImpactChange,
  BusinessFlowImpactItemRef,
  BusinessFlowInFlightSummary,
  BusinessFlowNode,
  BusinessFlowNodeEval,
  BusinessFlowNodeType,
  BusinessFlowReceiptState,
  BusinessFlowViewItem,
} from '@/types';
import { cn } from '@/lib/utils';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { EmptyState } from '@/components/ui/empty';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';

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
  {
    label: string;
    variant: 'success' | 'warning' | 'destructive';
    cardClass: string;
    chipClass: string;
  }
> = {
  add: {
    label: '新增',
    variant: 'success',
    cardClass: 'border-dashed border-emerald-500/70 bg-emerald-500/[0.04] dark:bg-emerald-500/10',
    chipClass: 'border-dashed border-emerald-500/60 bg-emerald-500/10 text-foreground dark:bg-emerald-500/15',
  },
  modify: {
    label: '修改',
    variant: 'warning',
    cardClass: 'border-amber-500/70 bg-amber-500/[0.04] dark:bg-amber-500/10',
    chipClass: 'border-amber-500/55 bg-amber-500/10 text-foreground dark:bg-amber-500/15',
  },
  remove: {
    label: '下线',
    variant: 'destructive',
    cardClass: 'border-dashed border-red-500/70 bg-red-500/[0.04] dark:bg-red-500/10',
    chipClass: 'border-dashed border-red-500/60 bg-red-500/10 text-foreground dark:bg-red-500/15',
  },
  conflict: {
    label: '冲突',
    variant: 'destructive',
    cardClass: 'border-red-600/80 bg-red-500/10 ring-1 ring-red-500/35 dark:bg-red-500/15',
    chipClass: 'border-red-600/70 bg-red-500/15 text-foreground ring-1 ring-red-500/30 dark:bg-red-500/20',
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

const NODE_DIFF_FIELD_LABELS: Array<{ key: 'label' | 'actor' | 'type' | 'description'; title: string }> = [
  { key: 'label', title: '名称' },
  { key: 'actor', title: '角色' },
  { key: 'type', title: '类型' },
  { key: 'description', title: '说明' },
];

const SCENARIO_DIFF_FIELDS: Array<{ key: 'title' | 'given' | 'when' | 'then'; title: string }> = [
  { key: 'title', title: '标题' },
  { key: 'given', title: '假如' },
  { key: 'when', title: '当' },
  { key: 'then', title: '那么' },
];

function ModifiedNodeDiffDetails({ item }: { item: BusinessFlowDiff['nodes']['modified'][number] }) {
  const scChanges = item.scenarioChanges;
  return (
    <>
      {NODE_DIFF_FIELD_LABELS.map(({ key, title }) => {
        const beforeVal = String(item.before?.[key] ?? '');
        const afterVal = String(item.after?.[key] ?? '');
        if (beforeVal === afterVal) return null;
        return (
          <div key={key} className="text-[10px] [overflow-wrap:anywhere]">
            <span className="font-medium">{title}: </span>
            <span className="line-through text-destructive">{beforeVal || '(空)'}</span>
            <span className="mx-1 text-muted-foreground">-&gt;</span>
            <span className="font-medium text-emerald-700 dark:text-emerald-300">
              {afterVal || '(空)'}
            </span>
          </div>
        );
      })}
      {item.ruleChanges.added.map((r, i) => (
        <div key={`ra-${i}`} className="text-[10px] text-emerald-700 dark:text-emerald-300">
          + 规则: {r}
        </div>
      ))}
      {item.ruleChanges.removed.map((r, i) => (
        <div key={`rr-${i}`} className="text-[10px] text-destructive">
          - 规则: {r}
        </div>
      ))}
      {(scChanges?.added || []).map((sc) => (
        <div key={`sa-${sc.id}`} className="text-[10px] text-emerald-700 dark:text-emerald-300 [overflow-wrap:anywhere]">
          + 例子: {sc.title} ({sc.id}) | 假如: {sc.given} | 当: {sc.when} | 那么: {sc.then}
        </div>
      ))}
      {(scChanges?.removed || []).map((sc) => (
        <div key={`sr-${sc.id}`} className="text-[10px] text-destructive [overflow-wrap:anywhere]">
          - 例子: {sc.title} ({sc.id})
        </div>
      ))}
      {(scChanges?.modified || []).map((scMod) => (
        <div key={`sm-${scMod.id}`} className="space-y-0.5 text-[10px] [overflow-wrap:anywhere]">
          <div className="font-medium">~ 例子: {scMod.id}</div>
          {SCENARIO_DIFF_FIELDS.map(({ key, title }) => {
            const b = String(scMod.before?.[key] ?? '');
            const a = String(scMod.after?.[key] ?? '');
            if (b === a) return null;
            return (
              <div key={key} className="pl-2">
                <span>{title}: </span>
                <span className="line-through text-destructive">{b || '(空)'}</span>
                <span className="mx-1 text-muted-foreground">-&gt;</span>
                <span className="font-medium text-emerald-700 dark:text-emerald-300">{a || '(空)'}</span>
              </div>
            );
          })}
        </div>
      ))}
    </>
  );
}

function formatMetaDiffValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '(空)';
  if (Array.isArray(value)) {
    if (value.length === 0) return '(空)';
    return value
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object') {
          const actor = item as { id?: unknown; label?: unknown; name?: unknown };
          const id = String(actor.id ?? '').trim();
          const label = String(actor.label ?? actor.name ?? '').trim();
          if (label && id && label !== id) return `${label} (${id})`;
          if (label || id) return label || id;
          return JSON.stringify(item);
        }
        return String(item);
      })
      .join(', ');
  }
  if (typeof value === 'object') {
    const obj = value as { id?: unknown; label?: unknown; name?: unknown };
    const label = String(obj.label ?? obj.name ?? '').trim();
    const id = String(obj.id ?? '').trim();
    if (label && id && label !== id) return `${label} (${id})`;
    if (label || id) return label || id;
    return JSON.stringify(value);
  }
  return String(value);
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
          <span className="line-through text-destructive">{formatMetaDiffValue(m.before)}</span>
          <span className="mx-1 text-muted-foreground">-&gt;</span>
          <span className="font-medium text-emerald-700 dark:text-emerald-300">
            {formatMetaDiffValue(m.after)}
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
          <ModifiedNodeDiffDetails item={n} />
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
                          edgeMeta ? edgeMeta.chipClass : 'border-border/80 bg-muted/60 text-muted-foreground'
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
                      <span className="shrink-0 font-mono font-semibold">
                        {item.kind === 'pr' ? `PR #${item.number}` : `Issue #${item.number}`}
                      </span>
                      <span className="min-w-0 [overflow-wrap:anywhere]">{item.title}</span>
                      {item.note && <span className="text-muted-foreground">({item.note})</span>}
                    </Button>
                  ))}
                </div>
              </div>
            )}

            {workingModifiedNode && (
              <div className="space-y-1">
                <div className="font-medium text-foreground">工作区 Before / After 差异</div>
                <div className="space-y-1 rounded border border-amber-500/35 bg-amber-500/10 p-2 text-[10px] [overflow-wrap:anywhere]">
                  <div>变更字段: {workingModifiedNode.changedFields.join(', ')}</div>
                  <ModifiedNodeDiffDetails item={workingModifiedNode} />
                </div>
              </div>
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </Card>
  );
}

function formatCommitTime(iso: string): string {
  if (!iso) return '未知时间';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function BusinessFlowHistoryCard({
  entry,
  repo,
  onOpenTask,
}: {
  entry: BusinessFlowHistoryEntry;
  repo: string;
  onOpenTask?: (repo: string, number: number) => void;
}) {
  const sha = entry.shortSha || entry.commitSha.slice(0, 7);
  return (
    <Card className="space-y-2 p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="outline" className="font-mono text-[10px]">
            {sha}
          </Badge>
          <span className="text-muted-foreground tabular-nums">{formatCommitTime(entry.committedAt)}</span>
          {entry.author && <span className="text-muted-foreground">{entry.author}</span>}
        </div>
        {entry.diff && (
          <Badge variant="secondary" className="font-mono text-[10px]">
            {entry.diff.summary}
          </Badge>
        )}
      </div>

      <div className="text-xs font-medium text-foreground [overflow-wrap:anywhere]">{entry.subject}</div>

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
}

export function VirtualAddedNodeCard({
  vNode,
  repo,
  onOpenTask,
}: {
  vNode: BusinessFlowInFlightSummary['virtualAddedNodes'][number];
  repo: string;
  onOpenTask?: (repo: string, number: number) => void;
}) {
  const meta = IMPACT_META[vNode.change];
  return (
    <Card className={cn('space-y-1.5 p-2.5', meta.cardClass)}>
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant={meta.variant}>{meta.label}（规划中节点）</Badge>
        <span className="font-mono text-xs font-semibold text-foreground">{vNode.id}</span>
      </div>
      {vNode.note && (
        <p className="text-[11px] text-muted-foreground [overflow-wrap:anywhere]">{vNode.note}</p>
      )}
      <div className="flex flex-wrap gap-1.5">
        {vNode.items.map((item) => (
          <Button
            key={item.sourceKey}
            type="button"
            size="xs"
            variant="outline"
            className="h-auto max-w-full whitespace-normal py-1 text-left"
            onClick={() => onOpenTask?.(repo, item.number)}
          >
            <span className="shrink-0 font-mono font-semibold">
              {item.kind === 'pr' ? `PR #${item.number}` : `Issue #${item.number}`}
            </span>
            <span className="min-w-0 [overflow-wrap:anywhere]">{item.title}</span>
          </Button>
        ))}
      </div>
    </Card>
  );
}

export function BusinessFlowHistoryPanel({
  repo,
  flowId,
  historyNodeFilter,
  onHistoryNodeFilterChange,
  historyNodeOptions,
  detailLoading,
  detailError,
  activeHistory,
  filteredHistoryEntries,
  onRefresh,
  onOpenTask,
}: {
  repo: string;
  flowId: string;
  historyNodeFilter: string;
  onHistoryNodeFilterChange: (val: string) => void;
  historyNodeOptions: Array<[string, string]>;
  detailLoading: boolean;
  detailError: string;
  activeHistory: BusinessFlowHistoryPayload | null;
  filteredHistoryEntries: BusinessFlowHistoryEntry[];
  onRefresh: () => void;
  onOpenTask?: (repo: string, number: number) => void;
}) {
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <Select value={historyNodeFilter} onValueChange={onHistoryNodeFilterChange}>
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
        <Button type="button" size="xs" variant="outline" disabled={detailLoading} onClick={onRefresh}>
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
              <code className="rounded bg-background/80 px-1 font-mono">git fetch --unshallow</code> 获取完整历史。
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
              ? `业务流程 ${flowId} 尚未在 git 历史中提交记录。`
              : '所选节点在当前历史窗口内没有关联变更。'
          }
        />
      ) : (
        <div className="space-y-2">
          {filteredHistoryEntries.map((entry) => (
            <BusinessFlowHistoryCard key={entry.commitSha} entry={entry} repo={repo} onOpenTask={onOpenTask} />
          ))}
        </div>
      )}
    </>
  );
}
