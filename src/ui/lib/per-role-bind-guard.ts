import type { RoleKind, RouteMode } from '@/types';

export const REMOTE_REDACTED_NODE_LABEL = '远端节点（已脱敏）';
export const CONTROL_UNBIND_WARNING =
  '解绑后将暂停老板待办与 Control 渠道回复写权限，直至重新绑定。';
export const PENDING_UNBIND_TOAST_DESC = '已加入待解绑队列，空闲后自动解除';

export interface PerRoleBindGuardInput {
  role?: RoleKind;
  routeMode?: RouteMode;
  label?: string;
  name?: string;
  memberId?: string;
  conversationId?: string;
  currentConvId?: string;
  windowBound?: boolean;
  nodeId?: string;
  hostId?: string;
  boundNodeId?: string;
  boundHostId?: string;
}

export interface PerRoleBindGuardContext {
  conversationTitles?: Record<string, string>;
}

export interface PerRoleBindGuardResult {
  isBoundPerRole: boolean;
  isRemoteRedacted: boolean;
  boundHostLabel: string;
  boundWindowLabel: string;
  boundSummary: string;
  guidanceDetail: string;
  guidanceShort: string;
}

export interface UnbindConfirmCopy {
  title: string;
  description: string;
  boundSummary: string;
  controlWarning: string;
  confirmLabel: string;
  cancelLabel: string;
}

export interface RoleAlreadyBoundLike {
  code?: string;
  errorCode?: string;
  role?: string;
  subscriptionId?: string;
  boundNodeId?: string;
  boundHostId?: string;
  boundWindow?: string;
  error?: string;
  message?: string;
}

function cleanStr(val: unknown): string {
  return typeof val === 'string'
    ? val.trim()
    : val === undefined || val === null
      ? ''
      : String(val).trim();
}

function formatNodeShort(nodeId: string): string {
  return nodeId ? nodeId.replace(/^node:/, '').slice(0, 8) : '';
}

function resolveBoundSummaryParts(
  input: PerRoleBindGuardInput | null | undefined,
  conversationTitles?: Record<string, string>
): {
  isBound: boolean;
  isRemoteRedacted: boolean;
  boundHostLabel: string;
  boundWindowLabel: string;
  boundSummary: string;
} {
  if (!input) {
    return {
      isBound: false,
      isRemoteRedacted: false,
      boundHostLabel: '',
      boundWindowLabel: '',
      boundSummary: '',
    };
  }
  const convId = cleanStr(input.conversationId ?? input.currentConvId);
  const isBound =
    input.windowBound !== undefined ? Boolean(input.windowBound) : Boolean(convId);
  if (!isBound) {
    return {
      isBound: false,
      isRemoteRedacted: false,
      boundHostLabel: '',
      boundWindowLabel: '',
      boundSummary: '',
    };
  }

  const host = cleanStr(input.boundHostId) || cleanStr(input.hostId);
  const node = cleanStr(input.boundNodeId) || cleanStr(input.nodeId);
  const boundHostLabel = host || formatNodeShort(node);
  const isRemoteRedacted = !convId;

  let boundWindowLabel = '';
  if (convId) {
    const title = cleanStr(conversationTitles?.[convId]);
    const shortId = convId.slice(0, 8);
    boundWindowLabel = title ? `${title} (${shortId})` : `窗口 ${shortId}`;
  } else {
    boundWindowLabel = REMOTE_REDACTED_NODE_LABEL;
  }

  const boundSummary = [boundHostLabel, boundWindowLabel].filter(Boolean).join(' | ');
  return {
    isBound: true,
    isRemoteRedacted,
    boundHostLabel,
    boundWindowLabel,
    boundSummary,
  };
}

/**
 * Evaluate whether a role or BindWindowTarget represents an active bound `per-role`
 * binding and produce consistent host/window summary and manual-unbind guidance copy.
 */
