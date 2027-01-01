import * as React from 'react';
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Lock,
  MessageSquare,
  RefreshCw,
  Send,
  ShieldAlert,
  X,
} from 'lucide-react';
import type {
  DispatchLogItem,
  EphemeralReceipt,
  GithubAccountAuthEntry,
  GithubAccountConfig,
  IdentityMismatchEntry,
  RepoConfig,
  SubscriptionConfig,
  TaskChannelThreadItem,
  TaskEvent,
  TaskItem,
} from '@/types';
import {
  computeTaskPipelineProgress,
  filterMismatchesForTask,
  getDispatchStatusMeta,
  listRepoIdentityMismatches,
  resolveEffectiveGithubAccount,
  resolveTaskTerritoryStatus,
} from '@/lib/status';
import { formatTimeAgo } from '@/lib/utils';
import { DispatchTaskDialog } from '@/components/DispatchTaskDialog';
import { MarkdownContent } from '@/components/MarkdownContent';
import { TodoDetailNav, type TodoDetailNavProps } from '@/components/TodoDetailNav';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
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
import { Card } from '@/components/ui/card';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { EmptyState } from '@/components/ui/empty';
import { Textarea } from '@/components/ui/input';
import { Item, ItemContent, ItemGroup } from '@/components/ui/item';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { EphemeralReceiptList } from '@/components/EphemeralReceiptList';

interface TaskSheetProps {
  task: TaskItem | null;
  events: TaskEvent[];
  taskLogs: DispatchLogItem[];
  ephemeralReceipts?: EphemeralReceipt[];
  subscriptions: SubscriptionConfig[];
  repoConfig?: RepoConfig | null;
  githubAccounts?: GithubAccountConfig[];
  githubAccountsAuth?: Record<string, GithubAccountAuthEntry>;
  defaultAuth?: { ok: boolean; login: string; error: string };
  identityMismatches?: Record<string, IdentityMismatchEntry>;
  triggerSubId: string;
  triggerSlot: string;
  dryRunResult: any;
  busy: boolean;
  taskLoading?: boolean;
  taskRefreshing?: boolean;
  isPlaceholder?: boolean;
  hasLoadedDetails?: boolean;
  errorMsg?: string;
  dispatchError?: string;
  anchoredThread?: TaskChannelThreadItem | null;
  todoNav?: TodoDetailNavProps | null;
  onChangeTriggerSubId: (id: string) => void;
  onChangeTriggerSlot: (slot: string) => void;
  onClose: () => void;
  onRefreshTask: (task: TaskItem) => void;
  onOpenExternalUrl?: (url: string) => Promise<boolean> | void;
  onOpenSlackThread?: (thread: TaskChannelThreadItem) => void;
  onTriggerDispatch: (dryRun: boolean) => Promise<boolean | void>;
  onPostComment: (body: string) => Promise<boolean>;
  onClearDispatchError?: () => void;
}

