import {
  assertEphemeralSpecialistBindForbidden,
  assertEphemeralSpecialistTransition,
  assertEphemeralSpecialistValid,
  isEphemeralSpecialist,
} from './ephemeral-specialist.mjs';

export {
  assertEphemeralSpecialistBindForbidden,
  assertEphemeralSpecialistTransition,
  assertEphemeralSpecialistValid,
};

export const ROLE_GUARD_ERROR_ALLOWLIST = Object.freeze([
  'role',
  'subscriptionId',
  'boundNodeId',
  'boundHostId',
  'boundWindow',
]);

function cleanStr(v) {
  return typeof v === 'string'
    ? v.trim()
    : v === undefined || v === null
      ? ''
      : String(v).trim();
}

function normalizeConvId(raw) {
  const val = cleanStr(raw);
  if (!val || val.length > 128 || !/^[a-zA-Z0-9._:-]+$/.test(val)) return '';
  return val;
}

/**
 * Determine whether an unbind targets a `Control` subscription (non-pool),
 * which reverts to empty `per-role` and keeps the reply-window gate active.
 */
export function isControlUnbind(sub, member, windowMode) {
  return Boolean(!member && sub?.role === 'control' && cleanStr(windowMode) === 'unbind');
}

/**
 * Determine whether an unbind targets a pool member or a non-Control `per-role`/`ephemeral`
 * subscription, resetting it to Center-owned `ephemeral`. Never converts `active-pane`/`notify-only`.
 */
export function isResetToCenterEphemeralUnbind(sub, member, windowMode) {
  return Boolean(
    cleanStr(windowMode) === 'unbind' &&
      (Boolean(member) ||
        (sub && sub.role !== 'control' && (sub.routeMode === 'per-role' || sub.routeMode === 'ephemeral')))
  );
}

/**
 * Resolve the target `(nodeId, hostId)` scope for an ephemeral unbind reset.
 * Standalone mode (`!centerNodeId`) clears both `nodeId` and `hostId`.
 */
export function resolveUnbindResetScope({ centerNodeId = '', centerHostId = '' } = {}) {
  const cleanCenterNodeId = cleanStr(centerNodeId);
  const hasCenter = Boolean(cleanCenterNodeId);
  return {
    nodeId: hasCenter ? cleanCenterNodeId : '',
    hostId: hasCenter ? cleanStr(centerHostId) : '',
  };
}

/**
 * Resolve pre-mutation unbind classification (`ctrlUnbind`, `resetEphemeralUnbind`, `resetScope`)
 * for a subscription or pool member.
 */
export function resolveUnbindModeState(sub, member, windowMode, { centerNodeId = '', centerHostId = '' } = {}) {
  const ctrlUnbind = isControlUnbind(sub, member, windowMode);
  const resetEphemeralUnbind = isResetToCenterEphemeralUnbind(sub, member, windowMode);
  const resetScope = resetEphemeralUnbind ? resolveUnbindResetScope({ centerNodeId, centerHostId }) : null;
  return { ctrlUnbind, resetEphemeralUnbind, resetScope };
}

/**
 * Look up the pre-mutation `(sub, member)` in `cfg` and resolve unbind classification.
 */
export function resolvePreBindUnbindState(cfg, subscriptionId, memberId, windowMode, centerScope = {}) {
  const cleanSubArg = cleanStr(subscriptionId);
  const cleanMemberArg = cleanStr(memberId);
  const preSub = (cfg?.subscriptions || []).find((s) => s.id === cleanSubArg) || null;
  const preMember =
    preSub && (cleanMemberArg || preSub.routeMode === 'pool')
      ? (preSub.poolMembers || []).find(
          (m) => m.memberId === cleanMemberArg || m.unit?.toLowerCase() === cleanMemberArg.toLowerCase()
        ) || null
      : null;
  return resolveUnbindModeState(preSub, preMember, windowMode, centerScope);
}

/**
 * Extract the non-secret allowlist fields attached to a `ROLE_ALREADY_BOUND` error/body.
 */
export function pickRoleGuardErrorFields(source) {
  if (!source || typeof source !== 'object') return {};
  const out = {};
  for (const key of ROLE_GUARD_ERROR_ALLOWLIST) {
    if (source[key] !== undefined && source[key] !== null) {
      out[key] = String(source[key]);
    }
  }
  return out;
}

/**
 * Determine whether a `Control` subscription is currently bound to another node and thus
 * protected from non-owner modifications (excluding explicit `per-role` `unbind`).
 */
export function isControlProtectedFromActor(sub, actorNodeId, centerNodeId) {
  if (!sub || sub.role !== 'control' || !actorNodeId) return false;
  const existingConvId = normalizeConvId(sub.conversationId);
  const existingOwnerNode = cleanStr(sub.nodeId) || cleanStr(centerNodeId);
  return Boolean(existingConvId && existingOwnerNode !== actorNodeId);
}

