import * as React from 'react';
import { CircleDot, ExternalLink, GitPullRequest, Lock } from 'lucide-react';
import type { BlockedByRef, DependencyState, IdentityMismatchEntry, LeaseRecord } from '@/types';
import { buildTaskGithubUrl } from '@/lib/status';
import {
  cn,
  formatCompactTimeAgo,
  formatLeaseRemaining,
  getShortUnitCode,
  STAGE_META,
} from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

export function StageStatusIcon({ stage, className }: { stage: string; className?: string }) {
  if (stage === 'stage:blocked' || stage === 'stage:human-gate') {
    return (
      <svg
        viewBox="0 0 14 14"
        className={cn('h-3.5 w-3.5 shrink-0 text-destructive', className)}
        aria-hidden="true"
      >
        <circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
        <line x1="7" y1="4.2" x2="7" y2="7.6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        <circle cx="7" cy="9.8" r="0.8" fill="currentColor" />
      </svg>
    );
  }

  if (stage === 'stage:judge' || stage === 'stage:merge-queue' || stage === 'stage:done') {
    return (
      <svg
        viewBox="0 0 14 14"
        className={cn('h-3.5 w-3.5 shrink-0 text-emerald-500', className)}
        aria-hidden="true"
      >
        <circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
        <path d="M7 7 L7 3 A4 4 0 1 1 3 7 Z" fill="currentColor" />
      </svg>
    );
  }

  if (stage === 'stage:sensor' || stage === 'stage:work') {
    return (
      <svg
        viewBox="0 0 14 14"
        className={cn('h-3.5 w-3.5 shrink-0 text-amber-500', className)}
        aria-hidden="true"
      >
        <circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
        <path d="M7 3 A4 4 0 0 1 7 11 Z" fill="currentColor" />
      </svg>
    );
  }

  return (
    <svg
      viewBox="0 0 14 14"
      className={cn('h-3.5 w-3.5 shrink-0 text-muted-foreground/75', className)}
      aria-hidden="true"
    >
      <circle
        cx="7"
        cy="7"
        r="5.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeDasharray={stage === 'stage:plan' ? undefined : '2.2 1.8'}
      />
      {stage === 'stage:plan' && <circle cx="7" cy="7" r="1.5" fill="currentColor" />}
    </svg>
  );
}

export function PriorityBarsIcon({ priority }: { priority: string }) {
  const level =
    priority === 'P0' ? 4 : priority === 'P1' ? 3 : priority === 'P2' ? 2 : priority === 'P3' ? 1 : 0;
  if (level === 0) return null;

  const toneClass =
    priority === 'P0'
      ? 'text-destructive'
      : priority === 'P1'
        ? 'text-foreground/75'
        : 'text-muted-foreground';

  const bars = [
    { x: 1, y: 8, h: 3 },
    { x: 4, y: 6, h: 5 },
    { x: 7, y: 4, h: 7 },
    { x: 10, y: 2, h: 9 },
  ];

  return (
    <svg viewBox="0 0 13 12" className={cn('h-3 w-3 shrink-0', toneClass)} aria-hidden="true">
      {bars.map((b, idx) => (
        <rect
          key={b.x}
          x={b.x}
          y={b.y}
          width="1.8"
          height={b.h}
          rx="0.6"
          fill="currentColor"
          opacity={idx < level ? 1 : 0.22}
        />
      ))}
    </svg>
  );
}

export interface TaskRowProps {
  repo: string;
  number: number;
  kind: 'issue' | 'pr';
  title: string;
  stage?: string;
  priority?: string;
  htmlUrl?: string;
  updatedAtMs?: number;
  hasHumanOverride?: boolean;
  activeLeases?: Record<string, LeaseRecord>;
  isBestOf2?: boolean;
  hasWinner?: boolean;
  queuedBusy?: boolean;
  dependencyState?: DependencyState;
  blockedByOpen?: BlockedByRef[];
  assignees?: string[];
  territoryMatched?: boolean | null;
  territoryUnits?: string[];
  identityMismatches?: IdentityMismatchEntry[];
  compact?: boolean;
  onInspect: () => void;
  onOpenExternalUrl?: (url: string) => Promise<boolean> | void;
}

