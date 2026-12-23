import * as React from 'react';
import { AlertCircle, CheckCircle2, Search, Trash2 } from 'lucide-react';
import type {
  AppState,
  DispatcherConfig,
  EphemeralSessionCleanupMode,
  HostAdapterInfo,
} from '@/types';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Separator } from '@/components/ui/separator';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { useToast } from '@/components/ui/toaster';
import {
  GLOBAL_CONFIG_LIMITS,
  validateGlobalConfigDraft,
} from '../../../shared/global-config-rules.mjs';

export interface SessionScheduleTabProps {
  open: boolean;
  activeRepo?: string;
  globalConfig?: Partial<DispatcherConfig>;
  channelPollIntervalSec?: number;
  ephemeralSessionCleanup?: EphemeralSessionCleanupMode;
  hostInfo?: HostAdapterInfo;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onStateUpdated: (next: AppState) => void;
}

interface CleanupActionSummary {
  ok?: boolean;
  dryRun?: boolean;
  skipped?: boolean;
  reason?: string;
  mode: 'archive' | 'delete';
  repo?: string;
  host?: string;
  capability?: string;
  candidateCount: number;
  excludedCount: number;
  protectedCount?: number;
  activeTaskCount?: number;
  baselineProtectedCount?: number;
  alreadyCleanedCount?: number;
  processed?: number;
  cleanedCount?: number;
  notFoundCount?: number;
  busyCount?: number;
  unsupportedCount?: number;
  errorCount?: number;
}

type FieldErrorMap = Partial<
  Record<
    | 'pollIntervalSec'
    | 'channelPollIntervalSec'
    | 'defaultOccupancyTtlMin'
    | 'defaultModel'
    | 'defaultFallbackModels',
    string
  >
>;

