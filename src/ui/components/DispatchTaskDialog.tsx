import * as React from 'react';
import { AlertCircle, ChevronDown, ChevronRight, Play } from 'lucide-react';
import type {
  GithubAccountAuthEntry,
  GithubAccountConfig,
  RepoConfig,
  SubscriptionConfig,
  TaskItem,
} from '@/types';
import { resolveEffectiveGithubAccount } from '@/lib/status';
import { Alert, AlertDescription } from '@/components/ui/alert';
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
  repoConfig?: RepoConfig | null;
  githubAccounts?: GithubAccountConfig[];
  githubAccountsAuth?: Record<string, GithubAccountAuthEntry>;
  defaultAuth?: { ok: boolean; login: string; error: string };
  triggerSubId: string;
  triggerSlot: string;
  dryRunResult: any;
  busy: boolean;
  errorMsg?: string;
  onChangeTriggerSubId: (id: string) => void;
  onChangeTriggerSlot: (slot: string) => void;
  onClose: () => void;
  onTriggerDispatch: (dryRun: boolean) => Promise<boolean | void>;
}

export function DispatchTaskDialog({
  open,
  task,
  subscriptions,
  repoConfig = null,
  githubAccounts = [],
  githubAccountsAuth = {},
  defaultAuth,
  triggerSubId,
  triggerSlot,
  dryRunResult,
  busy,
  errorMsg = '',
  onChangeTriggerSubId,
  onChangeTriggerSlot,
  onClose,
  onTriggerDispatch,
}: DispatchTaskDialogProps) {
  const [advancedOpen, setAdvancedOpen] = React.useState(false);
  const [localError, setLocalError] = React.useState('');
  const [shownDryRun, setShownDryRun] = React.useState<any>(dryRunResult);

  const prevTargetRef = React.useRef(`${task?.repo || ''}#${task?.number || ''}:${triggerSubId}:${triggerSlot}`);
  React.useEffect(() => {
    const key = `${task?.repo || ''}#${task?.number || ''}:${triggerSubId}:${triggerSlot}`;
    if (prevTargetRef.current !== key) {
      prevTargetRef.current = key;
      setShownDryRun(null);
      setLocalError('');
    }
  }, [task?.repo, task?.number, triggerSubId, triggerSlot]);

  React.useEffect(() => {
    setShownDryRun(dryRunResult);
  }, [dryRunResult]);

  React.useEffect(() => {
    if (!open) {
      setLocalError('');
    }
  }, [open]);

  const effectiveError = localError || errorMsg;
  const selectedSub = React.useMemo(
    () => subscriptions.find((s) => s.id === triggerSubId) || null,
    [subscriptions, triggerSubId]
  );
  const selectedIdentity = React.useMemo(
    () =>
      selectedSub
        ? resolveEffectiveGithubAccount({
            repoConfig,
            subscription: selectedSub,
            githubAccounts,
            githubAccountsAuth,
            defaultAuth,
          })
        : null,
    [selectedSub, repoConfig, githubAccounts, githubAccountsAuth, defaultAuth]
  );
  const poolSlotSuggestions = React.useMemo(() => {
    if (!selectedSub || selectedSub.routeMode !== 'pool') return [];
    const customSlots = selectedSub.rules?.bestOf2Slots?.length
      ? selectedSub.rules.bestOf2Slots
      : ['candidate-a', 'candidate-b'];
    return Array.from(new Set(['default', ...customSlots]));
  }, [selectedSub]);

  const handleAction = async (dryRun: boolean) => {
    setLocalError('');
    try {
      const handled = await onTriggerDispatch(dryRun);
      if (!dryRun && handled === true) {
        onClose();
      }
    } catch (err: any) {
      setLocalError(err?.message || (dryRun ? '预演失败' : '派发任务失败'));
    }
  };

  return (
    <Dialog open={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>手动派发 #{task?.number}</DialogTitle>
          <DialogDescription className="truncate">{task?.title}</DialogDescription>
        </DialogHeader>

        <div className="flex-1 space-y-3 overflow-y-auto p-4 text-xs">
          {effectiveError && (
            <Alert variant="destructive">
              <AlertCircle />
              <AlertDescription>{effectiveError}</AlertDescription>
            </Alert>
          )}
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
                    {s.name} ({s.routeMode}){s.enabled === false ? ' (已停用)' : ''}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {selectedSub?.enabled === false && (
              <p className="text-[11px] text-amber-700 dark:text-amber-300">
                当前角色已停用，仍可手动预览或触发派发。
              </p>
            )}
            {selectedIdentity && selectedIdentity.authFailed && (
              <Alert variant="destructive">
                <AlertCircle />
                <AlertDescription>{selectedIdentity.error}</AlertDescription>
              </Alert>
            )}
            {selectedIdentity && !selectedIdentity.authFailed && selectedIdentity.login && (
              <div className="text-[11px] text-muted-foreground">
                目标 GitHub 身份:{' '}
                <span className="font-mono text-foreground">@{selectedIdentity.login}</span>
              </div>
            )}
            {selectedSub?.routeMode === 'pool' && (
              <div className="space-y-1 text-[11px] text-muted-foreground">
                <div>
                  池成员:{' '}
                  {selectedSub.poolMembers?.length
                    ? selectedSub.poolMembers
                        .map((m) => `${m.unit}${m.enabled === false ? '(已停用)' : ''}`)
                        .join(', ')
                    : '未配置成员'}
                </div>
                <div>可选 Slot: {poolSlotSuggestions.join(' / ')}</div>
              </div>
            )}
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
              <div className="space-y-1.5">
                <Label>Slot 槽位名称 (可选)</Label>
                <Input
                  value={triggerSlot}
                  onChange={(e) => onChangeTriggerSlot(e.target.value)}
                  placeholder="如 default / candidate-a"
                  className="font-mono"
                />
                {poolSlotSuggestions.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1 pt-0.5">
                    {poolSlotSuggestions.map((slotName) => (
                      <Button
                        key={slotName}
                        type="button"
                        variant={triggerSlot === slotName ? 'secondary' : 'outline'}
                        size="xs"
                        className="h-5 px-1.5 font-mono text-[10px]"
                        onClick={() => onChangeTriggerSlot(slotName)}
                      >
                        {slotName}
                      </Button>
                    ))}
                  </div>
                )}
              </div>
            </CollapsibleContent>
          </Collapsible>

          {shownDryRun && (
            <div className="space-y-1.5 rounded-lg border border-border bg-muted/40 p-3 text-[11px]">
              <div className="font-medium text-foreground">
                目标: {shownDryRun.unit} | Slot: {shownDryRun.slot} | Mode: {shownDryRun.routeMode} | Status: {shownDryRun.status}
              </div>
              {shownDryRun.modelChain && (
                <div className="text-muted-foreground">
                  模型链: {shownDryRun.modelChain.join(' -> ')}
                </div>
              )}
              {shownDryRun.prompt && (
                <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded border border-border bg-card p-2 font-mono">
                  {shownDryRun.prompt}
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
            onClick={() => void handleAction(true)}
          >
            预览
          </Button>
          <Button
            size="sm"
            disabled={!triggerSubId || busy}
            onClick={() => void handleAction(false)}
          >
            <Play className="h-3 w-3" />
            <span>派发</span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
