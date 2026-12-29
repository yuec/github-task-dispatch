import fs from 'node:fs';
import path from 'node:path';
import { resolveTargetScope } from './cluster/target-binding.mjs';
import {
  bindConversation,
  createDefaultConfig,
  loadConfig,
  normalizeConfig,
  normalizeConversationId,
  normalizeModelDeclaration,
  normalizeStringArray,
  saveConfig,
  withConfigLock,
} from './config.mjs';
import { getKv, setKv } from './db/coordination.mjs';
import { runImmediateWithRetry } from './db/migrations.mjs';
import { emitHandshakeSignal } from './handshake-events.mjs';
import { getConfigPath } from './paths.mjs';
import { resolveSubscriptionScopeKey } from './scope-key.mjs';
import { isBindingTargetBusy, resolveConn } from './pending-rebinds-busy.mjs';
import {
  isControlProtectedFromActor,
  resolvePreBindUnbindState,
  resolveUnbindModeState,
  sanitizePendingRebindRecord,
} from './role-bind-guard.mjs';
import {
  normalizeHostAdapter,
  recordBindEvent,
  recordIdentifyNonce,
  writeConversationRepoBinding,
} from './operations/handshake-store.mjs';

export { isBindingTargetBusy, isControlProtectedFromActor, resolveConn, sanitizePendingRebindRecord };

export const PENDING_REBINDS_KV_KEY = 'pending_rebinds';
export const PENDING_REBIND_REVISIONS_KV_KEY = 'pending_rebind_revisions';

export function recordHighWaterRevisionInTx(txGetKv, txSetKv, bucketKey, revision, nowMs) {
  const rev = Number(revision || 0);
  if (!bucketKey || !Number.isFinite(rev) || rev <= 0) return;
  const rawRevs = txGetKv(PENDING_REBIND_REVISIONS_KV_KEY, {});
  const revs = isPlainObject(rawRevs) ? rawRevs : {};
  if (rev > (Number(revs[bucketKey] || 0) || 0)) {
    txSetKv(PENDING_REBIND_REVISIONS_KV_KEY, { ...revs, [bucketKey]: rev }, nowMs);
  }
}

export function allocateNextPendingRevisionInTx(txGetKv, txSetKv, bucketKey, existingPending, nowMs) {
  const rawRevs = txGetKv(PENDING_REBIND_REVISIONS_KV_KEY, {});
  const revs = isPlainObject(rawRevs) ? rawRevs : {};
  const prevHigh = Number(revs[bucketKey] || 0) || 0;
  const existingRev = existingPending ? Number(existingPending.revision || 0) || 0 : 0;
  const nextRev = Math.max(prevHigh, existingRev) + 1;
  txSetKv(PENDING_REBIND_REVISIONS_KV_KEY, { ...revs, [bucketKey]: nextRev }, nowMs);
  return nextRev;
}

export const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));

export function makePendingRebindError(status, code, message, extra = {}) {
  return Object.assign(new Error(message), { status, code, ...extra });
}

export function buildPendingRebindBucketKey(subscriptionId, memberId = '') {
  return `${String(subscriptionId || '').trim()}:${String(memberId || '').trim()}`;
}

export function createKvTarget(dbOrConn) {
  const conn = resolveConn(dbOrConn);
  if (dbOrConn && typeof dbOrConn.getKv === 'function' && typeof dbOrConn.setKv === 'function') {
    return dbOrConn;
  }
  return {
    conn,
    getKv: (k, fb = null) => (conn ? getKv(conn, k, fb) : fb),
    setKv: (k, v, ts) => {
      if (conn) setKv(conn, k, v, ts);
    },
  };
}

export function runImmediateKvTx(dbOrConn, fn) {
  const conn = resolveConn(dbOrConn);
  if (conn && typeof conn.exec === 'function') {
    return runImmediateWithRetry(conn, () =>
      fn({
        getKv: (key, fallback = null) => getKv(conn, key, fallback),
        setKv: (key, value, ts) => setKv(conn, key, value, ts),
      })
    );
  }
  const target = createKvTarget(dbOrConn);
  return fn({
    getKv: (key, fallback = null) => target.getKv(key, fallback),
    setKv: (key, value, ts) => target.setKv(key, value, ts),
  });
}

