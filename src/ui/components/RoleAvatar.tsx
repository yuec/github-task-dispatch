import * as React from 'react';
import { Code2, Compass, ListTree, Plus, Radar, Scale } from 'lucide-react';
import type { RoleKind, RoleLifecycle } from '@/types';
import { CUSTOM_PORTRAIT, EPHEMERAL_PORTRAIT } from '@/lib/ephemeral-specialist';
import { cn } from '@/lib/utils';

export type AvatarStatus = 'ready' | 'needs_bind' | 'binding' | 'none';

interface RoleAvatarProps {
  role: RoleKind;
  size?: 'sm' | 'md' | 'lg';
  status?: AvatarStatus;
  dashed?: boolean;
  dashedIcon?: 'radar' | 'plus';
  imageUrl?: string;
  label?: string;
  /** Ephemeral roles use their dedicated pixel portrait at the exact same avatar size. */
  lifecycle?: RoleLifecycle;
  className?: string;
}

const SIZE_CLASSES: Record<'sm' | 'md' | 'lg', { box: string; icon: string }> = {
  sm: { box: 'h-6 w-6', icon: 'h-3 w-3' },
  md: { box: 'h-7 w-7', icon: 'h-3.5 w-3.5' },
  lg: { box: 'h-9 w-9', icon: 'h-4 w-4' },
};

const ROLE_COLOR_CLASSES: Record<RoleKind, string> = {
  control: 'bg-indigo-500/12 text-indigo-700 dark:text-indigo-300',
  planner: 'bg-sky-500/12 text-sky-700 dark:text-sky-300',
  sensor: 'bg-amber-500/12 text-amber-700 dark:text-amber-300',
  worker: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
  judge: 'bg-rose-500/12 text-rose-700 dark:text-rose-300',
  custom: 'bg-slate-500/12 text-slate-700 dark:text-slate-300',
};

const DOT_CLASSES: Record<Exclude<AvatarStatus, 'none'>, string> = {
  ready: 'bg-emerald-500',
  needs_bind: 'bg-amber-500',
  binding: 'bg-sky-500 animate-pulse',
};

function renderRoleIcon(role: RoleKind, iconClass: string, dashed: boolean, dashedIcon: 'radar' | 'plus') {
  if (dashed) {
    return dashedIcon === 'radar' ? (
      <Radar className={iconClass} />
    ) : (
      <Plus className={iconClass} />
    );
  }
  switch (role) {
    case 'control':
      return <Compass className={iconClass} />;
    case 'planner':
      return <ListTree className={iconClass} />;
    case 'sensor':
      return <Radar className={iconClass} />;
    case 'worker':
      return <Code2 className={iconClass} />;
    case 'judge':
      return <Scale className={iconClass} />;
    default:
      return null;
  }
}

export function RoleAvatar({
  role,
  size = 'md',
  status = 'none',
  dashed = false,
  dashedIcon = 'plus',
  imageUrl = '',
  label,
  lifecycle,
  className,
}: RoleAvatarProps) {
  const dims = SIZE_CLASSES[size];
  const [imgError, setImgError] = React.useState(false);

  React.useEffect(() => {
    setImgError(false);
  }, [imageUrl]);

  const showImage = Boolean(imageUrl && !imgError && !dashed);
  // Custom and ephemeral roles render a human pixel portrait (never a machine icon).
  const pixelPortrait = !showImage && !dashed && (lifecycle === 'ephemeral' || role === 'custom')
    ? (lifecycle === 'ephemeral' ? EPHEMERAL_PORTRAIT : CUSTOM_PORTRAIT)
    : null;

  return (
    <span
      className={cn('relative inline-flex aspect-square shrink-0 select-none', dims.box, className)}
      aria-label={label || undefined}
    >
      <span
        className={cn(
          'inline-flex h-full w-full aspect-square items-center justify-center overflow-hidden rounded-full leading-none',
          dashed
            ? 'border border-dashed border-muted-foreground/50 bg-transparent text-muted-foreground'
            : showImage || pixelPortrait !== null
              ? 'bg-muted'
              : ROLE_COLOR_CLASSES[role] || ROLE_COLOR_CLASSES.custom
        )}
      >
        {showImage ? (
          <img
            src={imageUrl}
            alt={label || ''}
            onError={() => setImgError(true)}
            className="h-full w-full object-cover"
          />
        ) : pixelPortrait !== null ? (
          <span data-avatar-kind="pixel" className="gtd-avatar-pixel">
            <span className="gtd-office-person" data-portrait={pixelPortrait} />
          </span>
        ) : (
          renderRoleIcon(role, dims.icon, dashed, dashedIcon)
        )}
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
