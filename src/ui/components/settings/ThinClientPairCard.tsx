import * as React from 'react';
import { AlertTriangle, Eye, EyeOff, Link2, Pencil, RefreshCw, Unplug, X } from 'lucide-react';
import type { AppState } from '@/types';
import { isControlRevokedOfflineReason } from '../ControlStatusBanner';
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
import { Spinner } from '@/components/ui/spinner';
import { useToast } from '@/components/ui/toaster';

export interface PendingPairResume {
  url: string;
  pubKeyFp: string;
  centerNodeId: string;
  controlEpoch: number;
  centerDisplayName: string;
}

export interface MissingReposConfirmation {
  url: string;
  pubKeyFp: string;
  controlEpoch: number;
  centerNodeId: string;
  centerDisplayName: string;
  missingScopeKeys: string[];
  missingCount: number;
  confirmError: string;
}

export interface ThinClientPairCardProps {
  baseId: string;
  open: boolean;
  isOffline: boolean;
  isReadonly: boolean;
  canEditLocalConnection?: boolean;
  isThinClient: boolean;
  isCenterRunning?: boolean;
  localCenterStartedSeq?: number;
  centerNodeId: string;
  expectedPubKeyFp?: string;
  offlineReason?: string;
  inFlightRef: React.MutableRefObject<boolean>;
  mountedRef: React.MutableRefObject<boolean>;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onStateUpdated: (next: AppState) => void;
  onPairSuccess: (res: any) => Promise<void>;
  onDisconnectSuccess: () => void;
  formatControlFailureMessage: (res: any, fallback: string) => string;
  sanitizeMessageSecret: (msg: string, secret: string) => string;
  formatShortFp: (fp?: string) => string;
}

const PAIRING_CODE_PREFIX = 'gtd-pair://v1/';
export const MAX_PAIRING_CODE_BYTES = 2048;

/**
 * Inspect trimmed pairing code input for common paste/corruption defects without echoing the secret.
 */
export function diagnosePairingCodeInput(trimmed: string, isPlaintext = false): string | null {
  if (!trimmed) {
    return '请先粘贴 Center 生成的配对码';
  }
  const firstPrefixIdx = trimmed.indexOf(PAIRING_CODE_PREFIX);
  if (
    firstPrefixIdx !== -1 &&
    trimmed.indexOf(PAIRING_CODE_PREFIX, firstPrefixIdx + PAIRING_CODE_PREFIX.length) !== -1
  ) {
    return '检测到包含多段配对码（出现多个 gtd-pair://v1/），请清空后仅粘贴一次最新的配对码';
  }
  const inspectOrClearCopy = isPlaintext
    ? '请检查上方明文内容或清空后重新复制'
    : '请点击眼睛图标排查或清空后重新复制';
  const inspectOrClearPaste = isPlaintext
    ? '请检查上方明文内容或清空后重新粘贴'
    : '请点击眼睛图标排查或清空后重新粘贴';
  if (trimmed.includes('\u00b7')) {
    return `配对码中包含非法中点符号（U+00B7），${inspectOrClearCopy}`;
  }
  if (/[\r\n]/.test(trimmed)) {
    return `配对码中包含换行符（可能误粘贴了多行内容），${inspectOrClearPaste}`;
  }
  if (/\s/.test(trimmed)) {
    return `配对码中包含内部空格或制表符（可能混入了多余文本），${inspectOrClearPaste}`;
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return '配对码中包含非法控制字符，请清空后重新复制粘贴';
  }
  if (new TextEncoder().encode(trimmed).length > MAX_PAIRING_CODE_BYTES) {
    return `配对码长度超过 ${MAX_PAIRING_CODE_BYTES} 字节上限（可能误粘贴了其他内容），请清空后重新粘贴`;
  }
  if (!trimmed.startsWith(PAIRING_CODE_PREFIX)) {
    return '配对码格式无效：必须以 gtd-pair://v1/ 开头，请确认复制了完整配对码';
  }
  return null;
}

