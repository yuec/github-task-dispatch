import type { RoleKind } from '@/types';
import { cn } from '@/lib/utils';

export type AvatarStatus = 'ready' | 'needs_bind' | 'binding' | 'none';

interface RoleAvatarProps {
  label: string;
  role: RoleKind;
  size?: 'sm' | 'md' | 'lg';
  status?: AvatarStatus;
  dashed?: boolean;
  className?: string;
}

const SIZE_CLASSES: Record<'sm' | 'md' | 'lg', string> = {
  sm: 'h-6 w-6 text-[10px]',
  md: 'h-7 w-7 text-[11px]',
  lg: 'h-10 w-10 text-sm',
};

const ROLE_COLOR_CLASSES: Record<RoleKind, string> = {
  control: 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300',
  planner: 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
  sensor: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
  worker: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  judge: 'bg-rose-500/15 text-rose-700 dark:text-rose-300',
  custom: 'bg-slate-500/15 text-slate-700 dark:text-slate-300',
};

const DOT_CLASSES: Record<Exclude<AvatarStatus, 'none'>, string> = {
  ready: 'bg-emerald-500',
  needs_bind: 'bg-amber-500',
  binding: 'bg-sky-500 animate-pulse',
};

function getAvatarInitials(label: string): string {
  const compact = String(label || '').replace(/\s+/g, '');
  if (!compact) return '?';
  if (compact.includes('-')) {
    const joined = compact
      .split('-')
      .filter(Boolean)
      .map((part) => part[0])
      .join('')
      .slice(0, 2);
    return (joined || compact[0]).toUpperCase();
  }
  return compact.slice(0, 1).toUpperCase();
}

export function RoleAvatar({
  label,
  role,
  size = 'md',
  status = 'none',
  dashed = false,
  className,
}: RoleAvatarProps) {
  const initials = getAvatarInitials(label);
  return (
    <span className={cn('relative inline-flex shrink-0 select-none', className)}>
      <span
        className={cn(
          'inline-flex items-center justify-center rounded-full font-semibold leading-none',
          SIZE_CLASSES[size],
          dashed
            ? 'border border-dashed border-muted-foreground/50 bg-transparent text-muted-foreground'
            : ROLE_COLOR_CLASSES[role] || ROLE_COLOR_CLASSES.custom
        )}
      >
        {initials}
      </span>
      {status !== 'none' && (
        <span
          className={cn(
            'absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full ring-2 ring-background',
            DOT_CLASSES[status]
          )}
        />
      )}
    </span>
  );
}
