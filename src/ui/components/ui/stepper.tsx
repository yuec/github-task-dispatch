import { Check } from 'lucide-react';
import { cn } from '@/lib/utils';

export interface StepItem {
  label: string;
}

interface StepperProps {
  steps: StepItem[];
  current: number;
  className?: string;
}

export function Stepper({ steps, current, className }: StepperProps) {
  return (
    <nav aria-label="步骤导航" className={cn('flex items-center gap-1.5', className)}>
      {steps.map((step, idx) => {
        const done = idx < current;
        const active = idx === current;
        return (
          <div key={step.label} className="flex min-w-0 flex-1 items-center gap-1.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <span
                className={cn(
                  'flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-[10px] font-semibold transition-colors',
                  done
                    ? 'border-primary bg-primary text-primary-foreground'
                    : active
                      ? 'border-primary bg-primary/10 text-primary'
                      : 'border-border bg-muted text-muted-foreground'
                )}
              >
                {done ? <Check className="h-3 w-3" /> : idx + 1}
              </span>
              <span
                className={cn(
                  'truncate text-[11px]',
                  active
                    ? 'font-semibold text-foreground'
                    : done
                      ? 'font-medium text-foreground/80'
                      : 'text-muted-foreground'
                )}
              >
                {step.label}
              </span>
            </div>
            {idx < steps.length - 1 && (
              <div
                className={cn(
                  'h-px flex-1 transition-colors',
                  done ? 'bg-primary/60' : 'bg-border'
                )}
              />
            )}
          </div>
        );
      })}
    </nav>
  );
}