/**
 * Build a `409 ROLE_ALREADY_BOUND` Error with Anti-Oracle redacted metadata:
 * `boundWindow` carries an 8-char prefix only for same-node callers (or standalone local)
 * and is always empty (`""`) for cross-node callers. Never embeds full conversation IDs.
 */
export function buildRoleAlreadyBoundError({
  subscription,
  callerNodeId = '',
  centerNodeId = '',
  centerHostId = '',
  message = '',
} = {}) {
  const cleanCenterNodeId = cleanStr(centerNodeId);
  const cleanCenterHostId = cleanStr(centerHostId).toLowerCase();
  const rawNode = cleanStr(subscription?.nodeId);
  const isCurrentCenterOwned =
    !rawNode || (Boolean(cleanCenterNodeId) && rawNode === cleanCenterNodeId);
  const boundNodeId = rawNode || cleanCenterNodeId;
  const rawHost = cleanStr(subscription?.hostId).toLowerCase();
  const boundHostId = rawHost || (isCurrentCenterOwned ? cleanCenterHostId : '');
  const curConvId = normalizeConvId(subscription?.conversationId);
  const effectiveCallerNode = cleanStr(callerNodeId) || cleanCenterNodeId;
  const sameNode =
    (!effectiveCallerNode && !boundNodeId) ||
    (Boolean(effectiveCallerNode) && effectiveCallerNode === boundNodeId);
  const boundWindow = sameNode && curConvId ? curConvId.slice(0, 8) : '';
  const role = cleanStr(subscription?.role);
  const subscriptionId = cleanStr(subscription?.id);
  const roleLabel = cleanStr(
    subscription?.unit || subscription?.name || role || subscriptionId || 'role'
  );
  const safeMessage =
    cleanStr(message) ||
    `Role "${roleLabel}" is already bound${boundHostId ? ` (${boundHostId})` : ''}; unbind it before rebinding or changing mode.`;
  return Object.assign(new Error(safeMessage), {
    status: 409,
    code: 'ROLE_ALREADY_BOUND',
    errorCode: 'ROLE_ALREADY_BOUND',
    role,
    subscriptionId,
    boundNodeId,
    boundHostId,
    boundWindow,
  });
}

/**
 * Convert a `ROLE_ALREADY_BOUND` Error into a structured MCP/UI tool response payload.
 */
export function toRoleGuardErrorPayload(err) {
  const code = cleanStr(err?.code) || 'ROLE_ALREADY_BOUND';
  const error = cleanStr(err?.message) || code;
  return {
    ok: false,
    code,
    errorCode: code,
    ...pickRoleGuardErrorFields(err),
    error,
  };
}

/**
 * Redact `targetConversationId` on a `pending_rebinds` record for non-owning nodes.
 */
export function sanitizePendingRebindRecord(
  record,
  {
    senderNodeId = '',
    centerNodeId = '',
    redactRemote = true,
    allowStandaloneLocal = false,
    sanitizeReasonFn = null,
  } = {}
) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const cleanCenter = cleanStr(centerNodeId);
  const cleanSender = cleanStr(senderNodeId);
  const targetOwner = cleanStr(record.targetNodeId || cleanCenter);
  const keepConv =
    !redactRemote ||
    (Boolean(cleanSender) && targetOwner === cleanSender) ||
    (allowStandaloneLocal && !cleanCenter && !targetOwner);
  const rawReason = String(record.reason || '');
  const safeReason = typeof sanitizeReasonFn === 'function' ? sanitizeReasonFn(rawReason) : rawReason;
  return {
    subscriptionId: String(record.subscriptionId || ''),
    memberId: String(record.memberId || ''),
    scopeKey: String(record.scopeKey || ''),
    targetNodeId: String(record.targetNodeId || ''),
    targetHostId: String(record.targetHostId || ''),
    targetConversationId: keepConv ? String(record.targetConversationId || '') : '',
    windowMode: String(record.windowMode || 'bound'),
    ...(record.model !== undefined ? { model: String(record.model) } : {}),
    ...(Array.isArray(record.fallbackModels) ? { fallbackModels: record.fallbackModels.map(String) } : {}),
    requestedByNodeId: String(record.requestedByNodeId || ''),
    requestedByHostId: String(record.requestedByHostId || ''),
    requestedAtMs: Number(record.requestedAtMs || 0),
    revision: Number(record.revision || 0),
    reason: safeReason,
  };
}

