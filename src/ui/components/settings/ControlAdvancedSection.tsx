import * as React from 'react';
import { ChevronDown, ChevronRight, Settings2, ShieldCheck } from 'lucide-react';
import type { AppState } from '@/types';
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
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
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
import { useToast } from '@/components/ui/toaster';

export interface ControlAdvancedSectionProps {
  baseId: string;
  open: boolean;
  isOffline: boolean;
  isReadonly: boolean;
  canEditLocalConnection?: boolean;
  isThinClient: boolean;
  isCenterRunning: boolean;
  hostDraft: string;
  portDraft: string;
  displayNameDraft: string;
  serverErrorMsg: string;
  toggling: boolean;
  onHostDraftChange: (next: string) => void;
  onPortDraftChange: (next: string) => void;
  onDisplayNameDraftChange: (next: string) => void;
  onApplyAndRestartServer: () => void;
  discoveryMode: string;
  manualUrl: string;
  expectedPubKeyFp: string;
  registryUrl: string;
  inFlightRef: React.MutableRefObject<boolean>;
  mountedRef: React.MutableRefObject<boolean>;
  onDiscoveryModeChange: (next: string) => void;
  onManualUrlChange: (next: string) => void;
  onExpectedPubKeyFpChange: (next: string) => void;
  onRegistryUrlChange: (next: string) => void;
  validateClientDraft: (draft: {
    discoveryMode: string;
    manualUrl: string;
    expectedPubKeyFp: string;
    registryUrl?: string;
  }) =>
    | { ok: true; parsed: { discoveryMode: string; manualUrl: string; expectedPubKeyFp: string; registryUrl?: string } }
    | { ok: false; field: string; error: string };
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onStateUpdated: (next: AppState) => void;
  onClientSavedSuccess: () => void;
  formatControlFailureMessage: (res: any, fallback: string) => string;
}

