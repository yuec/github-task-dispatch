import * as React from 'react';
import * as RadioGroupPrimitive from '@radix-ui/react-radio-group';
import { cn } from '@/lib/utils';

const RadioValueContext = React.createContext<string | undefined>(undefined);

export const RadioGroup = React.forwardRef<
  React.ComponentRef<typeof RadioGroupPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof RadioGroupPrimitive.Root>
>(({ className, value, defaultValue, onValueChange, ...props }, ref) => {
  const [internalValue, setInternalValue] = React.useState(defaultValue);
  const currentValue = value !== undefined ? value : internalValue;

  return (
    <RadioValueContext.Provider value={currentValue ?? undefined}>
      <RadioGroupPrimitive.Root
        ref={ref}
        value={value}
        defaultValue={defaultValue}
        onValueChange={(next) => {
          if (value === undefined) setInternalValue(next);
          onValueChange?.(next);
        }}
        className={cn('grid gap-2', className)}
        {...props}
      />
    </RadioValueContext.Provider>
  );
});
RadioGroup.displayName = RadioGroupPrimitive.Root.displayName;

export const RadioGroupItem = React.forwardRef<
  React.ComponentRef<typeof RadioGroupPrimitive.Item>,
  React.ComponentPropsWithoutRef<typeof RadioGroupPrimitive.Item>
>(({ className, ...props }, ref) => (
  <RadioGroupPrimitive.Item
    ref={ref}
    className={cn(
      'aspect-square h-3.5 w-3.5 shrink-0 rounded-full border border-input text-primary shadow-xs focus:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:border-primary cursor-pointer',
      className
    )}
    {...props}
  >
    <RadioGroupPrimitive.Indicator className="flex items-center justify-center">
      <span className="h-2 w-2 rounded-full bg-primary" />
    </RadioGroupPrimitive.Indicator>
  </RadioGroupPrimitive.Item>
));
RadioGroupItem.displayName = RadioGroupPrimitive.Item.displayName;

export interface RadioCardProps {
  value: string;
  disabled?: boolean;
  className?: string;
  children: React.ReactNode;
}

export function RadioCard({ value, disabled = false, className, children }: RadioCardProps) {
  const activeValue = React.useContext(RadioValueContext);
  const checked = activeValue === value;
  const itemRef = React.useRef<HTMLButtonElement | null>(null);

  const handleCardClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (disabled) return;
    const target = e.target as HTMLElement | null;
    if (
      target &&
      itemRef.current &&
      target !== itemRef.current &&
      target.closest('button, a, input, select, textarea, [role="button"]')
    ) {
      return;
    }
    itemRef.current?.click();
  };

  return (
    <div
      onClick={handleCardClick}
      data-state={checked ? 'checked' : 'unchecked'}
      className={cn(
        'relative flex w-full items-start gap-2.5 rounded-lg border p-3 text-left transition-colors',
        checked
          ? 'border-primary bg-primary/5 ring-1 ring-primary'
          : 'border-border bg-card hover:bg-muted/40',
        disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer',
        className
      )}
    >
      <RadioGroupItem
        ref={itemRef}
        value={value}
        disabled={disabled}
        className="mt-0.5"
      />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}
