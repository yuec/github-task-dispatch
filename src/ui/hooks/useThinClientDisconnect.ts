import * as React from 'react';
import type { AppState } from '@/types';
import type { DisconnectNoticeState } from '@/components/DisconnectNoticeBanner';
import type { AffectedBoundRoleSummary } from '@/components/settings/affected-roles';
import { formatControlFailureMessage } from '@/components/settings/control-connection-helpers';

export type ThinClientDisconnectOutcome =
  | 'revoked'
  | 'local_only'
  | 'conflict'
  | 'error'
  | 'unconfirmed'
  | 'superseded';

export type SelfRevokeClassification =
  | {
      kind: 'conflict';
      code: string;
      message: string;
      centerRevoked: boolean;
      alreadyRevoked: boolean;
      revokeErrorCode: string;
      warning: string;
      affectedBoundCount: number;
      affectedRoles: AffectedBoundRoleSummary[];
    }
  | { kind: 'error'; code: string; message: string }
  | { kind: 'unconfirmed'; message: string }
  | {
      kind: 'local_only';
      revokeErrorCode: string;
      warning: string;
      affectedBoundCount: number;
      affectedRoles: AffectedBoundRoleSummary[];
      localDispatchDisabled: boolean;
    }
  | {
      kind: 'revoked';
      alreadyRevoked: boolean;
      saltEpoch: number;
      affectedBoundCount: number;
      affectedRoles: AffectedBoundRoleSummary[];
      localDispatchDisabled: boolean;
    };

const LOCAL_DISPATCH_DISABLED_HINT =
  '已同步关闭本机遗留的自动派发开关，如需独立运行可重新开启';

interface PairingIdentitySnapshot {
  centerNodeId: string;
  expectedPubKeyFp: string;
  manualUrl: string;
}

function readThinClientPairingIdentity(state: AppState | null): PairingIdentitySnapshot | null {
  if (!state || state.controlMode !== 'thin-client') return null;
  return {
    centerNodeId: String(state.centerNodeId || state.controlNodeId || '').trim(),
    expectedPubKeyFp: String(state.config?.controlClient?.expectedPubKeyFp || '').trim(),
    manualUrl: String(state.config?.controlClient?.manualUrl || '').trim(),
  };
}

function hasExplicitIdentityDifference(
  startIdentity: PairingIdentitySnapshot,
  curIdentity: PairingIdentitySnapshot
): boolean {
  if (
    startIdentity.centerNodeId &&
    curIdentity.centerNodeId &&
    startIdentity.centerNodeId !== curIdentity.centerNodeId
  ) {
    return true;
  }
  const startFp = startIdentity.expectedPubKeyFp.toLowerCase();
  const curFp = curIdentity.expectedPubKeyFp.toLowerCase();
  if (startFp && curFp && startFp !== curFp) {
    return true;
  }
  if (startIdentity.manualUrl && curIdentity.manualUrl && startIdentity.manualUrl !== curIdentity.manualUrl) {
    return true;
  }
  if (Boolean(startFp) !== Boolean(curFp) || Boolean(startIdentity.manualUrl) !== Boolean(curIdentity.manualUrl)) {
    return true;
  }
  return false;
}

function hasSupersededPairing(
  curState: AppState | null,
  startIdentity: PairingIdentitySnapshot | null,
  startPairEpoch: number,
  currentPairEpoch: number
): boolean {
  if (currentPairEpoch !== startPairEpoch) return true;
  if (!curState || curState.controlMode !== 'thin-client') {
    return false;
  }
  const curIdentity = readThinClientPairingIdentity(curState);
  if (!curIdentity) return false;
  if (!startIdentity) return true;
  return hasExplicitIdentityDifference(startIdentity, curIdentity);
}