export function SessionScheduleTab({
  open,
  activeRepo = '',
  globalConfig,
  channelPollIntervalSec,
  ephemeralSessionCleanup = 'archive',
  hostInfo,
  callUiTool,
  onStateUpdated,
}: SessionScheduleTabProps) {
  const { toast } = useToast();
  const baseId = React.useId();

  const savedPollSec =
    globalConfig?.pollIntervalSec ?? GLOBAL_CONFIG_LIMITS.pollIntervalSec.default;
  const savedChanPollSec =
    globalConfig?.channelPollIntervalSec ??
    channelPollIntervalSec ??
    GLOBAL_CONFIG_LIMITS.channelPollIntervalSec.default;
  const savedOccupancyTtlMin =
    globalConfig?.defaultOccupancyTtlMin ?? GLOBAL_CONFIG_LIMITS.defaultOccupancyTtlMin.default;
  const savedDefaultModel =
    globalConfig?.defaultModel ?? GLOBAL_CONFIG_LIMITS.defaultModel.default;
  const savedFallbackModels = Array.isArray(globalConfig?.defaultFallbackModels)
    ? globalConfig.defaultFallbackModels
    : [];
  const savedStrictBarrier = Boolean(globalConfig?.strictPriorityBarrier);
  const savedNotifyDesktop = globalConfig?.notifyDesktop !== false;
  const rawCleanupMode = globalConfig?.ephemeralSessionCleanup ?? ephemeralSessionCleanup;
  const effectiveCleanupMode: EphemeralSessionCleanupMode =
    rawCleanupMode === 'keep' || rawCleanupMode === 'delete' ? rawCleanupMode : 'archive';

  const [pollIntervalDraft, setPollIntervalDraft] = React.useState(() => String(savedPollSec));
  const [channelPollDraft, setChannelPollDraft] = React.useState(() => String(savedChanPollSec));
  const [occupancyTtlDraft, setOccupancyTtlDraft] = React.useState(() =>
    String(savedOccupancyTtlMin)
  );
  const [defaultModelDraft, setDefaultModelDraft] = React.useState(() => savedDefaultModel);
  const [fallbackModelsDraft, setFallbackModelsDraft] = React.useState(() =>
    savedFallbackModels.join(', ')
  );
  const [fieldErrors, setFieldErrors] = React.useState<FieldErrorMap>({});
  const [savingParams, setSavingParams] = React.useState(false);
  const [savingSwitch, setSavingSwitch] = React.useState<
    '' | 'strictPriorityBarrier' | 'notifyDesktop'
  >('');
  const [savingCleanup, setSavingCleanup] = React.useState(false);
  const [previewingCleanup, setPreviewingCleanup] = React.useState(false);
  const [runningCleanup, setRunningCleanup] = React.useState(false);
  const [previewResult, setPreviewResult] = React.useState<CleanupActionSummary | null>(null);
  const [cleanupResult, setCleanupResult] = React.useState<CleanupActionSummary | null>(null);
  const [errorMsg, setErrorMsg] = React.useState('');

  const savedFallbackText = savedFallbackModels.join(', ');
  const isParamsDirty =
    pollIntervalDraft.trim() !== String(savedPollSec) ||
    channelPollDraft.trim() !== String(savedChanPollSec) ||
    occupancyTtlDraft.trim() !== String(savedOccupancyTtlMin) ||
    defaultModelDraft.trim() !== savedDefaultModel ||
    fallbackModelsDraft.trim() !== savedFallbackText;

  React.useEffect(() => {
    if (!open) return;
    setPollIntervalDraft(String(savedPollSec));
    setChannelPollDraft(String(savedChanPollSec));
    setOccupancyTtlDraft(String(savedOccupancyTtlMin));
    setDefaultModelDraft(savedDefaultModel);
    setFallbackModelsDraft(savedFallbackText);
    setFieldErrors({});
    setErrorMsg('');
    setPreviewResult(null);
    setCleanupResult(null);
  }, [open]);

  React.useEffect(() => {
    if (!open || isParamsDirty) return;
    setPollIntervalDraft(String(savedPollSec));
    setChannelPollDraft(String(savedChanPollSec));
    setOccupancyTtlDraft(String(savedOccupancyTtlMin));
    setDefaultModelDraft(savedDefaultModel);
    setFallbackModelsDraft(savedFallbackText);
  }, [
    open,
    isParamsDirty,
    savedPollSec,
    savedChanPollSec,
    savedOccupancyTtlMin,
    savedDefaultModel,
    savedFallbackText,
  ]);

  React.useEffect(() => {
    setPreviewResult(null);
    setCleanupResult(null);
  }, [activeRepo, effectiveCleanupMode]);

  const cleanupCapability = hostInfo?.capabilities?.sessionCleanup;
  const isCleanupUnsupported = cleanupCapability === 'none';
  const isArchiveOnlyCleanup = cleanupCapability === 'archive-only';
  const manualCleanupMode: 'archive' | 'delete' =
    effectiveCleanupMode === 'delete' ? 'delete' : 'archive';
  const isManualCleanupBlocked =
    isCleanupUnsupported || (manualCleanupMode === 'delete' && isArchiveOnlyCleanup);

  const handleSaveParams = async (e: React.FormEvent) => {
    e.preventDefault();
    const validation = validateGlobalConfigDraft({
      pollIntervalSec: pollIntervalDraft,
      channelPollIntervalSec: channelPollDraft,
      defaultOccupancyTtlMin: occupancyTtlDraft,
      defaultModel: defaultModelDraft,
      defaultFallbackModels: fallbackModelsDraft,
    });
    if (!validation.ok) {
      setFieldErrors(validation.errors as FieldErrorMap);
      const firstErr = Object.values(validation.errors)[0] || '参数格式无效，请检查后重试';
      setErrorMsg(firstErr);
      return;
    }

    setFieldErrors({});
    setErrorMsg('');
    setSavingParams(true);
    try {
      const res = await callUiTool('ui_save_config', validation.parsed);
      if (res?.state) onStateUpdated(res.state);
      setPollIntervalDraft(String(validation.parsed.pollIntervalSec));
      setChannelPollDraft(String(validation.parsed.channelPollIntervalSec));
      setOccupancyTtlDraft(String(validation.parsed.defaultOccupancyTtlMin));
      setDefaultModelDraft(validation.parsed.defaultModel);
      setFallbackModelsDraft((validation.parsed.defaultFallbackModels || []).join(', '));
      toast({
        title: '全局运行参数已保存',
        description: `GitHub ${validation.parsed.pollIntervalSec}s | 渠道 ${validation.parsed.channelPollIntervalSec}s | TTL ${validation.parsed.defaultOccupancyTtlMin}m`,
      });
    } catch (err: any) {
      const msg = err?.message || '保存全局运行参数失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '保存失败', description: msg });
    } finally {
      setSavingParams(false);
    }
  };

  const handleToggleSwitch = async (
    key: 'strictPriorityBarrier' | 'notifyDesktop',
    nextVal: boolean
  ) => {
    setSavingSwitch(key);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_save_config', { [key]: nextVal });
      if (res?.state) onStateUpdated(res.state);
      toast({
        title: key === 'strictPriorityBarrier' ? '严格优先级栅栏已更新' : '桌面通知已更新',
        description: nextVal ? '已开启' : '已关闭',
      });
    } catch (err: any) {
      const msg = err?.message || '更新全局开关失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '保存失败', description: msg });
    } finally {
      setSavingSwitch('');
    }
  };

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

  const handlePreviewCleanup = async () => {
    if (isManualCleanupBlocked) return;
    setPreviewingCleanup(true);
    setErrorMsg('');
    setCleanupResult(null);
    try {
      const res = await callUiTool('ui_cleanup_ephemeral_sessions', {
        ...(activeRepo ? { repo: activeRepo } : {}),
        mode: manualCleanupMode,
        dryRun: true,
      });
      if (res?.state) onStateUpdated(res.state);
      setPreviewResult({
        ok: res?.ok !== false,
        dryRun: true,
        skipped: Boolean(res?.skipped),
        reason: String(res?.reason || ''),
        mode: res?.mode === 'delete' ? 'delete' : 'archive',
        repo: String(res?.repo ?? activeRepo ?? ''),
        host: String(res?.host || ''),
        capability: String(res?.capability || ''),
        candidateCount: Number(res?.candidateCount || 0),
        excludedCount: Number(res?.excludedCount || 0),
        protectedCount: Number(res?.protectedCount || 0),
        activeTaskCount: Number(res?.activeTaskCount || 0),
        baselineProtectedCount: Number(res?.baselineProtectedCount || 0),
        alreadyCleanedCount: Number(res?.alreadyCleanedCount || 0),
      });
    } catch (err: any) {
      const msg = err?.message || '预览可清理临时会话失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '预览失败', description: msg });
    } finally {
      setPreviewingCleanup(false);
    }
  };

  const handleExecuteCleanup = async () => {
    if (isManualCleanupBlocked) return;
    setRunningCleanup(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_cleanup_ephemeral_sessions', {
        ...(activeRepo ? { repo: activeRepo } : {}),
        mode: manualCleanupMode,
        dryRun: false,
      });
      if (res?.state) onStateUpdated(res.state);
      const summary: CleanupActionSummary = {
        ok: res?.ok !== false,
        dryRun: false,
        skipped: Boolean(res?.skipped),
        reason: String(res?.reason || ''),
        mode: res?.mode === 'delete' ? 'delete' : 'archive',
        repo: String(res?.repo ?? activeRepo ?? ''),
        host: String(res?.host || ''),
        capability: String(res?.capability || ''),
        candidateCount: Number(res?.candidateCount || 0),
        excludedCount: Number(res?.excludedCount || 0),
        processed: Number(res?.processed || 0),
        cleanedCount: Number(res?.cleanedCount || 0),
        notFoundCount: Number(res?.notFoundCount || 0),
        busyCount: Number(res?.busyCount || 0),
        unsupportedCount: Number(res?.unsupportedCount || 0),
        errorCount: Number(res?.errorCount || 0),
      };
      setCleanupResult(summary);
      setPreviewResult(null);
      const verb = summary.mode === 'delete' ? '删除' : '归档';
      if ((summary.errorCount || 0) > 0 || (summary.unsupportedCount || 0) > 0) {
        toast({
          variant: 'destructive',
          title: `临时会话${verb}部分失败`,
          description: `成功 ${summary.cleanedCount} | 失败 ${summary.errorCount || 0} | 不支持 ${summary.unsupportedCount || 0}`,
        });
      } else {
        toast({
          title: `临时会话${verb}完成`,
          description: `已${verb} ${summary.cleanedCount} 个会话，受保护排除 ${summary.excludedCount} 个`,
        });
      }
    } catch (err: any) {
      const msg = err?.message || '执行临时会话清理失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '清理失败', description: msg });
    } finally {
      setRunningCleanup(false);
    }
  };

  const busyAnySwitch = savingSwitch !== '';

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

      {/* 1. 全局运行参数（轮询、TTL、默认模型） */}
      <form noValidate onSubmit={handleSaveParams} className="space-y-3 rounded-lg border border-border p-3">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium">调度与默认模型</span>
          <span className="flex items-center gap-1 text-[10px] text-muted-foreground">
            {savingParams && <Spinner className="h-3 w-3" />}
            <span>{savingParams ? '保存中...' : '全局运行参数'}</span>
          </span>
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
          <div className="space-y-1">
            <Label htmlFor={`${baseId}-poll-sec`}>GitHub 轮询周期（秒）</Label>
            <Input
              id={`${baseId}-poll-sec`}
              type="number"
              min={GLOBAL_CONFIG_LIMITS.pollIntervalSec.min}
              max={GLOBAL_CONFIG_LIMITS.pollIntervalSec.max}
              value={pollIntervalDraft}
              disabled={savingParams}
              onChange={(e) => {
                setPollIntervalDraft(e.target.value);
                if (fieldErrors.pollIntervalSec) {
                  setFieldErrors((prev) => ({ ...prev, pollIntervalSec: undefined }));
                }
              }}
              className="font-mono"
            />
            <p className="text-[10px] text-muted-foreground">
              范围 {GLOBAL_CONFIG_LIMITS.pollIntervalSec.min}-
              {GLOBAL_CONFIG_LIMITS.pollIntervalSec.max} 秒
            </p>
            {fieldErrors.pollIntervalSec && (
              <p className="text-[10px] text-destructive">{fieldErrors.pollIntervalSec}</p>
            )}
          </div>

          <div className="space-y-1">
            <Label htmlFor={`${baseId}-channel-poll-sec`}>外部渠道轮询周期（秒）</Label>
            <Input
              id={`${baseId}-channel-poll-sec`}
              type="number"
              min={GLOBAL_CONFIG_LIMITS.channelPollIntervalSec.min}
              max={GLOBAL_CONFIG_LIMITS.channelPollIntervalSec.max}
              value={channelPollDraft}
              disabled={savingParams}
              onChange={(e) => {
                setChannelPollDraft(e.target.value);
                if (fieldErrors.channelPollIntervalSec) {
                  setFieldErrors((prev) => ({ ...prev, channelPollIntervalSec: undefined }));
                }
              }}
              className="font-mono"
            />
            <p className="text-[10px] text-muted-foreground">
              范围 {GLOBAL_CONFIG_LIMITS.channelPollIntervalSec.min}-
              {GLOBAL_CONFIG_LIMITS.channelPollIntervalSec.max} 秒
            </p>
            {fieldErrors.channelPollIntervalSec && (
              <p className="text-[10px] text-destructive">{fieldErrors.channelPollIntervalSec}</p>
            )}
          </div>

          <div className="space-y-1">
            <Label htmlFor={`${baseId}-occupancy-ttl`}>槽位占用超时 TTL（分钟）</Label>
            <Input
              id={`${baseId}-occupancy-ttl`}
              type="number"
              min={GLOBAL_CONFIG_LIMITS.defaultOccupancyTtlMin.min}
              max={GLOBAL_CONFIG_LIMITS.defaultOccupancyTtlMin.max}
              value={occupancyTtlDraft}
              disabled={savingParams}
              onChange={(e) => {
                setOccupancyTtlDraft(e.target.value);
                if (fieldErrors.defaultOccupancyTtlMin) {
                  setFieldErrors((prev) => ({ ...prev, defaultOccupancyTtlMin: undefined }));
                }
              }}
              className="font-mono"
            />
            <p className="text-[10px] text-muted-foreground">
              范围 {GLOBAL_CONFIG_LIMITS.defaultOccupancyTtlMin.min}-
              {GLOBAL_CONFIG_LIMITS.defaultOccupancyTtlMin.max} 分钟
            </p>
            {fieldErrors.defaultOccupancyTtlMin && (
              <p className="text-[10px] text-destructive">{fieldErrors.defaultOccupancyTtlMin}</p>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor={`${baseId}-default-model`}>全局默认模型</Label>
            <Input
              id={`${baseId}-default-model`}
              value={defaultModelDraft}
              disabled={savingParams}
              placeholder="inherit / pro / flash"
              onChange={(e) => {
                setDefaultModelDraft(e.target.value);
                if (fieldErrors.defaultModel) {
                  setFieldErrors((prev) => ({ ...prev, defaultModel: undefined }));
                }
              }}
              className="font-mono"
            />
            {fieldErrors.defaultModel && (
              <p className="text-[10px] text-destructive">{fieldErrors.defaultModel}</p>
            )}
          </div>

          <div className="space-y-1">
            <Label htmlFor={`${baseId}-fallback-models`}>全局回退模型链（逗号分隔）</Label>
            <Input
              id={`${baseId}-fallback-models`}
              value={fallbackModelsDraft}
              disabled={savingParams}
              placeholder="flash, flash_lite"
              onChange={(e) => {
                setFallbackModelsDraft(e.target.value);
                if (fieldErrors.defaultFallbackModels) {
                  setFieldErrors((prev) => ({ ...prev, defaultFallbackModels: undefined }));
                }
              }}
              className="font-mono"
            />
            {fieldErrors.defaultFallbackModels && (
              <p className="text-[10px] text-destructive">{fieldErrors.defaultFallbackModels}</p>
            )}
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 pt-0.5">
          {isParamsDirty && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={savingParams}
              onClick={() => {
                setPollIntervalDraft(String(savedPollSec));
                setChannelPollDraft(String(savedChanPollSec));
                setOccupancyTtlDraft(String(savedOccupancyTtlMin));
                setDefaultModelDraft(savedDefaultModel);
                setFallbackModelsDraft(savedFallbackText);
                setFieldErrors({});
                setErrorMsg('');
              }}
            >
              重置
            </Button>
          )}
          <Button type="submit" size="xs" disabled={savingParams || !isParamsDirty}>
            {savingParams && <Spinner className="h-3 w-3" />}
            <span>{savingParams ? '保存中...' : '保存运行参数'}</span>
          </Button>
        </div>
      </form>

      {/* 2. 调度与通知开关 */}
      <div className="space-y-2 rounded-lg border border-border p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0 space-y-0.5">
            <Label htmlFor={`${baseId}-strict-barrier`} className="cursor-pointer font-medium">
              严格优先级栅栏
            </Label>
            <p className="text-[11px] text-muted-foreground">
              存在更高优先级就绪或进行中任务时，暂停低优先级派发（仓库可单独覆盖）
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {savingSwitch === 'strictPriorityBarrier' && <Spinner className="h-3 w-3" />}
            <Switch
              id={`${baseId}-strict-barrier`}
              aria-label="严格优先级栅栏"
              checked={savedStrictBarrier}
              disabled={busyAnySwitch}
              onCheckedChange={(checked) => void handleToggleSwitch('strictPriorityBarrier', checked)}
            />
          </div>
        </div>

        <Separator />

        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0 space-y-0.5">
            <Label htmlFor={`${baseId}-notify-desktop`} className="cursor-pointer font-medium">
              桌面通知
            </Label>
            <p className="text-[11px] text-muted-foreground">
              新任务派发、人工介入或阻塞告警时弹出系统桌面通知
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {savingSwitch === 'notifyDesktop' && <Spinner className="h-3 w-3" />}
            <Switch
              id={`${baseId}-notify-desktop`}
              aria-label="桌面通知"
              checked={savedNotifyDesktop}
              disabled={busyAnySwitch}
              onCheckedChange={(checked) => void handleToggleSwitch('notifyDesktop', checked)}
            />
          </div>
        </div>
      </div>

      {/* 3. 临时会话生命周期与历史临时会话预览/归档 */}
      <div className="space-y-2.5 rounded-lg border border-border p-3">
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

        <Separator />

        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-0.5">
              <div className="font-medium">历史已完结临时会话清理</div>
              <div className="text-[11px] text-muted-foreground">
                {manualCleanupMode === 'delete'
                  ? '动作类型：永久删除（delete，遵循切换后历史基线保护）'
                  : '动作类型：归档（archive，可安全折叠旧临时会话）'}
              </div>
            </div>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={previewingCleanup || runningCleanup || isManualCleanupBlocked}
              onClick={() => void handlePreviewCleanup()}
            >
              {previewingCleanup ? <Spinner className="h-3 w-3" /> : <Search className="h-3 w-3" />}
              <span>{previewingCleanup ? '扫描中...' : '预览可归档/清理会话'}</span>
            </Button>
          </div>

          {previewResult && (
            <div className="space-y-2 rounded-md border border-border bg-muted/30 p-2.5 text-[11px]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium">
                  {previewResult.repo ? `仓库 ${previewResult.repo} 预览结果` : '全部仓库预览结果'}
                </span>
                <Badge variant={previewResult.mode === 'delete' ? 'destructive' : 'secondary'}>
                  {previewResult.mode === 'delete' ? '永久删除 (delete)' : '归档 (archive)'}
                </Badge>
              </div>
              {previewResult.skipped && previewResult.reason && previewResult.reason !== 'no_candidates' ? (
                <p className="text-muted-foreground">
                  当前宿主暂不支持该清理动作（{previewResult.reason}）
                </p>
              ) : (
                <>
                  <div className="flex flex-wrap items-center gap-3">
                    <span>
                      可{previewResult.mode === 'delete' ? '删除' : '归档'}候选：
                      <strong>{previewResult.candidateCount}</strong> 个
                    </span>
                    <span className="text-muted-foreground">
                      受保护排除：<strong>{previewResult.excludedCount}</strong> 个
                    </span>
                  </div>
                  {(previewResult.protectedCount || 0) +
                    (previewResult.activeTaskCount || 0) +
                    (previewResult.baselineProtectedCount || 0) >
                    0 && (
                    <div className="text-[10px] text-muted-foreground">
                      排除明细：绑定/活跃租约 {previewResult.protectedCount || 0} | 进行中任务{' '}
                      {previewResult.activeTaskCount || 0}
                      {previewResult.mode === 'delete'
                        ? ` | 历史基线保护 ${previewResult.baselineProtectedCount || 0}`
                        : ''}
                    </div>
                  )}
                  {previewResult.candidateCount > 0 && (
                    <div className="flex items-center justify-end gap-2 pt-0.5">
                      {previewResult.mode === 'delete' ? (
                        <AlertDialog>
                          <AlertDialogTrigger asChild>
                            <Button
                              type="button"
                              size="xs"
                              variant="destructive"
                              disabled={runningCleanup}
                            >
                              {runningCleanup ? (
                                <Spinner className="h-3 w-3" />
                              ) : (
                                <Trash2 className="h-3 w-3" />
                              )}
                              <span>
                                {runningCleanup
                                  ? '删除中...'
                                  : `确认删除 (${previewResult.candidateCount})`}
                              </span>
                            </Button>
                          </AlertDialogTrigger>
                          <AlertDialogContent>
                            <AlertDialogHeader>
                              <AlertDialogTitle>
                                确认永久删除 {previewResult.candidateCount} 个历史临时会话？
                              </AlertDialogTitle>
                              <AlertDialogDescription>
                                此操作将永久删除
                                {previewResult.repo ? `仓库 ${previewResult.repo} ` : ''}
                                符合切换后基线保护的 {previewResult.candidateCount} 个已完结临时会话且无法恢复；已受保护排除的{' '}
                                {previewResult.excludedCount} 个会话不会被删除。
                              </AlertDialogDescription>
                            </AlertDialogHeader>
                            <AlertDialogFooter>
                              <AlertDialogCancel>取消</AlertDialogCancel>
                              <AlertDialogAction
                                variant="destructive"
                                onClick={() => void handleExecuteCleanup()}
                              >
                                确认永久删除
                              </AlertDialogAction>
                            </AlertDialogFooter>
                          </AlertDialogContent>
                        </AlertDialog>
                      ) : (
                        <Button
                          type="button"
                          size="xs"
                          disabled={runningCleanup}
                          onClick={() => void handleExecuteCleanup()}
                        >
                          {runningCleanup && <Spinner className="h-3 w-3" />}
                          <span>
                            {runningCleanup
                              ? '归档中...'
                              : `确认归档 (${previewResult.candidateCount})`}
                          </span>
                        </Button>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {cleanupResult &&
            (() => {
              const hasIssues =
                (cleanupResult.errorCount || 0) > 0 || (cleanupResult.unsupportedCount || 0) > 0;
              const verb = cleanupResult.mode === 'delete' ? '永久删除' : '归档';
              return (
                <Alert variant={hasIssues ? 'destructive' : 'info'}>
                  {hasIssues ? <AlertCircle /> : <CheckCircle2 />}
                  <AlertDescription className="text-[11px]">
                    {hasIssues ? `${verb}部分失败` : `已完成${verb}`}：成功{' '}
                    {cleanupResult.cleanedCount || 0} 个
                    {(cleanupResult.notFoundCount || 0) > 0
                      ? ` | 已不存在 ${cleanupResult.notFoundCount}`
                      : ''}
                    {(cleanupResult.busyCount || 0) > 0
                      ? ` | 运行中跳过 ${cleanupResult.busyCount}`
                      : ''}
                    {(cleanupResult.unsupportedCount || 0) > 0
                      ? ` | 不支持 ${cleanupResult.unsupportedCount}`
                      : ''}
                    {(cleanupResult.errorCount || 0) > 0 ? ` | 失败 ${cleanupResult.errorCount}` : ''}
                    {` | 受保护排除 ${cleanupResult.excludedCount || 0}`}
                  </AlertDescription>
                </Alert>
              );
            })()}
        </div>
      </div>
    </div>
  );
}
