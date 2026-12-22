import * as React from 'react';
import { AlertCircle } from 'lucide-react';
import type { AppState, EphemeralSessionCleanupMode, HostAdapterInfo } from '@/types';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { useToast } from '@/components/ui/toaster';

export interface SessionScheduleTabProps {
  open: boolean;
  ephemeralSessionCleanup?: EphemeralSessionCleanupMode;
  hostInfo?: HostAdapterInfo;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onStateUpdated: (next: AppState) => void;
}

export function SessionScheduleTab({
  open,
  ephemeralSessionCleanup = 'archive',
  hostInfo,
  callUiTool,
  onStateUpdated,
}: SessionScheduleTabProps) {
  const { toast } = useToast();
  const [savingCleanup, setSavingCleanup] = React.useState(false);
  const [errorMsg, setErrorMsg] = React.useState('');

  React.useEffect(() => {
    if (open) setErrorMsg('');
  }, [open]);

  const cleanupCapability = hostInfo?.capabilities?.sessionCleanup;
  const isCleanupUnsupported = cleanupCapability === 'none';
  const isArchiveOnlyCleanup = cleanupCapability === 'archive-only';
  const effectiveCleanupMode: EphemeralSessionCleanupMode =
    ephemeralSessionCleanup === 'keep' || ephemeralSessionCleanup === 'delete'
      ? ephemeralSessionCleanup
      : 'archive';

  const handleChangeEphemeralCleanup = async (nextVal: string) => {
    const nextMode = nextVal as EphemeralSessionCleanupMode;
    if (nextMode === effectiveCleanupMode || isCleanupUnsupported) return;
    if (isArchiveOnlyCleanup && nextMode === 'delete') return;
    setSavingCleanup(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_save_config', {
        ephemeralSessionCleanup: nextMode,
      });
      if (res?.state) onStateUpdated(res.state);
      const labelMap: Record<EphemeralSessionCleanupMode, string> = {
        archive: '自动归档（默认）',
        keep: '保留',
        delete: '自动删除',
      };
      toast({
        title: '临时会话清理策略已更新',
        description: `已切换为「${labelMap[nextMode]}」`,
      });
    } catch (err: any) {
      const msg = err?.message || '更新临时会话清理策略失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '保存失败', description: msg });
    } finally {
      setSavingCleanup(false);
    }
  };

  return (
    <div className="space-y-3.5">
      <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
        <Badge variant="secondary">全局</Badge>
        <span>作用于本机所有仓库的会话与调度策略</span>
      </div>

      {errorMsg && (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertDescription>{errorMsg}</AlertDescription>
        </Alert>
      )}

      <div className="space-y-2 rounded-lg border border-border p-3">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium">临时会话结束后</span>
          <span className="flex items-center gap-1 text-[10px] text-muted-foreground">
            {savingCleanup && <Spinner className="h-3 w-3" />}
            <span>{savingCleanup ? '保存中...' : '全局策略'}</span>
          </span>
        </div>
        <Select
          value={effectiveCleanupMode}
          disabled={savingCleanup || isCleanupUnsupported}
          onValueChange={(val) => void handleChangeEphemeralCleanup(val)}
        >
          <SelectTrigger
            aria-label="临时会话结束后"
            disabled={savingCleanup || isCleanupUnsupported}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="archive">自动归档（默认）</SelectItem>
            <SelectItem value="keep">保留</SelectItem>
            <SelectItem value="delete" disabled={isArchiveOnlyCleanup}>
              自动删除
            </SelectItem>
          </SelectContent>
        </Select>
        {isCleanupUnsupported ? (
          <div className="text-[11px] text-muted-foreground">
            当前宿主暂不支持自动归档/删除
          </div>
        ) : isArchiveOnlyCleanup ? (
          <div className="text-[11px] text-muted-foreground">
            当前宿主仅支持自动归档，暂不支持自动删除
          </div>
        ) : effectiveCleanupMode === 'delete' ? (
          <div className="text-[11px] text-destructive">
            永久删除会话且无法恢复，仅作用于切换后新完结的临时会话
          </div>
        ) : (
          <div className="text-[11px] text-muted-foreground">
            任务离开当前阶段或关闭后自动处理由插件新建的临时会话，不影响绑定窗口与手动会话
          </div>
        )}
      </div>
    </div>
  );
}