function sanitizeAffectedRoles(selfRevoke: any): {
  affectedBoundCount: number;
  affectedRoles: AffectedBoundRoleSummary[];
} {
  const safeRoles: AffectedBoundRoleSummary[] = (
    Array.isArray(selfRevoke?.affectedRoles) ? selfRevoke.affectedRoles : []
  )
    .filter((r: any) => r && typeof r === 'object')
    .map((r: any) => ({
      repo: String(r.repo || '').trim(),
      unit: String(r.unit || '').trim(),
      role: String(r.role || '').trim(),
      ...(r.memberId ? { memberId: String(r.memberId).trim() } : {}),
    }));
  const rawCount = selfRevoke?.affectedBoundCount;
  const affectedBoundCount =
    typeof rawCount === 'number' && Number.isFinite(rawCount)
      ? Math.max(0, rawCount)
      : safeRoles.length;
  return { affectedBoundCount, affectedRoles: safeRoles };
}

/**
 * Strictly classify ui_control_self_revoke receipts: prioritize conflict codes, reject missing/non-boolean
 * centerRevoked as unconfirmed, and only treat explicit ok===true && centerRevoked===true as Center-revoked.
 */
export function classifySelfRevokeResponse(res: any): SelfRevokeClassification {
  const code = String(res?.code || '').trim();
  if (code === 'PAIRING_CHANGED_CONCURRENTLY') {
    const selfRevoke = res?.selfRevoke && typeof res.selfRevoke === 'object' ? res.selfRevoke : null;
    const { affectedBoundCount, affectedRoles } = sanitizeAffectedRoles(selfRevoke);
    return {
      kind: 'conflict',
      code,
      message: formatControlFailureMessage(res, '配对配置在断开期间已并发变更，已保留新配置。'),
      centerRevoked: res?.centerRevoked === true,
      alreadyRevoked: res?.alreadyRevoked === true,
      revokeErrorCode: String(res?.revokeErrorCode || '').trim(),
      warning: String(res?.warning || '').trim(),
      affectedBoundCount,
      affectedRoles,
    };
  }
  if (!res || typeof res !== 'object' || res.ok === false || Boolean(code)) {
    return {
      kind: 'error',
      code,
      message: formatControlFailureMessage(res, '断开 Thin Client 失败'),
    };
  }
  if (res.ok !== true || typeof res.centerRevoked !== 'boolean') {
    return {
      kind: 'unconfirmed',
      message:
        '断开结果未确认：返回回执不完整，未能确认本地或 Center 侧是否已完成撤销，请核对当前连接状态。',
    };
  }

  const selfRevoke = res.selfRevoke && typeof res.selfRevoke === 'object' ? res.selfRevoke : null;
  const { affectedBoundCount, affectedRoles } = sanitizeAffectedRoles(selfRevoke);

  const localDispatchDisabled = res.localDispatchDisabled === true;

  if (res.centerRevoked === false) {
    return {
      kind: 'local_only',
      revokeErrorCode: String(res.revokeErrorCode || '').trim(),
      warning: String(res.warning || '').trim(),
      affectedBoundCount,
      affectedRoles,
      localDispatchDisabled,
    };
  }

  const rawSaltEpoch = Number(selfRevoke?.saltEpoch || 0);
  return {
    kind: 'revoked',
    alreadyRevoked: res.alreadyRevoked === true,
    saltEpoch: Number.isFinite(rawSaltEpoch) && rawSaltEpoch > 0 ? rawSaltEpoch : 0,
    affectedBoundCount,
    affectedRoles,
    localDispatchDisabled,
  };
}

export interface UseThinClientDisconnectParams {
  stateRef: React.MutableRefObject<AppState | null>;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onStateUpdated: (next: AppState) => void;
  onDisconnectSuccess?: () => void;
  onDisconnectNotice?: (notice: DisconnectNoticeState | null) => void;
  toast: (opts: any) => void;
}

/**
 * Own the ui_control_self_revoke lifecycle above SettingsDialog/tabs so dialog close, tab switch,
 * or background poll transitions never drop the result, allow duplicate submits, or clobber newer pairings.
 */
