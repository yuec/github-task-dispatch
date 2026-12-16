import * as React from 'react';
import { ChevronDown, ChevronRight, Play } from 'lucide-react';
import type { SubscriptionConfig, TaskItem } from '@/types';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

interface DispatchTaskDialogProps {
  open: boolean;
  task: TaskItem | null;
  subscriptions: SubscriptionConfig[];
  triggerSubId: string;
  triggerSlot: string;
  dryRunResult: any;
  busy: boolean;
  onChangeTriggerSubId: (id: string) => void;
  onChangeTriggerSlot: (slot: string) => void;
  onClose: () => void;
  onTriggerDispatch: (dryRun: boolean) => Promise<void>;
}

export function DispatchTaskDialog({
  open,
  task,
  subscriptions,
  triggerSubId,
  triggerSlot,
  dryRunResult,
  busy,
  onChangeTriggerSubId,
  onChangeTriggerSlot,
  onClose,
  onTriggerDispatch,
}: DispatchTaskDialogProps) {
  const [advancedOpen, setAdvancedOpen] = React.useState(false);

  return (
    <Dialog open={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>手动派发 #{task?.number}</DialogTitle>
          <DialogDescription className="truncate">{task?.title}</DialogDescription>
        </DialogHeader>

        <div className="flex-1 space-y-3 overflow-y-auto p-4 text-xs">
          <div className="space-y-1.5">
            <Label>目标角色</Label>
            <Select
              value={triggerSubId || undefined}
              onValueChange={onChangeTriggerSubId}
              disabled={subscriptions.length === 0}
            >
              <SelectTrigger>
                <SelectValue placeholder="暂无可用角色" />
              </SelectTrigger>
              <SelectContent>
                {subscriptions.map((s) => (
                  <SelectItem key={s.id} value={s.id}>
                    {s.name} ({s.routeMode})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
            <CollapsibleTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="h-auto px-0 text-[11px] text-muted-foreground"
              >
                {advancedOpen ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
                <span>高级选项（指定 Slot）</span>
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent className="pt-2">
              <div className="space-y-1">
                <Label>Slot 槽位名称 (可选)</Label>
                <Input
                  value={triggerSlot}
                  onChange={(e) => onChangeTriggerSlot(e.target.value)}
                  placeholder="如 default / candidate-a"
                  className="font-mono"
                />
              </div>
            </CollapsibleContent>
          </Collapsible>

          {dryRunResult && (
            <div className="space-y-1.5 rounded-lg border border-border bg-muted/40 p-3 text-[11px]">
              <div className="font-medium text-foreground">
                目标: {dryRunResult.unit} | Slot: {dryRunResult.slot} | Mode: {dryRunResult.routeMode} | Status: {dryRunResult.status}
              </div>
              {dryRunResult.modelChain && (
                <div className="text-muted-foreground">
                  模型链: {dryRunResult.modelChain.join(' -> ')}
                </div>
              )}
              {dryRunResult.prompt && (
                <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded border border-border bg-card p-2 font-mono">
                  {dryRunResult.prompt}
                </pre>
              )}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button
            variant="outline"
            size="sm"
            disabled={!triggerSubId || busy}
            onClick={() => void onTriggerDispatch(true)}
          >
            预览
          </Button>
          <Button
            size="sm"
            disabled={!triggerSubId || busy}
            onClick={() => void onTriggerDispatch(false)}
          >
            <Play className="h-3 w-3" />
            <span>派发</span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
