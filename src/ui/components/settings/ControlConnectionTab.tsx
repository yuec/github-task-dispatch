import * as React from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, RefreshCw, Terminal, WifiOff, X } from 'lucide-react';
import type {
  AppState, ClusterConflictSummary, ClusterDiagnosticItem, ClusterRole,
  ControlClientConfig, ControlConnectionState, ControlRuntimeSummary,
  ControlServerConfig, LocalRepoProjection, SubscriptionConfig,
} from '@/types';
import { formatTimeAgo } from '@/lib/utils';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { useToast } from '@/components/ui/toaster';
import {
  DISCOVERY_MODES,
  normalizeExpectedPubKeyFp,
  normalizeHttpsEndpointUrl,
} from '../../../shared/cluster/discovery-config.mjs';
import { ControlAdvancedSection } from './ControlAdvancedSection';
import { ControlCenterCard } from './ControlCenterCard';
import { ScopeMappingSection } from './ScopeMappingSection';
import { ThinClientPairCard } from './ThinClientPairCard';
import { isControlRevokedOfflineReason } from '../ControlStatusBanner';

export interface ControlConnectionTabProps {
  open: boolean;
  controlMode?: string;
  connectionState?: ControlConnectionState | string;
  readonlySnapshot?: boolean;
  controlServer?: ControlServerConfig;
  controlRuntime?: ControlRuntimeSummary | null;
  pairedPeersCount?: number;
  lastSyncedAt?: number;
  offlineReason?: string;
  centerNodeId?: string;
  controlEpoch?: number;
  clusterId?: string;
  clusterRole?: ClusterRole;
  maxKnownEpoch?: number;
  fencedReason?: string;
  conflict?: ClusterConflictSummary | null;
  fencedAt?: number | null;
  localRepos?: LocalRepoProjection[];
  controlClient?: ControlClientConfig;
  diagnostics?: ClusterDiagnosticItem[];
  subscriptions?: SubscriptionConfig[];
  readonly?: boolean;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onStateUpdated: (next: AppState) => void;
}

const DIAGNOSTIC_GUIDANCE_MAP: Record<string, string> = {
  EPERM: 'macOS Sequoia 等系统限制了本地网络广播权限，请在「系统设置 -> 隐私与安全性 -> 本地网络」授权，或下方改填手动 HTTPS Control URL。',
  EACCES: '局域网 UDP 套接字权限被拒绝，请检查系统防火墙/网络策略，或改用手动 Control HTTPS URL。',
  ENETUNREACH: '当前网卡或 VPN 路由不可达，请检查局域网接口状态并点击重新检测。',
  salt_epoch_mismatch: 'Control 集群盐值已轮换（可能节点已被撤销或 Control 重建），需重新使用配对码配对。',
  ONE_WAY_UNREACHABLE: 'LAN 信标单向不可达，常见于 Wi-Fi AP 客户端隔离或跨子网隔离，建议改用手动 HTTPS URL 直连。',
};