/**
 * Evaluate whether binding/rebinding `existingSub` would overwrite an active `per-role` binding.
 * Returns `{ blocked: false, error: null }` or `{ blocked: true, error }`.
 */
export function checkPerRoleOverwrite({
  existingSub,
  existingMember = null,
  windowMode = 'bound',
  conversationId = '',
  targetNodeId = '',
  targetHostId = '',
  callerNodeId = '',
  centerNodeId = '',
  centerHostId = '',
} = {}) {
  if (isEphemeralSpecialist(existingSub)) {
    try {
      assertEphemeralSpecialistBindForbidden(existingSub, { conversationId, windowMode });
    } catch (error) {
      return { blocked: true, error };
    }
  }
  if (!existingSub || existingMember || existingSub.routeMode !== 'per-role') {
    return { blocked: false, error: null };
  }
  const curConvId = normalizeConvId(existingSub.conversationId);
  if (!curConvId) {
    return { blocked: false, error: null };
  }
  const mode = cleanStr(windowMode) || 'bound';
  if (mode === 'unbind') {
    return { blocked: false, error: null };
  }
  if (mode === 'ephemeral') {
    return {
      blocked: true,
      error: buildRoleAlreadyBoundError({
        subscription: existingSub,
        callerNodeId,
        centerNodeId,
        centerHostId,
      }),
    };
  }
  const cleanCenterNodeId = cleanStr(centerNodeId);
  const cleanCenterHostId = cleanStr(centerHostId).toLowerCase();
  const rawCurNode = cleanStr(existingSub.nodeId);
  const isCurrentCenterOwned =
    !rawCurNode || (Boolean(cleanCenterNodeId) && rawCurNode === cleanCenterNodeId);
  const curNormNodeId = rawCurNode || cleanCenterNodeId;
  const curNormHostId =
    cleanStr(existingSub.hostId).toLowerCase() || (isCurrentCenterOwned ? cleanCenterHostId : '');

  const normTargetNodeId = cleanStr(targetNodeId) || cleanCenterNodeId;
  const isTargetCenter =
    !normTargetNodeId || (Boolean(cleanCenterNodeId) && normTargetNodeId === cleanCenterNodeId);
  const normTargetHostId =
    cleanStr(targetHostId).toLowerCase() || (isTargetCenter ? cleanCenterHostId : '');
  const cleanConvId = normalizeConvId(conversationId);

  if (
    normTargetNodeId === curNormNodeId &&
    normTargetHostId === curNormHostId &&
    cleanConvId === curConvId
  ) {
    return { blocked: false, error: null };
  }
  return {
    blocked: true,
    error: buildRoleAlreadyBoundError({
      subscription: existingSub,
      callerNodeId,
      centerNodeId,
      centerHostId,
    }),
  };
}

/**
 * Guard against overwriting an already-bound `per-role` subscription across nodes,
 * hosts, windows, or switching directly to `ephemeral`. Throws `409 ROLE_ALREADY_BOUND`.
 */
export function isPerRoleOverwriteBlocked(params = {}) {
  const res = checkPerRoleOverwrite(params);
  if (res.blocked) {
    throw res.error;
  }
  return false;
}

/**
 * Reject binding another role or pool member onto a `(nodeId, hostId, conversationId)`
 * already held by an active `per-role` subscription, reporting the victim role redacted.
 */
export function assertNoPerRoleDisplacement(
  subscriptions = [],
  {
    targetSubId = '',
    targetMemberId = '',
    conversationId = '',
    nodeId = '',
    hostId = '',
    centerNodeId = '',
    centerHostId = '',
    callerNodeId = '',
  } = {}
) {
  const cleanConvId = normalizeConvId(conversationId);
  if (!cleanConvId) return;
  const cleanTargetSubId = cleanStr(targetSubId);
  const cleanTargetMemberId = cleanStr(targetMemberId);
  const cleanCenterNode = cleanStr(centerNodeId);
  const cleanCenterHost = cleanStr(centerHostId).toLowerCase();

  const normalizeScope = (rawNode, rawHost) => {
    const n = cleanStr(rawNode);
    const isCenter = !n || (Boolean(cleanCenterNode) && n === cleanCenterNode);
    const effNode = n || cleanCenterNode;
    const h = cleanStr(rawHost).toLowerCase() || (isCenter ? cleanCenterHost : '');
    return { nodeId: effNode, hostId: h };
  };

  const targetScope = normalizeScope(nodeId, hostId);
  for (const s of subscriptions || []) {
    if (!s || s.routeMode !== 'per-role') continue;
    if (!cleanTargetMemberId && s.id === cleanTargetSubId) continue;
    if (normalizeConvId(s.conversationId) !== cleanConvId) continue;
    const subScope = normalizeScope(s.nodeId, s.hostId);
    if (subScope.nodeId === targetScope.nodeId && subScope.hostId === targetScope.hostId) {
      throw buildRoleAlreadyBoundError({
        subscription: s,
        callerNodeId,
        centerNodeId: cleanCenterNode,
        centerHostId: cleanCenterHost,
        message: `Conversation is already bound to per-role "${s.unit || s.name || s.id}"; unbind it before rebinding another role.`,
      });
    }
  }
}

