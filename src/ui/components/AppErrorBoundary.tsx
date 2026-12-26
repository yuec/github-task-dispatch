import * as React from 'react';
import { AlertCircle, RefreshCw } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';

export interface AppErrorBoundaryProps {
  children: React.ReactNode;
  onError?: (error: Error, errorInfo: React.ErrorInfo) => void;
  onReload?: () => void;
}

interface AppErrorBoundaryState {
  hasError: boolean;
  safeMessage: string;
}

const SECRET_VALUE_PATTERNS: RegExp[] = [
  /(xox[bap]-|xoxe-\d+-|xapp-)[A-Za-z0-9-]+/gi,
  /\bgh[opsur]_[A-Za-z0-9_]+/g,
  /\bgithub_pat_[A-Za-z0-9_]+/g,
  /gtd-pair:\/\/\S+/gi,
  /Bearer\s+[A-Za-z0-9._-]+/gi,
  /((?:token|secret|password|authorization|api[_-]?key)\s*[:=]\s*)([^\s,;]+)/gi,
];

/**
 * Strip stack traces and redact secret-like tokens before rendering an error summary.
 */
export function sanitizeErrorBoundaryMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error || '');
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^at\s+/.test(line))[0] || '';
  if (!firstLine) {
    return '界面遇到未预期的渲染异常，请点击重新加载恢复。';
  }
  let sanitized = firstLine;
  for (const pattern of SECRET_VALUE_PATTERNS) {
    sanitized = sanitized.replace(pattern, (match, prefix) =>
      typeof prefix === 'string' && prefix ? `${prefix}[REDACTED]` : '[REDACTED]'
    );
  }
  return sanitized.length > 220 ? `${sanitized.slice(0, 217)}...` : sanitized;
}

export class AppErrorBoundary extends React.Component<
  AppErrorBoundaryProps,
  AppErrorBoundaryState
> {
  constructor(props: AppErrorBoundaryProps) {
    super(props);
    this.state = {
      hasError: false,
      safeMessage: '',
    };
  }

  static getDerivedStateFromError(error: Error): AppErrorBoundaryState {
    return {
      hasError: true,
      safeMessage: sanitizeErrorBoundaryMessage(error),
    };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo): void {
    const safeMsg = sanitizeErrorBoundaryMessage(error);
    if (typeof console !== 'undefined' && typeof console.error === 'function') {
      console.error('[AppErrorBoundary] UI render error:', safeMsg);
    }
    this.props.onError?.(error, errorInfo);
  }

  private handleReload = (): void => {
    this.setState({ hasError: false, safeMessage: '' });
    if (typeof this.props.onReload === 'function') {
      this.props.onReload();
      return;
    }
    if (
      typeof window !== 'undefined' &&
      window.location &&
      window.location.protocol !== 'about:' &&
      typeof window.location.reload === 'function'
    ) {
      try {
        window.location.reload();
      } catch (err) {
        const fallbackMsg = sanitizeErrorBoundaryMessage(err);
        this.setState({
          hasError: false,
          safeMessage: fallbackMsg,
        });
      }
    }
  };

  render(): React.ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div
        role="region"
        aria-label="界面异常降级提示"
        className="flex min-h-screen items-center justify-center bg-background p-4 text-foreground"
      >
        <div className="w-full max-w-md space-y-3">
          <Alert variant="destructive">
            <AlertCircle />
            <div className="min-w-0 flex-1 space-y-1">
              <AlertTitle>界面渲染异常</AlertTitle>
              <AlertDescription className="[overflow-wrap:anywhere]">
                {this.state.safeMessage}
              </AlertDescription>
            </div>
          </Alert>
          <div className="flex justify-end">
            <Button type="button" variant="outline" size="sm" onClick={this.handleReload}>
              <RefreshCw className="h-3.5 w-3.5" />
              <span>重新加载</span>
            </Button>
          </div>
        </div>
      </div>
    );
  }
}