const FORBIDDEN_HOST_CHAR_RE = /[/?#@\\\s\x00-\x1f\x7f\u00b7]/;
const FORBIDDEN_DISPLAY_NAME_RE = /[\x00-\x1f\x7f\u00b7]/;

export function formatShortFp(fp?: string): string {
  const clean = String(fp || '').trim();
  if (!clean || clean.length <= 16) return clean;
  return `${clean.slice(0, 8)}...${clean.slice(-6)}`;
}

export function isLoopbackHostUi(host: string): boolean {
  const bare = String(host || '')
    .trim()
    .replace(/^\[|\]$/g, '')
    .split('%')[0]
    .toLowerCase();
  if (!bare) return false;
  return bare === 'localhost' || bare === '::1' || bare.startsWith('127.') || bare.startsWith('::ffff:127.');
}

export function validateControlServerDraft({
  host,
  port,
  displayName,
}: {
  host: string;
  port: string;
  displayName: string;
}):
  | { ok: true; parsed: { host: string; port: number; displayName: string } }
  | { ok: false; field: 'host' | 'port' | 'displayName'; error: string } {
  const cleanHost = String(host || '').trim();
  if (cleanHost && (cleanHost.includes('://') || FORBIDDEN_HOST_CHAR_RE.test(cleanHost))) {
    return {
      ok: false,
      field: 'host',
      error: '监听 Host 格式无效：禁止包含协议头、路径、空白或控制字符',
    };
  }
  const rawPort = String(port ?? '').trim();
  let parsedPort = 0;
  if (rawPort) {
    if (!/^\d+$/.test(rawPort)) {
      return { ok: false, field: 'port', error: '监听端口必须为 0..65535 的整数' };
    }
    parsedPort = Number(rawPort);
    if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
      return { ok: false, field: 'port', error: '监听端口必须为 0..65535 的整数' };
    }
  }
  const rawName = String(displayName ?? '');
  if (rawName.length > 128) {
    return { ok: false, field: 'displayName', error: 'Control 显示名称不能超过 128 个字符' };
  }
  if (FORBIDDEN_DISPLAY_NAME_RE.test(rawName)) {
    return { ok: false, field: 'displayName', error: 'Control 显示名称包含非法控制字符或中点符号' };
  }
  return {
    ok: true,
    parsed: { host: cleanHost, port: parsedPort, displayName: rawName.trim() },
  };
}

export function validateControlConnectionDraft({
  discoveryMode,
  manualUrl,
  expectedPubKeyFp,
  registryUrl,
}: {
  discoveryMode: string;
  manualUrl: string;
  expectedPubKeyFp: string;
  registryUrl?: string;
}):
  | {
      ok: true;
      parsed: {
        discoveryMode: string;
        manualUrl: string;
        expectedPubKeyFp: string;
        registryUrl?: string;
      };
    }
  | {
      ok: false;
      field: 'discoveryMode' | 'manualUrl' | 'expectedPubKeyFp' | 'registryUrl';
      error: string;
    } {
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
  let cleanRegistryUrl: string | undefined;
  if (registryUrl !== undefined) {
    try {
      cleanRegistryUrl = normalizeHttpsEndpointUrl(registryUrl, 'registryUrl');
    } catch (err: any) {
      return {
        ok: false,
        field: 'registryUrl',
        error: err?.message || 'Registry URL 必须使用合法的 https:// 地址',
      };
    }
  }
  return {
    ok: true,
    parsed: {
      discoveryMode: mode,
      manualUrl: cleanUrl,
      expectedPubKeyFp: cleanFp,
      ...(cleanRegistryUrl !== undefined ? { registryUrl: cleanRegistryUrl } : {}),
    },
  };
}

export function sanitizeMessageSecret(msg: string, secret: string): string {
  const raw = String(msg || '');
  const cleanSecret = String(secret || '').trim();
  const redacted = cleanSecret ? raw.replaceAll(cleanSecret, '[REDACTED]') : raw;
  return redacted.replace(/gtd-pair:\/\/v1\/[A-Za-z0-9_-]{8,}/gi, '[REDACTED]');
}

function formatControlFailureMessage(res: any, fallback: string): string {
  const code = String(res?.code || '').trim();
  const detail = String(res?.error || res?.hint || '').trim();
  const savedPrefix = res?.configSaved ? '配置已保存，但操作未完全生效：' : '';
  if (code === 'STANDALONE_CONTROL_ACTIVE') {
    return `${savedPrefix}检测到独立 Control 守护进程（standalone-control）正在运行，请先执行 "dispatch control daemon stop"。${detail ? ` (${detail})` : ''}`;
  }
  if (code === 'SIDECAR_NOT_RUNNING') {
    return `${savedPrefix}宿主 Sidecar 当前未运行，请启动或重载宿主后重试。${detail ? ` (${detail})` : ''}`;
  }
  if (code === 'CONTROL_START_FAILED') {
    return `${savedPrefix}Control 服务启动失败${detail ? `：${detail}` : '，请检查端口或监听地址。'}`;
  }
  if (code === 'CONTROL_STOP_TIMEOUT') {
    return `${savedPrefix}等待 Control 服务停止超时${detail ? `：${detail}` : '，请稍后点击重新检测。'}`;
  }
  if (code === 'NO_LAN_CANDIDATE_URL') {
    return '未检测到可用的局域网 IPv4 地址（NO_LAN_CANDIDATE_URL），请切换为仅本机 (local) 模式或在高级配置中指定显式地址。';
  }
  if (detail) {
    return `${savedPrefix}${detail}${code ? ` [${code}]` : ''}`;
  }
  return `${savedPrefix}${code || fallback}`;
}