/**
 * Enforce that subscription save/upsert operations do not mutate `routeMode`,
 * `conversationId`, `nodeId`, or `hostId` on an already-bound `per-role` subscription.
 */
export function assertPerRoleSaveAllowed(
  existingSub,
  incomingSub,
  {
    callerNodeId = '',
    centerNodeId = '',
    centerHostId = '',
    allowEmptyConvIdAsPreserve = false,
  } = {}
) {
  assertEphemeralSpecialistTransition(existingSub, incomingSub);
  if (!existingSub || existingSub.routeMode !== 'per-role') return;
  const existingConvId = normalizeConvId(existingSub.conversationId);
  if (!existingConvId) return;
  if (!incomingSub || typeof incomingSub !== 'object') return;

  const cleanCenterNode = cleanStr(centerNodeId);
  const cleanCenterHost = cleanStr(centerHostId).toLowerCase();

  if (incomingSub.routeMode !== undefined) {
    if (cleanStr(incomingSub.routeMode) !== existingSub.routeMode) {
      throw buildRoleAlreadyBoundError({
        subscription: existingSub,
        callerNodeId,
        centerNodeId: cleanCenterNode,
        centerHostId: cleanCenterHost,
      });
    }
  }

  if (incomingSub.conversationId !== undefined) {
    const rawNextConv = incomingSub.conversationId === null ? '' : cleanStr(incomingSub.conversationId);
    if (rawNextConv === '') {
      if (!allowEmptyConvIdAsPreserve) {
        throw buildRoleAlreadyBoundError({
          subscription: existingSub,
          callerNodeId,
          centerNodeId: cleanCenterNode,
          centerHostId: cleanCenterHost,
        });
      }
    } else if (normalizeConvId(rawNextConv) !== existingConvId) {
      throw buildRoleAlreadyBoundError({
        subscription: existingSub,
        callerNodeId,
        centerNodeId: cleanCenterNode,
        centerHostId: cleanCenterHost,
      });
    }
  }

  if (incomingSub.nodeId !== undefined) {
    const prevRawNode = cleanStr(existingSub.nodeId);
    const nextRawNode = incomingSub.nodeId === null ? '' : cleanStr(incomingSub.nodeId);
    if (prevRawNode && !nextRawNode) {
      throw buildRoleAlreadyBoundError({
        subscription: existingSub,
        callerNodeId,
        centerNodeId: cleanCenterNode,
        centerHostId: cleanCenterHost,
      });
    }
    const prevNode = prevRawNode || cleanCenterNode;
    const nextNode = nextRawNode || cleanCenterNode;
    if (nextNode !== prevNode) {
      throw buildRoleAlreadyBoundError({
        subscription: existingSub,
        callerNodeId,
        centerNodeId: cleanCenterNode,
        centerHostId: cleanCenterHost,
      });
    }
  }

  if (incomingSub.hostId !== undefined) {
    const prevRawHost = cleanStr(existingSub.hostId).toLowerCase();
    const nextRawHost = incomingSub.hostId === null ? '' : cleanStr(incomingSub.hostId).toLowerCase();
    if (prevRawHost && !nextRawHost) {
      throw buildRoleAlreadyBoundError({
        subscription: existingSub,
        callerNodeId,
        centerNodeId: cleanCenterNode,
        centerHostId: cleanCenterHost,
      });
    }
    const prevRawNode = cleanStr(existingSub.nodeId);
    const prevIsCenter = !prevRawNode || (Boolean(cleanCenterNode) && prevRawNode === cleanCenterNode);
    const prevHost = prevRawHost || (prevIsCenter ? cleanCenterHost : '');

    const nextRawNode =
      incomingSub.nodeId !== undefined
        ? (incomingSub.nodeId === null ? '' : cleanStr(incomingSub.nodeId))
        : prevRawNode;
    const nextIsCenter = !nextRawNode || (Boolean(cleanCenterNode) && nextRawNode === cleanCenterNode);
    const nextHost = nextRawHost || (nextIsCenter ? cleanCenterHost : '');

    if (nextHost !== prevHost) {
      throw buildRoleAlreadyBoundError({
        subscription: existingSub,
        callerNodeId,
        centerNodeId: cleanCenterNode,
        centerHostId: cleanCenterHost,
      });
    }
  }
}
