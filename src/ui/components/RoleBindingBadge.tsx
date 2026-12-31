import * as React from 'react';
import { AlertTriangle, Pin, Plug, Sparkles, Target, WifiOff } from 'lucide-react';
import type { RoleReadiness } from '@/lib/binding-status';
import { formatHostStatusHint, type RoleBindingDisplay, type WindowBindingKind } from '@/lib/role-binding-display';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

const windowLabels = { this: '本窗', other: '他窗', remote: '远端', ephemeral: '新窗', unbound: '待绑定' };

export function RoleWindowTag({ kind, deskLabelClass }: {
  kind: WindowBindingKind;
  deskLabelClass?: string;
}) {
  const Icon = kind === 'ephemeral' ? Sparkles : kind === 'unbound' ? Plug : Pin;
  return (
    <span
      data-window-binding={kind}
      className={cn(
        'inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap font-medium',
        kind === 'this' ? 'font-semibold text-emerald-700 dark:text-emerald-300'
          : kind === 'ephemeral' ? 'text-muted-foreground'
          : kind === 'unbound' ? 'text-amber-700 dark:text-amber-300'
          : 'text-indigo-600 dark:text-indigo-300'
      )}
    >
      {kind === 'this'
        ? <span aria-hidden="true" className="size-1.5 rounded-full bg-emerald-500" />
        : <Icon aria-hidden="true" className="size-3 fill-none!" />}
      <span className={deskLabelClass}>
        {windowLabels[kind]}
        {deskLabelClass && <span aria-hidden="true" className="ml-0.5 text-muted-foreground/50">|</span>}
      </span>
    </span>
  );
}

export function RoleHostBadge({ host, className, wrap = false, children }: {
  host: RoleBindingDisplay['host'];
  className?: string;
  wrap?: boolean;
  children: string;
}) {
  const { label, source, offline, runtimeUnavailable, availability } = host;
  if (!label && !offline && !runtimeUnavailable) return null;
  const resolvedAvailability = availability || (offline ? 'offline' : runtimeUnavailable ? 'runtime_unavailable' : 'online');
  const isWarning = Boolean(offline || runtimeUnavailable);
  const Icon = runtimeUnavailable
    ? AlertTriangle
    : offline
      ? WifiOff
      : source === 'bound'
        ? Pin
        : source === 'explicit'
          ? Target
          : null;
  return (
    <Badge
      variant={isWarning ? 'warning' : 'outline'}
      data-target-host={label || undefined}
      data-host-source={source}
      data-target-offline={offline ? 'true' : undefined}
      data-host-availability={resolvedAvailability}
      className={cn(
        'max-w-full min-w-0 gap-0.5 font-mono',
        wrap ? 'h-auto min-h-4 whitespace-normal text-center leading-[1.15]' : 'overflow-hidden',
        className,
        !isWarning && (source === 'center-default'
          ? 'border-dashed border-muted-foreground/60 text-muted-foreground'
          : 'border-solid bg-secondary/70')
      )}
    >
      {Icon && <Icon aria-hidden="true" className="size-2.5 shrink-0" />}
      <span className={cn('min-w-0', wrap ? '[overflow-wrap:anywhere]' : 'truncate')}>{children}</span>
    </Badge>
  );
}

export function RoleBindingBadge({ display }: { display: RoleBindingDisplay }) {
  const { windows, host, description } = display;
  if (!windows.length && !host.label && !host.offline && !host.runtimeUnavailable) return null;
  const hint = formatHostStatusHint(host);
  const tooltipText = [description, hint].filter(Boolean).join('\n');
  const ariaLabel = [description, hint].filter(Boolean).join(' | ');
  const hostText = host.offline
    ? (host.label ? '目标离线: ' + host.label : '目标离线')
    : host.runtimeUnavailable
      ? (host.label ? 'CLI 不可用: ' + host.label : 'CLI 不可用')
      : host.label;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span role="img" aria-label={ariaLabel} className="inline-flex max-w-full min-w-0 shrink-0 flex-wrap items-center gap-1 text-[11px]">
          {windows.map(kind => <RoleWindowTag key={kind} kind={kind} />)}
          <RoleHostBadge host={host}>{hostText}</RoleHostBadge>
        </span>
      </TooltipTrigger>
      <TooltipContent className="whitespace-pre-line [overflow-wrap:anywhere]">{tooltipText}</TooltipContent>
    </Tooltip>
  );
}

export function RoleReadinessBadge({ readiness, display, pool }: {
  readiness: RoleReadiness;
  display: RoleBindingDisplay;
  pool: boolean;
}) {
  // Keep pool counts, but don't repeat a warning already shown on either axis.
  if (readiness.state === 'needs_bind' && !pool) return null;
  if (readiness.state === 'offline' && display.host.offline) return null;
  if (readiness.label === 'CLI 不可用' && display.host.runtimeUnavailable) return null;
  const binding = readiness.state === 'binding';
  return (
    <Badge variant={readiness.variant} className={cn('shrink-0', binding && 'animate-pulse')}>
      {binding && <Spinner className="size-2.5" />}
      <span>{readiness.label}</span>
    </Badge>
  );
}
