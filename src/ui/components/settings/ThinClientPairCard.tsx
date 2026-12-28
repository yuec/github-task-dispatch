import * as React from 'react';
import { Link2, Unplug } from 'lucide-react';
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
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Spinner } from '@/components/ui/spinner';
import { useToast } from '@/components/ui/toaster';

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
  centerNodeId: string;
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

export function ThinClientPairCard({
  baseId,
  open,
  isOffline,
  isReadonly,
  canEditLocalConnection,
  isThinClient,
  centerNodeId,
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
  const [pairing, setPairing] = React.useState(false);
  const [disconnecting, setDisconnecting] = React.useState(false);
  const [errorMsg, setErrorMsg] = React.useState('');
  const [trustRegisteredNotice, setTrustRegisteredNotice] = React.useState('');
  const [missingReposConfirm, setMissingReposConfirm] = React.useState<MissingReposConfirmation | null>(
    null
  );
  const [confirmingMissingRepos, setConfirmingMissingRepos] = React.useState(false);
  const [disconnectOpen, setDisconnectOpen] = React.useState(false);

  React.useEffect(() => {
    if (!open) {
      setPairingCode('');
      setErrorMsg('');
      setTrustRegisteredNotice('');
      setMissingReposConfirm(null);
      setDisconnectOpen(false);
    }
  }, [open]);

  React.useEffect(() => {
    if (!isThinClient) {
      setDisconnectOpen(false);
    }
  }, [isThinClient]);

  const handlePairSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEditLocal || inFlightRef.current) return;
    const trimmed = pairingCode.trim();
    if (!trimmed) {
      setErrorMsg('请先粘贴 Center 生成的配对码');
      return;
    }
    inFlightRef.current = true;
    setPairing(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_control_pair_accept', { pairingCode: trimmed });
      if (!mountedRef.current) return;

      if (res?.pairingAccepted === true) {
        setPairingCode('');
        setTrustRegisteredNotice(
          '本机已完成 Center 侧信任注册（若取消或重试，须先在 Center 撤销该节点后才能使用新配对码）。'
        );
      }

      if (res?.ok === true) {
        setPairingCode('');
        setErrorMsg('');
        setTrustRegisteredNotice('');
        setMissingReposConfirm(null);
        await onPairSuccess(res);
        toast({ title: '已配对并接入 Control 中心' });
        return;
      }

      if (res?.code === 'MISSING_REPOS_ON_CENTER') {
        const missingList = Array.isArray(res.missingScopeKeys) ? res.missingScopeKeys : [];
        setMissingReposConfirm({
          url: String(res.url || ''),
          pubKeyFp: String(res.pubKeyFp || ''),
          controlEpoch: Number(res.controlEpoch || 1),
          centerNodeId: String(res.centerNodeId || ''),
          centerDisplayName: String(res.centerDisplayName || ''),
          missingScopeKeys: missingList,
          missingCount: Number(res.missingCount ?? missingList.length),
          confirmError: '',
        });
        return;
      }

      const rawErr = formatControlFailureMessage(res, '配对接入失败');
      setErrorMsg(sanitizeMessageSecret(rawErr, trimmed));
    } catch (err: any) {
      if (!mountedRef.current) return;
      setErrorMsg(sanitizeMessageSecret(err?.message || '配对接入失败', trimmed));
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setPairing(false);
    }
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
        setErrorMsg('');
        setTrustRegisteredNotice('');
        setMissingReposConfirm(null);
        await onPairSuccess(res);
        toast({ title: '已配对并接入 Control 中心' });
        return;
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
      setTrustRegisteredNotice('');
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
            粘贴 Center 生成的单串配对码即可完成证书指纹固定与接入；无需手动填写地址或指纹。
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

          {trustRegisteredNotice && (
            <Alert variant="warning" className="py-2">
              <AlertDescription className="text-[11px] [overflow-wrap:anywhere]">
                {trustRegisteredNotice}
              </AlertDescription>
            </Alert>
          )}

          <form noValidate onSubmit={(e) => void handlePairSubmit(e)} className="space-y-2.5">
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-pairing-code`}>粘贴配对码</Label>
              <Input
                id={`${baseId}-pairing-code`}
                type="password"
                autoComplete="off"
                value={pairingCode}
                disabled={!canEditLocal || pairing || disconnecting}
                onChange={(e) => setPairingCode(e.target.value)}
                placeholder="gtd-pair://v1/..."
                className="w-full min-w-0 font-mono"
              />
            </div>

            {isThinClient && centerNodeId && (
              <div className="text-[10px] text-muted-foreground [overflow-wrap:anywhere]">
                当前 Center: {formatShortFp(centerNodeId)}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              {isThinClient ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={!canEditLocal || pairing || disconnecting}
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
                disabled={!canEditLocal || pairing || disconnecting || !pairingCode.trim()}
                className="shrink-0"
              >
                {pairing ? <Spinner className="h-3 w-3" /> : <Link2 className="h-3 w-3" />}
                <span>{pairing ? '配对接入中...' : '一键配对并接入'}</span>
              </Button>
            </div>
          </form>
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
              {missingReposConfirm?.missingCount ?? 0} 个本地已启用仓库。本机已完成 Center 侧信任注册；若取消或重试，须先在 Center 撤销本节点后才能使用新配对码。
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
              保留当前单机模式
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
              将清空当前 Center URL 与公钥指纹并切回单机模式（保留 discoveryMode 为 lan 与已保存的 registryUrl）。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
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