export function TaskSheet({
  task,
  events,
  taskLogs,
  ephemeralReceipts = [],
  subscriptions,
  repoConfig = null,
  githubAccounts = [],
  githubAccountsAuth = {},
  defaultAuth,
  identityMismatches = {},
  triggerSubId,
  triggerSlot,
  dryRunResult,
  busy,
  taskLoading = false,
  taskRefreshing = false,
  isPlaceholder = false,
  hasLoadedDetails = true,
  errorMsg = '',
  dispatchError = '',
  anchoredThread = null,
  todoNav = null,
  onChangeTriggerSubId,
  onChangeTriggerSlot,
  onClose,
  onRefreshTask,
  onOpenExternalUrl,
  onOpenSlackThread,
  onTriggerDispatch,
  onPostComment,
  onClearDispatchError,
}: TaskSheetProps) {
  const [innerTab, setInnerTab] = React.useState<'details' | 'timeline'>('details');
  const [replyText, setReplyText] = React.useState('');
  const [dispatchOpen, setDispatchOpen] = React.useState(false);
  const [localError, setLocalError] = React.useState('');
  const [expandedLogId, setExpandedLogId] = React.useState<number | null>(null);

  React.useEffect(() => {
    setInnerTab('details');
    setReplyText('');
    setDispatchOpen(false);
    setLocalError('');
    setExpandedLogId(null);
  }, [task?.repo, task?.number]);

  const progress = task && computeTaskPipelineProgress(task);
  const phase = progress && progress.stepIndex && progress.totalSteps
    ? progress.stageLabel + ' ' + progress.stepIndex + '/' + progress.totalSteps
    : progress?.stageLabel || '无阶段标签';
  const leaseEntries = Object.entries(task?.active_leases || {});
  const assigneesList = Array.isArray(task?.assignees) ? task.assignees.filter(Boolean) : [];
  const territoryStatus = task ? resolveTaskTerritoryStatus(task, subscriptions) : null;
  const effectiveError = localError || errorMsg;
  const isUnloadedPlaceholder = Boolean(task && isPlaceholder);
  const isLoadingOrRefreshing = Boolean(taskLoading || taskRefreshing);
  const isTimelineLoading = Boolean(isLoadingOrRefreshing && !hasLoadedDetails);
  const handleRefresh = () => {
    if (!task) return;
    setLocalError('');
    onRefreshTask(task);
  };
  const taskMismatches = React.useMemo(
    () =>
      task
        ? filterMismatchesForTask(listRepoIdentityMismatches(identityMismatches), task.number)
        : [],
    [identityMismatches, task?.number]
  );
  const targetSubForTask = React.useMemo(() => {
    const byTrigger = subscriptions.find((s) => s.id === triggerSubId);
    if (byTrigger) return byTrigger;
    const primaryUnit = leaseEntries[0]?.[1]?.unit;
    if (primaryUnit) {
      const unitLower = String(primaryUnit).trim().toLowerCase();
      const byLease = subscriptions.find(
        (s) =>
          s.unit.toLowerCase() === unitLower ||
          (s.poolMembers || []).some((m) => m.unit.toLowerCase() === unitLower)
      );
      if (byLease) return byLease;
    }
    return subscriptions[0] || null;
  }, [subscriptions, triggerSubId, leaseEntries]);
  const targetMemberForTask = React.useMemo(() => {
    const primaryUnit = leaseEntries[0]?.[1]?.unit;
    if (!primaryUnit || !targetSubForTask) return null;
    const unitLower = String(primaryUnit).trim().toLowerCase();
    return (
      (targetSubForTask.poolMembers || []).find((m) => m.unit.toLowerCase() === unitLower) || null
    );
  }, [targetSubForTask, leaseEntries]);
  const effectiveIdentity = React.useMemo(
    () =>
      task
        ? resolveEffectiveGithubAccount({
            repoConfig,
            subscription: targetSubForTask,
            member: targetMemberForTask,
            githubAccounts,
            githubAccountsAuth,
            defaultAuth,
          })
        : null,
    [task, repoConfig, targetSubForTask, targetMemberForTask, githubAccounts, githubAccountsAuth, defaultAuth]
  );

  const handleConfirmSend = async () => {
    const clean = replyText.trim();
    if (!clean || busy || isUnloadedPlaceholder) return;
    setLocalError('');
    try {
      const ok = await onPostComment(clean);
      if (ok) {
        setReplyText('');
      }
    } catch (err: any) {
      setLocalError(err?.message || '发布评论失败');
    }
  };

  const titleAndDescription = taskLoading ? (
    <>
      <SheetTitle asChild className="flex min-w-0 items-center gap-1.5 leading-snug">
        <div>
          <span className="shrink-0 font-mono text-muted-foreground">#{task?.number}</span>
          <Skeleton className="h-4 w-48 max-w-full" />
        </div>
      </SheetTitle>
      <SheetDescription asChild>
        <div className="pt-0.5">
          <Skeleton className="h-3.5 w-56 max-w-full" />
        </div>
      </SheetDescription>
    </>
  ) : (
    <>
      <SheetTitle className="flex min-w-0 items-start gap-1.5 leading-snug">
        <span className="shrink-0 font-mono text-muted-foreground">#{task?.number}</span>
        {isUnloadedPlaceholder ? (
          <span className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">
            {effectiveError ? '加载任务详情失败' : '正在准备任务详情...'}
          </span>
        ) : (
          <span className="min-w-0 [overflow-wrap:anywhere]">{task?.title}</span>
        )}
      </SheetTitle>
      <SheetDescription>
        {isUnloadedPlaceholder ? (
          task?.repo
        ) : (
          <>
            {task?.repo} | {phase} | {task?.priority || '未分级'}
            {effectiveIdentity?.login ? ` | @${effectiveIdentity.login}` : ''}
          </>
        )}
      </SheetDescription>
    </>
  );

  const actionButtons = task ? (
    <div className="flex shrink-0 flex-nowrap items-center gap-1">
      {anchoredThread && onOpenSlackThread && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-7 w-7"
              onClick={() => onOpenSlackThread(anchoredThread)}
              aria-label="查看 Slack 讨论"
            >
              <MessageSquare className="h-3.5 w-3.5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>查看 Slack 讨论</TooltipContent>
        </Tooltip>
      )}

      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            disabled={busy || isLoadingOrRefreshing}
            onClick={handleRefresh}
            aria-label="刷新任务详情"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${isLoadingOrRefreshing ? 'animate-spin' : ''}`}
            />
          </Button>
        </TooltipTrigger>
        <TooltipContent>刷新任务详情</TooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger asChild>
          <Button variant="ghost" size="icon" className="h-7 w-7" asChild>
            <a
              href={task.html_url}
              target="_blank"
              rel="noreferrer"
              onClick={(e) => {
                if (!onOpenExternalUrl || !task.html_url) return;
                e.preventDefault();
                void onOpenExternalUrl(task.html_url);
              }}
              aria-label="在 GitHub 打开"
            >
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          </Button>
        </TooltipTrigger>
        <TooltipContent>在 GitHub 打开</TooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-7 w-7 text-muted-foreground hover:text-foreground"
            onClick={onClose}
            aria-label="关闭"
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>关闭</TooltipContent>
      </Tooltip>
    </div>
  ) : null;

  return (
    <>
      <Sheet open={Boolean(task)} onOpenChange={(open) => !open && onClose()}>
        <SheetContent className="max-w-xl" hideClose>
          {task && todoNav ? (
            <SheetHeader className="space-y-1.5 px-4 py-2 pr-4">
              <div className="flex flex-nowrap items-center justify-between gap-2">
                <TodoDetailNav {...todoNav} variant="inline" />
                {actionButtons}
              </div>
              <div className="min-w-0 space-y-1">{titleAndDescription}</div>
            </SheetHeader>
          ) : (
            <SheetHeader className="px-4 py-2.5 pr-4">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1 space-y-1">{titleAndDescription}</div>
                {actionButtons}
              </div>
            </SheetHeader>
          )}

          {task && (
            <>
              {effectiveError && (
                <div className="px-4 pt-2">
                  <Alert variant="destructive">
                    <AlertCircle />
                    <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
                      <AlertDescription className="min-w-0 [overflow-wrap:anywhere]">
                        {effectiveError}
                      </AlertDescription>
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={busy || isLoadingOrRefreshing}
                        onClick={handleRefresh}
                        className="shrink-0 bg-background text-foreground"
                      >
                        <RefreshCw
                          className={`h-3 w-3 ${isLoadingOrRefreshing ? 'animate-spin' : ''}`}
                        />
                        <span>重试</span>
                      </Button>
                    </div>
                  </Alert>
                </div>
              )}
              <Tabs
                value={innerTab}
                onValueChange={(v) => setInnerTab(v as 'details' | 'timeline')}
                className="flex min-h-0 flex-1 flex-col"
              >
                <TabsList>
                  <TabsTrigger value="details">详情</TabsTrigger>
                  <TabsTrigger value="timeline">
                    {isTimelineLoading ? (
                      <>
                        <span>动态</span>
                        <Spinner className="h-3 w-3" />
                      </>
                    ) : isLoadingOrRefreshing ? (
                      <>
                        <span>动态 ({events.length})</span>
                        <Spinner className="h-3 w-3" />
                      </>
                    ) : (
                      `动态 (${events.length})`
                    )}
                  </TabsTrigger>
                </TabsList>

                <TabsContent value="details" className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  <SheetBody className="space-y-3 text-xs">
                    {taskMismatches.length > 0 && (
                      <Alert variant="destructive">
                        <ShieldAlert />
                        <div>
                          <AlertTitle>身份回读串号告警 ({taskMismatches.length})</AlertTitle>
                          <AlertDescription className="space-y-0.5 text-[11px]">
                            {taskMismatches.map((m) => (
                              <div key={m.dedupKey} className="font-mono">
                                {m.actionType}
                                {m.unit ? ` (${m.unit})` : ''}: 预期 @{m.expectedLogin} | 实际 @
                                {m.actualLogin}
                              </div>
                            ))}
                            <div>
                              请改用{' '}
                              <code className="font-mono">
                                $GTD github exec --account {taskMismatches[0].accountId} -- ...
                              </code>{' '}
                              重新提交后解除 stage:blocked。
                            </div>
                          </AlertDescription>
                        </div>
                      </Alert>
                    )}

                    {effectiveIdentity?.authFailed && (
                      <Alert variant="destructive">
                        <AlertCircle />
                        <div>
                          <AlertTitle>目标 GitHub 账户鉴权失效</AlertTitle>
                          <AlertDescription>{effectiveIdentity.error}</AlertDescription>
                        </div>
                      </Alert>
                    )}

                    {task.has_human_override && (
                      <Alert variant="destructive">
                        <ShieldAlert />
                        <div>
                          <AlertTitle>检测到 factory:human-override</AlertTitle>
                          <AlertDescription>
                            已标记人工介入覆盖，自动调度将遵循人工指令优先。
                          </AlertDescription>
                        </div>
                      </Alert>
                    )}

                    {task.dependencyState === 'cycle' && (
                      <Alert variant="destructive">
                        <AlertCircle />
                        <div>
                          <AlertTitle>循环依赖告警</AlertTitle>
                          <AlertDescription className="space-y-0.5 text-[11px]">
                            <div>
                              检测到循环依赖，已暂停自动派发，请在 GitHub 解除循环 blocked_by 依赖边。
                            </div>
                            {(task.blockedByOpen || []).map((b) => (
                              <div key={`${b.repo || task.repo}#${b.number}`} className="font-mono">
                                #{b.number} {b.title || ''} ({b.state || 'open'})
                              </div>
                            ))}
                          </AlertDescription>
                        </div>
                      </Alert>
                    )}

                    {task.dependencyState === 'blocked' && (task.blockedByOpen || []).length > 0 && (
                      <Alert variant="warning">
                        <AlertCircle />
                        <div>
                          <AlertTitle>
                            等待前置: {(task.blockedByOpen || []).map((b) => `#${b.number}`).join(', ')}
                          </AlertTitle>
                          <AlertDescription className="space-y-0.5 text-[11px]">
                            {(task.blockedByOpen || []).map((b) => (
                              <div key={`${b.repo || task.repo}#${b.number}`} className="font-mono">
                                #{b.number} {b.title || ''} ({b.stage || b.state || 'open'})
                              </div>
                            ))}
                          </AlertDescription>
                        </div>
                      </Alert>
                    )}

                    {leaseEntries.length > 0 && (
                      <Alert variant="warning">
                        <Lock />
                        <div>
                          <AlertTitle>活跃租约锁 ({leaseEntries.length})</AlertTitle>
                          <AlertDescription className="space-y-0.5 font-mono text-[11px]">
                            {leaseEntries.map(([slot, l]) => (
                              <div key={slot}>
                                slot={slot} | unit={l.unit || '-'} | nonce={l.nonce || '-'} | expires={l.expiresAt || '-'}
                              </div>
                            ))}
                          </AlertDescription>
                        </div>
                      </Alert>
                    )}

                    <EphemeralReceiptList
                      defaultOpen
                      receipts={ephemeralReceipts.filter(
                        (r) => r.issueNumber === task.number && (!r.repo || r.repo === task.repo)
                      )}
                    />

                    <div className="space-y-1.5">
                      <div className="text-xs font-medium text-muted-foreground">正文描述</div>
                      <Card className="overflow-x-hidden bg-muted/30 p-3 shadow-none">
                        {taskLoading ? (
                          <div className="space-y-2" aria-label="正在加载任务正文">
                            <Skeleton className="h-3.5 w-full" />
                            <Skeleton className="h-3.5 w-5/6" />
                            <Skeleton className="h-3.5 w-2/3" />
                          </div>
                        ) : isUnloadedPlaceholder ? (
                          <div className="text-muted-foreground">
                            未能获取任务正文，请点击上方重试
                          </div>
                        ) : (
                          <MarkdownContent
                            content={task.body || ''}
                            onOpenExternalUrl={onOpenExternalUrl}
                            emptyFallback="(无正文描述)"
                          />
                        )}
                      </Card>
                    </div>

                    {taskLoading && (
                      <div className="space-y-1.5" aria-label="正在加载任务标签">
                        <Skeleton className="h-3 w-16" />
                        <div className="flex flex-wrap gap-1.5">
                          <Skeleton className="h-5 w-16 rounded-full" />
                          <Skeleton className="h-5 w-20 rounded-full" />
                          <Skeleton className="h-5 w-14 rounded-full" />
                        </div>
                      </div>
                    )}

                    {(assigneesList.length > 0 || territoryStatus?.shardingActive) && (
                      <div className="space-y-1.5">
                        <div className="text-xs font-medium text-muted-foreground">Assignee 与领地</div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {assigneesList.length > 0 ? (
                            assigneesList.map((login) => (
                              <Badge key={login} variant="outline" className="font-mono">
                                @{login}
                              </Badge>
                            ))
                          ) : (
                            <Badge variant="outline">未指派</Badge>
                          )}
                          {territoryStatus?.shardingActive && (
                            <Badge variant={territoryStatus.matched ? 'info' : 'secondary'}>
                              {territoryStatus.matched
                                ? `命中订阅领地 (${territoryStatus.matchedUnits.join(', ')})`
                                : '未命中当前订阅领地'}
                            </Badge>
                          )}
                        </div>
                      </div>
                    )}

                    {!taskLoading && !isUnloadedPlaceholder && (effectiveIdentity?.login || effectiveIdentity?.accountId) && (
                      <div className="space-y-1.5">
                        <div className="text-xs font-medium text-muted-foreground">
                          目标 GitHub 身份
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge
                            variant={effectiveIdentity.authFailed ? 'destructive' : 'outline'}
                            className="font-mono"
                          >
                            {effectiveIdentity.login
                              ? `@${effectiveIdentity.login}`
                              : effectiveIdentity.accountId}
                          </Badge>
                          <Badge variant="secondary">
                            {effectiveIdentity.scope === 'member'
                              ? '工位覆盖'
                              : effectiveIdentity.scope === 'subscription'
                                ? '角色覆盖'
                                : effectiveIdentity.scope === 'repo'
                                  ? '仓库绑定'
                                  : '系统默认 gh'}
                          </Badge>
                        </div>
                      </div>
                    )}

                    {task.labels.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="text-xs font-medium text-muted-foreground">标签</div>
                        <div className="flex flex-wrap gap-1.5">
                          {task.labels.map((lbl) => (
                            <Badge key={lbl} variant="secondary" className="font-mono">
                              {lbl}
                            </Badge>
                          ))}
                        </div>
                      </div>
                    )}
                  </SheetBody>
                </TabsContent>

                <TabsContent value="timeline" className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  <SheetBody className="space-y-4 text-xs">
                    {/* Comments */}
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                        <span>
                          {isTimelineLoading ? '时间线评论' : `时间线评论 (${events.length})`}
                        </span>
                        {isLoadingOrRefreshing && <Spinner className="h-3 w-3" />}
                      </div>
                      {isTimelineLoading || (isLoadingOrRefreshing && events.length === 0) ? (
                        <div className="space-y-2 py-1" aria-label="正在加载动态">
                          <Skeleton className="h-14 w-full" />
                          <Skeleton className="h-14 w-full" />
                        </div>
                      ) : events.length === 0 ? (
                        effectiveError ? (
                          <EmptyState title="动态加载失败，请点击重试" className="py-5" />
                        ) : (
                          <EmptyState title="暂无评论记录" className="py-5" />
                        )
                      ) : (
                        <ItemGroup>
                          {events.map((ev) => (
                            <Item key={ev.event_uid} className="items-start">
                              <ItemContent className="space-y-1">
                                <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
                                  <span className="min-w-0 truncate font-medium text-foreground">
                                    @{ev.author_login} ({ev.event_type}
                                    {ev.review_state ? `/${ev.review_state}` : ''})
                                  </span>
                                  <span className="shrink-0">{ev.created_at_iso}</span>
                                </div>
                                <MarkdownContent
                                  content={ev.body || ''}
                                  onOpenExternalUrl={onOpenExternalUrl}
                                  compact
                                  emptyFallback="(无内容)"
                                  commentOnlyFallback="系统状态标记"
                                />
                              </ItemContent>
                            </Item>
                          ))}
                        </ItemGroup>
                      )}
                    </div>

                    {/* Per-task Dispatch Logs */}
                    {taskLogs.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="text-xs font-medium text-muted-foreground">
                          本任务调度历史 ({taskLogs.length})
                        </div>
                        <ItemGroup>
                          {taskLogs.map((log) => {
                            const st = getDispatchStatusMeta(log.status);
                            const hasDetail = Boolean(log.detail || log.prompt_preview);
                            const isOpen = expandedLogId === log.id;
                            const headerRow = (
                              <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-2 gap-y-1">
                                <div className="flex min-w-0 items-center gap-1.5">
                                  <Badge variant={st.variant} className="shrink-0">
                                    {st.label}
                                  </Badge>
                                  <span className="min-w-0 truncate font-medium">
                                    {log.unit || log.subscription_id} ({log.slot})
                                  </span>
                                </div>
                                <div className="flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground">
                                  <span>
                                    {log.model_used || log.model_requested} |{' '}
                                    {formatTimeAgo(log.updated_at)}
                                  </span>
                                  {hasDetail &&
                                    (isOpen ? (
                                      <ChevronDown className="h-3.5 w-3.5" />
                                    ) : (
                                      <ChevronRight className="h-3.5 w-3.5" />
                                    ))}
                                </div>
                              </div>
                            );

                            if (!hasDetail) {
                              return (
                                <Item key={log.id} className="items-start">
                                  <ItemContent>{headerRow}</ItemContent>
                                </Item>
                              );
                            }

                            return (
                              <Collapsible
                                key={log.id}
                                open={isOpen}
                                onOpenChange={(nextOpen) =>
                                  setExpandedLogId(nextOpen ? log.id : null)
                                }
                              >
                                <CollapsibleTrigger asChild>
                                  <button
                                    type="button"
                                    className="flex w-full min-w-0 cursor-pointer flex-col gap-1 px-3 py-2 text-left text-xs transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                                  >
                                    {headerRow}
                                    {!isOpen && log.detail && (
                                      <div className="w-full truncate text-[11px] text-muted-foreground">
                                        {log.detail}
                                      </div>
                                    )}
                                  </button>
                                </CollapsibleTrigger>
                                <CollapsibleContent className="space-y-1.5 border-t border-border bg-muted/30 px-3 py-2 text-[11px]">
                                  {log.detail && (
                                    <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded border border-border bg-card p-2 font-mono text-[11px] text-muted-foreground">
                                      {log.detail}
                                    </pre>
                                  )}
                                  {log.prompt_preview && (
                                    <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded border border-border bg-card p-2 font-mono text-[11px]">
                                      {log.prompt_preview}
                                    </pre>
                                  )}
                                </CollapsibleContent>
                              </Collapsible>
                            );
                          })}
                        </ItemGroup>
                      </div>
                    )}

                    {/* Reply Composer */}
                    <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-3">
                      <div className="text-xs font-medium text-muted-foreground">回复到 GitHub</div>
                      <Textarea
                        rows={3}
                        value={replyText}
                        onChange={(e) => setReplyText(e.target.value)}
                        placeholder="输入要发送到该 Issue 或 PR 的评论..."
                      />
                      <div className="flex justify-end">
                        <AlertDialog>
                          <AlertDialogTrigger asChild>
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={!replyText.trim() || busy || isUnloadedPlaceholder}
                            >
                              <Send className="h-3 w-3" />
                              <span>发送评论</span>
                            </Button>
                          </AlertDialogTrigger>
                          <AlertDialogContent>
                            <AlertDialogHeader>
                              <AlertDialogTitle>确认发送到 GitHub？</AlertDialogTitle>
                              <AlertDialogDescription>
                                将在 {task.repo} #{task.number} 下公开发布该评论。
                              </AlertDialogDescription>
                            </AlertDialogHeader>
                            <AlertDialogFooter>
                              <AlertDialogCancel>取消</AlertDialogCancel>
                              <AlertDialogAction
                                disabled={busy || isUnloadedPlaceholder}
                                onClick={() => void handleConfirmSend()}
                              >
                                确认发送
                              </AlertDialogAction>
                            </AlertDialogFooter>
                          </AlertDialogContent>
                        </AlertDialog>
                      </div>
                    </div>
                  </SheetBody>
                </TabsContent>
              </Tabs>

              <SheetFooter>
                <Button
                  size="sm"
                  disabled={busy || isUnloadedPlaceholder}
                  onClick={() => {
                    onClearDispatchError?.();
                    setDispatchOpen(true);
                  }}
                >
                  派发...
                </Button>
              </SheetFooter>
            </>
          )}
        </SheetContent>
      </Sheet>

      <DispatchTaskDialog
        open={dispatchOpen}
        task={task}
        subscriptions={subscriptions}
        repoConfig={repoConfig}
        githubAccounts={githubAccounts}
        githubAccountsAuth={githubAccountsAuth}
        defaultAuth={defaultAuth}
        triggerSubId={triggerSubId}
        triggerSlot={triggerSlot}
        dryRunResult={dryRunResult}
        busy={busy}
        errorMsg={dispatchError}
        onChangeTriggerSubId={onChangeTriggerSubId}
        onChangeTriggerSlot={onChangeTriggerSlot}
        onClose={() => {
          onClearDispatchError?.();
          setDispatchOpen(false);
        }}
        onTriggerDispatch={async (dryRun) => {
          const handled = await onTriggerDispatch(dryRun);
          if (!dryRun && handled === true) {
            setDispatchOpen(false);
          }
          return handled;
        }}
      />
    </>
  );
}
