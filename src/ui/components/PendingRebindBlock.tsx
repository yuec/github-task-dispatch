import { formatPendingRebindLabel, PENDING_PROBE_NONE_HINT } from '@/lib/binding-status';
import type { PendingRebindRecord } from '@/types';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';

export function PendingRebindBlock({
  record,
  livenessProbe,
  readonly,
  resolving,
  onResolve,
}: {
  record: PendingRebindRecord;
  livenessProbe: string;
  readonly: boolean;
  resolving: boolean;
  onResolve: (action: 'apply' | 'cancel') => void;
}) {
  const label = formatPendingRebindLabel(record);
  return (
    <div className="mt-1.5 space-y-1.5 rounded-md border border-sky-500/30 bg-sky-500/10 p-2 text-[11px]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <Badge variant="info" className="max-w-full min-w-0 overflow-hidden">
            <span className="min-w-0 truncate">{label}</span>
          </Badge>
          <span className="text-muted-foreground">当前窗口空闲后自动切换</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            size="xs"
            variant="default"
            disabled={readonly || resolving}
            onClick={() => onResolve('apply')}
          >
            立即生效
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={readonly || resolving}
            onClick={() => onResolve('cancel')}
          >
            取消
          </Button>
        </div>
      </div>
      {livenessProbe === 'none' && (
        <div className="text-[11px] text-amber-700 dark:text-amber-300">
          {PENDING_PROBE_NONE_HINT}
        </div>
      )}
    </div>
  );
}