function readPendingMapFromTarget(dbOrConn) {
  const conn = resolveConn(dbOrConn);
  const raw = conn
    ? getKv(conn, PENDING_REBINDS_KV_KEY, {})
    : typeof dbOrConn?.getKv === 'function'
      ? dbOrConn.getKv(PENDING_REBINDS_KV_KEY, {})
      : {};
  return isPlainObject(raw) ? raw : {};
}

export function getPendingRebindsMap(dbOrConn) {
  return { ...readPendingMapFromTarget(dbOrConn) };
}

export function getPendingRebind(dbOrConn, { subscriptionId, memberId = '' } = {}) {
  const cleanSubId = String(subscriptionId || '').trim();
  if (!dbOrConn || !cleanSubId) return null;
  const key = buildPendingRebindBucketKey(cleanSubId, memberId);
  const map = readPendingMapFromTarget(dbOrConn);
  const entry = map[key];
  return isPlainObject(entry) ? entry : null;
}

export function listPendingRebindsForScope(dbOrConn, scopeKey = '') {
  const cleanScope = String(scopeKey || '').trim();
  const map = readPendingMapFromTarget(dbOrConn);
  const out = [];
  for (const val of Object.values(map)) {
    if (!isPlainObject(val)) continue;
    if (cleanScope && String(val.scopeKey || '').trim() !== cleanScope) continue;
    out.push(val);
  }
  return out.sort(
    (a, b) =>
      Number(a.requestedAtMs || 0) - Number(b.requestedAtMs || 0) ||
      String(a.subscriptionId || '').localeCompare(String(b.subscriptionId || '')) ||
      String(a.memberId || '').localeCompare(String(b.memberId || ''))
  );
}

export function projectSanitizedPendingRebinds(
  dbOrConn,
  {
    scopeKey = '',
    allowedScopeKeys = null,
    senderNodeId = '',
    centerNodeId = '',
    redactRemote = true,
    allowStandaloneLocal = false,
    sanitizeReasonFn = null,
  } = {}
) {
  const cleanScope = String(scopeKey || '').trim();
  const allowedSet =
    allowedScopeKeys instanceof Set
      ? allowedScopeKeys
      : Array.isArray(allowedScopeKeys)
        ? new Set(allowedScopeKeys.map((s) => String(s || '').trim()).filter(Boolean))
        : null;
  const map = readPendingMapFromTarget(dbOrConn);
  const out = [];
  for (const val of Object.values(map)) {
    if (!isPlainObject(val)) continue;
    const recScope = String(val.scopeKey || '').trim();
    if (cleanScope && recScope !== cleanScope) continue;
    if (!cleanScope && allowedSet && !allowedSet.has(recScope)) continue;
    const sanitized = sanitizePendingRebindRecord(val, {
      senderNodeId,
      centerNodeId,
      redactRemote,
      allowStandaloneLocal,
      sanitizeReasonFn,
    });
    if (sanitized) out.push(sanitized);
  }
  return out.sort(
    (a, b) =>
      a.requestedAtMs - b.requestedAtMs ||
      a.subscriptionId.localeCompare(b.subscriptionId) ||
      a.memberId.localeCompare(b.memberId)
  );
}

export function deletePendingRebind(
  dbOrConn,
  { subscriptionId, memberId = '', expectedRevision = undefined, nowMs = Date.now() } = {}
) {
  const cleanSubId = String(subscriptionId || '').trim();
  const cleanMemberId = String(memberId || '').trim();
  if (!dbOrConn || !cleanSubId) {
    return { deleted: false, conflict: false, reason: 'invalid_target', previous: null };
  }
  const bucketKey = buildPendingRebindBucketKey(cleanSubId, cleanMemberId);
  const hasExpectedRev = expectedRevision !== undefined && expectedRevision !== null;
  return runImmediateKvTx(dbOrConn, ({ getKv: txGetKv, setKv: txSetKv }) => {
    const prev = txGetKv(PENDING_REBINDS_KV_KEY, {});
    const map = isPlainObject(prev) ? prev : {};
    const existing = isPlainObject(map[bucketKey]) ? map[bucketKey] : null;
    if (!existing) {
      if (hasExpectedRev && Number(expectedRevision) !== 0) {
        return { deleted: false, conflict: true, reason: 'revision_mismatch', previous: null };
      }
      return { deleted: false, conflict: false, reason: 'not_found', previous: null };
    }
    if (hasExpectedRev && Number(existing.revision) !== Number(expectedRevision)) {
      return { deleted: false, conflict: true, reason: 'revision_mismatch', previous: existing };
    }
    const nextMap = { ...map };
    delete nextMap[bucketKey];
    txSetKv(PENDING_REBINDS_KV_KEY, nextMap, nowMs);
    recordHighWaterRevisionInTx(txGetKv, txSetKv, bucketKey, existing.revision, nowMs);
    return { deleted: true, conflict: false, reason: 'deleted', previous: existing };
  });
}

