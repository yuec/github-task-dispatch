import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { cn } from '@/lib/utils';

export const ItemGroup = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div
      ref={ref}
      className={cn(
        'divide-y divide-border overflow-hidden rounded-lg border border-border bg-card text-card-foreground',
        className
      )}
      {...props}
    />
  )
);
ItemGroup.displayName = 'ItemGroup';

export interface ItemProps extends React.HTMLAttributes<HTMLElement> {
  asChild?: boolean;
  interactive?: boolean;
  disabled?: boolean;
}

export const Item = React.forwardRef<HTMLElement, ItemProps>(
  ({ className, asChild = false, interactive, onClick, onKeyDown, disabled, ...props }, ref) => {
    const isClickable = interactive ?? Boolean(onClick);

    if (asChild) {
      return (
        <Slot
          ref={ref}
          onClick={onClick}
          onKeyDown={onKeyDown}
          className={cn(
            'flex w-full items-center gap-3 px-3 py-2.5 text-xs',
            isClickable &&
              'cursor-pointer text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
            className
          )}
          {...props}
        />
      );
    }

    if (isClickable) {
      const handleClick = (e: React.MouseEvent<HTMLDivElement>) => {
        if (disabled) return;
        const target = e.target as HTMLElement | null;
        if (
          target &&
          target !== e.currentTarget &&
          target.closest('button, a, input, select, textarea')
        ) {
          return;
        }
        onClick?.(e);
      };

      const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
        onKeyDown?.(e);
        if (disabled || e.defaultPrevented) return;
        if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) {
          e.preventDefault();
          onClick?.(e as unknown as React.MouseEvent<HTMLDivElement>);
        }
      };

      return (
        <div
          ref={ref as React.Ref<HTMLDivElement>}
          role="button"
          tabIndex={disabled ? -1 : 0}
          aria-disabled={disabled || undefined}
          onClick={handleClick}
          onKeyDown={handleKeyDown}
          className={cn(
            'flex w-full cursor-pointer items-center gap-3 px-3 py-2.5 text-left text-xs transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
            disabled && 'pointer-events-none opacity-50',
            className
          )}
          {...props}
        />
      );
    }

    return (
      <div
        ref={ref as React.Ref<HTMLDivElement>}
        className={cn('flex w-full items-center gap-3 px-3 py-2.5 text-xs', className)}
        {...props}
      />
    );
  }
);
Item.displayName = 'Item';

export function ItemMedia({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn('flex shrink-0 items-center justify-center text-muted-foreground', className)}
      {...props}
    />
  );
}

export function ItemContent({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('min-w-0 flex-1 space-y-0.5', className)} {...props} />;
}

export function ItemTitle({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={cn('flex items-center gap-1.5 text-xs font-medium leading-snug', className)} {...props} />
  );
}

export function ItemDescription({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn('truncate text-[11px] leading-relaxed text-muted-foreground', className)}
      {...props}
    />
  );
}

export function ItemActions({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('flex shrink-0 items-center gap-1.5', className)} {...props} />;
}