export function getPerRoleBindGuard(
  input: PerRoleBindGuardInput | null | undefined,
  ctx: PerRoleBindGuardContext = {}
): PerRoleBindGuardResult {
  const isPerRole = Boolean(input && !cleanStr(input.memberId) && input.routeMode === 'per-role');
  const parts = resolveBoundSummaryParts(input, ctx.conversationTitles);
  const isBoundPerRole = Boolean(isPerRole && parts.isBound);
  if (!isBoundPerRole) {
    return {
      isBoundPerRole: false,
      isRemoteRedacted: false,
      boundHostLabel: parts.boundHostLabel,
      boundWindowLabel: parts.boundWindowLabel,
      boundSummary: parts.boundSummary,
      guidanceDetail: '',
      guidanceShort: '',
    };
  }
  const location = parts.boundSummary || REMOTE_REDACTED_NODE_LABEL;
  return {
    isBoundPerRole: true,
    isRemoteRedacted: parts.isRemoteRedacted,
    boundHostLabel: parts.boundHostLabel,
    boundWindowLabel: parts.boundWindowLabel,
    boundSummary: location,
    guidanceDetail: `已绑定至 ${location}，请先手动解绑`,
    guidanceShort: `已绑定至 ${location}，请先解绑`,
  };
}

/**
 * Build unified confirmation dialog copy for `UnbindConfirmAlertDialog`.
 */
export function buildUnbindConfirmCopy(
  target: PerRoleBindGuardInput | null | undefined,
  opts: PerRoleBindGuardContext & {
    isThisWindow?: boolean;
    confirmLabel?: string;
  } = {}
): UnbindConfirmCopy {
  const label = cleanStr(target?.label ?? target?.name) || '该角色';
  const parts = resolveBoundSummaryParts(target, opts.conversationTitles);
  const isThisWindow = Boolean(opts.isThisWindow);
  const isControl = target?.role === 'control';
  const defaultConfirm =
    target?.routeMode === 'per-role' && !isThisWindow ? '确认解绑' : '确认解除';

  return {
    title: isThisWindow ? '解除本窗口绑定？' : '解除窗口绑定？',
    description: isThisWindow
      ? `解除后「${label}」将变为待绑定状态，不再向当前对话派发新任务。`
      : `解除后「${label}」将变为待绑定状态，需要重新绑定或设为自动新开窗口。`,
    boundSummary: parts.boundSummary,
    controlWarning: isControl ? CONTROL_UNBIND_WARNING : '',
    confirmLabel: cleanStr(opts.confirmLabel) || defaultConfirm,
    cancelLabel: '取消',
  };
}

/**
 * Format a `ROLE_ALREADY_BOUND` payload or error into clear Chinese guidance while
 * preserving cross-node redaction (never emitting unredacted remote conversation IDs).
 */
export function formatRoleAlreadyBoundError(errLike: RoleAlreadyBoundLike | null | undefined): string {
  if (!errLike) {
    return '当前角色已绑定窗口，请先手动解绑后再试。';
  }
  const boundHost = cleanStr(errLike.boundHostId);
  const boundNode = formatNodeShort(cleanStr(errLike.boundNodeId));
  const hostDesc = boundHost || boundNode;
  const boundWindow = cleanStr(errLike.boundWindow);

  const locationParts: string[] = [];
  if (hostDesc) locationParts.push(hostDesc);
  if (boundWindow) {
    locationParts.push(`窗口 ${boundWindow}`);
  } else {
    locationParts.push(REMOTE_REDACTED_NODE_LABEL);
  }
  const location = locationParts.join(' | ');
  return `当前角色已绑定至 ${location}，请先手动解绑后再重新绑定或切换模式。`;
}

/**
 * Build an `Error` instance from a failed UI tool response while preserving structured
 * `ROLE_ALREADY_BOUND` metadata fields for downstream dialogs and tests.
 */
export function createStructuredBindError(
  res: RoleAlreadyBoundLike | null | undefined,
  fallbackMessage: string
): Error {
  const code = cleanStr(res?.code) || cleanStr(res?.errorCode);
  const isAlreadyBound = code === 'ROLE_ALREADY_BOUND';
  const msg = isAlreadyBound
    ? formatRoleAlreadyBoundError(res)
    : cleanStr(res?.error) || cleanStr(res?.message) || fallbackMessage;

  const extra: Record<string, string> = {};
  if (code) {
    extra.code = code;
    extra.errorCode = code;
  }
  if (res?.role !== undefined) extra.role = String(res.role);
  if (res?.subscriptionId !== undefined) extra.subscriptionId = String(res.subscriptionId);
  if (res?.boundNodeId !== undefined) extra.boundNodeId = String(res.boundNodeId);
  if (res?.boundHostId !== undefined) extra.boundHostId = String(res.boundHostId);
  if (res?.boundWindow !== undefined) extra.boundWindow = String(res.boundWindow);

  return Object.assign(new Error(msg), extra);
}