export function pruneOrphanPendingRebindsForSubscription(
  dbOrConn,
  subscription,
  { nowMs = Date.now() } = {}
) {
  const subId = String(subscription?.id || '').trim();
  if (!dbOrConn || !subId) return 0;
  const isEnabled = subscription.enabled !== false;
  const isPool = subscription.routeMode === 'pool';
  const activeMembers = new Set(
    (Array.isArray(subscription.poolMembers) ? subscription.poolMembers : [])
      .filter((m) => m && m.enabled !== false)
      .map((m) => String(m.memberId || '').trim())
      .filter(Boolean)
  );
  return runImmediateKvTx(dbOrConn, ({ getKv: txGetKv, setKv: txSetKv }) => {
    const prev = txGetKv(PENDING_REBINDS_KV_KEY, {});
    if (!isPlainObject(prev)) return 0;
    let removed = 0;
    const removedRevs = [];
    const next = {};
    for (const [key, val] of Object.entries(prev)) {
      const recSubId = isPlainObject(val) ? String(val.subscriptionId || '').trim() : '';
      const belongsToSub = recSubId ? recSubId === subId : key === `${subId}:`;
      if (!belongsToSub) {
        next[key] = val;
        continue;
      }
      const recMemberId = isPlainObject(val) ? String(val.memberId || '').trim() : '';
      let shouldPrune = false;
      if (!isEnabled) shouldPrune = true;
      else if (!isPool) shouldPrune = recMemberId !== '';
      else shouldPrune = !recMemberId || !activeMembers.has(recMemberId);
      if (shouldPrune) {
        removed += 1;
        if (isPlainObject(val)) removedRevs.push([key, Number(val.revision || 0)]);
      } else {
        next[key] = val;
      }
    }
    if (removed > 0) {
      txSetKv(PENDING_REBINDS_KV_KEY, next, nowMs);
      for (const [bucketKey, rev] of removedRevs) {
        recordHighWaterRevisionInTx(txGetKv, txSetKv, bucketKey, rev, nowMs);
      }
    }
    return removed;
  });
}

