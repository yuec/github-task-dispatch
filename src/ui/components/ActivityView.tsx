import * as React from 'react';
import { Activity, AlertTriangle, ChevronDown, ChevronRight, GitBranch, Lock, RotateCcw, Unlock, X } from 'lucide-react';
import type {
  AgentActiveTask,
  AgentRoleState,
  ChannelInboxItem,
  DispatchLogItem,
  EphemeralReceipt,
  OccupancyItem,
} from '@/types';
import { getDispatchStatusMeta, parseDispatchFailureReceipt } from '@/lib/status';
import { formatTimeAgo } from '@/lib/utils';
import { Alert, AlertTitle } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { EmptyState } from '@/components/ui/empty';
import { EphemeralReceiptList } from '@/components/EphemeralReceiptList';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from '@/components/ui/item';

interface ActivityViewProps {
  repo?: string;
  channelInboxItems?: ChannelInboxItem[];
  occupancies: OccupancyItem[];
  agentStates?: AgentRoleState[];
  dispatchLogs: DispatchLogItem[];
  ephemeralReceipts?: EphemeralReceipt[];
  readonly?: boolean;
  onReleaseSlot: (args: { repo?: string; number?: number; memberId?: string; slot?: string }) => void;
  onRetryChannelInbox?: (args: {
    id?: number;
    subscriptionId?: string;
    subscriptionIds?: string[];
    repo?: string;
  }) => void;
  onDismissChannelInbox?: (id: number) => void;
  onBindSubscription?: (subscriptionId: string) => void;
}

function formatRemainingLeaseTime(expiresAtMs: number, nowMs: number): string {
  const diffMs = expiresAtMs - nowMs;
  if (!Number.isFinite(diffMs) || diffMs <= 0) return '已过期';
  if (diffMs < 60_000) return '不足 1 分钟';
  return `剩余 ${Math.floor(diffMs / 60_000)}m`;
}

