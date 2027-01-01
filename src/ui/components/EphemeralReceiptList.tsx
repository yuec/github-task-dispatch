import * as React from 'react';
import { ChevronDown, ChevronRight, History } from 'lucide-react';
import type { EphemeralReceipt } from '@/types';
import { describeReceiptState } from '@/lib/ephemeral-specialist';
import { formatElapsedDuration } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';

const MAX_VISIBLE_RECEIPTS = 20;

interface EphemeralReceiptListProps {
  receipts?: EphemeralReceipt[];
  defaultOpen?: boolean;
  className?: string;
}

/**
 * Lightweight collapsible archive receipts for ephemeral specialists (已归档 / 已保留 /
 * 归档失败 / 熔断). Only sanitized projection fields are rendered; conversation and
 * session identifiers are never read, even when a stale payload still carries them.
 */
export function EphemeralReceiptList({ receipts = [], defaultOpen = false, className }: EphemeralReceiptListProps) {
  const [open, setOpen] = React.useState(defaultOpen);
  const list = receipts.filter((r) => r && r.issueNumber > 0).slice(0, MAX_VISIBLE_RECEIPTS);
  if (list.length === 0) return null;
  const attention = list.filter((r) => describeReceiptState(r).tone === 'destructive' || describeReceiptState(r).tone === 'warning').length;

  return (
    <Collapsible open={open} onOpenChange={setOpen} className={className}>
      <div className="rounded-lg border border-border bg-card text-xs">
        <CollapsibleTrigger
          type="button"
          aria-expanded={open}
          className="flex w-full items-center gap-1.5 px-3 py-2 text-left font-medium text-foreground hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {open ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronRight className="size-3.5 shrink-0" />}
          <History className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">临时岗位回执</span>
          <span className="shrink-0 tabular-nums text-muted-foreground">{list.length} 条</span>
          {attention > 0 && <span className="shrink-0 tabular-nums text-amber-700 dark:text-amber-300">{attention} 项需关注</span>}
        </CollapsibleTrigger>
        <CollapsibleContent>
          <ul className="divide-y divide-border border-t border-border">
            {list.map((r) => {
              const state = describeReceiptState(r);
              const key = [r.scopeKey, r.issueNumber, r.subscriptionId, r.round, r.headSha, r.createdAtMs].join(':');
              return (
                <li key={key} data-receipt-state={state.label} className="min-w-0 space-y-0.5 px-3 py-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="font-semibold tabular-nums">#{r.issueNumber}</span>
                    <span className="min-w-0 truncate">{r.unit || 'Challenger'}</span>
                    {r.round > 0 && <span className="tabular-nums text-muted-foreground">第 {r.round}/{r.maxRounds || r.round} 轮</span>}
                    <Badge variant={state.tone} className="shrink-0 text-[10px]">{state.label}</Badge>
                    {r.heterogeneityWarning?.sameHostModel && (
                      <Badge variant="warning" className="shrink-0 text-[10px]">未形成异构</Badge>
                    )}
                    {r.createdAtMs > 0 && (
                      <span className="ml-auto shrink-0 text-[10px] text-muted-foreground">{formatElapsedDuration(r.createdAtMs)}前</span>
                    )}
                  </div>
                  {r.summary && <p className="text-[11px] text-muted-foreground [overflow-wrap:anywhere]">{r.summary}</p>}
                </li>
              );
            })}
          </ul>
        </CollapsibleContent>
      </div>
    </Collapsible>
  );
}