export function loadConfigForBind(configPath, fallbackCfg, { strictConfig = false } = {}) {
  const cleanPath = String(configPath || '').trim();
  if (!cleanPath) {
    if (strictConfig) throw makePendingRebindError(500, 'CONFIG_NOT_CONFIGURED', 'Control configPath is not configured');
    return fallbackCfg ? normalizeConfig(fallbackCfg) : createDefaultConfig();
  }
  if (strictConfig) {
    let rawText = null;
    try {
      rawText = fs.readFileSync(cleanPath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') return createDefaultConfig();
      throw makePendingRebindError(500, 'CONFIG_READ_ERROR', 'Failed to read config file');
    }
    let rawCfg;
    try {
      rawCfg = JSON.parse(rawText);
    } catch {
      throw makePendingRebindError(500, 'CONFIG_READ_ERROR', 'Failed to parse config file');
    }
    if (!isPlainObject(rawCfg)) {
      throw makePendingRebindError(500, 'CONFIG_READ_ERROR', 'Invalid config JSON root: expected object');
    }
    return normalizeConfig(rawCfg);
  }
  if (fs.existsSync(cleanPath)) return loadConfig(cleanPath);
  return fallbackCfg ? normalizeConfig(fallbackCfg) : createDefaultConfig();
}

export function resolveMemberForSub(sub, memberId = '') {
  const cleanMemberId = String(memberId || '').trim();
  if (sub.routeMode === 'pool' && !cleanMemberId) {
    throw makePendingRebindError(
      400,
      'MEMBER_ID_REQUIRED',
      `memberId is required when binding pool subscription ${sub.id}`
    );
  }
  if (cleanMemberId || sub.routeMode === 'pool') {
    const member = (sub.poolMembers || []).find(
      (m) => m.memberId === cleanMemberId || m.unit.toLowerCase() === cleanMemberId.toLowerCase()
    );
    if (!member) {
      throw makePendingRebindError(404, 'POOL_MEMBER_NOT_FOUND', `Pool member not found: ${cleanMemberId}`);
    }
    return member;
  }
  return null;
}

function normalizeModelInputs(model, fallbackModels) {
  const hasModel = model !== undefined && model !== null;
  let cleanModel;
  if (hasModel) {
    try {
      cleanModel = normalizeModelDeclaration(model, { allowEmpty: false });
    } catch (err) {
      throw makePendingRebindError(400, 'INVALID_MODEL', String(err?.message || err));
    }
  }
  const hasFallbackModels = fallbackModels !== undefined;
  let cleanFallbackModels;
  if (hasFallbackModels) {
    if (!Array.isArray(fallbackModels)) {
      throw makePendingRebindError(400, 'INVALID_MODEL', 'fallbackModels must be an array');
    }
    try {
      cleanFallbackModels = normalizeStringArray(fallbackModels).map((item) =>
        normalizeModelDeclaration(item, { allowEmpty: false })
      );
    } catch (err) {
      throw makePendingRebindError(400, 'INVALID_MODEL', String(err?.message || err));
    }
  }
  return { hasModel, cleanModel, hasFallbackModels, cleanFallbackModels };
}

export function computeNormalizedBindTarget({
  existingSub,
  existingMember,
  windowMode,
  conversationId,
  nodeId,
  hostId,
  senderNodeId,
  centerNodeId,
  centerHostId,
  model,
  fallbackModels,
}) {
  const rawMode = String(windowMode || '').trim();
  if (rawMode && !['bound', 'ephemeral', 'unbind'].includes(rawMode)) {
    throw makePendingRebindError(400, 'INVALID_WINDOW_MODE', `Invalid windowMode "${rawMode}"`);
  }
  const effectiveWindowMode = rawMode === 'unbind' ? 'unbind' : rawMode === 'ephemeral' ? 'ephemeral' : 'bound';
  const isClearingMode = effectiveWindowMode === 'ephemeral' || effectiveWindowMode === 'unbind';
  const cleanConvId = isClearingMode ? '' : normalizeConversationId(conversationId);
  if (!isClearingMode && !cleanConvId) {
    throw makePendingRebindError(400, 'INVALID_CONVERSATION_ID', 'Valid conversationId is required for bound mode');
  }

  const cleanCenterNodeId = String(centerNodeId || '').trim();
  const cleanCenterHostId = String(centerHostId || '').trim();
  const cleanSenderNodeId = String(senderNodeId || '').trim();
  const currentScope = resolveTargetScope(existingSub, existingMember);
  const isCurrentCenterOwned =
    !currentScope.nodeId || (Boolean(cleanCenterNodeId) && currentScope.nodeId === cleanCenterNodeId);

  const rawNodeArg = nodeId !== undefined && nodeId !== null ? String(nodeId).trim() : undefined;
  const rawHostArg = hostId !== undefined && hostId !== null ? String(hostId).trim() : undefined;

  const { ctrlUnbind, resetScope } = resolveUnbindModeState(existingSub, existingMember, effectiveWindowMode, {
    centerNodeId: cleanCenterNodeId, centerHostId: cleanCenterHostId,
  });
  let targetNodeId = '';
  let targetHostId = '';
  let bindScopePatch = {};
  if (ctrlUnbind) {
    bindScopePatch = { nodeId: '', hostId: '' };
  } else if (resetScope) {
    targetNodeId = resetScope.nodeId;
    targetHostId = resetScope.hostId;
    bindScopePatch = { nodeId: resetScope.nodeId, hostId: resetScope.hostId };
  } else if (effectiveWindowMode === 'bound') {
    const incomingNode = rawNodeArg !== undefined ? rawNodeArg : cleanSenderNodeId;
    targetNodeId = incomingNode || cleanCenterNodeId;
    const isTargetCenter =
      !targetNodeId || (Boolean(cleanCenterNodeId) && targetNodeId === cleanCenterNodeId);
    targetHostId =
      rawHostArg || (isTargetCenter ? cleanCenterHostId : isCurrentCenterOwned ? currentScope.hostId : '');
    bindScopePatch = {
      ...(targetNodeId ? { nodeId: targetNodeId } : nodeId !== undefined ? { nodeId: '' } : {}),
      ...(targetHostId ? { hostId: targetHostId } : hostId !== undefined ? { hostId: '' } : {}),
    };
  } else if (isCurrentCenterOwned) {
    const isSenderCenter =
      !cleanSenderNodeId || !cleanCenterNodeId || cleanSenderNodeId === cleanCenterNodeId;
    targetNodeId = isSenderCenter
      ? rawNodeArg || currentScope.nodeId || cleanCenterNodeId
      : currentScope.nodeId || cleanCenterNodeId;
    targetHostId = isSenderCenter
      ? rawHostArg || currentScope.hostId || cleanCenterHostId
      : currentScope.hostId || cleanCenterHostId;
    bindScopePatch = isSenderCenter
      ? {
          ...(rawHostArg ? { hostId: rawHostArg } : targetHostId ? { hostId: targetHostId } : {}),
          ...(rawNodeArg !== undefined || targetNodeId ? { nodeId: targetNodeId } : {}),
        }
      : {
          ...(targetNodeId ? { nodeId: targetNodeId } : {}),
          ...(targetHostId ? { hostId: targetHostId } : {}),
        };
  } else {
    targetNodeId = currentScope.nodeId;
    targetHostId = currentScope.hostId;
    bindScopePatch = {};
  }

  const { hasModel, cleanModel, hasFallbackModels, cleanFallbackModels } = normalizeModelInputs(
    model,
    fallbackModels
  );

  const curConvId = existingMember
    ? normalizeConversationId(existingMember.conversationId)
    : normalizeConversationId(existingSub.conversationId);
  const curIsEphemeral = existingMember
    ? existingMember.windowMode === 'ephemeral'
    : existingSub.routeMode === 'ephemeral';
  const curModel = existingMember
    ? String(existingMember.model || 'inherit').trim() || 'inherit'
    : String(existingSub.model || 'inherit').trim() || 'inherit';
  const curFallback = normalizeStringArray(
    existingMember ? existingMember.fallbackModels : existingSub.fallbackModels
  ).map((m) => normalizeModelDeclaration(m, { allowEmpty: false }));

  const curNormNodeId = isCurrentCenterOwned ? currentScope.nodeId || cleanCenterNodeId : currentScope.nodeId;
  const curNormHostId = isCurrentCenterOwned ? currentScope.hostId || cleanCenterHostId : currentScope.hostId;

  const modelMatches = !hasModel || cleanModel === curModel;
  const fallbackMatches =
    !hasFallbackModels || JSON.stringify(cleanFallbackModels) === JSON.stringify(curFallback);

  const clearRespectsIncomingHost =
    isCurrentCenterOwned && (!cleanSenderNodeId || !cleanCenterNodeId || cleanSenderNodeId === cleanCenterNodeId);
  const clearHostMatches =
    !clearRespectsIncomingHost ||
    !rawHostArg ||
    targetHostId.toLowerCase() === curNormHostId.toLowerCase();

  const rawCurNodeId = String((existingMember ? existingMember.nodeId : existingSub.nodeId) || '').trim();
  const rawCurHostId = String((existingMember ? existingMember.hostId : existingSub.hostId) || '').trim();
  let isNoop = false;
  if (ctrlUnbind) {
    isNoop = !curIsEphemeral && curConvId === '' && !currentScope.nodeId && !currentScope.hostId && modelMatches && fallbackMatches;
  } else if (resetScope) {
    isNoop =
      curIsEphemeral && curConvId === '' && rawCurNodeId === resetScope.nodeId &&
      rawCurHostId.toLowerCase() === resetScope.hostId.toLowerCase() && modelMatches && fallbackMatches;
  } else if (effectiveWindowMode === 'unbind') {
    isNoop = !curIsEphemeral && curConvId === '' && clearHostMatches && modelMatches && fallbackMatches;
  } else if (effectiveWindowMode === 'ephemeral') {
    isNoop = curIsEphemeral && curConvId === '' && clearHostMatches && modelMatches && fallbackMatches;
  } else {
    isNoop =
      !curIsEphemeral && curConvId === cleanConvId && targetNodeId === curNormNodeId &&
      targetHostId.toLowerCase() === curNormHostId.toLowerCase() && modelMatches && fallbackMatches;
  }

  return {
    effectiveWindowMode,
    isClearingMode,
    cleanConvId,
    targetNodeId,
    targetHostId,
    isCurrentCenterOwned,
    bindScopePatch,
    hasModel,
    cleanModel,
    hasFallbackModels,
    cleanFallbackModels,
    isNoop,
  };
}

export function assertPendingRevisionMatches(existingPending, expectedRevision) {
  if (expectedRevision === undefined || expectedRevision === null) return;
  const expected = Number(expectedRevision);
  const actual = existingPending ? Number(existingPending.revision || 0) : 0;
  if (!existingPending || actual !== expected) {
    throw makePendingRebindError(409, 'PENDING_REBIND_CONFLICT', 'Pending rebind revision conflict');
  }
}

export function publishBindingEvents(
  events,
  { scopeKey, subscriptionId, memberId, windowMode, nodeId, hostId, extra = {}, displaced = [], subScopeById = null }
) {
  if (!events || typeof events.publish !== 'function') return;
  if (scopeKey) {
    events.publish({
      type: 'binding_updated',
      data: { scopeKey, subscriptionId, memberId, windowMode, nodeId, hostId, ...extra },
    });
  }
  for (const d of displaced || []) {
    const dScope = subScopeById ? subScopeById.get(d.subscriptionId) : scopeKey;
    if (!dScope) continue;
    events.publish({
      type: 'binding_updated',
      data: {
        scopeKey: dScope,
        subscriptionId: d.subscriptionId,
        memberId: d.memberId || '',
        windowMode: 'unbind',
        displaced: true,
        nodeId,
        hostId,
      },
    });
  }
}

export async function runWithOptionalConfigLock(configPath, fn) {
  const cleanPath = String(configPath || '').trim();
  if (!cleanPath) return await fn();
  return await withConfigLock(fn, { configPath: cleanPath });
}

export function commitBindConfigAndKv({
  dbTarget, kvTarget, currentCfg, targetConfigPath, subscriptionId, memberId, conversationId, windowMode,
  model, fallbackModels, hostProjectId = '', scopePatch = {}, cleanHost = '',
  fallbackNodeId = '', fallbackHostId = '', cleanCenterNodeId = '', cleanCenterHostId = '',
  callerNodeId = '', expectedPendingRevision = undefined, recheckBusyInTx = false, busyCheckArgs = null,
  displacedBusyChecks = [], beforeCommitInTx = null, cleanNonce = '', nonceOwnerNodeId = '',
  omitWorkspaceFields = true, lockNowMs = Date.now(),
}) {
  const { ctrlUnbind, resetScope } = resolvePreBindUnbindState(
    currentCfg, subscriptionId, memberId, windowMode, { centerNodeId: cleanCenterNodeId, centerHostId: cleanCenterHostId }
  );
  const nextBound = bindConversation(currentCfg, {
    subscriptionId, memberId, conversationId, windowMode,
    ...(model !== undefined ? { model } : {}),
    ...(Array.isArray(fallbackModels) ? { fallbackModels } : {}),
    ...(hostProjectId ? { hostProjectId } : {}),
    ...scopePatch, centerNodeId: cleanCenterNodeId, centerHostId: cleanCenterHostId, callerNodeId,
  });
  const resolvedMemberId = nextBound.member?.memberId || '';
  const effectiveHostId = ctrlUnbind
    ? ''
    : resetScope
      ? resetScope.hostId
      : nextBound.member?.hostId || nextBound.subscription.hostId || fallbackHostId || cleanCenterHostId || '';
  const effectiveNodeId = ctrlUnbind
    ? ''
    : resetScope
      ? resetScope.nodeId
      : nextBound.member?.nodeId || nextBound.subscription.nodeId || fallbackNodeId || cleanCenterNodeId;
  const effectiveWindowMode =
    windowMode === 'unbind' ? 'unbind' : nextBound.member?.windowMode || nextBound.subscription.routeMode;
  const bucketKey = buildPendingRebindBucketKey(nextBound.subscription.id, resolvedMemberId);
  const prevConfigRaw =
    targetConfigPath && fs.existsSync(targetConfigPath) ? fs.readFileSync(targetConfigPath, 'utf8') : null;
  let configWritten = false;

  try {
    const txOut = runImmediateKvTx(dbTarget, ({ getKv: txGetKv, setKv: txSetKv }) => {
      const prevMap = txGetKv(PENDING_REBINDS_KV_KEY, {});
      const map = isPlainObject(prevMap) ? prevMap : {};
      const existing = isPlainObject(map[bucketKey]) ? map[bucketKey] : null;
      if (expectedPendingRevision !== undefined && expectedPendingRevision !== null) {
        assertPendingRevisionMatches(existing, expectedPendingRevision);
      }
      if (recheckBusyInTx && busyCheckArgs && isBindingTargetBusy(busyCheckArgs)) {
        return { busyInTx: true, busyReason: 'target_busy', existingPending: existing };
      }
      if (typeof beforeCommitInTx === 'function') {
        const rejectRes = beforeCommitInTx({ existing, effectiveNodeId });
        if (rejectRes) return rejectRes;
      }
      if (recheckBusyInTx && Array.isArray(displacedBusyChecks)) {
        for (const item of displacedBusyChecks) {
          if (item?.busyCheckArgs && isBindingTargetBusy(item.busyCheckArgs)) {
            return {
              busyInTx: true,
              busyReason: 'displaced_target_busy',
              displacedTarget: item.target,
              existingPending: existing,
            };
          }
        }
      }
      if (existing) {
        const nextMap = { ...map };
        delete nextMap[bucketKey];
        txSetKv(PENDING_REBINDS_KV_KEY, nextMap, lockNowMs);
        recordHighWaterRevisionInTx(txGetKv, txSetKv, bucketKey, existing.revision, lockNowMs);
      }
      const eventNodeId = ctrlUnbind ? '' : resetScope ? resetScope.nodeId : effectiveNodeId || cleanCenterNodeId;
      const bindEvt = recordBindEvent(
        kvTarget,
        {
          subscriptionId: nextBound.subscription.id,
          memberId: resolvedMemberId,
          conversationId,
          windowMode: effectiveWindowMode,
          host: cleanHost || normalizeHostAdapter(effectiveHostId),
          hostId: effectiveHostId,
          nodeId: eventNodeId,
        },
        { nowMs: lockNowMs }
      );
      const isTargetCenter =
        !effectiveNodeId || (Boolean(cleanCenterNodeId) && effectiveNodeId === cleanCenterNodeId);
      if (windowMode === 'bound' && conversationId && isTargetCenter) {
        writeConversationRepoBinding(kvTarget, conversationId, nextBound.subscription, {
          nowMs: lockNowMs,
          throwOnError: true,
        });
      }
      if (cleanNonce && windowMode === 'bound') {
        const ownerNode = nonceOwnerNodeId || eventNodeId;
        recordIdentifyNonce(
          kvTarget,
          cleanNonce,
          { conversationId, hostId: effectiveHostId, nodeId: ownerNode },
          { nowMs: lockNowMs, ownerNodeId: ownerNode, enforceOwnership: true, omitWorkspaceFields }
        );
      }
      const savedCfg = targetConfigPath ? saveConfig(nextBound.config, targetConfigPath) : nextBound.config;
      configWritten = Boolean(targetConfigPath);
      return { busyInTx: false, lastBindEvent: bindEvt, savedCfg, clearedPendingRevision: existing ? Number(existing.revision || 0) : 0 };
    });

    if (txOut.busyInTx) {
      return {
        busyInTx: true,
        busyReason: txOut.busyReason || 'target_busy',
        ...(txOut.displacedTarget ? { displacedTarget: txOut.displacedTarget } : {}),
        existingPending: txOut.existingPending,
      };
    }
    return {
      busyInTx: false, nextBound, savedCfg: txOut.savedCfg, cleanConvId: conversationId,
      resolvedMemberId, effectiveHostId, effectiveNodeId, effectiveWindowMode,
      lastBindEvent: txOut.lastBindEvent, clearedPendingRevision: txOut.clearedPendingRevision || 0,
    };
  } catch (err) {
    if (configWritten && targetConfigPath) {
      try {
        if (prevConfigRaw !== null) fs.writeFileSync(targetConfigPath, prevConfigRaw, 'utf8');
        else if (fs.existsSync(targetConfigPath)) fs.unlinkSync(targetConfigPath);
      } catch (rbErr) {
        err.configRollbackError = rbErr?.message || String(rbErr);
      }
    }
    throw err;
  }
}

export function resolveBindContext({ db = null, conn = null, configPath = '', subscriptionId, centerNodeId = '', senderNodeId = '' }) {
  const dbTarget = db || conn;
  const cleanSubId = String(subscriptionId || '').trim();
  const targetConfigPath = configPath === undefined ? getConfigPath() : String(configPath || '').trim();
  const cleanCenterNodeId =
    String(centerNodeId || '').trim() ||
    String(dbTarget?.getClusterState?.()?.centerNodeId || '').trim();
  return {
    dbTarget,
    sqlConn: resolveConn(dbTarget),
    kvTarget: createKvTarget(dbTarget),
    cleanSubId,
    targetConfigPath,
    cleanCenterNodeId,
    actorNodeId: String(senderNodeId || '').trim(),
  };
}

export function loadValidatedSubAndMember(
  currentCfg,
  cleanSubId,
  memberId,
  actorNodeId,
  cleanCenterNodeId,
  { skipControlProtection = false } = {}
) {
  const subScopeById = new Map(
    (currentCfg.subscriptions || []).map((s) => [s.id, resolveSubscriptionScopeKey(s)])
  );
  const existingSub = (currentCfg.subscriptions || []).find((s) => s.id === cleanSubId) || null;
  if (!existingSub) {
    throw makePendingRebindError(404, 'SUBSCRIPTION_NOT_FOUND', `Subscription not found: ${cleanSubId}`);
  }
  if (!skipControlProtection && isControlProtectedFromActor(existingSub, actorNodeId, cleanCenterNodeId)) {
    throw makePendingRebindError(403, 'CONTROL_ROLE_PROTECTED', 'Control role is bound to another node');
  }
  const existingMember = resolveMemberForSub(existingSub, memberId);
  return {
    subScopeById,
    existingSub,
    existingMember,
    resolvedMemberId: existingMember?.memberId || '',
    targetScopeKey: resolveSubscriptionScopeKey(existingSub),
  };
}

export function emitOutcomeSignalAndEvents({
  kvTarget,
  events,
  emitSignal = true,
  dataDir = '',
  targetConfigPath = '',
  scopeKey = '',
  subscriptionId = '',
  memberId = '',
  conversationId = '',
  nonce = '',
  windowMode = '',
  nodeId = '',
  hostId = '',
  extra = {},
  displaced = [],
  subScopeById = null,
}) {
  if (emitSignal) {
    const effectiveDataDir =
      dataDir || (targetConfigPath ? path.dirname(path.resolve(targetConfigPath)) : '');
    emitHandshakeSignal({
      db: kvTarget,
      ...(effectiveDataDir ? { dataDir: effectiveDataDir } : {}),
      kind: 'bind',
      action: 'bind',
      subscriptionId,
      memberId,
      conversationId,
      ...(nonce ? { nonce } : {}),
    });
  }
  publishBindingEvents(events, {
    scopeKey,
    subscriptionId,
    memberId,
    windowMode,
    nodeId,
    hostId,
    extra,
    displaced,
    subScopeById,
  });
}

export function buildScopePatchForPendingRecord(
  pendingRebind, existingSub, existingMember, cleanCenterNodeId, cleanCenterHostId = ''
) {
  const { ctrlUnbind, resetScope } = resolveUnbindModeState(existingSub, existingMember, pendingRebind?.windowMode, {
    centerNodeId: cleanCenterNodeId, centerHostId: cleanCenterHostId,
  });
  if (ctrlUnbind) return { nodeId: '', hostId: '' };
  if (resetScope) return resetScope;
  const currentScope = resolveTargetScope(existingSub, existingMember);
  const isCurrentCenterOwned =
    !currentScope.nodeId || (Boolean(cleanCenterNodeId) && currentScope.nodeId === cleanCenterNodeId);
  const targetNodeId = String(pendingRebind.targetNodeId || '').trim();
  const targetHostId = String(pendingRebind.targetHostId || '').trim();
  if (pendingRebind.windowMode === 'bound') {
    const patch = { nodeId: targetNodeId || cleanCenterNodeId };
    if (targetHostId || pendingRebind.targetHostId !== undefined) patch.hostId = targetHostId;
    return patch;
  }
  return isCurrentCenterOwned ? { ...(targetNodeId ? { nodeId: targetNodeId } : {}), ...(targetHostId ? { hostId: targetHostId } : {}) } : {};
}