/**
 * Map pairing errors (including English decodePairingCode messages) to actionable Chinese hints without echoing secrets.
 */
export function formatPairingCodeFailure(
  rawError: string,
  submittedInput: string,
  sanitizeMessageSecret: (msg: string, secret: string) => string,
  isPlaintext = false
): string {
  const safeRaw = sanitizeMessageSecret(rawError, submittedInput);
  if (/Invalid pairing code:/i.test(safeRaw)) {
    const inputDiag = diagnosePairingCodeInput(submittedInput, isPlaintext);
    if (inputDiag) return inputDiag;
    if (/forbidden whitespace or control characters/i.test(safeRaw)) {
      return isPlaintext
        ? '配对码包含非法空白字符、换行、控制字符或中点符号（U+00B7），请检查上方明文内容或清空后重新粘贴'
        : '配对码包含非法空白字符、换行、控制字符或中点符号（U+00B7），请点击眼睛图标排查或清空后重新粘贴';
    }
    if (/expected gtd-pair:\/\/v1\/ prefix/i.test(safeRaw)) {
      return '配对码格式无效：必须以 gtd-pair://v1/ 开头，请确认复制了完整配对码';
    }
    const exceedsMatch = safeRaw.match(/exceeds (\d+) UTF-8 bytes/i);
    if (exceedsMatch) {
      const limitBytes = Number(exceedsMatch[1]) || MAX_PAIRING_CODE_BYTES;
      return `配对码长度超过 ${limitBytes} 字节上限（可能误粘贴了其他内容），请清空后重新粘贴`;
    }
    if (/malformed unpadded base64url|non-canonical base64url/i.test(safeRaw)) {
      return '配对码载荷编码损坏（非标准 Base64URL），请确认复制完整且未截断，或重新生成配对码';
    }
    if (/invalid UTF-8|malformed JSON|payload must be a JSON object|unsupported payload field|unsupported version/i.test(safeRaw)) {
      return '配对码内容解析失败或版本不受支持，请在 Center 重新生成最新配对码';
    }
    if (/wildcard listen host/i.test(safeRaw)) {
      return '配对码中的 Center 地址无效（禁止通配符监听地址），请在 Center 切换具体网卡地址后重新生成';
    }
    if (/malformed url|url must not|url is required|pubKeyFp is required/i.test(safeRaw)) {
      return '配对码缺少有效的 Center 地址或公钥指纹，请在 Center 重新生成配对码';
    }
    return isPlaintext
      ? '配对码校验未通过，请检查上方明文内容或清空后在 Center 重新生成'
      : '配对码校验未通过，请点击眼睛图标检查内容或清空后在 Center 重新生成';
  }
  return safeRaw;
}

