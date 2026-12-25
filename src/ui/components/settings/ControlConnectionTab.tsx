import * as React from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, RefreshCw, ShieldCheck, WifiOff } from 'lucide-react';
import type {
  AppState,
  ClusterDiagnosticItem,
  ControlClientConfig,
  ControlConnectionState,
} from '@/types';
import { formatTimeAgo } from '@/lib/utils';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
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
import { useToast } from '@/components/ui/toaster';
import {
  DISCOVERY_MODES,
  normalizeExpectedPubKeyFp,
  normalizeHttpsEndpointUrl,
} from '../../../shared/cluster/discovery-config.mjs';

export interface ControlConnectionTabProps {
  open: boolean;
  controlMode?: string;
  connectionState?: ControlConnectionState | string;
  readonlySnapshot?: boolean;
  lastSyncedAt?: number;
  offlineReason?: string;
  centerNodeId?: string;
  controlEpoch?: number;
  controlClient?: ControlClientConfig;
  diagnostics?: ClusterDiagnosticItem[];
  readonly?: boolean;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onStateUpdated: (next: AppState) => void;
}

const DIAGNOSTIC_GUIDANCE_MAP: Record<string, string> = {
  EPERM: 'macOS Sequoia 等系统限制了本地网络广播权限，请在「系统设置 -> 隐私与安全性 -> 本地网络」授权，或下方改填手动 HTTPS Control URL。',
  EACCES: '局域网 UDP 套接字权限被拒绝，请检查系统防火墙/网络策略，或改用手动 Control HTTPS URL。',
  ENETUNREACH: '当前网卡或 VPN 路由不可达，请检查局域网接口状态并点击重新检测。',
  salt_epoch_mismatch: 'Control 集群盐值已轮换（可能节点已被撤销或 Control 重建），需重新扫码/凭证配对。',
  ONE_WAY_UNREACHABLE: 'LAN 信标单向不可达，常见于 Wi-Fi AP 客户端隔离或跨子网隔离，建议改用手动 HTTPS URL 直连。',
};

export function validateControlConnectionDraft({
  discoveryMode,
  manualUrl,
  expectedPubKeyFp,
}: {
  discoveryMode: string;
  manualUrl: string;
  expectedPubKeyFp: string;
}):
  | {
      ok: true;
      parsed: { discoveryMode: string; manualUrl: string; expectedPubKeyFp: string };
    }
  | { ok: false; field: 'discoveryMode' | 'manualUrl' | 'expectedPubKeyFp'; error: string } {
  const mode = String(discoveryMode || 'lan').trim();
  if (!DISCOVERY_MODES.includes(mode)) {
    return { ok: false, field: 'discoveryMode', error: `不支持的发现模式: ${mode}` };
  }
  let cleanUrl = '';
  try {
    cleanUrl = normalizeHttpsEndpointUrl(manualUrl, 'manualUrl');
  } catch (err: any) {
    return {
      ok: false,
      field: 'manualUrl',
      error: err?.message || 'Control URL 必须使用合法的 https:// 地址',
    };
  }
  if (mode === 'manual' && !cleanUrl) {
    return {
      ok: false,
      field: 'manualUrl',
      error: '手动直连模式下必须填写以 https:// 开头的 Control URL',
    };
  }
  let cleanFp = '';
  try {
    cleanFp = normalizeExpectedPubKeyFp(expectedPubKeyFp, 'expectedPubKeyFp');
  } catch (err: any) {
    return {
      ok: false,
      field: 'expectedPubKeyFp',
      error: err?.message || 'expectedPubKeyFp 必须为 64 位小写十六进制 SHA-256 指纹',
    };
  }
  return {
    ok: true,
    parsed: {
      discoveryMode: mode,
      manualUrl: cleanUrl,
      expectedPubKeyFp: cleanFp,
    },
  };
}