export function ControlAdvancedSection({
  baseId,
  open,
  isOffline,
  isReadonly,
  canEditLocalConnection,
  isThinClient,
  isCenterRunning,
  hostDraft,
  portDraft,
  displayNameDraft,
  serverErrorMsg,
  toggling,
  onHostDraftChange,
  onPortDraftChange,
  onDisplayNameDraftChange,
  onApplyAndRestartServer,
  discoveryMode,
  manualUrl,
  expectedPubKeyFp,
  registryUrl,
  inFlightRef,
  mountedRef,
  onDiscoveryModeChange,
  onManualUrlChange,
  onExpectedPubKeyFpChange,
  onRegistryUrlChange,
  validateClientDraft,
  callUiTool,
  onStateUpdated,
  onClientSavedSuccess,
  formatControlFailureMessage,
}: ControlAdvancedSectionProps) {
  const { toast } = useToast();
  const canEditLocal = canEditLocalConnection ?? !isReadonly;
  const [expanded, setExpanded] = React.useState(false);
  const [savingClient, setSavingClient] = React.useState(false);
  const [clientErrorMsg, setClientErrorMsg] = React.useState('');
  const [clearClientConfirmOpen, setClearClientConfirmOpen] = React.useState(false);

  React.useEffect(() => {
    if (!open) {
      setClientErrorMsg('');
      setClearClientConfirmOpen(false);
    }
  }, [open]);

  const executeSaveClientConfig = async (parsed: {
    discoveryMode: string;
    manualUrl: string;
    expectedPubKeyFp: string;
    registryUrl?: string;
  }) => {
    if (!canEditLocal || inFlightRef.current) return;
    inFlightRef.current = true;
    setSavingClient(true);
    setClientErrorMsg('');
    try {
      const res = await callUiTool('ui_save_config', { controlClient: parsed });
      if (!mountedRef.current) return;
      if (res?.state) onStateUpdated(res.state);
      if (res?.ok === false) {
        setClientErrorMsg(formatControlFailureMessage(res, '保存客户端连接配置失败'));
        return;
      }
      onClientSavedSuccess();
      toast({ title: '连接配置已校验并更新' });
    } catch (err: any) {
      if (!mountedRef.current) return;
      setClientErrorMsg(err?.message || '保存连接配置失败');
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setSavingClient(false);
    }
  };

  const handleSaveClientSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEditLocal || inFlightRef.current) return;
    const validation = validateClientDraft({
      discoveryMode,
      manualUrl,
      expectedPubKeyFp,
      registryUrl,
    });
    if (!validation.ok) {
      setClientErrorMsg(validation.error);
      return;
    }
    if (
      isThinClient &&
      !isOffline &&
      !validation.parsed.manualUrl &&
      !validation.parsed.expectedPubKeyFp
    ) {
      setClearClientConfirmOpen(true);
      return;
    }
    void executeSaveClientConfig(validation.parsed);
  };

  const handleConfirmClearClientSave = () => {
    setClearClientConfirmOpen(false);
    const validation = validateClientDraft({
      discoveryMode,
      manualUrl,
      expectedPubKeyFp,
      registryUrl,
    });
    if (!validation.ok) {
      setClientErrorMsg(validation.error);
      return;
    }
    void executeSaveClientConfig(validation.parsed);
  };

  const serverInputsDisabled = !canEditLocal || isThinClient || toggling;
  const clientInputsDisabled = !canEditLocal || savingClient;

  return (
    <>
      <Collapsible open={expanded} onOpenChange={setExpanded} className="rounded-lg border border-border">
        <CollapsibleTrigger asChild>
          <button
            type="button"
            className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2.5 text-left text-xs font-medium hover:bg-muted/40"
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <Settings2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate">高级自定义网络配置</span>
            </span>
            {expanded ? (
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            )}
          </button>
        </CollapsibleTrigger>

        <CollapsibleContent className="space-y-3 border-t border-border p-3">
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium">Control 监听自定义</span>
              {toggling && <Spinner className="h-3 w-3" />}
            </div>

            {serverErrorMsg && (
              <Alert variant="destructive" className="py-2">
                <AlertDescription className="text-[11px] [overflow-wrap:anywhere]">
                  {serverErrorMsg}
                </AlertDescription>
              </Alert>
            )}

            {isThinClient && !isOffline && (
              <p className="text-[10px] text-amber-600 dark:text-amber-400">
                当前处于 Thin Client 模式，已禁用 Control 监听自定义写入，避免误触本地数据库初始化。
              </p>
            )}

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor={`${baseId}-ctrl-host`}>监听 Host</Label>
                <Input
                  id={`${baseId}-ctrl-host`}
                  value={hostDraft}
                  disabled={serverInputsDisabled}
                  onChange={(e) => onHostDraftChange(e.target.value)}
                  placeholder="留空按范围选择 (127.0.0.1 / 0.0.0.0)"
                  className="w-full min-w-0 font-mono"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor={`${baseId}-ctrl-port`}>监听 Port (0..65535)</Label>
                <Input
                  id={`${baseId}-ctrl-port`}
                  value={portDraft}
                  disabled={serverInputsDisabled}
                  onChange={(e) => onPortDraftChange(e.target.value)}
                  placeholder="0 (自动分配)"
                  className="w-full min-w-0 font-mono"
                />
              </div>
            </div>

            <div className="space-y-1">
              <Label htmlFor={`${baseId}-ctrl-display-name`}>Control 显示名称</Label>
              <Input
                id={`${baseId}-ctrl-display-name`}
                value={displayNameDraft}
                disabled={serverInputsDisabled}
                onChange={(e) => onDisplayNameDraftChange(e.target.value)}
                placeholder="留空恢复默认宿主主机名"
                className="w-full min-w-0"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[10px] text-muted-foreground [overflow-wrap:anywhere]">
                {isCenterRunning
                  ? '变更后通过热启停接口生效（不经由 ui_save_config）。'
                  : '未启动时将由上方「一键启动 Control 中心」直接应用。'}
              </span>
              {isCenterRunning && !isThinClient && (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={serverInputsDisabled}
                  onClick={onApplyAndRestartServer}
                  className="shrink-0"
                >
                  {toggling ? '应用中...' : '应用并重启'}
                </Button>
              )}
            </div>
          </div>

          <Separator />

          <form noValidate onSubmit={handleSaveClientSubmit} className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 font-medium">
                <ShieldCheck className="h-3.5 w-3.5 text-primary" />
                <span>Thin Client 自定义（手动直连与指纹固定）</span>
              </div>
              {savingClient && <Spinner className="h-3 w-3" />}
            </div>

            {clientErrorMsg && (
              <Alert variant="destructive" className="py-2">
                <AlertDescription className="text-[11px] [overflow-wrap:anywhere]">
                  {clientErrorMsg}
                </AlertDescription>
              </Alert>
            )}

            <div className="space-y-1">
              <Label htmlFor={`${baseId}-discovery-mode`}>发现模式 (discoveryMode)</Label>
              <Select
                value={discoveryMode}
                disabled={clientInputsDisabled}
                onValueChange={onDiscoveryModeChange}
              >
                <SelectTrigger
                  id={`${baseId}-discovery-mode`}
                  disabled={clientInputsDisabled}
                  className="w-full min-w-0"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="lan">lan (局域网广播 + 手动兜底)</SelectItem>
                  <SelectItem value="manual">manual (仅手动 HTTPS 直连)</SelectItem>
                  <SelectItem value="disabled">disabled (停用集群发现)</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1">
              <Label htmlFor={`${baseId}-manual-url`}>Control HTTPS URL</Label>
              <Input
                id={`${baseId}-manual-url`}
                value={manualUrl}
                disabled={clientInputsDisabled}
                onChange={(e) => onManualUrlChange(e.target.value)}
                placeholder="https://192.168.1.10:49889"
                className="w-full min-w-0 font-mono"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor={`${baseId}-pub-fp`}>expectedPubKeyFp (64 位小写 Hex)</Label>
              <Input
                id={`${baseId}-pub-fp`}
                value={expectedPubKeyFp}
                disabled={clientInputsDisabled}
                onChange={(e) => onExpectedPubKeyFpChange(e.target.value)}
                placeholder="64 位 SHA-256 公钥指纹"
                className="w-full min-w-0 font-mono"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor={`${baseId}-registry-url`}>registryUrl (预留元数据)</Label>
              <Input
                id={`${baseId}-registry-url`}
                value={registryUrl}
                disabled={clientInputsDisabled}
                onChange={(e) => onRegistryUrlChange(e.target.value)}
                placeholder="https://registry.example.com"
                className="w-full min-w-0 font-mono"
              />
              <p className="text-[10px] text-muted-foreground [overflow-wrap:anywhere]">
                Phase 1B 仅作为经校验元数据被动保存，不发起网络发现或轮询请求。
              </p>
            </div>

            <p className="text-[10px] text-muted-foreground [overflow-wrap:anywhere]">
              注：通过配对码接入会保留既有 discoveryMode 而非强制改为 manual；配对接口采用严格校验（normalizeEndpointUrlStrict 禁止非根路径与通配主机），手动保存采用 normalizeHttpsEndpointUrl 校验合法 https:// 地址。
            </p>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
              {!canEditLocal ? (
                <span className="text-[11px] text-amber-600 dark:text-amber-400">
                  只读模式下已锁定配置写入，请解除只读或使用 CLI 修改。
                </span>
              ) : (
                <span className="text-[10px] text-muted-foreground">保存前强校验 HTTPS 与指纹格式</span>
              )}
              <Button type="submit" size="xs" disabled={clientInputsDisabled}>
                {savingClient ? '保存中...' : '保存客户端配置'}
              </Button>
            </div>
          </form>
        </CollapsibleContent>
      </Collapsible>

      <AlertDialog open={clearClientConfirmOpen} onOpenChange={setClearClientConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认清空 Thin Client 连接配置？</AlertDialogTitle>
            <AlertDialogDescription>
              当前处于在线 Thin Client 模式，清空 Control HTTPS URL 与公钥指纹并保存将会断开 Thin Client 返回单机模式。建议优先使用上方「断开并返回单机」。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={handleConfirmClearClientSave}>
              仍要清空并保存
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
