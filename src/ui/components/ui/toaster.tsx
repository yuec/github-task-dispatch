import * as React from 'react';
import { AlertTriangle, CheckCircle2, X } from 'lucide-react';
import { cn } from '@/lib/utils';

const MAX_VISIBLE_TOASTS = 1;

export interface ToastInput {
  title: string;
  description?: string;
  variant?: 'default' | 'destructive';
}

interface ToastRecord extends ToastInput {
  id: number;
}

interface ToastContextValue {
  toast: (input: string | ToastInput) => void;
  dismiss: (id: number) => void;
  toasts: ToastRecord[];
}

const ToastContext = React.createContext<ToastContextValue | null>(null);

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = React.useState<ToastRecord[]>([]);
  const nextIdRef = React.useRef(1);
  const timersRef = React.useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());

  const dismiss = React.useCallback((id: number) => {
    const timer = timersRef.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const toast = React.useCallback(
    (input: string | ToastInput) => {
      const normalized: ToastInput =
        typeof input === 'string' ? { title: input, variant: 'default' } : input;
      const id = nextIdRef.current++;
      setToasts((prev) => {
        const next = [...prev, { ...normalized, id }];
        const kept = next.slice(-MAX_VISIBLE_TOASTS);
        const keptIds = new Set(kept.map((item) => item.id));
        for (const item of prev) {
          if (!keptIds.has(item.id)) {
            const t = timersRef.current.get(item.id);
            if (t) {
              clearTimeout(t);
              timersRef.current.delete(item.id);
            }
          }
        }
        return kept;
      });
      const timer = setTimeout(() => {
        timersRef.current.delete(id);
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 3800);
      timersRef.current.set(id, timer);
    },
    []
  );

  React.useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  return (
    <ToastContext.Provider value={{ toast, dismiss, toasts }}>
      {children}
      <Toaster />
    </ToastContext.Provider>
  );
}

export function useOptionalToast(): ToastContextValue | null {
  return React.useContext(ToastContext);
}

export function useToast() {
  const ctx = React.useContext(ToastContext);
  if (!ctx) {
    throw new Error('useToast must be used within ToastProvider');
  }
  return ctx;
}

export function Toaster() {
  const ctx = React.useContext(ToastContext);
  if (!ctx || ctx.toasts.length === 0) return null;

  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed right-3 bottom-3 z-[70] flex w-[calc(100%-1.5rem)] max-w-[340px] flex-col gap-1.5"
    >
      {ctx.toasts.map((t) => (
        <div
          key={t.id}
          className={cn(
            'pointer-events-auto flex items-start gap-2 rounded-lg border px-3 py-2.5 text-xs shadow-lg',
            t.variant === 'destructive'
              ? 'border-destructive/40 bg-card text-destructive'
              : 'border-border bg-card text-card-foreground'
          )}
        >
          {t.variant === 'destructive' ? (
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" />
          ) : (
            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-500" />
          )}
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="font-medium leading-snug">{t.title}</div>
            {t.description && (
              <div className="text-[11px] text-muted-foreground">{t.description}</div>
            )}
          </div>
          <button
            type="button"
            onClick={() => ctx.dismiss(t.id)}
            aria-label="关闭通知"
            className="cursor-pointer rounded-sm p-0.5 text-muted-foreground opacity-70 hover:opacity-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ))}
    </div>
  );
}