export function ThinClientPairCard({
  baseId,
  open,
  isOffline,
  isReadonly,
  canEditLocalConnection,
  isThinClient,
  isCenterRunning = false,
  localCenterStartedSeq = 0,
  centerNodeId,
  expectedPubKeyFp = '',
  offlineReason = '',
  inFlightRef,
  mountedRef,
  callUiTool,
  onStateUpdated,
  onPairSuccess,
  onDisconnectSuccess,
  formatControlFailureMessage,
  sanitizeMessageSecret,
  formatShortFp,
}: ThinClientPairCardProps) {
  const { toast } = useToast();
  const canEditLocal = canEditLocalConnection ?? !isReadonly;
  const [pairingCode, setPairingCode] = React.useState('');
  const [showPairingCode, setShowPairingCode] = React.useState(false);
  const [editingPairCode, setEditingPairCode] = React.useState(false);
  const [pairing, setPairing] = React.useState(false);
  const [resuming, setResuming] = React.useState(false);
  const [disconnecting, setDisconnecting] = React.useState(false);
  const [errorMsg, setErrorMsg] = React.useState('');
  const [pendingResume, setPendingResume] = React.useState<PendingPairResume | null>(null);
  const [missingReposConfirm, setMissingReposConfirm] = React.useState<MissingReposConfirmation | null>(
    null
  );
  const [confirmingMissingRepos, setConfirmingMissingRepos] = React.useState(false);
  const [disconnectOpen, setDisconnectOpen] = React.useState(false);
  const pairingInputRef = React.useRef<HTMLInputElement | null>(null);
  const prevCenterRunningRef = React.useRef(isCenterRunning);
  const prevIsThinClientRef = React.useRef(isThinClient);
  const isRevokedOffline = isControlRevokedOfflineReason(offlineReason);
  const prevRevokedOfflineRef = React.useRef(isRevokedOffline);
  const showPairForm =
    !isThinClient || editingPairCode || Boolean(pendingResume) || isRevokedOffline;
  const actionDisabled = !canEditLocal || pairing || resuming || disconnecting;

  React.useEffect(() => {
    if (!open) {
      setPairingCode('');
      setShowPairingCode(false);
      setEditingPairCode(false);
      setErrorMsg('');
      setPendingResume(null);
      setMissingReposConfirm(null);
      setDisconnectOpen(false);
    }
  }, [open]);

  React.useEffect(() => {
    const prev = prevIsThinClientRef.current;
    prevIsThinClientRef.current = isThinClient;
    if (!isThinClient) {
      setDisconnectOpen(false);
      setEditingPairCode(false);
    }
    if (prev !== isThinClient) {
      setPairingCode('');
      setShowPairingCode(false);
      setErrorMsg('');
      setPendingResume(null);
      setMissingReposConfirm(null);
    }
  }, [isThinClient]);

  React.useEffect(() => {
    const prev = prevRevokedOfflineRef.current;
    prevRevokedOfflineRef.current = isRevokedOffline;
    if (prev && !isRevokedOffline) {
      setEditingPairCode(false);
    }
  }, [isRevokedOffline]);

  React.useEffect(() => {
    if (!showPairForm) {
      setPairingCode('');
      setShowPairingCode(false);
      setErrorMsg('');
    }
  }, [showPairForm]);

  React.useEffect(() => {
    if (open && editingPairCode) {
      pairingInputRef.current?.focus?.();
    }
  }, [open, editingPairCode]);

  React.useEffect(() => {
    if (localCenterStartedSeq > 0) {
      setPairingCode('');
      setShowPairingCode(false);
      setEditingPairCode(false);
      setPendingResume(null);
      setMissingReposConfirm(null);
    }
  }, [localCenterStartedSeq]);

  React.useEffect(() => {
    if (isCenterRunning && !prevCenterRunningRef.current) {
      setPairingCode('');
      setShowPairingCode(false);
      setEditingPairCode(false);
      setPendingResume(null);
      setMissingReposConfirm(null);
    }
    prevCenterRunningRef.current = isCenterRunning;
  }, [isCenterRunning]);

  const buildPendingResume = (res: any, fallback?: PendingPairResume | null): PendingPairResume | null => {
    const url = String(res?.url || fallback?.url || '').trim();
    const pubKeyFp = String(res?.pubKeyFp || fallback?.pubKeyFp || '').trim();
    if (!url || !pubKeyFp) return null;
    return {
      url,
      pubKeyFp,
      centerNodeId: String(res?.centerNodeId || fallback?.centerNodeId || ''),
      controlEpoch: Number(res?.controlEpoch || fallback?.controlEpoch || 1),
      centerDisplayName: String(res?.centerDisplayName || fallback?.centerDisplayName || ''),
    };
  };

  const applyPairAcceptedOutcome = async (
    res: any,
    submittedSecret = '',
    resumeFallback: PendingPairResume | null = null
  ) => {
    if (res?.pairingAccepted === true) {
      setPairingCode('');
      setShowPairingCode(false);
      const nextResume = buildPendingResume(res, resumeFallback);
      if (nextResume) setPendingResume(nextResume);
    }

    if (res?.ok === true) {
      setPairingCode('');
      setShowPairingCode(false);
      setEditingPairCode(false);
      setErrorMsg('');
      setPendingResume(null);
      setMissingReposConfirm(null);
      await onPairSuccess(res);
      toast({ title: '已配对并接入 Control 中心' });
      return;
    }

    if (res?.code === 'MISSING_REPOS_ON_CENTER') {
      setErrorMsg('');
      const missingList = Array.isArray(res.missingScopeKeys) ? res.missingScopeKeys : [];
      const resolvedResume = buildPendingResume(res, resumeFallback);
      setMissingReposConfirm({
        url: resolvedResume?.url || String(res.url || ''),
        pubKeyFp: resolvedResume?.pubKeyFp || String(res.pubKeyFp || ''),
        controlEpoch: resolvedResume?.controlEpoch || Number(res.controlEpoch || 1),
        centerNodeId: resolvedResume?.centerNodeId || String(res.centerNodeId || ''),
        centerDisplayName: resolvedResume?.centerDisplayName || String(res.centerDisplayName || ''),
        missingScopeKeys: missingList,
        missingCount: Number(res.missingCount ?? missingList.length),
        confirmError: '',
      });
      return;
    }

    const code = String(res?.code || '').trim();
    if (resumeFallback && (code === 'PEER_REVOKED' || code === 'NODE_NOT_PAIRED' || res?.pairingAccepted === false)) {
      setPendingResume(null);
      setMissingReposConfirm(null);
      setErrorMsg(
        `当前节点已被 Center 撤销或未完成配对（${code || 'NODE_NOT_PAIRED'}），已清除待续接状态，请在 Center 重新生成配对码后再次配对。`
      );
      return;
    }

    const rawErr = formatControlFailureMessage(res, '配对接入失败');
    setErrorMsg(formatPairingCodeFailure(rawErr, submittedSecret, sanitizeMessageSecret, showPairingCode));
  };

  const handlePairSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEditLocal || inFlightRef.current) return;
    const trimmed = pairingCode.trim();
    const localDiag = diagnosePairingCodeInput(trimmed, showPairingCode);
    if (localDiag) {
      setErrorMsg(localDiag);
      return;
    }
    inFlightRef.current = true;
    setPairing(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_control_pair_accept', { pairingCode: trimmed });
      if (!mountedRef.current) return;
      await applyPairAcceptedOutcome(res, trimmed, null);
    } catch (err: any) {
      if (!mountedRef.current) return;
      setErrorMsg(
        formatPairingCodeFailure(
          err?.message || '配对接入失败',
          trimmed,
          sanitizeMessageSecret,
          showPairingCode
        )
      );
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setPairing(false);
    }
  };

  const handleResumePair = async () => {
    if (!canEditLocal || !pendingResume || inFlightRef.current) return;
    const target = pendingResume;
    inFlightRef.current = true;
    setResuming(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_control_pair_accept', {
        url: target.url,
        pubKeyFp: target.pubKeyFp,
        controlEpoch: target.controlEpoch,
        resumeAfterPair: true,
      });
      if (!mountedRef.current) return;
      await applyPairAcceptedOutcome(res, '', target);
    } catch (err: any) {
      if (!mountedRef.current) return;
      setErrorMsg(sanitizeMessageSecret(err?.message || '续接核对失败，请重试', ''));
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setResuming(false);
    }
  };

  const handleClearPendingResume = () => {
    setPendingResume(null);
    setErrorMsg('');
    pairingInputRef.current?.focus?.();
  };

  const handleConfirmMissingRepos = async () => {
    if (!missingReposConfirm || inFlightRef.current) return;
    inFlightRef.current = true;
    setConfirmingMissingRepos(true);
    setMissingReposConfirm((prev) => (prev ? { ...prev, confirmError: '' } : null));
    try {
      const res = await callUiTool('ui_control_pair_accept', {
        url: missingReposConfirm.url,
        pubKeyFp: missingReposConfirm.pubKeyFp,
        confirmMissingRepos: true,
        controlEpoch: missingReposConfirm.controlEpoch,
      });
      if (!mountedRef.current) return;
      if (res?.ok === true) {
        setPairingCode('');
        setShowPairingCode(false);
        setEditingPairCode(false);
        setErrorMsg('');
        setPendingResume(null);
        setMissingReposConfirm(null);
        await onPairSuccess(res);
        toast({ title: '已配对并接入 Control 中心' });
        return;
      }
      const code = String(res?.code || '').trim();
      if (code === 'PEER_REVOKED' || code === 'NODE_NOT_PAIRED') {
        setPendingResume(null);
      }
      const msg = formatControlFailureMessage(res, '确认切换 Thin Client 失败');
      setMissingReposConfirm((prev) => (prev ? { ...prev, confirmError: msg } : null));
    } catch (err: any) {
      if (!mountedRef.current) return;
      setMissingReposConfirm((prev) =>
        prev ? { ...prev, confirmError: err?.message || '确认切换 Thin Client 失败' } : null
      );
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setConfirmingMissingRepos(false);
    }
  };

  const handleDisconnectThinClient = async () => {
    if (!canEditLocal || !isThinClient || inFlightRef.current) return;
    inFlightRef.current = true;
    setDisconnecting(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_save_config', {
        controlClient: { discoveryMode: 'lan', manualUrl: '', expectedPubKeyFp: '' },
      });
      if (!mountedRef.current) return;
      if (res?.state) onStateUpdated(res.state);
      if (res?.ok === false) {
        setErrorMsg(formatControlFailureMessage(res, '断开 Thin Client 失败'));
        return;
      }
      setDisconnectOpen(false);
      setEditingPairCode(false);
      setPairingCode('');
      setShowPairingCode(false);
      setPendingResume(null);
      setMissingReposConfirm(null);
      onDisconnectSuccess();
      toast({ title: '已断开 Thin Client，返回单机模式' });
    } catch (err: any) {
      if (!mountedRef.current) return;
      setErrorMsg(err?.message || '断开 Thin Client 失败');
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setDisconnecting(false);
    }
  };

  const handleStartEditPairCode = () => {
    if (actionDisabled) return;
    setErrorMsg('');
    setEditingPairCode(true);
  };

  const handleCancelEditPairCode = () => {
    if (actionDisabled) return;
    setEditingPairCode(false);
    setPairingCode('');
    setShowPairingCode(false);
    setErrorMsg('');
  };

  return (
    <>
      <Card>
        <CardHeader className="pb-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <Link2 className="h-3.5 w-3.5 shrink-0 text-primary" />
              <CardTitle className="text-xs">接入其他 Control（Thin Client）</CardTitle>
            </div>
            {isThinClient && (
              <Badge variant={isOffline ? 'warning' : 'success'}>
                {isOffline ? '已绑定（离线）' : '已接入'}
              </Badge>
            )}
          </div>
          <CardDescription className="text-[11px]">
            全局宿主配对，一次接入覆盖 Center 全部托管仓库；各仓库数据仍按 scopeKey 严格隔离。粘贴 Center 生成的单串配对码即可完成证书指纹固定与接入；无需手动填写地址或指纹。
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

          {pendingResume && (
            <Alert variant="warning" className="py-2">
              <AlertTriangle />
              <AlertDescription className="min-w-0 flex-1 space-y-2 text-[11px] [overflow-wrap:anywhere]">
                <div>
                  本机已完成 Center 侧信任注册（
                  {pendingResume.centerDisplayName || formatShortFp(pendingResume.centerNodeId) || pendingResume.url}
                  ），无需去 Center 撤销；可直接继续完成仓库核对并切换，或清除后使用新配对码。
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    disabled={!canEditLocal || pairing || resuming || disconnecting || confirmingMissingRepos}
                    onClick={() => void handleResumePair()}
                    className="shrink-0"
                  >
                    {resuming ? <Spinner className="h-3 w-3" /> : <RefreshCw className="h-3 w-3" />}
                    <span>{resuming ? '续接核对中...' : '继续完成切换'}</span>
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={!canEditLocal || pairing || resuming || disconnecting || confirmingMissingRepos}
                    onClick={handleClearPendingResume}
                    className="shrink-0"
                  >
                    <span>清除并重来</span>
                  </Button>
                </div>
              </AlertDescription>
            </Alert>
          )}

          {!showPairForm ? (
            <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-2.5 py-2">
              <div className="min-w-0 flex-1 space-y-0.5 text-[11px] [overflow-wrap:anywhere]">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono font-medium text-foreground">
                    gtd-pair://已生效
                  </span>
                  {centerNodeId && (
                    <span className="text-muted-foreground">
                      Center: <span className="font-mono">{formatShortFp(centerNodeId)}</span>
                    </span>
                  )}
                </div>
                {expectedPubKeyFp && (
                  <div className="text-[10px] text-muted-foreground">
                    指纹: <span className="font-mono">{formatShortFp(expectedPubKeyFp)}</span>
                  </div>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  type="button"
                  size="icon"
                  variant="outline"
                  aria-label="修改配对码"
                  title="修改配对码"
                  disabled={actionDisabled}
                  onClick={handleStartEditPairCode}
                  className="h-7 w-7 shrink-0"
                >
                  <Pencil className="h-3.5 w-3.5" />
                </Button>
                <Button
                  type="button"
                  size="icon"
                  variant="outline"
                  aria-label="断开 Thin Client"
                  title="断开 Thin Client"
                  disabled={actionDisabled}
                  onClick={() => setDisconnectOpen(true)}
                  className="h-7 w-7 shrink-0"
                >
                  {disconnecting ? (
                    <Spinner className="h-3.5 w-3.5" />
                  ) : (
                    <Unplug className="h-3.5 w-3.5" />
                  )}
                </Button>
              </div>
            </div>
          ) : (
            <form noValidate onSubmit={(e) => void handlePairSubmit(e)} className="space-y-2.5">
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor={`${baseId}-pairing-code`}>粘贴配对码</Label>
                  {isThinClient && editingPairCode && !isRevokedOffline && !pendingResume && (
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label="取消修改配对码"
                      title="取消修改配对码"
                      disabled={actionDisabled}
                      onClick={handleCancelEditPairCode}
                      className="shrink-0"
                    >
                      <X className="h-3.5 w-3.5" />
                    </Button>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  <Input
                    ref={pairingInputRef}
                    id={`${baseId}-pairing-code`}
                    type={showPairingCode ? 'text' : 'password'}
                    autoComplete="off"
                    value={pairingCode}
                    disabled={actionDisabled}
                    onChange={(e) => setPairingCode(e.target.value)}
                    placeholder="gtd-pair://v1/..."
                    className="min-w-0 flex-1 font-mono"
                  />
                  <Button
                    type="button"
                    size="icon"
                    variant="outline"
                    aria-label={showPairingCode ? '隐藏配对码' : '显示配对码'}
                    title={showPairingCode ? '隐藏配对码' : '显示配对码'}
                    aria-pressed={showPairingCode}
                    disabled={actionDisabled}
                    onClick={() => setShowPairingCode((prev) => !prev)}
                    className="h-8 w-8 shrink-0"
                  >
                    {showPairingCode ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  </Button>
                  {pairingCode.length > 0 && (
                    <Button
                      type="button"
                      size="icon"
                      variant="outline"
                      aria-label="清空配对码"
                      title="清空配对码"
                      disabled={actionDisabled}
                      onClick={() => {
                        setPairingCode('');
                        setErrorMsg('');
                        pairingInputRef.current?.focus?.();
                      }}
                      className="h-8 w-8 shrink-0"
                    >
                      <X className="h-3.5 w-3.5" />
                    </Button>
                  )}
                </div>
              </div>

              {isThinClient && (centerNodeId || expectedPubKeyFp) && (
                <div className="text-[10px] text-muted-foreground [overflow-wrap:anywhere]">
                  {centerNodeId ? `当前 Center: ${formatShortFp(centerNodeId)}` : ''}
                  {centerNodeId && expectedPubKeyFp ? ' | ' : ''}
                  {expectedPubKeyFp ? `指纹: ${formatShortFp(expectedPubKeyFp)}` : ''}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2">
                {isThinClient ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={actionDisabled}
                    onClick={() => setDisconnectOpen(true)}
                    className="shrink-0"
                  >
                    {disconnecting ? <Spinner className="h-3 w-3" /> : <Unplug className="h-3 w-3" />}
                    <span>{disconnecting ? '断开中...' : '断开并返回单机'}</span>
                  </Button>
                ) : (
                  <span className="text-[10px] text-muted-foreground">
                    输入一次性配对码自动完成双向信任握手
                  </span>
                )}

                <Button
                  type="submit"
                  size="sm"
                  disabled={actionDisabled || !pairingCode.trim()}
                  className="shrink-0"
                >
                  {pairing ? <Spinner className="h-3 w-3" /> : <Link2 className="h-3 w-3" />}
                  <span>{pairing ? '配对接入中...' : '一键配对并接入'}</span>
                </Button>
              </div>
            </form>
          )}
        </CardContent>
      </Card>

      <AlertDialog
        open={Boolean(missingReposConfirm)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !confirmingMissingRepos) {
            setMissingReposConfirm(null);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Center 缺少部分本地仓库</AlertDialogTitle>
            <AlertDialogDescription>
              Center（{missingReposConfirm?.centerDisplayName || formatShortFp(missingReposConfirm?.centerNodeId)}）未配置以下{' '}
              {missingReposConfirm?.missingCount ?? 0} 个本地已启用仓库。配对作用于整个宿主（各仓库数据仍按 scopeKey 隔离）；接入后侧栏将显示 Center 托管的仓库列表。本机已完成 Center 侧信任注册；若暂时取消，稍后可直接点击「继续完成切换」重跑仓库核对，无需去 Center 撤销本节点。
            </AlertDialogDescription>
          </AlertDialogHeader>

          <div className="max-h-36 overflow-y-auto rounded-md border border-border bg-muted/30 p-2 font-mono text-[11px] [overflow-wrap:anywhere]">
            {(missingReposConfirm?.missingScopeKeys || []).map((sk) => (
              <div key={sk} className="py-0.5">
                {sk}
              </div>
            ))}
          </div>

          {missingReposConfirm?.confirmError && (
            <Alert variant="destructive" className="py-2">
              <AlertDescription className="text-[11px] [overflow-wrap:anywhere]">
                {missingReposConfirm.confirmError}
              </AlertDescription>
            </Alert>
          )}

          <AlertDialogFooter className="flex-wrap">
            <AlertDialogCancel
              disabled={confirmingMissingRepos}
              onClick={() => setMissingReposConfirm(null)}
            >
              {isThinClient ? '取消切换' : '保留当前单机模式'}
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={confirmingMissingRepos}
              onClick={(e) => {
                e.preventDefault();
                void handleConfirmMissingRepos();
              }}
            >
              {confirmingMissingRepos && <Spinner className="h-3 w-3" />}
              <span>{confirmingMissingRepos ? '切换中...' : '仍要切换'}</span>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={disconnectOpen} onOpenChange={setDisconnectOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认断开并返回单机模式？</AlertDialogTitle>
            <AlertDialogDescription>
              将清空当前 Center URL 与公钥指纹并切回单机模式（保留局域网自动发现模式与已保存的 Registry 地址）。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setDisconnectOpen(false)}>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setDisconnectOpen(false);
                void handleDisconnectThinClient();
              }}
            >
              确认断开
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