export function ActivityView({
  repo = '',
  channelInboxItems = [],
  occupancies,
  agentStates,
  dispatchLogs,
  ephemeralReceipts = [],
  readonly = false,
  onReleaseSlot,
  onRetryChannelInbox,
  onDismissChannelInbox,
  onBindSubscription,
}: ActivityViewProps) {
  const [expandedLogId, setExpandedLogId] = React.useState<number | null>(null);
  const [visibleCount, setVisibleCount] = React.useState(20);
  const nowMs = Date.now();

  const githubLeaseTasks = React.useMemo(() => {
    if (!Array.isArray(agentStates) || agentStates.length === 0) return [];
    const seen = new Set<string>();
    const list: Array<{
      key: string;
      unit: string;
      task: AgentActiveTask;
    }> = [];
    for (const agent of agentStates) {
      const candidates = [
        ...(agent.activeTasks || []),
        ...(agent.memberStates || []).flatMap((m) => m.activeTasks || []),
      ];
      for (const task of candidates) {
        if (task?.source !== 'github_lease') continue;
        const slot = String(task.slot || 'default').trim() || 'default';
        const dedupKey = `${agent.subscriptionId}\0${task.number}\0${slot}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        list.push({
          key: dedupKey,
          unit: String(task.unit || agent.unit || agent.name || '').trim() || agent.subscriptionId,
          task,
        });
      }
    }
    return list;
  }, [agentStates]);

  const receipts = ephemeralReceipts.filter((r) => !repo || !r.repo || r.repo === repo);
  const hasAnyContent =
    channelInboxItems.length > 0 ||
    occupancies.length > 0 ||
    githubLeaseTasks.length > 0 ||
    receipts.length > 0 ||
    dispatchLogs.length > 0;

  if (!hasAnyContent) {
    return (
      <EmptyState
        icon={<Activity className="h-7 w-7" />}
        title="暂无动态记录"
        description="产生任务派发、槽位占用或未送达消息后会在此按时间展示。"
      />
    );
  }

  const retryable = channelInboxItems.filter((item) =>
    ['pending', 'failed', 'waiting_target', 'blocked_hop_limit'].includes(item.status)
  );
  const needsAttention = channelInboxItems.some((item) =>
    ['failed', 'waiting_target', 'blocked_hop_limit', 'unconfirmed'].includes(item.status)
  );
  const shownLogs = dispatchLogs.slice(0, visibleCount);
  const hasMoreLogs = dispatchLogs.length > visibleCount;

  return (
    <div className="flex flex-col gap-3">
      {/* 1. Outstanding channel messages */}
      {channelInboxItems.length > 0 && (
        <section className="space-y-1.5">
          <Alert variant={needsAttention ? 'warning' : 'info'} className="flex-wrap items-center justify-between gap-2 py-2">
            <div className="flex items-center gap-2">
              {needsAttention && <AlertTriangle className="h-3.5 w-3.5 shrink-0" />}
              <AlertTitle>渠道消息 ({channelInboxItems.length})</AlertTitle>
            </div>
            {onRetryChannelInbox && retryable.length > 0 && (
              <Button
                variant="outline"
                size="xs"
                disabled={readonly}
                onClick={() => {
                  const subIds = Array.from(
                    new Set(retryable.map((i) => i.subscription_id).filter(Boolean))
                  );
                  onRetryChannelInbox({
                    ...(repo ? { repo } : {}),
                    ...(subIds.length === 1
                      ? { subscriptionId: subIds[0] }
                      : subIds.length > 1
                        ? { subscriptionIds: subIds }
                        : {}),
                  });
                }}
                className="shrink-0 bg-background"
              >
                <RotateCcw className="h-3 w-3" />
                <span>{retryable.length === channelInboxItems.length ? '全部重试' : `重试 ${retryable.length} 条`}</span>
              </Button>
            )}
          </Alert>

          <ItemGroup>
            {channelInboxItems.map((item) => {
              const processing = ['queued', 'started', 'claimed'].includes(item.status);
              const badge = processing || item.status === 'unconfirmed'
                ? getDispatchStatusMeta(item.status)
                : item.status === 'failed'
                  ? { label: '派发失败', variant: 'destructive' as const }
                  : item.status === 'waiting_target'
                    ? { label: '待绑定窗口', variant: 'warning' as const }
                    : item.status === 'blocked_hop_limit'
                      ? { label: '已拦截防循环', variant: 'warning' as const }
                      : {
                          label:
                            item.retry_count > 0
                              ? `重试中 (${item.retry_count}/${item.max_retries || 3})`
                              : '处理中',
                          variant: 'info' as const,
                        };

              return (
                <Item
                  key={item.id}
                  className="flex-col items-stretch gap-2 sm:flex-row sm:items-start sm:gap-3"
                >
                  <ItemContent className="space-y-1">
                    <ItemTitle className="flex-wrap">
                      <Badge variant={badge.variant} className="shrink-0">
                        {badge.label}
                      </Badge>
                      <span>{item.sender_name || item.sender_id || 'human'}</span>
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {item.channel_id}
                      </span>
                      <span className="text-[11px] font-normal text-muted-foreground">
                        {formatTimeAgo(item.updated_at)}
                      </span>
                    </ItemTitle>
                    {item.text_preview && <ItemDescription>{item.text_preview}</ItemDescription>}
                    {item.last_error && (
                      <div className="break-words text-[11px] text-destructive">
                        {item.last_error}
                      </div>
                    )}
                  </ItemContent>
                  <ItemActions className="flex-wrap justify-end sm:shrink-0">
                    {item.status === 'waiting_target' && onBindSubscription && (
                      <Button
                        variant="default"
                        size="xs"
                        disabled={readonly}
                        onClick={() => onBindSubscription(item.subscription_id)}
                      >
                        去绑定窗口
                      </Button>
                    )}
                    {onRetryChannelInbox && retryable.includes(item) && (
                      <Button
                        variant="ghost"
                        size="xs"
                        disabled={readonly}
                        onClick={() =>
                          onRetryChannelInbox({
                            id: item.id,
                            subscriptionId: item.subscription_id,
                          })
                        }
                      >
                        <RotateCcw className="h-3 w-3" />
                        <span>重试</span>
                      </Button>
                    )}
                    {onDismissChannelInbox && !processing && (
                      <Button
                        variant="ghost"
                        size="xs"
                        disabled={readonly}
                        onClick={() => onDismissChannelInbox(item.id)}
                        aria-label="忽略消息"
                      >
                        <X className="h-3 w-3" />
                        <span>忽略</span>
                      </Button>
                    )}
                  </ItemActions>
                </Item>
              );
            })}
          </ItemGroup>
        </section>
      )}

      {/* 1b. Ephemeral specialist archive receipts (collapsible, sanitized) */}
      <EphemeralReceiptList receipts={receipts} />

      {/* 2. Active Busy Slots */}
      {occupancies.length > 0 && (
        <section className="space-y-1.5">
          <div className="text-xs font-medium text-muted-foreground">
            本地并发占用 ({occupancies.length})
          </div>
          <ItemGroup>
            {occupancies.map((occ) => (
              <Item key={`${occ.member_id}:${occ.repo}#${occ.number}:${occ.slot}`}>
                <ItemMedia>
                  <Lock className="h-3.5 w-3.5 text-amber-500" />
                </ItemMedia>
                <ItemContent>
                  <ItemTitle>
                    <span>{occ.unit}</span>
                    <span className="text-muted-foreground">{'->'}</span>
                    <span className="font-mono">#{occ.number}</span>
                    <span className="font-mono text-[11px] text-muted-foreground">
                      ({occ.slot})
                    </span>
                  </ItemTitle>
                  <ItemDescription>
                    {formatRemainingLeaseTime(occ.expires_at, nowMs)}
                  </ItemDescription>
                </ItemContent>
                <ItemActions>
                  <AlertDialog>
                    <AlertDialogTrigger asChild>
                      <Button
                        variant="ghost"
                        size="xs"
                        disabled={readonly}
                        className="text-muted-foreground"
                      >
                        <Unlock className="h-3 w-3" />
                        <span>释放</span>
                      </Button>
                    </AlertDialogTrigger>
                    <AlertDialogContent>
                      <AlertDialogHeader>
                        <AlertDialogTitle>确认释放占用槽位？</AlertDialogTitle>
                        <AlertDialogDescription>
                          将立即释放 {occ.unit} ({occ.slot}) 对 #{occ.number} 的本地并发占用。
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel>取消</AlertDialogCancel>
                        <AlertDialogAction
                          onClick={() =>
                            onReleaseSlot({
                              repo: occ.repo,
                              number: occ.number,
                              memberId: occ.member_id,
                              slot: occ.slot,
                            })
                          }
                        >
                          确认释放
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                </ItemActions>
              </Item>
            ))}
          </ItemGroup>
        </section>
      )}

      {/* 2b. Readonly GitHub Active Leases */}
      {githubLeaseTasks.length > 0 && (
        <section className="space-y-1.5">
          <div className="flex items-center justify-between gap-2 text-xs font-medium text-muted-foreground">
            <span>GitHub 活跃租约 ({githubLeaseTasks.length})</span>
            <span className="text-[11px] font-normal">只读映射</span>
          </div>
          <ItemGroup>
            {githubLeaseTasks.map(({ key, unit, task }) => {
              const slotLabel = String(task.slot || 'default').trim() || 'default';
              const stageLabel = task.progress?.stageLabel || task.stage;
              return (
                <Item key={key}>
                  <ItemMedia>
                    <GitBranch className="h-3.5 w-3.5 text-primary" />
                  </ItemMedia>
                  <ItemContent>
                    <ItemTitle className="flex-wrap">
                      <span>{unit}</span>
                      <span className="text-muted-foreground">{'->'}</span>
                      <span className="font-mono">#{task.number}</span>
                      <span className="font-mono text-[11px] text-muted-foreground">
                        ({slotLabel})
                      </span>
                      {stageLabel && (
                        <Badge variant="secondary" className="shrink-0 text-[10px]">
                          {stageLabel}
                        </Badge>
                      )}
                      <Badge variant="outline" className="shrink-0 text-[10px]">
                        只读
                      </Badge>
                    </ItemTitle>
                    <ItemDescription>
                      {task.expiresAt > 0
                        ? formatRemainingLeaseTime(task.expiresAt, nowMs)
                        : 'GitHub 评论租约'}
                    </ItemDescription>
                  </ItemContent>
                </Item>
              );
            })}
          </ItemGroup>
        </section>
      )}

      {/* 3. Recent Dispatches */}
      {dispatchLogs.length > 0 && (
        <section className="space-y-1.5">
          <div className="text-xs font-medium text-muted-foreground">最近派发</div>
          <ItemGroup>
            {shownLogs.map((log) => {
              const st = getDispatchStatusMeta(log.status);
              const receiptMeta = parseDispatchFailureReceipt(log.status, log.detail);
              const isOpen = expandedLogId === log.id;
              const targetRef = log.number > 0 ? `#${log.number}` : '渠道消息';
              const hasDetail = Boolean(log.detail || log.prompt_preview);

              const rowHeader = (
                <>
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                    <Badge variant={st.variant} className="shrink-0">
                      {st.label}
                    </Badge>
                    {receiptMeta && (
                      <>
                        <Badge variant={receiptMeta.badgeVariant} className="shrink-0 font-mono">
                          {receiptMeta.code}
                        </Badge>
                        <Badge variant={receiptMeta.badgeVariant} className="shrink-0">
                          {receiptMeta.badgeLabel}
                        </Badge>
                      </>
                    )}
                    <span className="truncate font-medium">
                      {log.unit || log.subscription_id} {'->'} {targetRef}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground">
                    <span>{formatTimeAgo(log.updated_at)}</span>
                    {hasDetail &&
                      (isOpen ? (
                        <ChevronDown className="h-3.5 w-3.5" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5" />
                      ))}
                  </div>
                </>
              );

              const receiptGuidanceBar = receiptMeta ? (
                <div className="border-t border-amber-500/20 bg-amber-500/5 px-3 py-1.5 text-[11px] leading-snug text-amber-800 dark:text-amber-300 [overflow-wrap:anywhere]">
                  {receiptMeta.guidance}
                </div>
              ) : null;

              if (!hasDetail) {
                return (
                  <div key={log.id} className="w-full text-left text-xs">
                    <div className="flex w-full items-center justify-between gap-2 px-3 py-2.5">
                      {rowHeader}
                    </div>
                    {receiptGuidanceBar}
                  </div>
                );
              }

              return (
                <Collapsible
                  key={log.id}
                  open={isOpen}
                  onOpenChange={(nextOpen) => setExpandedLogId(nextOpen ? log.id : null)}
                >
                  <CollapsibleTrigger asChild>
                    <button
                      type="button"
                      className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2.5 text-left text-xs transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                    >
                      {rowHeader}
                    </button>
                  </CollapsibleTrigger>
                  {receiptGuidanceBar}
                  <CollapsibleContent className="space-y-1.5 border-t border-border bg-muted/30 px-3 py-2.5 text-[11px]">
                    {log.detail && (
                      <div className="text-muted-foreground [overflow-wrap:anywhere]">{log.detail}</div>
                    )}
                    {log.prompt_preview && (
                      <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded border border-border bg-card p-2 font-mono">
                        {log.prompt_preview}
                      </pre>
                    )}
                  </CollapsibleContent>
                </Collapsible>
              );
            })}
          </ItemGroup>

          {hasMoreLogs && (
            <div className="flex justify-center">
              <Button
                variant="ghost"
                size="xs"
                className="text-muted-foreground"
                onClick={() => setVisibleCount((c) => c + 20)}
              >
                显示更多 ({dispatchLogs.length - visibleCount})
              </Button>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