export function useThinClientDisconnect({
  stateRef,
  callUiTool,
  onStateUpdated,
  onDisconnectSuccess,
  onDisconnectNotice,
  toast,
}: UseThinClientDisconnectParams) {
  const [disconnecting, setDisconnecting] = React.useState(false);
  const [disconnectError, setDisconnectError] = React.useState('');
  const [disconnectSuccessSeq, setDisconnectSuccessSeq] = React.useState(0);

  const inFlightRef = React.useRef(false);
  const pairEpochRef = React.useRef(0);
  const mountedRef = React.useRef(true);

  const callbacksRef = React.useRef({
    callUiTool,
    onStateUpdated,
    onDisconnectSuccess,
    onDisconnectNotice,
    toast,
  });
  callbacksRef.current = {
    callUiTool,
    onStateUpdated,
    onDisconnectSuccess,
    onDisconnectNotice,
    toast,
  };

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const clearDisconnectError = React.useCallback(() => {
    if (mountedRef.current) setDisconnectError('');
  }, []);

  const markPairingChanged = React.useCallback(() => {
    pairEpochRef.current += 1;
    if (mountedRef.current) setDisconnectError('');
  }, []);

  const executeDisconnect = React.useCallback(async (): Promise<ThinClientDisconnectOutcome> => {
    if (inFlightRef.current) return 'superseded';
    inFlightRef.current = true;
    if (mountedRef.current) {
      setDisconnecting(true);
      setDisconnectError('');
    }

    const startPairEpoch = pairEpochRef.current;
    const startIdentity = readThinClientPairingIdentity(stateRef.current);

    try {
      const res = await callbacksRef.current.callUiTool('ui_control_self_revoke', {});
      const classified = classifySelfRevokeResponse(res);
      const superseded = hasSupersededPairing(
        stateRef.current,
        startIdentity,
        startPairEpoch,
        pairEpochRef.current
      );

      if (classified.kind === 'conflict') {
        if (!superseded && res?.state && typeof res.state === 'object') {
          callbacksRef.current.onStateUpdated(res.state as AppState);
        }
        if (!superseded && mountedRef.current) setDisconnectError(classified.message);

        if (classified.centerRevoked) {
          callbacksRef.current.onDisconnectNotice?.({
            centerRevoked: true,
            alreadyRevoked: classified.alreadyRevoked,
            revokeErrorCode: '',
            warning: '',
            affectedBoundCount: classified.affectedBoundCount,
            affectedRoles: classified.affectedRoles,
            concurrentConflict: true,
            oldCenterNodeId: startIdentity?.centerNodeId || '',
            clearOnThinClientOnline: false,
          });
          const rolePart =
            classified.affectedBoundCount > 0
              ? `；原 Center 仍有 ${classified.affectedBoundCount} 个固定绑窗角色受影响，请前往对应工位详情核对`
              : '';
          callbacksRef.current.toast({
            variant: 'destructive',
            title: classified.alreadyRevoked
              ? '配对已并发变更：旧中心此前已撤销，新配对已保留'
              : '配对已并发变更：旧中心已撤销，新配对已保留',
            description: `${classified.message}${rolePart}`,
          });
        } else {
          callbacksRef.current.toast({
            variant: 'destructive',
            title: '配对已并发变更，未执行断开',
            description: classified.message,
          });
        }
        return superseded ? 'superseded' : 'conflict';
      }

      if (superseded) {
        return 'superseded';
      }

      if (res?.state && typeof res.state === 'object') {
        callbacksRef.current.onStateUpdated(res.state as AppState);
      }

      if (classified.kind === 'error') {
        if (mountedRef.current) setDisconnectError(classified.message);
        callbacksRef.current.toast({
          variant: 'destructive',
          title: '断开 Thin Client 失败',
          description: classified.message,
        });
        return 'error';
      }

      if (classified.kind === 'unconfirmed') {
        if (mountedRef.current) setDisconnectError(classified.message);
        callbacksRef.current.toast({
          variant: 'destructive',
          title: '断开结果未确认，请核对当前连接状态',
          description: classified.message,
        });
        return 'unconfirmed';
      }

      callbacksRef.current.onDisconnectSuccess?.();
      if (mountedRef.current) setDisconnectSuccessSeq((s) => s + 1);

      if (classified.kind === 'local_only') {
        callbacksRef.current.onDisconnectNotice?.({
          centerRevoked: false,
          alreadyRevoked: false,
          revokeErrorCode: classified.revokeErrorCode,
          warning: classified.warning,
          affectedBoundCount: classified.affectedBoundCount,
          affectedRoles: classified.affectedRoles,
          clearOnThinClientOnline: true,
        });
        const cleanWarn = (
          classified.warning ||
          (classified.revokeErrorCode ? `原因码: ${classified.revokeErrorCode}` : '')
        ).replace(/[。；]+$/, '');
        const rolePart =
          classified.affectedBoundCount > 0
            ? `另有 ${classified.affectedBoundCount} 个固定绑窗角色受影响，请前往工位详情二次确认解绑`
            : '';
        const localDispatchPart = classified.localDispatchDisabled ? LOCAL_DISPATCH_DISABLED_HINT : '';
        callbacksRef.current.toast({
          variant: 'destructive',
          title: '已仅在本地断开，请前往 Center 手动撤销本设备',
          description: [cleanWarn, rolePart, localDispatchPart].filter(Boolean).join('；') || undefined,
        });
        return 'local_only';
      }

      if (classified.affectedBoundCount > 0) {
        callbacksRef.current.onDisconnectNotice?.({
          centerRevoked: true,
          alreadyRevoked: classified.alreadyRevoked,
          revokeErrorCode: '',
          warning: '',
          affectedBoundCount: classified.affectedBoundCount,
          affectedRoles: classified.affectedRoles,
          clearOnThinClientOnline: true,
        });
      } else {
        callbacksRef.current.onDisconnectNotice?.(null);
      }

      if (classified.alreadyRevoked) {
        const baseDescription =
          classified.affectedBoundCount > 0
            ? `仍有 ${classified.affectedBoundCount} 个固定绑窗角色受影响，请前往工位详情二次确认解绑。`
            : '';
        const description = classified.localDispatchDisabled
          ? [baseDescription.replace(/[。；]+$/, ''), LOCAL_DISPATCH_DISABLED_HINT]
              .filter(Boolean)
              .join('；')
          : baseDescription || undefined;
        callbacksRef.current.toast({
          title: '已断开 Thin Client（Center 侧此前已撤销）',
          description,
        });
      } else {
        const saltPart =
          classified.saltEpoch > 0
            ? `集群盐值已轮换至 saltEpoch ${classified.saltEpoch}`
            : '集群盐值已轮换';
        const rolePart =
          classified.affectedBoundCount > 0
            ? `仍有 ${classified.affectedBoundCount} 个固定绑窗角色受影响，请前往工位详情二次确认解绑`
            : '';
        const localDispatchPart = classified.localDispatchDisabled ? LOCAL_DISPATCH_DISABLED_HINT : '';
        callbacksRef.current.toast({
          title: '已断开 Thin Client 并从 Center 撤销',
          description: [saltPart, rolePart, localDispatchPart].filter(Boolean).join('；'),
        });
      }
      return 'revoked';
    } catch (err: any) {
      const superseded = hasSupersededPairing(
        stateRef.current,
        startIdentity,
        startPairEpoch,
        pairEpochRef.current
      );
      if (superseded) return 'superseded';
      const msg = err?.message || '断开 Thin Client 失败';
      if (mountedRef.current) setDisconnectError(msg);
      callbacksRef.current.toast({
        variant: 'destructive',
        title: '断开 Thin Client 失败',
        description: msg,
      });
      return 'error';
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setDisconnecting(false);
    }
  }, [stateRef]);

  return {
    disconnecting,
    disconnectError,
    disconnectSuccessSeq,
    clearDisconnectError,
    markPairingChanged,
    executeDisconnect,
  };
}