export function ControlConnectionTab({
  open,
  controlMode = 'control',
  connectionState = 'online',
  readonlySnapshot = false,
  controlServer,
  controlRuntime = null,
  pairedPeersCount = 0,
  lastSyncedAt = 0,
  offlineReason = '',
  centerNodeId = '',
  controlEpoch = 0,
  clusterId = '',
  clusterRole = 'center',
  maxKnownEpoch = 0,
  fencedReason = '',
  localRepos = [],
  controlClient,
  diagnostics = [],
  subscriptions = [],
  readonly = false,
  callUiTool,
  onStateUpdated,
}: ControlConnectionTabProps) {
  const { toast } = useToast();
  const baseId = React.useId();

  const savedServerHost = String(controlServer?.host || '');
  const savedServerPort =
    controlServer?.port !== undefined && controlServer?.port !== null ? String(controlServer.port) : '0';
  const savedServerDisplayName = String(controlServer?.displayName || '');

  const savedMode = String(controlClient?.discoveryMode || 'lan');
  const savedUrl = String(controlClient?.manualUrl || '');
  const savedFp = String(controlClient?.expectedPubKeyFp || '');
  const savedRegistryUrl = String(controlClient?.registryUrl || '');

  const deriveInitialScope = (h: string): 'local' | 'lan' =>
    h === '0.0.0.0' || (Boolean(h) && !isLoopbackHostUi(h)) ? 'lan' : 'local';

  const [scope, setScope] = React.useState<'local' | 'lan'>(() => deriveInitialScope(savedServerHost));
  const [hostDraft, setHostDraft] = React.useState(savedServerHost);
  const [portDraft, setPortDraft] = React.useState(savedServerPort);
  const [displayNameDraft, setDisplayNameDraft] = React.useState(savedServerDisplayName);
  const [scopeSyncHint, setScopeSyncHint] = React.useState('');

  const [discoveryMode, setDiscoveryMode] = React.useState(savedMode);
  const [manualUrl, setManualUrl] = React.useState(savedUrl);
  const [expectedPubKeyFp, setExpectedPubKeyFp] = React.useState(savedFp);
  const [registryUrl, setRegistryUrl] = React.useState(savedRegistryUrl);

  const [checking, setChecking] = React.useState(false);
  const [toggling, setToggling] = React.useState(false);
  const [serverErrorMsg, setServerErrorMsg] = React.useState('');
  const [standaloneControlAlert, setStandaloneControlAlert] = React.useState('');
  const [postPairRefreshWarning, setPostPairRefreshWarning] = React.useState('');
  const [localCenterStartedSeq, setLocalCenterStartedSeq] = React.useState(0);

  const mountedRef = React.useRef(true);
  const openRef = React.useRef(open);
  openRef.current = open;
  const inFlightRef = React.useRef(false);
  const serverDirtyRef = React.useRef(false);
  const clientDirtyRef = React.useRef(false);
  const postPairSeqRef = React.useRef(0);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  React.useEffect(() => {
    if (!open) {
      serverDirtyRef.current = false;
      clientDirtyRef.current = false;
      setStandaloneControlAlert('');
      setPostPairRefreshWarning('');
      setServerErrorMsg('');
      setScopeSyncHint('');
      return;
    }
    if (!serverDirtyRef.current) {
      setScope(deriveInitialScope(savedServerHost));
      setHostDraft(savedServerHost);
      setPortDraft(savedServerPort);
      setDisplayNameDraft(savedServerDisplayName);
    }
  }, [open, savedServerHost, savedServerPort, savedServerDisplayName]);

  React.useEffect(() => {
    if (!open || clientDirtyRef.current) return;
    setDiscoveryMode(savedMode);
    setManualUrl(savedUrl);
    setExpectedPubKeyFp(savedFp);
    setRegistryUrl(savedRegistryUrl);
  }, [open, savedMode, savedUrl, savedFp, savedRegistryUrl]);

  const isOffline = connectionState === 'control_offline' || Boolean(readonlySnapshot);
  const isRemoteReadonly = Boolean(readonly || isOffline);
  const isLocalConnectionEditable = !readonly;
  const isRevokedOffline = isOffline && isControlRevokedOfflineReason(offlineReason);
  const isThinClient = controlMode === 'thin-client';
  const isCenterRunning = !isThinClient && controlRuntime?.listening === true;
  const diagList = Array.isArray(diagnostics) ? diagnostics : [];

  const handleCheckConnection = async () => {
    if (checking) return;
    setChecking(true);
    try {
      const res = await callUiTool('ui_check_health', {});
      if (!mountedRef.current) return;
      if (res?.state) onStateUpdated(res.state);
      const nextOffline = res?.connectionState === 'control_offline' || Boolean(res?.readonlySnapshot);
      const nextReason = String(res?.offlineReason || '').trim();
      const nextRevoked = nextOffline && isControlRevokedOfflineReason(nextReason);
      if (!nextOffline) setPostPairRefreshWarning('');
      toast(
        nextOffline
          ? {
              variant: 'destructive',
              title: nextRevoked ? '当前设备已被原 Control 撤销或移除' : 'Control 仍处于离线状态',
              description: nextRevoked
                ? `当前设备已被原 Control 撤销或移除（${nextReason || 'PEER_REVOKED'}），请在下方重新配对或切换为本机 Control 中心`
                : nextReason || '请检查 Control 进程或手动 HTTPS 地址',
            }
          : { title: '连接状态正常' }
      );
    } catch (err: any) {
      if (!mountedRef.current) return;
      toast({
        variant: 'destructive',
        title: '重新检测连接失败',
        description: err?.message || '未知错误',
      });
    } finally {
      if (mountedRef.current) setChecking(false);
    }
  };

  const handleScopeChange = (nextScope: 'local' | 'lan') => {
    serverDirtyRef.current = true;
    const syncedHost = nextScope === 'lan' ? '0.0.0.0' : '127.0.0.1';
    setScope(nextScope);
    setHostDraft(syncedHost);
    const cleanPort = portDraft.trim();
    setScopeSyncHint(
      `已同步监听地址为 ${syncedHost}${cleanPort && cleanPort !== '0' ? `（保留端口 ${cleanPort}）` : ''}`
    );
  };

  const executeToggleServer = async (enabled: boolean): Promise<boolean> => {
    if ((enabled ? !isLocalConnectionEditable : isRemoteReadonly) || inFlightRef.current) return false;
    const serverCheck = validateControlServerDraft({
      host: hostDraft,
      port: portDraft,
      displayName: displayNameDraft,
    });
    if (enabled && !serverCheck.ok) {
      setServerErrorMsg(serverCheck.error);
      return false;
    }

    inFlightRef.current = true;
    setToggling(true);
    setServerErrorMsg('');
    try {
      const payload: Record<string, any> = enabled
        ? {
            enabled: true,
            ...(serverCheck.ok && serverCheck.parsed.host ? { host: serverCheck.parsed.host } : { scope }),
            port: serverCheck.ok ? serverCheck.parsed.port : 0,
            displayName: serverCheck.ok ? serverCheck.parsed.displayName : '',
          }
        : { enabled: false };

      const res = await callUiTool('ui_control_server_toggle', payload);
      if (!mountedRef.current) return false;
      if (res?.state) onStateUpdated(res.state);
      if (res?.ok === false) {
        const msg = formatControlFailureMessage(res, enabled ? '启动 Control 中心失败' : '停止 Control 中心失败');
        setServerErrorMsg(msg);
        toast({ variant: 'destructive', title: enabled ? '启动未完成' : '停止未完成', description: msg });
        return false;
      }
      serverDirtyRef.current = false;
      setScopeSyncHint('');
      if (enabled) {
        setStandaloneControlAlert('');
        setLocalCenterStartedSeq((seq) => seq + 1);
        toast({ title: 'Control 中心已启动' });
      } else {
        toast({ title: '已停止 Control 中心' });
      }
      return true;
    } catch (err: any) {
      if (!mountedRef.current) return false;
      setServerErrorMsg(err?.message || (enabled ? '启动 Control 中心失败' : '停止 Control 中心失败'));
      return false;
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setToggling(false);
    }
  };

  const handlePairSuccess = React.useCallback(
    async (res: any) => {
      clientDirtyRef.current = false;
      serverDirtyRef.current = false;
      setPostPairRefreshWarning('');
      if (res?.standaloneControlActive === true) {
        setStandaloneControlAlert(
          String(res.hint || '本机仍有 standalone-control 守护进程正在运行，如需停止可执行 "dispatch control daemon stop"。')
        );
      }
      if (res?.state) onStateUpdated(res.state);
      const seq = ++postPairSeqRef.current;
      try {
        const freshState = await callUiTool('ui_get_state', {});
        if (!mountedRef.current || !openRef.current || seq !== postPairSeqRef.current) return;
        if (freshState?.ok === false) {
          setPostPairRefreshWarning(
            '已接入 Control 中心，但刷新完整节点快照失败，请点击上方「重新检测」同步最新状态。'
          );
          toast({
            variant: 'destructive',
            title: '刷新 Center 快照失败',
            description: '请点击「重新检测」同步完整状态',
          });
          return;
        }
        if (freshState?.config) {
          onStateUpdated(freshState as AppState);
        }
      } catch {
        if (mountedRef.current && openRef.current && seq === postPairSeqRef.current) {
          setPostPairRefreshWarning(
            '已接入 Control 中心，但刷新完整节点快照失败，请点击上方「重新检测」同步最新状态。'
          );
          toast({
            variant: 'destructive',
            title: '刷新 Center 快照失败',
            description: '请点击「重新检测」同步完整状态',
          });
        }
      }
    },
    [callUiTool, onStateUpdated, toast]
  );

  const handleDisconnectSuccess = React.useCallback(() => {
    clientDirtyRef.current = false;
    setStandaloneControlAlert('');
    setPostPairRefreshWarning('');
  }, []);

  const renderTopStatusBadge = () => {
    if (isOffline) {
      return (
        <Badge variant="warning">
          <WifiOff className="mr-1 h-3 w-3" />
          <span>control_offline (只读)</span>
        </Badge>
      );
    }
    if (isThinClient) {
      return (
        <Badge variant="info">
          <CheckCircle2 className="mr-1 h-3 w-3" />
          <span>已接入 Thin Client</span>
        </Badge>
      );
    }
    if (isCenterRunning) {
      return (
        <Badge variant="success">
          <CheckCircle2 className="mr-1 h-3 w-3" />
          <span>Control 中心运行中</span>
        </Badge>
      );
    }
    return (
      <Badge variant="secondary">
        <span>单机模式</span>
      </Badge>
    );
  };

  return (
    <div className="space-y-3.5 text-xs">
      <div className="space-y-2 rounded-lg border border-border p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              {renderTopStatusBadge()}
              {!isOffline && !isThinClient && isCenterRunning && controlRuntime?.mode === 'standalone-control' && (
                <Badge variant="outline" className="font-mono text-[10px]">
                  standalone-control
                </Badge>
              )}
              {controlEpoch > 0 && (
                <Badge variant="secondary" className="font-mono text-[10px]">
                  epoch {controlEpoch}
                </Badge>
              )}
              {(clusterRole === 'fenced_standby' || clusterRole === 'split_brain_conflict') && (
                <Badge variant={clusterRole === 'split_brain_conflict' ? 'destructive' : 'warning'} className="font-mono text-[10px]">
                  {clusterRole}
                </Badge>
              )}
            </div>
            <div className="text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
              <span>最后同步: {lastSyncedAt > 0 ? formatTimeAgo(lastSyncedAt) : '尚未同步'}</span>
              {centerNodeId ? ` | Center: ${formatShortFp(centerNodeId)}` : ''}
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

        {!isOffline && !isThinClient && isCenterRunning && controlRuntime?.mode === 'standalone-control' && (
          <Alert variant="info" className="py-2">
            <Terminal />
            <AlertDescription className="text-[11px] [overflow-wrap:anywhere]">
              当前由独立守护进程托管（standalone-control）；如需在终端停止，请运行{' '}
              <code className="font-mono">dispatch control daemon stop</code>。
            </AlertDescription>
          </Alert>
        )}

        {Boolean(controlRuntime?.lastError?.trim()) && (
          <Alert variant="destructive" className="py-2">
            <AlertCircle />
            <AlertDescription className="text-[11px] [overflow-wrap:anywhere]">
              最近运行异常: {controlRuntime?.lastError}
            </AlertDescription>
          </Alert>
        )}

        {isRevokedOffline ? (
          <Alert variant="destructive" className="py-2">
            <AlertCircle />
            <AlertDescription className="text-[11px] [overflow-wrap:anywhere]">
              当前设备已被原 Control 撤销或移除（{String(offlineReason || 'PEER_REVOKED').trim()}），请点击下方重新配对、断开返回单机，或直接一键启动本机 Control 中心。
            </AlertDescription>
          </Alert>
        ) : isOffline ? (
          <Alert variant="warning" className="py-2">
            <AlertTriangle />
            <AlertDescription className="text-[11px] [overflow-wrap:anywhere]">
              当前处于只读离线快照状态，远端业务写操作已锁定；仍可在下方一键启动本机 Control 中心、重新配对或断开当前接入。
            </AlertDescription>
          </Alert>
        ) : (clusterRole === 'fenced_standby' || clusterRole === 'split_brain_conflict') ? (
          <Alert variant={clusterRole === 'split_brain_conflict' ? 'destructive' : 'warning'} className="py-2">
            <AlertTriangle />
            <AlertDescription className="text-[11px] [overflow-wrap:anywhere]">
              护栏保护态（{fencedReason || clusterRole} | maxKnownEpoch={Math.max(controlEpoch, maxKnownEpoch)}），写接口已拦截；请通过顶部告警或终端 <code className="font-mono">dispatch control claim</code> 恢复。
            </AlertDescription>
          </Alert>
        ) : null}
      </div>

      {postPairRefreshWarning && (
        <Alert variant="warning" className="items-start justify-between py-2">
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <AlertDescription className="text-[11px] [overflow-wrap:anywhere]">
              {postPairRefreshWarning}
            </AlertDescription>
          </div>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label="关闭快照刷新提示"
            onClick={() => setPostPairRefreshWarning('')}
            className="shrink-0"
          >
            <X className="h-3 w-3" />
          </Button>
        </Alert>
      )}

      {standaloneControlAlert && (
        <Alert variant="warning" className="items-start justify-between py-2">
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <AlertDescription className="text-[11px] [overflow-wrap:anywhere]">
              {standaloneControlAlert}
            </AlertDescription>
          </div>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label="关闭独立进程提示"
            onClick={() => setStandaloneControlAlert('')}
            className="shrink-0"
          >
            <X className="h-3 w-3" />
          </Button>
        </Alert>
      )}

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

      {(!isThinClient || isOffline) && (
        <ControlCenterCard
          baseId={baseId}
          open={open}
          isOffline={isOffline}
          isReadonly={isRemoteReadonly}
          canEditLocalConnection={isLocalConnectionEditable}
          isThinClient={isThinClient}
          isCenterRunning={isCenterRunning}
          controlRuntime={controlRuntime}
          scope={scope}
          scopeSyncHint={scopeSyncHint}
          toggling={toggling}
          errorMsg={serverErrorMsg}
          pairedPeersCount={pairedPeersCount}
          subscriptions={subscriptions}
          inFlightRef={inFlightRef}
          mountedRef={mountedRef}
          openRef={openRef}
          callUiTool={callUiTool}
          onStateUpdated={onStateUpdated}
          onScopeChange={handleScopeChange}
          onExecuteToggleServer={executeToggleServer}
          onClearServerError={() => setServerErrorMsg('')}
          onSetServerError={setServerErrorMsg}
          formatControlFailureMessage={formatControlFailureMessage}
          formatShortFp={formatShortFp}
        />
      )}

      {!(isCenterRunning && !isThinClient) && (
        <ThinClientPairCard
          baseId={baseId}
          open={open}
          isOffline={isOffline}
          isReadonly={isRemoteReadonly}
          canEditLocalConnection={isLocalConnectionEditable}
          isThinClient={isThinClient}
          isCenterRunning={isCenterRunning}
          localCenterStartedSeq={localCenterStartedSeq}
          centerNodeId={centerNodeId}
          expectedPubKeyFp={controlClient?.expectedPubKeyFp}
          offlineReason={offlineReason}
          inFlightRef={inFlightRef}
          mountedRef={mountedRef}
          callUiTool={callUiTool}
          onStateUpdated={onStateUpdated}
          onPairSuccess={handlePairSuccess}
          onDisconnectSuccess={handleDisconnectSuccess}
          formatControlFailureMessage={formatControlFailureMessage}
          sanitizeMessageSecret={sanitizeMessageSecret}
          formatShortFp={formatShortFp}
        />
      )}

      {(isThinClient || (controlClient?.scopeMappings?.length || 0) > 0) && (
        <ScopeMappingSection open={open} clusterId={clusterId} controlClient={controlClient} localRepos={localRepos} readonly={readonly} callUiTool={callUiTool} onStateUpdated={onStateUpdated} />
      )}

      <Separator />

      <ControlAdvancedSection
        baseId={baseId}
        open={open}
        isOffline={isOffline}
        isReadonly={isRemoteReadonly}
        canEditLocalConnection={isLocalConnectionEditable}
        isThinClient={isThinClient}
        isCenterRunning={isCenterRunning}
        hostDraft={hostDraft}
        portDraft={portDraft}
        displayNameDraft={displayNameDraft}
        serverErrorMsg={serverErrorMsg}
        toggling={toggling}
        onHostDraftChange={(val) => {
          serverDirtyRef.current = true;
          setScopeSyncHint('');
          setHostDraft(val);
        }}
        onPortDraftChange={(val) => {
          serverDirtyRef.current = true;
          setPortDraft(val);
        }}
        onDisplayNameDraftChange={(val) => {
          serverDirtyRef.current = true;
          setDisplayNameDraft(val);
        }}
        onApplyAndRestartServer={() => void executeToggleServer(true)}
        discoveryMode={discoveryMode}
        manualUrl={manualUrl}
        expectedPubKeyFp={expectedPubKeyFp}
        registryUrl={registryUrl}
        inFlightRef={inFlightRef}
        mountedRef={mountedRef}
        onDiscoveryModeChange={(val) => {
          clientDirtyRef.current = true;
          setDiscoveryMode(val);
        }}
        onManualUrlChange={(val) => {
          clientDirtyRef.current = true;
          setManualUrl(val);
        }}
        onExpectedPubKeyFpChange={(val) => {
          clientDirtyRef.current = true;
          setExpectedPubKeyFp(val);
        }}
        onRegistryUrlChange={(val) => {
          clientDirtyRef.current = true;
          setRegistryUrl(val);
        }}
        validateClientDraft={validateControlConnectionDraft}
        callUiTool={callUiTool}
        onStateUpdated={onStateUpdated}
        onClientSavedSuccess={() => {
          clientDirtyRef.current = false;
        }}
        formatControlFailureMessage={formatControlFailureMessage}
      />
    </div>
  );
}