export function ControlConnectionTab({
  open,
  controlMode = 'control',
  connectionState = 'online',
  readonlySnapshot = false,
  lastSyncedAt = 0,
  offlineReason = '',
  centerNodeId = '',
  controlEpoch = 0,
  controlClient,
  diagnostics = [],
  readonly = false,
  callUiTool,
  onStateUpdated,
}: ControlConnectionTabProps) {
  const { toast } = useToast();
  const baseId = React.useId();

  const savedMode = String(controlClient?.discoveryMode || 'lan');
  const savedUrl = String(controlClient?.manualUrl || '');
  const savedFp = String(controlClient?.expectedPubKeyFp || '');

  const [discoveryMode, setDiscoveryMode] = React.useState(savedMode);
  const [manualUrl, setManualUrl] = React.useState(savedUrl);
  const [expectedPubKeyFp, setExpectedPubKeyFp] = React.useState(savedFp);
  const [errorMsg, setErrorMsg] = React.useState('');
  const [checking, setChecking] = React.useState(false);
  const [saving, setSaving] = React.useState(false);

  React.useEffect(() => {
    if (!open) return;
    setDiscoveryMode(savedMode);
    setManualUrl(savedUrl);
    setExpectedPubKeyFp(savedFp);
    setErrorMsg('');
  }, [open, savedMode, savedUrl, savedFp]);

  const isOffline = connectionState === 'control_offline' || Boolean(readonlySnapshot);
  const isReadonly = Boolean(readonly || isOffline);
  const diagList = Array.isArray(diagnostics) ? diagnostics : [];

  const handleCheckConnection = async () => {
    setChecking(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_check_health', {});
      if (res?.state) onStateUpdated(res.state);
      const nextOffline = res?.connectionState === 'control_offline' || Boolean(res?.readonlySnapshot);
      toast(
        nextOffline
          ? {
              variant: 'destructive',
              title: 'Control 仍处于离线状态',
              description: res?.offlineReason || '请检查 Control 进程或手动 HTTPS 地址',
            }
          : { title: '连接状态正常' }
      );
    } catch (err: any) {
      setErrorMsg(err?.message || '重新检测连接失败');
    } finally {
      setChecking(false);
    }
  };

  const handleSaveManualTarget = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isReadonly) return;
    const validation = validateControlConnectionDraft({
      discoveryMode,
      manualUrl,
      expectedPubKeyFp,
    });
    if (!validation.ok) {
      setErrorMsg(validation.error);
      return;
    }
    setSaving(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_save_config', {
        controlClient: validation.parsed,
      });
      if (res?.state) onStateUpdated(res.state);
      toast({ title: '连接配置已校验并更新' });
    } catch (err: any) {
      setErrorMsg(err?.message || '保存连接配置失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-3.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            {isOffline ? (
              <Badge variant="warning">
                <WifiOff className="mr-1 h-3 w-3" />
                <span>control_offline (只读)</span>
              </Badge>
            ) : (
              <Badge variant="success">
                <CheckCircle2 className="mr-1 h-3 w-3" />
                <span>online</span>
              </Badge>
            )}
            <Badge variant="outline" className="font-mono text-[10px]">
              {controlMode}
            </Badge>
            {controlEpoch > 0 && (
              <Badge variant="secondary" className="font-mono text-[10px]">
                epoch {controlEpoch}
              </Badge>
            )}
          </div>
          <div className="text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
            <span>最后同步: {lastSyncedAt > 0 ? formatTimeAgo(lastSyncedAt) : '尚未同步'}</span>
            {centerNodeId ? ` | Center: ${centerNodeId}` : ''}
            {offlineReason ? ` | 原因: ${offlineReason}` : ''}
          </div>
        </div>
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={checking}
          onClick={() => void handleCheckConnection()}
          className="shrink-0"
        >
          <RefreshCw className={`h-3 w-3 ${checking ? 'animate-spin' : ''}`} />
          <span>{checking ? '检测中...' : '重新检测'}</span>
        </Button>
      </div>

      {diagList.length > 0 && (
        <div className="space-y-2 rounded-lg border border-border p-3">
          <div className="flex items-center gap-1.5 font-medium">
            <AlertTriangle className="h-3.5 w-3.5 text-amber-500" />
            <span>LAN 发现与连通性诊断 ({diagList.length})</span>
          </div>
          <div className="space-y-2">
            {diagList.map((d, idx) => (
              <Alert key={`${d.code}-${d.iface || idx}`} variant="warning" className="py-2">
                <AlertDescription className="space-y-0.5 text-[11px] [overflow-wrap:anywhere]">
                  <div className="font-mono font-semibold">
                    {d.code}
                    {d.iface ? ` (${d.iface})` : ''}
                    {d.family ? ` [${d.family}]` : ''}
                  </div>
                  {d.message && <div className="text-muted-foreground">{d.message}</div>}
                  <div>
                    {d.guidance || DIAGNOSTIC_GUIDANCE_MAP[d.code] || '请检查网络可达性或使用手动 HTTPS 地址。'}
                  </div>
                </AlertDescription>
              </Alert>
            ))}
          </div>
        </div>
      )}

      <Separator />

      <form noValidate onSubmit={handleSaveManualTarget} className="space-y-3 rounded-lg border border-border p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 font-medium">
            <ShieldCheck className="h-3.5 w-3.5 text-primary" />
            <span>手动 Control HTTPS URL 与证书指纹校验</span>
          </div>
          {saving && <Spinner className="h-3 w-3" />}
        </div>

        {errorMsg && (
          <Alert variant="destructive">
            <AlertCircle />
            <AlertDescription className="text-[11px] [overflow-wrap:anywhere]">
              {errorMsg}
            </AlertDescription>
          </Alert>
        )}

        <div className="space-y-1">
          <Label htmlFor={`${baseId}-discovery-mode`}>发现模式</Label>
          <Select value={discoveryMode} disabled={isReadonly || saving} onValueChange={setDiscoveryMode}>
            <SelectTrigger id={`${baseId}-discovery-mode`} className="w-full min-w-0">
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
          <Label htmlFor={`${baseId}-manual-url`}>Control HTTPS URL (强校验 https://)</Label>
          <Input
            id={`${baseId}-manual-url`}
            value={manualUrl}
            disabled={isReadonly || saving}
            onChange={(e) => setManualUrl(e.target.value)}
            placeholder="https://192.168.1.10:49889"
            className="w-full min-w-0 font-mono"
          />
          <p className="text-[10px] text-muted-foreground">
            仅允许 https://，禁止查询串、片段或内嵌凭证。
          </p>
        </div>

        <div className="space-y-1">
          <Label htmlFor={`${baseId}-pub-fp`}>expectedPubKeyFp (64 位小写 Hex)</Label>
          <Input
            id={`${baseId}-pub-fp`}
            value={expectedPubKeyFp}
            disabled={isReadonly || saving}
            onChange={(e) => setExpectedPubKeyFp(e.target.value)}
            placeholder="64 位 SHA-256 公钥指纹"
            className="w-full min-w-0 font-mono"
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          {isReadonly ? (
            <span className="text-[11px] text-amber-600 dark:text-amber-400">
              只读离线快照模式下已锁定配置写入，请恢复在线后保存或使用 CLI 修改。
            </span>
          ) : (
            <span className="text-[10px] text-muted-foreground">保存前强校验 HTTPS 与指纹格式</span>
          )}
          <Button type="submit" size="xs" disabled={isReadonly || saving}>
            {saving ? '保存中...' : '保存连接配置'}
          </Button>
        </div>
      </form>
    </div>
  );
}