const STAGE_LABEL_MAP = new Map(STAGE_META.map((s) => [s.key, s.label]));

export function TaskRow({
  repo,
  number,
  kind,
  title,
  stage = '',
  priority = '',
  htmlUrl = '',
  updatedAtMs = 0,
  hasHumanOverride = false,
  activeLeases = {},
  isBestOf2 = false,
  hasWinner = false,
  queuedBusy = false,
  dependencyState = 'ready',
  blockedByOpen = [],
  assignees = [],
  territoryMatched = null,
  territoryUnits = [],
  identityMismatches = [],
  compact = false,
  onInspect,
  onOpenExternalUrl,
}: TaskRowProps) {
  const openBlockers = Array.isArray(blockedByOpen) ? blockedByOpen : [];
  const blockerSummary = openBlockers
    .slice(0, 2)
    .map((b) => `#${b.number}`)
    .join(', ');
  const blockerOverflow = openBlockers.length > 2 ? ` +${openBlockers.length - 2}` : '';
  const blockerTooltip = openBlockers
    .map((b) => `#${b.number}${b.title ? ` ${b.title}` : ''}`)
    .join(' | ');
  const leaseEntries = Object.entries(activeLeases || {});
  const primaryLease = leaseEntries[0];
  const leaseUnitShort = primaryLease
    ? getShortUnitCode(primaryLease[1].unit || primaryLease[0])
    : '';
  const leaseSummary = leaseEntries
    .map(([slot, l]) => `${l.unit || 'Locked'} (${slot} ${formatLeaseRemaining(l.expiresAt)})`)
    .join(', ');
  const stageName = STAGE_LABEL_MAP.get(stage) || '未贴阶段';
  const compactTime = formatCompactTimeAgo(updatedAtMs);
  const resolvedUrl = buildTaskGithubUrl(repo, number, kind, htmlUrl);
  const assigneeList = Array.isArray(assignees) ? assignees.filter(Boolean) : [];
  const taskMismatches = Array.isArray(identityMismatches) ? identityMismatches : [];
  const territoryLabel =
    territoryMatched === true
      ? `命中领地${territoryUnits.length > 0 ? ` (${territoryUnits.join(', ')})` : ''}`
      : territoryMatched === false
        ? '非本领地'
        : '';

  return (
    <div
      className={cn(
        'flex min-w-0 items-center gap-1 transition-colors hover:bg-muted/40',
        compact ? 'px-2.5 py-1.5' : 'px-3 py-2'
      )}
    >
      <button
        type="button"
        onClick={onInspect}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="inline-flex shrink-0">
              <StageStatusIcon stage={stage} />
            </span>
          </TooltipTrigger>
          <TooltipContent>
            {stageName} | {kind === 'pr' ? 'PR' : 'Issue'}
          </TooltipContent>
        </Tooltip>

        {priority && (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="inline-flex shrink-0">
                <PriorityBarsIcon priority={priority} />
              </span>
            </TooltipTrigger>
            <TooltipContent>优先级 {priority}</TooltipContent>
          </Tooltip>
        )}

        <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[11px] text-muted-foreground">
          {kind === 'pr' ? (
            <GitPullRequest className="h-3 w-3 shrink-0 text-purple-600 dark:text-purple-400" />
          ) : (
            <CircleDot className="h-3 w-3 shrink-0 text-emerald-600 dark:text-emerald-400" />
          )}
          <span>#{number}</span>
        </span>

        <span className="min-w-0 flex-1 truncate text-[12px] text-foreground">{title}</span>

        <div className="flex shrink-0 items-center gap-1">
          {dependencyState === 'cycle' && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Badge variant="destructive" className="px-1.5 py-0 text-[10px]">
                  循环依赖告警
                </Badge>
              </TooltipTrigger>
              <TooltipContent>
                {blockerTooltip ? `循环依赖: ${blockerTooltip}` : '检测到循环依赖，已暂停自动派发'}
              </TooltipContent>
            </Tooltip>
          )}

          {dependencyState === 'blocked' && openBlockers.length > 0 && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Badge variant="warning" className="px-1.5 py-0 text-[10px]">
                  等待前置: {blockerSummary}{blockerOverflow}
                </Badge>
              </TooltipTrigger>
              <TooltipContent>等待前置完成: {blockerTooltip}</TooltipContent>
            </Tooltip>
          )}

          {queuedBusy && (
            <Badge variant="warning" className="px-1.5 py-0 text-[10px]">
              排队中
            </Badge>
          )}

          {assigneeList.length > 0 ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <Badge
                  variant={
                    territoryMatched === true
                      ? 'info'
                      : territoryMatched === false
                        ? 'secondary'
                        : 'outline'
                  }
                  className="px-1.5 py-0 font-mono text-[10px]"
                >
                  @{assigneeList[0]}
                  {assigneeList.length > 1 ? `+${assigneeList.length - 1}` : ''}
                </Badge>
              </TooltipTrigger>
              <TooltipContent>
                Assignee: {assigneeList.map((a) => `@${a}`).join(', ')}
                {territoryLabel ? ` | ${territoryLabel}` : ''}
              </TooltipContent>
            </Tooltip>
          ) : territoryMatched !== null && territoryMatched !== undefined ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <Badge
                  variant={territoryMatched ? 'info' : 'secondary'}
                  className="px-1.5 py-0 text-[10px]"
                >
                  {territoryMatched ? '未指派 | 命中领地' : '未指派 | 非本领地'}
                </Badge>
              </TooltipTrigger>
              <TooltipContent>
                未指派 Assignee{territoryLabel ? ` | ${territoryLabel}` : ''}
              </TooltipContent>
            </Tooltip>
          ) : null}

          {taskMismatches.length > 0 && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Badge variant="destructive" className="px-1.5 py-0 text-[10px]">
                  串号告警
                </Badge>
              </TooltipTrigger>
              <TooltipContent>
                {taskMismatches
                  .map((m) => `预期 @${m.expectedLogin} | 实际 @${m.actualLogin}`)
                  .join(' ; ')}
              </TooltipContent>
            </Tooltip>
          )}

          {hasHumanOverride && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Badge variant="destructive" className="px-1.5 py-0 text-[10px]">
                  人工
                </Badge>
              </TooltipTrigger>
              <TooltipContent>已标记 Human Override 人工干预</TooltipContent>
            </Tooltip>
          )}

          {leaseEntries.length > 0 ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="inline-flex items-center gap-0.5 font-mono text-[11px] text-muted-foreground">
                  <Lock className="h-3 w-3" />
                  <span>
                    {leaseUnitShort}
                    {leaseEntries.length > 1 ? `+${leaseEntries.length - 1}` : ''}
                  </span>
                </span>
              </TooltipTrigger>
              <TooltipContent>
                {leaseSummary}
                {isBestOf2 && !hasWinner ? ' | Best-of-2 并行' : ''}
              </TooltipContent>
            </Tooltip>
          ) : isBestOf2 && !hasWinner ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="font-mono text-[11px] text-muted-foreground">2x</span>
              </TooltipTrigger>
              <TooltipContent>Best-of-2 双方案并行</TooltipContent>
            </Tooltip>
          ) : null}

          {compactTime && (
            <span className="tabular-nums text-[11px] text-muted-foreground/80">{compactTime}</span>
          )}
        </div>
      </button>

      {onOpenExternalUrl && resolvedUrl && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="shrink-0 text-muted-foreground hover:text-foreground"
              aria-label={`在 GitHub 打开 #${number}`}
              onClick={(e) => {
                e.stopPropagation();
                void onOpenExternalUrl(resolvedUrl);
              }}
            >
              <ExternalLink className="h-3 w-3" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>在 GitHub 打开</TooltipContent>
        </Tooltip>
      )}
    </div>
  );
}
