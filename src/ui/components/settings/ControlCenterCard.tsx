import * as React from 'react';
import { Check, Copy, KeyRound, Play, RefreshCw, Server, Square, Trash2 } from 'lucide-react';
import type { AppState, ControlRuntimeSummary, PairedPeerItem, SubscriptionConfig } from '@/types';
import { copyTextToClipboard } from '@/lib/utils';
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
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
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

export interface ActivePairingState {
  pairingCode: string;
  voucherId: string;
  url: string;
  candidateUrls: string[];
  expiresAt: number;
  switchedUrl?: boolean;
}

export interface ControlCenterCardProps {
  baseId: string;
  open: boolean;
  isOffline: boolean;
  isReadonly: boolean;
  canEditLocalConnection?: boolean;
  isThinClient: boolean;
  isCenterRunning: boolean;
  controlRuntime: ControlRuntimeSummary | null;
  scope: 'local' | 'lan';
  scopeSyncHint: string;
  toggling: boolean;
  errorMsg: string;
  pairedPeersCount: number;
  subscriptions?: SubscriptionConfig[];
  inFlightRef: React.MutableRefObject<boolean>;
  mountedRef: React.MutableRefObject<boolean>;
  openRef: React.MutableRefObject<boolean>;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onStateUpdated: (next: AppState) => void;
  onScopeChange: (nextScope: 'local' | 'lan') => void;
  onExecuteToggleServer: (enabled: boolean) => Promise<boolean>;
  onClearServerError: () => void;
  onSetServerError: (msg: string) => void;
  formatControlFailureMessage: (res: any, fallback: string) => string;
  formatShortFp: (fp?: string) => string;
}

