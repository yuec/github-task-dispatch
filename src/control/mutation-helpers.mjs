import path from 'node:path';
import { NODE_ID_RE } from '../shared/cluster/target-binding.mjs';
import {
  createDefaultConfig,
  normalizeConfig,
  normalizeConversationId,
  normalizeHumanChannelConfig,
} from '../shared/config.mjs';
import { getTrustedPeer } from '../shared/db/cluster-state.mjs';
import { getKv, setKv } from '../shared/db/coordination.mjs';
import { isValidControlHostId } from '../shared/dispatch-routing.mjs';
import {
  assertEphemeralSpecialistTransition,
  assertEphemeralSpecialistValid,
} from '../shared/ephemeral-specialist.mjs';
import { assertPerRoleSaveAllowed, pickRoleGuardErrorFields } from '../shared/role-bind-guard.mjs';
import { resolveScopeComponents, resolveSubscriptionScopeKey } from '../shared/scope-key.mjs';
import {
  buildSanitizedDirectoryProjection,
  buildSanitizedScopeProjection,
  readControlConfig,
  sanitizeProjectionText,
} from './state-projection.mjs';

export const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));

function pickDefinedFields(obj) {
  if (!isPlainObject(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}
export const makeHttpError = (status, code, message, extra = {}) =>
  Object.assign(new Error(message), { status, code, ...extra });

export function parseOptionalExpectedRevision(rawValue) {
  if (rawValue === undefined || rawValue === null) return undefined;
  if (typeof rawValue !== 'number' || !Number.isInteger(rawValue) || rawValue < 0) {
    throw makeHttpError(400, 'INVALID_REVISION', 'expectedRevision must be a non-negative integer');
  }
  return rawValue;
}

export function failRoute(err, configPath) {
  const extraPrefixes = configPath ? [configPath, path.dirname(path.resolve(configPath))] : [];
  const safeMsg =
    err?.code === 'CONFIG_READ_ERROR' || err?.code === 'CONFIG_NOT_CONFIGURED'
      ? String(err.message || err.code)
      : sanitizeProjectionText(String(err?.message || err || 'Internal error'), { extraPrefixes });
  const errorCode = err?.code || 'INTERNAL_ERROR';
  return {
    status: Number(err?.status) || 500,
    body: {
      ok: false,
      code: errorCode,
      errorCode,
      error: safeMsg,
      ...pickRoleGuardErrorFields(err),
    },
  };
}

export function assertConfigPath(configPath) {
  const clean = String(configPath || '').trim();
  if (!clean) throw makeHttpError(500, 'CONFIG_NOT_CONFIGURED', 'Control configPath is not configured');
  return clean;
}

export function loadControlConfigStrict(configPath) {
  const cleanPath = assertConfigPath(configPath);
  const raw = readControlConfig(cleanPath);
  return raw === null ? createDefaultConfig() : normalizeConfig(raw);
}

export function createKvTarget(conn, db) {
  if (db && typeof db.getKv === 'function' && typeof db.setKv === 'function') return db;
  return {
    conn,
    getKv: (k, fb = null) => getKv(conn, k, fb),
    setKv: (k, v, ts) => setKv(conn, k, v, ts),
  };
}

export function buildScopeAndDirectory(conn, db, configPath, scopeKey, { senderNodeId, centerNodeId, centerHostId = '', nowMs, getLivenessSnapshot = null }) {
  const connOrDb = db || conn;
  const rawCfg = readControlConfig(configPath);
  const dir = buildSanitizedDirectoryProjection(connOrDb, configPath, { scopeKey, nowMs, rawCfg, senderNodeId, centerNodeId });
  const livenessSnap = scopeKey && typeof getLivenessSnapshot === 'function' ? getLivenessSnapshot() : null;
  const scope = scopeKey
    ? buildSanitizedScopeProjection(connOrDb, configPath, scopeKey, nowMs, { db, senderNodeId, centerNodeId, centerHostId, rawCfg, ...(livenessSnap || {}) })
    : null;
  return { directoryHash: dir.directoryHash, directory: dir, scope };
}

export function isControlBoundToOtherNode(sub, senderNodeId, centerNodeId) {
  if (!sub || sub.role !== 'control') return false;
  const existingConvId = normalizeConversationId(sub.conversationId);
  const existingOwnerNode = String(sub.nodeId || centerNodeId || '').trim();
  return Boolean(existingConvId && existingOwnerNode !== senderNodeId);
}

function assertValidOptionalNodeAndHost(conn, centerNodeId, nodeIdRaw, hostIdRaw) {
  if (nodeIdRaw !== undefined && nodeIdRaw !== null && typeof nodeIdRaw !== 'string') {
    throw makeHttpError(400, 'INVALID_NODE_ID', 'nodeId must be a string');
  }
  if (hostIdRaw !== undefined && hostIdRaw !== null && typeof hostIdRaw !== 'string') {
    throw makeHttpError(400, 'INVALID_HOST_ID', 'hostId must be a string');
  }
  const nodeId = typeof nodeIdRaw === 'string' ? nodeIdRaw.trim() : '';
  const hostId = typeof hostIdRaw === 'string' ? hostIdRaw.trim() : '';
  if (nodeId) {
    if (!NODE_ID_RE.test(nodeId)) {
      throw makeHttpError(400, 'INVALID_NODE_ID', `Invalid nodeId "${nodeId}"`);
    }
    if (nodeId !== centerNodeId) {
      const peer = getTrustedPeer(conn, nodeId);
      if (!peer || peer.revokedAt !== null) {
        throw makeHttpError(403, 'UNKNOWN_OR_REVOKED_NODE', `Node "${nodeId}" is unknown or revoked`);
      }
    }
  }
  if (hostId && !isValidControlHostId(hostId)) {
    throw makeHttpError(400, 'INVALID_HOST_ID', `Invalid hostId "${hostId}"`);
  }
}

function resolveMemberIdForIncoming(rawMember, idx) {
  const unit = String(rawMember?.unit || rawMember?.id || `Worker-${idx + 1}`).trim();
  return String(rawMember?.memberId || unit.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')).trim() || `worker-${idx + 1}`;
}

export function prepareSubscriptionForSave(conn, currentCfg, incomingSub, senderNodeId, centerNodeId, centerHostId = '') {
  if (!isPlainObject(incomingSub)) throw makeHttpError(400, 'INVALID_SUBSCRIPTION', 'subscription object is required');
  let scopeParts;
  try {
    scopeParts = resolveScopeComponents(incomingSub, { allowSubscriptionOverride: true });
  } catch (err) {
    throw makeHttpError(400, 'INVALID_SCOPE_KEY', String(err?.message || 'Invalid subscription scopeKey'));
  }
  if (!scopeParts?.scopeKey) {
    throw makeHttpError(400, 'INVALID_SCOPE_KEY', 'Subscription scopeKey or repo is required');
  }
  const targetScopeKey = scopeParts.scopeKey;
  if (!(currentCfg.repos || []).some((r) => r.scopeKey === targetScopeKey)) {
    throw makeHttpError(404, 'REPO_NOT_FOUND', `Repository scope "${targetScopeKey}" is not configured`);
  }

  const incomingId = typeof incomingSub.id === 'string' ? incomingSub.id.trim() : '';
  const existing = incomingId ? (currentCfg.subscriptions || []).find((s) => s.id === incomingId) || null : null;
  if (existing && resolveSubscriptionScopeKey(existing) !== targetScopeKey) {
    throw makeHttpError(403, 'CROSS_SCOPE_FORBIDDEN', 'Cannot reassign an existing subscription to another scopeKey');
  }

  assertValidOptionalNodeAndHost(conn, centerNodeId, incomingSub.nodeId, incomingSub.hostId);
  if (incomingSub.poolMembers !== undefined && !Array.isArray(incomingSub.poolMembers)) {
    throw makeHttpError(400, 'INVALID_SUBSCRIPTION', 'poolMembers must be an array');
  }
  const rawPool = Array.isArray(incomingSub.poolMembers) ? incomingSub.poolMembers : [];
  for (const m of rawPool) {
    if (!isPlainObject(m)) throw makeHttpError(400, 'INVALID_SUBSCRIPTION', 'poolMembers entries must be objects');
    assertValidOptionalNodeAndHost(conn, centerNodeId, m.nodeId, m.hostId);
  }

  if (existing && isControlBoundToOtherNode(existing, senderNodeId, centerNodeId)) {
    const nextRole = incomingSub.role !== undefined ? String(incomingSub.role || '').trim().toLowerCase() : existing.role;
    const nextRouteMode = incomingSub.routeMode !== undefined ? String(incomingSub.routeMode || '').trim() : existing.routeMode;
    const nextNodeId = incomingSub.nodeId !== undefined ? String(incomingSub.nodeId || '').trim() : existing.nodeId;
    const nextHostId = incomingSub.hostId !== undefined ? String(incomingSub.hostId || '').trim() : existing.hostId;
    const isPerRole = existing.routeMode === 'per-role';
    if (
      incomingSub.enabled === false ||
      nextRole !== 'control' ||
      (!isPerRole && (nextRouteMode !== existing.routeMode || nextNodeId !== existing.nodeId || nextHostId !== existing.hostId))
    ) {
      throw makeHttpError(403, 'CONTROL_ROLE_PROTECTED', 'Control role is bound to another node and cannot be modified');
    }
  }

  if (!existing && String(incomingSub.role || '').trim().toLowerCase() === 'control') {
    const existingCtrl = (currentCfg.subscriptions || []).find(
      (s) => resolveSubscriptionScopeKey(s) === targetScopeKey && s.role === 'control'
    );
    if (existingCtrl && isControlBoundToOtherNode(existingCtrl, senderNodeId, centerNodeId)) {
      throw makeHttpError(403, 'CONTROL_ROLE_PROTECTED', 'Control role is bound to another node');
    }
  }

  if (incomingSub.humanChannel !== undefined) {
    if (!isPlainObject(incomingSub.humanChannel)) {
      throw makeHttpError(400, 'INVALID_HUMAN_CHANNEL', 'humanChannel must be an object');
    }
    const incomingHc = normalizeHumanChannelConfig(incomingSub.humanChannel);
    const baselineHc = normalizeHumanChannelConfig(existing ? existing.humanChannel : {});
    if (JSON.stringify(incomingHc) !== JSON.stringify(baselineHc)) {
      throw makeHttpError(403, 'HUMAN_CHANNEL_MUTATION_FORBIDDEN', 'Human channel mutations are forbidden on this endpoint');
    }
  }

  const { lifecycle: effectiveLifecycle } = assertEphemeralSpecialistTransition(existing, incomingSub);
  if (effectiveLifecycle === 'ephemeral') {
    const candidate = existing
      ? { ...existing, ...pickDefinedFields(incomingSub), id: existing.id, lifecycle: effectiveLifecycle }
      : { ...pickDefinedFields(incomingSub), lifecycle: effectiveLifecycle };
    assertEphemeralSpecialistValid(candidate);
  }

  if (existing) {
    assertPerRoleSaveAllowed(existing, incomingSub, {
      callerNodeId: senderNodeId,
      centerNodeId,
      centerHostId,
      allowEmptyConvIdAsPreserve: true,
    });
  }

  const nextSubNodeId =
    incomingSub.nodeId === undefined ? String(existing?.nodeId || '').trim() : String(incomingSub.nodeId || '').trim();
  const nextSubHostId =
    incomingSub.hostId === undefined ? String(existing?.hostId || '').trim() : String(incomingSub.hostId || '').trim();

  const rawSubConv =
    incomingSub.conversationId === undefined || incomingSub.conversationId === null
      ? ''
      : String(incomingSub.conversationId).trim();
  const existingSubConv = normalizeConversationId(existing?.conversationId);
  if (existing && existingSubConv) {
    const prevOwner = String(existing.nodeId || centerNodeId || '').trim();
    const nextOwner = String(nextSubNodeId || centerNodeId || '').trim();
    const isPerRole = existing.routeMode === 'per-role';
    const cleanCenterHost = String(centerHostId || '').trim().toLowerCase();
    const prevHost = isPerRole
      ? String(existing.hostId || '').trim().toLowerCase() || (prevOwner === centerNodeId ? cleanCenterHost : '')
      : String(existing.hostId || '').trim();
    const nextHost = isPerRole
      ? nextSubHostId.toLowerCase() || (nextOwner === centerNodeId ? cleanCenterHost : '')
      : nextSubHostId;
    if (nextOwner !== prevOwner || nextHost !== prevHost) {
      throw makeHttpError(409, 'USE_ROLE_BIND_API', 'Use /v1/roles/bind to change bound nodeId or hostId');
    }
  }

  let preservedSubConv = '';
  if (rawSubConv) {
    const normConv = normalizeConversationId(rawSubConv);
    if (!normConv) throw makeHttpError(400, 'INVALID_CONVERSATION_ID', 'Invalid subscription conversationId');
    if (existing) {
      if (normConv !== existingSubConv) {
        throw makeHttpError(409, 'USE_ROLE_BIND_API', 'Use /v1/roles/bind to change conversationId');
      }
      preservedSubConv = normConv;
    } else {
      const targetNode = String(nextSubNodeId || centerNodeId || '').trim();
      if (targetNode !== senderNodeId) {
        throw makeHttpError(403, 'UNAUTHORIZED_TARGET_NODE', 'Cannot assign conversationId to another node on creation');
      }
      preservedSubConv = normConv;
    }
  } else if (existing) {
    preservedSubConv = existingSubConv;
  }

  const existingMembersById = new Map((existing?.poolMembers || []).map((m) => [m.memberId, m]));
  let preparedPool;
  if (Array.isArray(incomingSub.poolMembers)) {
    preparedPool = rawPool.map((m, idx) => {
      const memId = resolveMemberIdForIncoming(m, idx);
      const prevMember = existingMembersById.get(memId) || null;
      const nextMemNodeId =
        m.nodeId === undefined ? String(prevMember?.nodeId || '').trim() : String(m.nodeId || '').trim();
      const nextMemHostId =
        m.hostId === undefined ? String(prevMember?.hostId || '').trim() : String(m.hostId || '').trim();
      const prevMemConv = normalizeConversationId(prevMember?.conversationId);
      if (prevMember && prevMemConv) {
        const prevMemOwner = String(prevMember.nodeId || existing?.nodeId || centerNodeId || '').trim();
        const nextMemOwner = String(nextMemNodeId || nextSubNodeId || centerNodeId || '').trim();
        const prevMemHost = String(prevMember.hostId || existing?.hostId || '').trim();
        const nextMemHost = String(nextMemHostId || nextSubHostId || '').trim();
        if (nextMemOwner !== prevMemOwner || nextMemHost !== prevMemHost) {
          throw makeHttpError(409, 'USE_ROLE_BIND_API', 'Use /v1/roles/bind to change bound pool member nodeId or hostId');
        }
      }
      const rawMemConv = m.conversationId === undefined || m.conversationId === null ? '' : String(m.conversationId).trim();
      let nextMemConv = '';
      if (rawMemConv) {
        const normMemConv = normalizeConversationId(rawMemConv);
        if (!normMemConv) throw makeHttpError(400, 'INVALID_CONVERSATION_ID', 'Invalid pool member conversationId');
        if (prevMember) {
          if (normMemConv !== prevMemConv) {
            throw makeHttpError(409, 'USE_ROLE_BIND_API', 'Use /v1/roles/bind to change pool member conversationId');
          }
          nextMemConv = normMemConv;
        } else {
          const targetMemNode = String(nextMemNodeId || nextSubNodeId || centerNodeId || '').trim();
          if (targetMemNode !== senderNodeId) {
            throw makeHttpError(403, 'UNAUTHORIZED_TARGET_NODE', 'Cannot assign member conversationId to another node');
          }
          nextMemConv = normMemConv;
        }
      } else if (prevMember) {
        nextMemConv = prevMemConv;
      }
      return {
        ...(prevMember ? { ...prevMember, ...pickDefinedFields(m) } : pickDefinedFields(m)),
        memberId: memId,
        nodeId: nextMemNodeId,
        hostId: nextMemHostId,
        conversationId: nextMemConv,
      };
    });
  } else if (existing) {
    for (const prevMember of existing.poolMembers || []) {
      if (!normalizeConversationId(prevMember?.conversationId)) continue;
      const prevMemOwner = String(prevMember.nodeId || existing.nodeId || centerNodeId || '').trim();
      const nextMemOwner = String(prevMember.nodeId || nextSubNodeId || centerNodeId || '').trim();
      const prevMemHost = String(prevMember.hostId || existing.hostId || '').trim();
      const nextMemHost = String(prevMember.hostId || nextSubHostId || '').trim();
      if (nextMemOwner !== prevMemOwner || nextMemHost !== prevMemHost) {
        throw makeHttpError(409, 'USE_ROLE_BIND_API', 'Use /v1/roles/bind to change bound pool member nodeId or hostId');
      }
    }
    preparedPool = (existing.poolMembers || []).map((m) => ({ ...m }));
  }

  return {
    targetScopeKey,
    incomingId,
    preparedSub: {
      ...(existing ? { ...existing, ...pickDefinedFields(incomingSub), id: existing.id } : pickDefinedFields(incomingSub)),
      ...(effectiveLifecycle === 'ephemeral' ? { lifecycle: 'ephemeral' } : {}),
      scopeKey: targetScopeKey,
      nodeId: nextSubNodeId,
      hostId: nextSubHostId,
      conversationId: preservedSubConv,
      playbookPath: existing ? existing.playbookPath : '',
      promptTemplate: existing ? existing.promptTemplate : '',
      humanChannel: existing ? existing.humanChannel : normalizeHumanChannelConfig({}),
      ...(preparedPool !== undefined ? { poolMembers: preparedPool } : {}),
    },
  };
}

export function resolveCachedAuthLogin(conn, repoEntry) {
  const rawAuthMap = getKv(conn, 'gh_auth_cache_by_account', {}) || {};
  if (!isPlainObject(rawAuthMap)) return '';
  const acctId = String(repoEntry?.githubAccountId || repoEntry?.accountId || 'default').trim();
  const entry = (acctId && isPlainObject(rawAuthMap[acctId]) ? rawAuthMap[acctId] : null) || rawAuthMap.default || null;
  return entry?.ok && entry?.login ? String(entry.login).trim() : '';
}

export function computeBindStatusFromConfig(cfg, subscriptionId, memberId, centerNodeId) {
  const sub = (cfg.subscriptions || []).find((s) => s.id === subscriptionId) || null;
  if (!sub) return { windowBound: false, boundNodeId: '', boundHostId: '', resolvedMemberId: memberId };
  const subNode = String(sub.nodeId || '').trim();
  const subHost = String(sub.hostId || '').trim();
  if (memberId) {
    const m = (sub.poolMembers || []).find((item) => item.memberId === memberId || item.unit.toLowerCase() === memberId.toLowerCase());
    const bound = Boolean(normalizeConversationId(m?.conversationId));
    const mNode = String(m?.nodeId || '').trim();
    const mHost = String(m?.hostId || '').trim();
    return {
      windowBound: bound,
      boundNodeId: bound ? (mNode || subNode || centerNodeId) : '',
      boundHostId: bound ? (mHost || subHost) : '',
      resolvedMemberId: m?.memberId || memberId,
    };
  }
  if (sub.routeMode === 'pool') {
    const bound = (sub.poolMembers || []).some((m) => Boolean(normalizeConversationId(m?.conversationId)));
    return {
      windowBound: bound,
      boundNodeId: bound ? (subNode || centerNodeId) : '',
      boundHostId: bound ? subHost : '',
      resolvedMemberId: '',
    };
  }
  const bound = Boolean(normalizeConversationId(sub.conversationId));
  return {
    windowBound: bound,
    boundNodeId: bound ? (subNode || centerNodeId) : '',
    boundHostId: bound ? subHost : '',
    resolvedMemberId: '',
  };
}
