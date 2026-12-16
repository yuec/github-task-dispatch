import * as React from 'react';
import { cn } from '@/lib/utils';

interface EmptyStateProps {
  icon?: React.ReactNode;
  title: string;
  description?: string;
  action?: React.ReactNode;
  className?: string;
}

export function EmptyState({ icon, title, description, action, className }: EmptyStateProps) {
  return (
    <div
      className={cn(
        'flex flex-col items-center justify-center gap-2.5 rounded-lg border border-dashed border-border bg-card/50 px-4 py-8 text-center',
        className
      )}
    >
      {icon && <div className="text-muted-foreground/60">{icon}</div>}
      <div className="space-y-1">
        <div className="text-xs font-semibold text-foreground">{title}</div>
        {description && <p className="max-w-xs text-[11px] leading-relaxed text-muted-foreground">{description}</p>}
      </div>
      {action && <div className="pt-1">{action}</div>}
    </div>
  );
}