function formatCountdown(expiresAt: number, nowMs: number): string {
  const sec = Math.max(0, Math.ceil((expiresAt - nowMs) / 1000));
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${String(min).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

export interface AffectedBoundRoleSummary {
  repo: string;
  unit: string;
  role: string;
  memberId?: string;
}

function collectAffectedRolesForNode(
  subscriptions: SubscriptionConfig[] = [],
  targetNodeId?: string
): AffectedBoundRoleSummary[] {
  const cleanNodeId = String(targetNodeId || '').trim();
  if (!cleanNodeId) return [];
  const affected: AffectedBoundRoleSummary[] = [];
  for (const sub of Array.isArray(subscriptions) ? subscriptions : []) {
    if (!sub || typeof sub !== 'object') continue;
    const repo = String(sub.repo || '').trim();
    const role = String(sub.role || '').trim();
    const subNodeId = String(sub.nodeId || '').trim();
    if (sub.routeMode === 'pool') {
      for (const m of Array.isArray(sub.poolMembers) ? sub.poolMembers : []) {
        if (!m || typeof m !== 'object') continue;
        const isBound = m.windowBound === true || Boolean(String(m.conversationId || '').trim());
        const effectiveNodeId = String(m.boundNodeId || m.nodeId || subNodeId).trim();
        if (m.windowMode !== 'ephemeral' && isBound && effectiveNodeId === cleanNodeId) {
          affected.push({
            repo,
            unit: String(m.unit || sub.unit || '').trim(),
            role,
            ...(m.memberId ? { memberId: String(m.memberId).trim() } : {}),
          });
        }
      }
      continue;
    }
    if (sub.routeMode === 'ephemeral') continue;
    const isBound = sub.windowBound === true || Boolean(String(sub.conversationId || '').trim());
    const effectiveNodeId = String(sub.boundNodeId || subNodeId).trim();
    if (isBound && effectiveNodeId === cleanNodeId) {
      affected.push({
        repo,
        unit: String(sub.unit || '').trim(),
        role,
      });
    }
  }
  return affected;
}

function formatAffectedRolesSummary(roles: AffectedBoundRoleSummary[], totalCount = roles.length): string {
  const labels = roles
    .slice(0, 4)
    .map((r) => (r.repo ? `${r.repo} / ${r.unit || r.role}` : r.unit || r.role))
    .filter(Boolean);
  if (labels.length === 0) return '';
  return `${labels.join('、')}${totalCount > 4 ? ` 等共 ${totalCount} 项` : ''}`;
}

export function ControlCenterCard({
  baseId,
  open,
  isOffline,
  isReadonly,
  canEditLocalConnection,
  isThinClient,
  isCenterRunning,
  controlRuntime,
  scope,
  scopeSyncHint,
  toggling,
  errorMsg,
  pairedPeersCount,
  subscriptions = [],
  inFlightRef,
  mountedRef,
  openRef,
  callUiTool,
  onStateUpdated,
  onScopeChange,
  onExecuteToggleServer,
  onClearServerError,
  onSetServerError,
  formatControlFailureMessage,
  formatShortFp,
}: ControlCenterCardProps) {
  const { toast } = useToast();
  const canEditLocal = canEditLocalConnection ?? !isReadonly;
  const [activePair, setActivePair] = React.useState<ActivePairingState | null>(null);
  const [pairLoading, setPairLoading] = React.useState(false);
  const [pairNotice, setPairNotice] = React.useState('');
  const [nowMs, setNowMs] = React.useState(() => Date.now());
  const [copied, setCopied] = React.useState(false);
  const [copyError, setCopyError] = React.useState('');

  const [peers, setPeers] = React.useState<PairedPeerItem[]>([]);
  const [peersLoading, setPeersLoading] = React.useState(false);
  const [peersError, setPeersError] = React.useState('');
  const [revokingNodeId, setRevokingNodeId] = React.useState('');
  const [thinClientConfirmOpen, setThinClientConfirmOpen] = React.useState(false);
  const [revokeTarget, setRevokeTarget] = React.useState<PairedPeerItem | null>(null);

  const copiedTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const pairCodeInputRef = React.useRef<HTMLInputElement | null>(null);
  const peersReqSeqRef = React.useRef(0);
  const suppressedPeersCountRef = React.useRef<number | null>(null);

  const previewAffectedRoles = React.useMemo(
    () => collectAffectedRolesForNode(subscriptions, revokeTarget?.nodeId),
    [subscriptions, revokeTarget?.nodeId]
  );

  React.useEffect(() => {
    setCopied(false);
    setCopyError('');
  }, [activePair?.voucherId, activePair?.pairingCode]);

  React.useEffect(() => {
    if (!open || !isCenterRunning) {
      setActivePair(null);
      setPairNotice('');
      setRevokeTarget(null);
    }
    if (!open) {
      setThinClientConfirmOpen(false);
    }
  }, [open, isCenterRunning]);

  React.useEffect(() => {
    return () => {
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  React.useEffect(() => {
    if (!open || !isCenterRunning || !activePair) return;
    const syncTick = () => {
      const now = Date.now();
      setNowMs(now);
      if (now >= activePair.expiresAt) {
        setActivePair(null);
        setPairNotice('配对码已过期，请重新生成。');
      }
    };
    syncTick();
    const timer = setInterval(syncTick, 1000);
    return () => clearInterval(timer);
  }, [open, isCenterRunning, activePair?.expiresAt, activePair?.voucherId]);

  const fetchPeersList = React.useCallback(async () => {
    if (!openRef.current || isOffline || isThinClient || !isCenterRunning) return;
    const seq = ++peersReqSeqRef.current;
    setPeersLoading(true);
    setPeersError('');
    try {
      const res = await callUiTool('ui_control_peers_list', {});
      if (!mountedRef.current || !openRef.current || seq !== peersReqSeqRef.current) return;
      if (res?.ok === false) {
        setPeersError(formatControlFailureMessage(res, '加载已配对设备失败'));
        return;
      }
      setPeers(Array.isArray(res?.peers) ? res.peers : []);
    } catch (err: any) {
      if (!mountedRef.current || !openRef.current || seq !== peersReqSeqRef.current) return;
      setPeersError(err?.message || '加载已配对设备失败');
    } finally {
      if (mountedRef.current && seq === peersReqSeqRef.current) {
        setPeersLoading(false);
      }
    }
  }, [callUiTool, formatControlFailureMessage, isCenterRunning, isOffline, isThinClient, mountedRef, openRef]);

  React.useEffect(() => {
    if (!open || isOffline || isThinClient || !isCenterRunning) {
      suppressedPeersCountRef.current = null;
      setPeers([]);
      setPeersError('');
      return;
    }
    if (suppressedPeersCountRef.current !== null) {
      const target = suppressedPeersCountRef.current;
      suppressedPeersCountRef.current = null;
      if (target === pairedPeersCount) return;
    }
    void fetchPeersList();
  }, [open, isOffline, isThinClient, isCenterRunning, pairedPeersCount, controlRuntime?.url, fetchPeersList]);

  const handleRequestStart = () => {
    if (!canEditLocal || inFlightRef.current) return;
    if (isThinClient && !isOffline) {
      setThinClientConfirmOpen(true);
      return;
    }
    void onExecuteToggleServer(true);
  };

  const handleStopServer = async () => {
    const ok = await onExecuteToggleServer(false);
    if (ok && mountedRef.current) {
      setActivePair(null);
      setPairNotice('');
    }
  };

  const handleCreatePairCode = async (overrideUrl?: string) => {
    if (isReadonly || isThinClient || !isCenterRunning || inFlightRef.current) return;
    inFlightRef.current = true;
    setPairLoading(true);
    onClearServerError();
    setPairNotice('');
    try {
      const res = await callUiTool('ui_control_pair_create', overrideUrl ? { url: overrideUrl } : {});
      if (!mountedRef.current || !openRef.current) return;
      if (res?.state) onStateUpdated(res.state);
      if (res?.ok === false) {
        onSetServerError(formatControlFailureMessage(res, '生成配对码失败'));
        return;
      }
      setActivePair({
        pairingCode: String(res.pairingCode || ''),
        voucherId: String(res.voucherId || ''),
        url: String(res.url || ''),
        candidateUrls: Array.isArray(res.candidateUrls) ? res.candidateUrls : [],
        expiresAt: Number(res.expiresAt || Date.now() + 300_000),
        switchedUrl: Boolean(overrideUrl),
      });
    } catch (err: any) {
      if (!mountedRef.current) return;
      onSetServerError(err?.message || '生成配对码失败');
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setPairLoading(false);
    }
  };

  const handleRevokePeer = async (nodeId: string) => {
    if (isReadonly || isThinClient || !isCenterRunning || inFlightRef.current) return;
    inFlightRef.current = true;
    setRevokingNodeId(nodeId);
    onClearServerError();
    try {
      const res = await callUiTool('ui_control_peers_revoke', { nodeId });
      if (!mountedRef.current) return;
      if (res?.state) {
        if (
          res?.ok !== false &&
          typeof res.state.pairedPeersCount === 'number' &&
          res.state.pairedPeersCount !== pairedPeersCount
        ) {
          suppressedPeersCountRef.current = res.state.pairedPeersCount;
        }
        onStateUpdated(res.state);
      }
      if (res?.ok === false) {
        onSetServerError(formatControlFailureMessage(res, '撤销已配对设备失败'));
        return;
      }
      const serverAffectedRoles: AffectedBoundRoleSummary[] = Array.isArray(res?.affectedRoles)
        ? res.affectedRoles
        : [];
      const affectedCount =
        typeof res?.affectedBoundCount === 'number'
          ? res.affectedBoundCount
          : serverAffectedRoles.length;
      const affectedSummary = formatAffectedRolesSummary(serverAffectedRoles, affectedCount);
      const affectedHint =
        affectedCount > 0
          ? `名下仍有 ${affectedCount} 个已绑定角色${affectedSummary ? `（${affectedSummary}）` : ''}，撤销不会自动解绑，请前往工位详情二次确认解绑。`
          : '';
      if (res?.status === 'already_revoked') {
        toast({
          title: '该设备此前已被撤销',
          description: affectedHint
            ? `状态已刷新（未再次轮换盐值）；${affectedHint}`
            : '状态已刷新（未再次轮换盐值）',
        });
      } else {
        const saltPart =
          res?.saltEpoch !== undefined ? `集群盐值已轮换至 saltEpoch ${res.saltEpoch}` : '';
        const descParts = [saltPart, affectedHint].filter(Boolean);
        toast({
          title: '已撤销配对设备',
          description: descParts.length > 0 ? descParts.join('；') : undefined,
        });
      }
      inFlightRef.current = false;
      await fetchPeersList();
    } catch (err: any) {
      if (!mountedRef.current) return;
      onSetServerError(err?.message || '撤销已配对设备失败');
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setRevokingNodeId('');
    }
  };

  const handleCopyPairingCode = async () => {
    if (!activePair?.pairingCode) return;
    setCopyError('');
    try {
      await copyTextToClipboard(activePair.pairingCode);
      if (!mountedRef.current) return;
      setCopied(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null;
        if (mountedRef.current) setCopied(false);
      }, 2000);
      toast({ title: '配对码已复制' });
    } catch (err: any) {
      if (!mountedRef.current) return;
      setCopied(false);
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
      const inputEl = pairCodeInputRef.current;
      if (inputEl) {
        inputEl.focus?.();
        inputEl.select?.();
        inputEl.setSelectionRange?.(0, activePair.pairingCode.length);
      }
      const rawMessage = err instanceof Error && err.message ? err.message.trim() : '';
      const rawDetail =
        rawMessage && rawMessage !== '复制失败' ? rawMessage.replace(/^复制失败[：:]\s*/, '') : '';
      const safeDetail = rawDetail.replace(/gtd-pair:\/\/v1\/[A-Za-z0-9_-]{8,}/gi, '[REDACTED]').trim();
      const baseMsg = '自动复制失败，已为您选中下方配对码，请按 Cmd+C（或 Ctrl+C）手动复制';
      const fallbackMsg = safeDetail ? `${baseMsg}（${safeDetail}）` : baseMsg;
      setCopyError(fallbackMsg);
      toast({
        variant: 'destructive',
        title: '复制配对码失败',
        description: fallbackMsg,
      });
    }
  };

  return (
    <>
      <Card>
        <CardHeader className="pb-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <Server className="h-3.5 w-3.5 shrink-0 text-primary" />
              <CardTitle className="text-xs">作为 Control 中心（本端托管）</CardTitle>
            </div>
            {isCenterRunning ? (
              <Badge variant="success">运行中</Badge>
            ) : (
              <Badge variant="secondary">未启动</Badge>
            )}
          </div>
          <CardDescription className="text-[11px]">
            {isCenterRunning
              ? '本机已作为 Control 中心监听请求，可生成全局宿主一次性配对码供其他设备接入（覆盖本中心全部托管仓库，数据仍按 scopeKey 隔离）。'
              : '默认一键启动即可作为中心协调其他设备；局域网设备接入请选择 0.0.0.0。'}
          </CardDescription>
        </CardHeader>

        <CardContent className="space-y-3">
          {errorMsg && (
            <Alert variant="destructive" className="py-2">
              <AlertDescription className="text-[11px] [overflow-wrap:anywhere]">
                {errorMsg}
              </AlertDescription>
            </Alert>
          )}

          {!isCenterRunning ? (
            <div className="space-y-2.5">
              <div className="space-y-1">
                <Label htmlFor={`${baseId}-center-scope`}>监听范围</Label>
                <Select
                  value={scope}
                  disabled={!canEditLocal || toggling}
                  onValueChange={(val) => onScopeChange(val === 'lan' ? 'lan' : 'local')}
                >
                  <SelectTrigger
                    id={`${baseId}-center-scope`}
                    disabled={!canEditLocal || toggling}
                    className="w-full min-w-0"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="local">仅本机多宿主 (127.0.0.1)</SelectItem>
                    <SelectItem value="lan">允许局域网设备 (0.0.0.0)</SelectItem>
                  </SelectContent>
                </Select>
                {scopeSyncHint && (
                  <p className="text-[10px] text-muted-foreground [overflow-wrap:anywhere]">
                    {scopeSyncHint}
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[10px] text-muted-foreground">
                  {isThinClient && isOffline
                    ? '将清除失效远程绑定并启动本机 Control 中心。'
                    : isThinClient
                      ? '当前已接入远程 Center，启动前将确认断开现有连接。'
                      : '自动生成本机节点证书与集群身份'}
                </span>
                <Button
                  type="button"
                  size="sm"
                  disabled={!canEditLocal || toggling}
                  onClick={handleRequestStart}
                  className="shrink-0"
                >
                  {toggling ? <Spinner className="h-3 w-3" /> : <Play className="h-3 w-3" />}
                  <span>{toggling ? '启动中...' : '一键启动 Control 中心'}</span>
                </Button>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="space-y-1.5 rounded-md border border-border bg-muted/30 p-2.5 text-[11px]">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="font-mono font-medium [overflow-wrap:anywhere]">
                    {controlRuntime?.url || '-'}
                  </span>
                  <div className="flex flex-wrap items-center gap-1">
                    {controlRuntime?.mode && (
                      <Badge variant="outline" className="font-mono text-[10px]">
                        {controlRuntime.mode}
                      </Badge>
                    )}
                    {controlRuntime?.pubKeyFp && (
                      <Badge variant="secondary" className="font-mono text-[10px]">
                        FP: {formatShortFp(controlRuntime.pubKeyFp)}
                      </Badge>
                    )}
                  </div>
                </div>
                {controlRuntime?.displayName && (
                  <div className="text-[10px] text-muted-foreground [overflow-wrap:anywhere]">
                    节点名称: {controlRuntime.displayName}
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={isReadonly || pairLoading || toggling}
                  onClick={() => void handleCreatePairCode()}
                >
                  {pairLoading ? <Spinner className="h-3 w-3" /> : <KeyRound className="h-3 w-3" />}
                  <span>{pairLoading ? '生成中...' : activePair ? '重新生成配对码' : '生成配对码'}</span>
                </Button>

                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={isReadonly || toggling || pairLoading}
                  onClick={() => void handleStopServer()}
                >
                  {toggling ? <Spinner className="h-3 w-3" /> : <Square className="h-3 w-3" />}
                  <span>{toggling ? '停止中...' : '停止'}</span>
                </Button>
              </div>

              {pairNotice && !activePair && (
                <p className="text-[11px] text-amber-600 dark:text-amber-400 [overflow-wrap:anywhere]">
                  {pairNotice}
                </p>
              )}

              {activePair && (
                <div className="space-y-2 rounded-md border border-border p-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className="text-[11px] font-medium">全局宿主配对码（5 分钟有效）</span>
                    <Badge variant="info" className="font-mono text-[10px]">
                      剩余 {formatCountdown(activePair.expiresAt, nowMs)}
                    </Badge>
                  </div>
                  <p className="text-[10px] text-muted-foreground">
                    一次配对覆盖本中心全部托管仓库；各仓库数据仍按 scopeKey 严格隔离。
                  </p>

                  {activePair.switchedUrl && (
                    <p className="text-[10px] text-sky-700 dark:text-sky-300">
                      已按新地址生成新配对码，旧码不再显示。
                    </p>
                  )}

                  {activePair.candidateUrls.length > 1 ? (
                    <div className="space-y-1">
                      <Label htmlFor={`${baseId}-candidate-url`} className="text-[11px]">
                        网卡广播地址
                      </Label>
                      <Select
                        value={activePair.url}
                        disabled={isReadonly || pairLoading}
                        onValueChange={(nextUrl) => {
                          if (nextUrl && nextUrl !== activePair.url) {
                            void handleCreatePairCode(nextUrl);
                          }
                        }}
                      >
                        <SelectTrigger
                          id={`${baseId}-candidate-url`}
                          disabled={isReadonly || pairLoading}
                          className="h-7 w-full min-w-0 font-mono text-[11px]"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {activePair.candidateUrls.map((candidate) => (
                            <SelectItem key={candidate} value={candidate} className="font-mono text-[11px]">
                              {candidate}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  ) : (
                    <div className="font-mono text-[10px] text-muted-foreground [overflow-wrap:anywhere]">
                      目标地址: {activePair.url}
                    </div>
                  )}

                  {copyError && (
                    <Alert variant="warning" className="py-1.5">
                      <AlertDescription className="text-[11px] [overflow-wrap:anywhere]">
                        {copyError}
                      </AlertDescription>
                    </Alert>
                  )}

                  <div className="flex items-center gap-1.5">
                    <Input
                      ref={pairCodeInputRef}
                      readOnly
                      value={activePair.pairingCode}
                      aria-label="全局宿主配对码"
                      aria-invalid={Boolean(copyError)}
                      onFocus={(e) => e.currentTarget.select()}
                      className={`h-7 min-w-0 flex-1 font-mono text-[11px] ${
                        copyError ? 'border-amber-500 ring-2 ring-amber-500/40 focus-visible:ring-amber-500' : ''
                      }`}
                    />
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => void handleCopyPairingCode()}
                      className="shrink-0"
                    >
                      {copied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
                      <span>{copied ? '已复制' : '复制'}</span>
                    </Button>
                  </div>
                  <p className="text-[10px] text-muted-foreground">
                    若宿主限制自动复制，可点击输入框全选后按 Cmd+C 手动复制。
                  </p>
                </div>
              )}

              <Separator />

              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] font-medium">已配对设备 ({peers.length})</span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={isOffline || peersLoading}
                    onClick={() => void fetchPeersList()}
                    className="h-6 px-1.5"
                  >
                    <RefreshCw className={`h-3 w-3 ${peersLoading ? 'animate-spin' : ''}`} />
                    <span>刷新</span>
                  </Button>
                </div>

                {peersError && (
                  <Alert variant="destructive" className="py-1.5">
                    <AlertDescription className="text-[11px] [overflow-wrap:anywhere]">
                      {peersError}
                    </AlertDescription>
                  </Alert>
                )}

                {peers.length === 0 ? (
                  <p className="text-[11px] text-muted-foreground">
                    {peersLoading
                      ? '正在加载已配对设备...'
                      : '暂无已配对设备，点击上方「生成配对码」接入新设备。'}
                  </p>
                ) : (
                  <div className="space-y-1.5">
                    {peers.map((peer) => {
                      const isRevoked = Boolean(peer.revokedAt);
                      return (
                        <div
                          key={peer.nodeId}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-2.5 py-2"
                        >
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="truncate font-medium">
                                {peer.displayName || '未命名设备'}
                              </span>
                              <Badge variant="outline" className="font-mono text-[10px]">
                                {peer.locality}
                              </Badge>
                              <Badge variant={isRevoked ? 'secondary' : 'success'} className="text-[10px]">
                                {isRevoked ? '已撤销' : '已配对'}
                              </Badge>
                            </div>
                            <div className="font-mono text-[10px] text-muted-foreground [overflow-wrap:anywhere]">
                              {formatShortFp(peer.nodeId)}
                            </div>
                          </div>
                          {!isRevoked && (
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={isReadonly || revokingNodeId === peer.nodeId}
                              onClick={() => setRevokeTarget(peer)}
                              className="shrink-0 text-destructive hover:text-destructive"
                            >
                              {revokingNodeId === peer.nodeId ? (
                                <Spinner className="h-3 w-3" />
                              ) : (
                                <Trash2 className="h-3 w-3" />
                              )}
                              <span>撤销</span>
                            </Button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      <AlertDialog open={thinClientConfirmOpen} onOpenChange={setThinClientConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认切换为本机 Control 中心？</AlertDialogTitle>
            <AlertDialogDescription>
              启动本机 Control 中心将断开当前已接入的远程 Center，并清空本地远程连接目标地址（保留当前发现模式与 Registry 地址）。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setThinClientConfirmOpen(false);
                void onExecuteToggleServer(true);
              }}
            >
              确认断开并启动
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={Boolean(revokeTarget)} onOpenChange={(next) => !next && setRevokeTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认撤销已配对设备？</AlertDialogTitle>
            <AlertDialogDescription>
              撤销「{revokeTarget?.displayName || formatShortFp(revokeTarget?.nodeId)}」后，该设备将立即失去集群访问权限，且集群盐值（saltEpoch）将轮换。撤销后，对方端仍会保留原连接配置并在下次启动时提示 PEER_REVOKED，需在对方端重新配对或断开返回单机。
            </AlertDialogDescription>
            {previewAffectedRoles.length > 0 && (
              <Alert variant="warning" className="mt-2 py-2 text-left">
                <AlertDescription className="space-y-1 text-[11px] [overflow-wrap:anywhere]">
                  <div className="font-medium">
                    该设备名下仍有 {previewAffectedRoles.length} 个已绑定角色或池成员：
                    {formatAffectedRolesSummary(previewAffectedRoles)}
                  </div>
                  <div>
                    撤销不会自动解绑角色；撤销后请前往对应工位详情二次确认解绑，再改绑其他端。
                  </div>
                </AlertDescription>
              </Alert>
            )}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (revokeTarget) {
                  const id = revokeTarget.nodeId;
                  setRevokeTarget(null);
                  void handleRevokePeer(id);
                }
              }}
            >
              确认撤销
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
