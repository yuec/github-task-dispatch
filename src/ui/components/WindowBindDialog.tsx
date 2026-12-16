import * as React from 'react';
import { CheckCircle2, MessageSquare, PlusSquare, RefreshCw } from 'lucide-react';
import type { BindWindowTarget } from '@/types';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Separator } from '@/components/ui/separator';

interface LocalConvItem {
  id: string;
  title: string;
  runState: string;
}

interface WindowBindDialogProps {
  target: BindWindowTarget | null;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onClose: () => void;
  onBindCurrent: (target: BindWindowTarget) => void;
  onBindFixedId: (target: BindWindowTarget, convId: string, convTitle?: string) => Promise<void>;
  onSwitchEphemeral: (target: BindWindowTarget) => Promise<void>;
}

export function WindowBindDialog({
  target,
  callUiTool,
  onClose,
  onBindCurrent,
  onBindFixedId,
  onSwitchEphemeral,
}: WindowBindDialogProps) {
  const [loading, setLoading] = React.useState(false);
  const [available, setAvailable] = React.useState(false);
  const [convs, setConvs] = React.useState<LocalConvItem[]>([]);
  const [showManual, setShowManual] = React.useState(false);
  const [manualId, setManualId] = React.useState('');
  const [busyAction, setBusyAction] = React.useState(false);

  React.useEffect(() => {
    if (!target) return;
    let cancelled = false;
    setShowManual(false);
    setManualId('');
    setLoading(true);
    callUiTool('ui_list_conversations', {})
      .then((res) => {
        if (cancelled) return;
        setAvailable(Boolean(res?.available));
        setConvs(Array.isArray(res?.conversations) ? res.conversations : []);
      })
      .catch(() => {
        if (cancelled) return;
        setAvailable(false);
        setConvs([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [target, callUiTool]);

  const isEphemeralActive = target?.currentMode === 'ephemeral' && !target?.currentConvId;

  return (
    <Dialog open={Boolean(target)} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>为「{target?.label}」设置接收窗口</DialogTitle>
          <DialogDescription>
            选择将任务投递到固定对话窗口，或来活时自动新开独立窗口。
          </DialogDescription>
        </DialogHeader>

        {target && (
          <div className="flex-1 space-y-3 overflow-y-auto p-4">
            {/* Option 1: Bind current active conversation */}
            <div className="flex items-center justify-between gap-3 rounded-lg border border-primary/30 bg-primary/5 p-3">
              <div className="min-w-0 space-y-0.5">
                <div className="flex items-center gap-1.5 text-xs font-semibold">
                  <MessageSquare className="h-3.5 w-3.5 text-primary shrink-0" />
                  <span>绑定当前左侧对话</span>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  向当前正在打开的对话发送自动握手指令并绑定
                </p>
              </div>
              <Button
                size="sm"
                disabled={busyAction}
                onClick={() => {
                  onClose();
                  onBindCurrent(target);
                }}
                className="shrink-0"
              >
                绑定当前窗口
              </Button>
            </div>

            {/* Option 2: Pick existing conversation */}
            <div className="space-y-2">
              <div className="text-xs font-semibold">选择本机已有对话</div>
              {loading ? (
                <div className="flex items-center justify-center gap-2 rounded-md border border-dashed py-5 text-xs text-muted-foreground">
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                  <span>正在读取对话列表...</span>
                </div>
              ) : available && convs.length > 0 ? (
                <div className="max-h-52 space-y-1.5 overflow-y-auto pr-0.5">
                  {convs.map((c) => {
                    const isCurrent = Boolean(target.currentConvId && target.currentConvId === c.id);
                    return (
                      <button
                        key={c.id}
                        disabled={busyAction}
                        onClick={async () => {
                          setBusyAction(true);
                          try {
                            await onBindFixedId(target, c.id, c.title);
                            onClose();
                          } finally {
                            setBusyAction(false);
                          }
                        }}
                        className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-md border px-2.5 py-2 text-left transition-colors ${
                          isCurrent
                            ? 'border-emerald-500/40 bg-emerald-500/10'
                            : 'border-border bg-muted/30 hover:border-primary/50 hover:bg-muted/60'
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-medium">{c.title}</div>
                          <div className="truncate font-mono text-[10px] text-muted-foreground">
                            {c.id.slice(0, 12)}
                          </div>
                        </div>
                        {isCurrent ? (
                          <Badge variant="success" className="shrink-0">
                            <CheckCircle2 className="h-3 w-3" />
                            <span>当前已绑</span>
                          </Badge>
                        ) : (
                          <span className="shrink-0 text-[11px] font-medium text-primary">选择</span>
                        )}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="rounded-md border border-dashed px-3 py-3 text-[11px] text-muted-foreground">
                  暂未检测到本机运行中的对话列表，可使用上方「绑定当前窗口」或下方手动输入 ID。
                </div>
              )}
            </div>

            <Separator />

            {/* Option 3: Ephemeral auto-new-window */}
            <div
              className={`flex items-center justify-between gap-3 rounded-lg border p-3 ${
                isEphemeralActive
                  ? 'border-emerald-500/40 bg-emerald-500/10'
                  : 'border-border bg-muted/30'
              }`}
            >
              <div className="min-w-0 space-y-0.5">
                <div className="flex items-center gap-1.5 text-xs font-semibold">
                  <PlusSquare className="h-3.5 w-3.5 text-emerald-600 shrink-0" />
                  <span>来活自动新开独立窗口（免绑定）</span>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  每个任务自动创建干净独立对话，上下文互不串台
                </p>
              </div>
              {isEphemeralActive ? (
                <Badge variant="success" className="shrink-0">当前使用</Badge>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busyAction}
                  onClick={async () => {
                    setBusyAction(true);
                    try {
                      await onSwitchEphemeral(target);
                      onClose();
                    } finally {
                      setBusyAction(false);
                    }
                  }}
                  className="shrink-0"
                >
                  切换此模式
                </Button>
              )}
            </div>

            {/* Collapsible manual UUID fallback */}
            <div>
              <Button
                type="button"
                variant="link"
                size="xs"
                className="h-auto p-0 text-[11px] text-muted-foreground"
                onClick={() => setShowManual((v) => !v)}
              >
                {showManual ? '收起手动输入 UUID' : '或手动输入对话 UUID'}
              </Button>
              {showManual && (
                <div className="mt-2 flex items-center gap-2">
                  <Input
                    value={manualId}
                    onChange={(e) => setManualId(e.target.value)}
                    placeholder="粘贴会话 UUID..."
                    className="font-mono"
                  />
                  <Button
                    size="sm"
                    disabled={!manualId.trim() || busyAction}
                    onClick={async () => {
                      setBusyAction(true);
                      try {
                        await onBindFixedId(target, manualId.trim());
                        onClose();
                      } finally {
                        setBusyAction(false);
                      }
                    }}
                  >
                    绑定
                  </Button>
                </div>
              )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
