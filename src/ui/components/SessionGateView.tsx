import { AlertCircle, FolderGit2, Radar, ShieldCheck } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty';
import { Spinner } from '@/components/ui/spinner';

interface SessionGateViewProps {
  mode: 'needs_identify' | 'global_isolated';
  identifying?: boolean;
  errorMsg?: string;
  onIdentify?: () => void;
  onCancelIdentify?: () => void;
}

export function SessionGateView({
  mode,
  identifying = false,
  errorMsg = '',
  onIdentify,
  onCancelIdentify,
}: SessionGateViewProps) {
  if (mode === 'global_isolated') {
    return (
      <div className="mx-auto flex w-full max-w-lg flex-1 flex-col justify-center gap-3 p-4">
        <EmptyState
          icon={<ShieldCheck className="h-8 w-8 text-primary/70" />}
          title="会话隔离模式"
          description="左侧全局入口不归属于具体项目对话，已屏蔽其他仓库与会话绑定。请在项目对话右侧栏点击「+ -> GitHub Task Dispatch」，或在对话中发送「打开看板」。"
        />
      </div>
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-lg flex-1 flex-col justify-center gap-3 p-4">
      {errorMsg && (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertDescription>{errorMsg}</AlertDescription>
        </Alert>
      )}

      <EmptyState
        icon={<FolderGit2 className="h-8 w-8 text-primary/75" />}
        title="未关联当前对话"
        description="已开启会话隔离，仅展示当前对话所属的仓库与角色。点击下方按钮识别本对话后自动加载对应仓库。"
        action={
          identifying ? (
            <div className="flex items-center gap-2">
              <Button type="button" size="sm" disabled className="gap-1.5">
                <Spinner className="h-3.5 w-3.5" />
                <span>正在识别当前对话...</span>
              </Button>
              {onCancelIdentify && (
                <Button type="button" size="sm" variant="ghost" onClick={onCancelIdentify}>
                  取消
                </Button>
              )}
            </div>
          ) : (
            <Button
              type="button"
              size="sm"
              onClick={onIdentify}
              className="gap-1.5"
            >
              <Radar className="h-3.5 w-3.5" />
              <span>识别当前对话</span>
            </Button>
          )
        }
      />
    </div>
  );
}
