import * as React from 'react';
import { ExternalLink, Lock, Play, RefreshCw, Send, ShieldAlert } from 'lucide-react';
import type { DispatchLogItem, SubscriptionConfig, TaskEvent, TaskItem } from '@/types';
import { formatTimeAgo } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  SheetContent,
} from '@/components/ui/dialog';
import { Input, Textarea } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

interface TaskInspectorSheetProps {
  task: TaskItem | null;
  events: TaskEvent[];
  taskLogs: DispatchLogItem[];
  subscriptions: SubscriptionConfig[];
  triggerSubId: string;
  triggerSlot: string;
  dryRunResult: any;
  busy: boolean;
  onChangeTriggerSubId: (id: string) => void;
  onChangeTriggerSlot: (slot: string) => void;
  onClose: () => void;
  onRefreshTask: (task: TaskItem) => void;
  onTriggerDispatch: (dryRun: boolean) => Promise<void>;
  onPostComment: (body: string) => Promise<boolean>;
}

export function TaskInspectorSheet({
  task,
  events,
  taskLogs,
  subscriptions,
  triggerSubId,
  triggerSlot,
  dryRunResult,
  busy,
  onChangeTriggerSubId,
  onChangeTriggerSlot,
  onClose,
  onRefreshTask,
  onTriggerDispatch,
  onPostComment,
}: TaskInspectorSheetProps) {
  const [replyText, setReplyText] = React.useState('');
  const [confirmReply, setConfirmReply] = React.useState(false);

  React.useEffect(() => {
    setReplyText('');
    setConfirmReply(false);
  }, [task?.repo, task?.number]);

  const handleSend = async () => {
    if (!replyText.trim()) return;
    if (!confirmReply) {
      setConfirmReply(true);
      return;
    }
    const ok = await onPostComment(replyText.trim());
    if (ok) {
      setReplyText('');
      setConfirmReply(false);
    }
  };

  return (
    <Dialog open={Boolean(task)} onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="max-w-xl">
        <DialogHeader>
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1 space-y-1">
              <DialogTitle className="flex items-center gap-1.5 leading-snug">
                <span className="font-mono text-muted-foreground">#{task?.number}</span>
                <span className="truncate">{task?.title}</span>
              </DialogTitle>
              <DialogDescription>
                {task?.repo} | {task?.stage || '无阶段标签'} | {task?.priority || '未分级'}
              </DialogDescription>
            </div>
            {task && (
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  variant="outline"
                  size="xs"
                  disabled={busy}
                  onClick={() => onRefreshTask(task)}
                >
                  <RefreshCw className={`h-3 w-3 ${busy ? 'animate-spin' : ''}`} />
                  <span>刷新</span>
                </Button>
                <Button variant="outline" size="xs" asChild>
                  <a href={task.html_url} target="_blank" rel="noreferrer">
                    <ExternalLink className="h-3 w-3" />
                    <span>GitHub</span>
                  </a>
                </Button>
              </div>
            )}
          </div>
        </DialogHeader>

        {task && (
          <div className="flex-1 space-y-3 overflow-y-auto p-4 text-xs">
            {/* Manual Dispatch & Dry-Run */}
            <div className="space-y-2 rounded-lg border border-border bg-muted/40 p-3">
              <div className="font-semibold">手动调度与 Dry-Run 预览</div>
              <div className="flex flex-wrap items-center gap-2">
                <Select
                  value={triggerSubId || undefined}
                  onValueChange={onChangeTriggerSubId}
                  disabled={subscriptions.length === 0}
                >
                  <SelectTrigger className="min-w-[140px] flex-1">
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

                <Input
                  value={triggerSlot}
                  onChange={(e) => onChangeTriggerSlot(e.target.value)}
                  placeholder="slot (如 default)"
                  className="w-32"
                />

                <Button
                  variant="outline"
                  size="sm"
                  disabled={!triggerSubId || busy}
                  onClick={() => void onTriggerDispatch(true)}
                >
                  Dry-Run
                </Button>
                <Button
                  size="sm"
                  disabled={!triggerSubId || busy}
                  onClick={() => void onTriggerDispatch(false)}
                >
                  <Play className="h-3 w-3" />
                  <span>派发</span>
                </Button>
              </div>

              {dryRunResult && (
                <div className="space-y-1 rounded-md border border-border bg-card p-2.5 text-[11px]">
                  <div>
                    <strong>目标:</strong> {dryRunResult.unit} | Slot: {dryRunResult.slot} | Mode: {dryRunResult.routeMode} | Status: {dryRunResult.status}
                  </div>
                  {dryRunResult.modelChain && (
                    <div>
                      <strong>模型链:</strong> {dryRunResult.modelChain.join(' -> ')}
                    </div>
                  )}
                  {dryRunResult.prompt && (
                    <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded bg-muted p-2 font-mono">
                      {dryRunResult.prompt}
                    </pre>
                  )}
                </div>
              )}
            </div>

            {/* Task Body */}
            <div className="space-y-1.5 rounded-lg border border-border p-3">
              <div className="font-semibold">正文</div>
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap text-[11px] leading-relaxed text-muted-foreground">
                {task.body || '(无正文描述)'}
              </pre>
            </div>

            {/* Active Leases & Human Override */}
            {(Object.keys(task.active_leases || {}).length > 0 || task.has_human_override) && (
              <div className="space-y-1.5 rounded-lg border border-border p-3">
                <div className="font-semibold">锁与人工覆盖状态</div>
                {task.has_human_override && (
                  <Badge variant="destructive">
                    <ShieldAlert className="h-3 w-3" />
                    <span>检测到 factory:human-override</span>
                  </Badge>
                )}
                <div className="flex flex-wrap gap-1.5">
                  {Object.entries(task.active_leases || {}).map(([slot, l]) => (
                    <Badge key={slot} variant="warning">
                      <Lock className="h-3 w-3" />
                      <span>
                        slot={slot} unit={l.unit} nonce={l.nonce} expires={l.expiresAt}
                      </span>
                    </Badge>
                  ))}
                </div>
              </div>
            )}

            {/* Timeline */}
            <div className="space-y-2">
              <div className="font-semibold">时间线评论 ({events.length})</div>
              {events.length === 0 ? (
                <div className="py-2 text-center text-[11px] text-muted-foreground">
                  暂无评论记录
                </div>
              ) : (
                events.map((ev) => (
                  <div key={ev.event_uid} className="rounded-md border border-border p-2.5">
                    <div className="mb-1 flex items-center justify-between text-[11px] text-muted-foreground">
                      <span className="font-medium text-foreground">
                        @{ev.author_login} ({ev.event_type}{ev.review_state ? `/${ev.review_state}` : ''})
                      </span>
                      <span>{ev.created_at_iso}</span>
                    </div>
                    <pre className="whitespace-pre-wrap text-[11px] leading-relaxed">{ev.body}</pre>
                  </div>
                ))
              )}
            </div>

            {/* Per-task Dispatch Logs */}
            {taskLogs.length > 0 && (
              <div className="space-y-2">
                <div className="font-semibold">本任务调度历史 ({taskLogs.length})</div>
                {taskLogs.map((log) => (
                  <div key={log.id} className="rounded-md border border-border bg-muted/40 p-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium">
                        {log.unit || log.subscription_id} ({log.slot}) {'→'} {log.status}
                      </span>
                      <span className="text-[11px] text-muted-foreground">
                        {log.model_used || log.model_requested} | {formatTimeAgo(log.updated_at)}
                      </span>
                    </div>
                    {log.detail && (
                      <div className="mt-0.5 truncate text-[11px] text-muted-foreground">
                        {log.detail}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* Reply Composer */}
            <div className="space-y-2 rounded-lg border border-border bg-muted/40 p-3">
              <div className="font-semibold">回复到 GitHub (需二次确认)</div>
              <Textarea
                rows={3}
                value={replyText}
                onChange={(e) => {
                  setReplyText(e.target.value);
                  setConfirmReply(false);
                }}
                placeholder="输入要发送到该 Issue 或 PR 的评论..."
              />
              <div className="flex justify-end gap-2">
                {confirmReply && (
                  <Button variant="outline" size="sm" onClick={() => setConfirmReply(false)}>
                    取消确认
                  </Button>
                )}
                <Button
                  size="sm"
                  variant={confirmReply ? 'destructive' : 'default'}
                  disabled={!replyText.trim() || busy}
                  onClick={() => void handleSend()}
                >
                  <Send className="h-3 w-3" />
                  <span>{confirmReply ? '确认发送到 GitHub' : '发送评论'}</span>
                </Button>
              </div>
            </div>
          </div>
        )}
      </SheetContent>
    </Dialog>
  );
}
