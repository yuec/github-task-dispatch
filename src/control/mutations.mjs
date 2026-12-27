import crypto from 'node:crypto';
import path from 'node:path';
import { collectTargetBindingWarnings, normalizeCenterHostId } from '../shared/cluster/target-binding.mjs';
import {
  bindConversation,
  normalizeConversationId,
  normalizeModelDeclaration,
  removeSubscription,
  saveConfig,
  upsertSubscription,
  withConfigLock,
} from '../shared/config.mjs';
import { listHostRuntimes } from '../shared/db/host-runtimes.mjs';
import { releaseOccupancy } from '../shared/db/layer2-subscriptions.mjs';
import { deleteSubscriptionData } from '../shared/db/purge.mjs';
import { checkBodyNodeId, isValidControlHostId } from '../shared/dispatch-routing.mjs';
import { applyRepoPreset } from '../shared/factory-init.mjs';
import { resolveScopedGithubAccountStrict } from '../shared/github-accounts.mjs';
import { emitHandshakeSignal } from '../shared/handshake-events.mjs';
import {
  getBindEventRecord,
  getIdentifyNonceResult,
  normalizeHostAdapter,
  normalizeIdentifyNonce,
  recordBindEvent,
  recordIdentifyNonce,
} from '../shared/operations/handshake-store.mjs';
import { setConversationRepoBinding } from '../shared/operations/session.mjs';
import { parseScopeKey, resolveSubscriptionScopeKey } from '../shared/scope-key.mjs';
import {
  assertConfigPath,
  buildScopeAndDirectory,
  computeBindStatusFromConfig,
  createKvTarget,
  failRoute,
  isControlBoundToOtherNode,
  isPlainObject,
  loadControlConfigStrict,
  makeHttpError,
  prepareSubscriptionForSave,
  resolveCachedAuthLogin,
} from './mutation-helpers.mjs';

async function executeRoleBind({ ctx, conn, db, events, configPath, instanceBootId, centerHostId = '', allowNonce = false, getLivenessSnapshot = null }) {
  const payload = ctx.json;
  if (!isPlainObject(payload)) throw makeHttpError(400, 'INVALID_BIND_PAYLOAD', 'Bind payload must be a JSON object');
  const nodeErr = checkBodyNodeId(payload, ctx.senderNodeId);
  if (nodeErr) return nodeErr;

  const subscriptionId = typeof payload.subscriptionId === 'string' ? payload.subscriptionId.trim() : '';
  if (!subscriptionId) throw makeHttpError(400, 'INVALID_SUBSCRIPTION_ID', 'subscriptionId is required');
  if (payload.memberId !== undefined && typeof payload.memberId !== 'string') {
    throw makeHttpError(400, 'INVALID_MEMBER_ID', 'memberId must be a string');
  }
  const memberId = typeof payload.memberId === 'string' ? payload.memberId.trim() : '';
  const windowMode = payload.windowMode === undefined ? 'bound' : String(payload.windowMode || '').trim();
  if (!['bound', 'ephemeral', 'unbind'].includes(windowMode)) {
    throw makeHttpError(400, 'INVALID_WINDOW_MODE', `Invalid windowMode "${windowMode}"`);
  }

  let hostId = '';
  if (payload.hostId !== undefined && payload.hostId !== null) {
    if (typeof payload.hostId !== 'string') throw makeHttpError(400, 'INVALID_HOST_ID', 'hostId must be a string');
    hostId = payload.hostId.trim();
    if (hostId && !isValidControlHostId(hostId)) throw makeHttpError(400, 'INVALID_HOST_ID', 'Invalid hostId');
  }
  if (windowMode === 'bound' && !isValidControlHostId(hostId)) {
    throw makeHttpError(400, 'INVALID_HOST_ID', 'Valid hostId is required for bound mode');
  }
  const conversationId = windowMode === 'bound' ? normalizeConversationId(payload.conversationId) : '';
  if (windowMode === 'bound' && !conversationId) {
    throw makeHttpError(400, 'INVALID_CONVERSATION_ID', 'Valid conversationId is required for bound mode');
  }

  let cleanNonce = '';
  if (allowNonce && payload.nonce !== undefined && payload.nonce !== null && String(payload.nonce).trim() !== '') {
    cleanNonce = normalizeIdentifyNonce(payload.nonce);
    if (!cleanNonce) throw makeHttpError(400, 'INVALID_NONCE', 'Invalid identify nonce');
  }

  if (payload.model !== undefined && payload.model !== null) {
    try { normalizeModelDeclaration(payload.model, { allowEmpty: false }); } catch (err) {
      throw makeHttpError(400, 'INVALID_MODEL', String(err?.message || err));
    }
  }
  if (payload.fallbackModels !== undefined) {
    if (!Array.isArray(payload.fallbackModels)) throw makeHttpError(400, 'INVALID_MODEL', 'fallbackModels must be an array');
    try {
      for (const m of payload.fallbackModels) normalizeModelDeclaration(m, { allowEmpty: false });
    } catch (err) {
      throw makeHttpError(400, 'INVALID_MODEL', String(err?.message || err));
    }
  }

  const centerNodeId = ctx.clusterState.centerNodeId;
  const kvTarget = createKvTarget(conn, db);
  const { bound, subScopeById, lastBindEvent, nowMs, effectiveHostId, effectiveWindowMode } = await withConfigLock(
    () => {
      const currentCfg = loadControlConfigStrict(configPath);
      const scopeMap = new Map((currentCfg.subscriptions || []).map((s) => [s.id, resolveSubscriptionScopeKey(s)]));
      const existingSub = (currentCfg.subscriptions || []).find((s) => s.id === subscriptionId) || null;
      if (!existingSub) throw makeHttpError(404, 'SUBSCRIPTION_NOT_FOUND', `Subscription not found: ${subscriptionId}`);
      if (isControlBoundToOtherNode(existingSub, ctx.senderNodeId, centerNodeId)) {
        throw makeHttpError(403, 'CONTROL_ROLE_PROTECTED', 'Control role is bound to another node');
      }
      if (existingSub.routeMode === 'pool' && !memberId) {
        throw makeHttpError(400, 'MEMBER_ID_REQUIRED', `memberId is required when binding pool subscription ${existingSub.id}`);
      }
      let nextBound;
      try {
        nextBound = bindConversation(currentCfg, {
          subscriptionId,
          memberId,
          conversationId,
          windowMode,
          model: payload.model,
          fallbackModels: payload.fallbackModels,
          ...(windowMode === 'bound'
            ? { nodeId: ctx.senderNodeId, hostId }
            : { ...(hostId ? { hostId } : {}), ...(payload.nodeId !== undefined ? { nodeId: ctx.senderNodeId } : {}) }),
        });
      } catch (err) {
        if (err?.code === 'MEMBER_ID_REQUIRED') throw makeHttpError(400, 'MEMBER_ID_REQUIRED', err.message);
        if (/Pool member not found/i.test(String(err?.message || ''))) {
          throw makeHttpError(404, 'POOL_MEMBER_NOT_FOUND', err.message);
        }
        throw makeHttpError(400, 'INVALID_BIND_PAYLOAD', String(err?.message || err));
      }

      const lockNowMs = Date.now();
      const lockHostId = nextBound.member?.hostId || nextBound.subscription.hostId || hostId || '';
      const lockWindowMode =
        windowMode === 'unbind' ? 'unbind' : nextBound.member?.windowMode || nextBound.subscription.routeMode;

      // Claim or verify identify nonce BEFORE persisting config/bind_events so conflicts fail with zero writes.
      if (cleanNonce) {
        if (windowMode === 'bound') {
          recordIdentifyNonce(
            kvTarget,
            cleanNonce,
            { conversationId, hostId: lockHostId, nodeId: ctx.senderNodeId },
            { nowMs: lockNowMs, ownerNodeId: ctx.senderNodeId, enforceOwnership: true, omitWorkspaceFields: true }
          );
        } else {
          const existingNonce = getIdentifyNonceResult(kvTarget, cleanNonce, { nowMs: lockNowMs });
          if (existingNonce && String(existingNonce.nodeId || '').trim() !== ctx.senderNodeId) {
            throw makeHttpError(409, 'NONCE_OWNERSHIP_CONFLICT', 'Identify nonce is already owned by another node');
          }
        }
      }

      saveConfig(nextBound.config, configPath);
      const lockBindEvent = recordBindEvent(
        kvTarget,
        {
          subscriptionId: nextBound.subscription.id,
          memberId: nextBound.member?.memberId || '',
          conversationId,
          windowMode: lockWindowMode,
          host: normalizeHostAdapter(lockHostId),
          hostId: lockHostId,
          nodeId: ctx.senderNodeId,
        },
        { nowMs: lockNowMs }
      );
      if (windowMode === 'bound' && conversationId && ctx.senderNodeId === centerNodeId) {
        setConversationRepoBinding(kvTarget, conversationId, nextBound.subscription, { nowMs: lockNowMs });
      }
      return {
        bound: nextBound,
        subScopeById: scopeMap,
        lastBindEvent: lockBindEvent,
        nowMs: lockNowMs,
        effectiveHostId: lockHostId,
        effectiveWindowMode: lockWindowMode,
      };
    },
    { configPath }
  );

  const targetScopeKey = resolveSubscriptionScopeKey(bound.subscription);

  emitHandshakeSignal({
    db: kvTarget,
    dataDir: path.dirname(path.resolve(configPath)),
    kind: 'bind',
    action: 'bind',
    subscriptionId: bound.subscription.id,
    memberId: bound.member?.memberId || '',
    conversationId,
    nonce: cleanNonce,
  });

  if (targetScopeKey) {
    events.publish({
      type: 'binding_updated',
      data: {
        scopeKey: targetScopeKey,
        subscriptionId: bound.subscription.id,
        memberId: bound.member?.memberId || '',
        windowMode: effectiveWindowMode,
        nodeId: ctx.senderNodeId,
        hostId: effectiveHostId,
      },
    });
  }
  for (const d of bound.displaced || []) {
    const dScope = subScopeById.get(d.subscriptionId);
    if (!dScope) continue;
    events.publish({
      type: 'binding_updated',
      data: {
        scopeKey: dScope,
        subscriptionId: d.subscriptionId,
        memberId: d.memberId || '',
        windowMode: 'unbind',
        displaced: true,
        nodeId: ctx.senderNodeId,
        hostId: effectiveHostId,
      },
    });
  }

  const { directoryHash, scope } = buildScopeAndDirectory(conn, db, configPath, targetScopeKey, {
    senderNodeId: ctx.senderNodeId,
    centerNodeId,
    centerHostId,
    nowMs,
    getLivenessSnapshot,
  });

  return {
    status: 200,
    body: {
      ok: true,
      proto: 1,
      subscriptionId: bound.subscription.id,
      memberId: bound.member?.memberId || '',
      unit: bound.member?.unit || bound.subscription.unit,
      windowMode: effectiveWindowMode,
      conversationId,
      hostId: effectiveHostId,
      displaced: bound.displaced || [],
      lastBindEvent,
      controlEpoch: ctx.clusterState.controlEpoch,
      saltEpoch: ctx.clusterState.saltEpoch,
      instanceBootId,
      directoryHash,
      scope,
    },
  };
}

/**
 * Register Center `proto: 1` envelope-authenticated handshake, role/subscription, preset,
 * and slot-release mutation routes onto the Control server route table.
 */
export function registerControlMutationRoutes(routeTable, { conn, db = null, events, configPath = '', instanceBootId = '', centerHostId = '', getLivenessSnapshot = null }) {
  const cleanCenterHostId = normalizeCenterHostId(centerHostId);
  routeTable.set('POST /v1/handshakes/identify', {
    authMode: 'envelope',
    handler: async (ctx) => {
      try {
        assertConfigPath(configPath);
        const payload = ctx.json;
        if (!isPlainObject(payload)) throw makeHttpError(400, 'INVALID_IDENTIFY_PAYLOAD', 'Identify payload must be a JSON object');
        const nodeErr = checkBodyNodeId(payload, ctx.senderNodeId);
        if (nodeErr) return nodeErr;
        const hostId = typeof payload.hostId === 'string' ? payload.hostId.trim() : '';
        if (!isValidControlHostId(hostId)) throw makeHttpError(400, 'INVALID_HOST_ID', 'Invalid hostId');
        const conversationId = normalizeConversationId(payload.conversationId);
        if (!conversationId) throw makeHttpError(400, 'INVALID_CONVERSATION_ID', 'Invalid conversationId');
        const nonce = normalizeIdentifyNonce(payload.nonce);
        if (!nonce) throw makeHttpError(400, 'INVALID_NONCE', 'Invalid identify nonce');

        const nowMs = Date.now();
        const kvTarget = createKvTarget(conn, db);
        const entry = recordIdentifyNonce(
          kvTarget,
          nonce,
          { conversationId, hostId, nodeId: ctx.senderNodeId },
          { nowMs, ownerNodeId: ctx.senderNodeId, enforceOwnership: true, omitWorkspaceFields: true }
        );
        emitHandshakeSignal({
          db: kvTarget,
          dataDir: path.dirname(path.resolve(configPath)),
          kind: 'identify',
          action: 'identify',
          conversationId,
          nonce,
        });
        const nonceHash = crypto.createHash('sha256').update(nonce, 'utf8').digest('hex');
        events.publish({
          type: 'handshake_updated',
          data: { kind: 'identify', nodeId: ctx.senderNodeId, hostId, nonceHash },
        });
        return {
          status: 200,
          body: { ok: true, proto: 1, kind: 'identify', nodeId: ctx.senderNodeId, hostId, identifiedAt: entry.identifiedAt },
        };
      } catch (err) {
        return failRoute(err, configPath);
      }
    },
  });

  routeTable.set('POST /v1/handshakes/bind', {
    authMode: 'envelope',
    handler: async (ctx) => {
      try {
        assertConfigPath(configPath);
        return await executeRoleBind({ ctx, conn, db, events, configPath, instanceBootId, centerHostId: cleanCenterHostId, allowNonce: true, getLivenessSnapshot });
      } catch (err) {
        return failRoute(err, configPath);
      }
    },
  });

  routeTable.set('GET /v1/handshakes/status', {
    authMode: 'envelope',
    handler: async (ctx) => {
      try {
        assertConfigPath(configPath);
        const action = String(ctx.query.get('action') || '').trim().toLowerCase();
        if (action === 'identify') {
          const nonce = normalizeIdentifyNonce(ctx.query.get('nonce'));
          if (!nonce) throw makeHttpError(400, 'INVALID_NONCE', 'Invalid or missing nonce');
          const identifiedSession = getIdentifyNonceResult(db || conn, nonce, {
            ownerNodeId: ctx.senderNodeId,
            enforceOwnership: true,
            sanitizeForRemote: true,
          });
          return {
            status: 200,
            body: { ok: true, proto: 1, action: 'identify', found: Boolean(identifiedSession), identifiedSession },
          };
        }
        if (action === 'bind') {
          const subscriptionId = String(ctx.query.get('subscriptionId') || '').trim();
          const memberId = String(ctx.query.get('memberId') || '').trim();
          if (!subscriptionId) throw makeHttpError(400, 'INVALID_SUBSCRIPTION_ID', 'subscriptionId is required');
          const cfg = loadControlConfigStrict(configPath);
          const { windowBound, boundNodeId, boundHostId, resolvedMemberId } = computeBindStatusFromConfig(
            cfg,
            subscriptionId,
            memberId,
            ctx.clusterState.centerNodeId
          );
          const rawEvent =
            getBindEventRecord(db || conn, { subscriptionId, memberId: resolvedMemberId }) ||
            (resolvedMemberId !== memberId ? getBindEventRecord(db || conn, { subscriptionId, memberId }) : null);
          const sanitizedEvent = rawEvent
            ? {
                ...rawEvent,
                conversationId:
                  String(rawEvent.nodeId || '').trim() === ctx.senderNodeId ? String(rawEvent.conversationId || '') : '',
              }
            : null;
          return {
            status: 200,
            body: {
              ok: true,
              proto: 1,
              action: 'bind',
              found: Boolean(sanitizedEvent),
              subscriptionId,
              memberId: resolvedMemberId || memberId,
              windowBound,
              boundNodeId,
              boundHostId,
              bindEvent: sanitizedEvent,
              lastBindEvent: sanitizedEvent,
            },
          };
        }
        throw makeHttpError(400, 'INVALID_HANDSHAKE_ACTION', 'action must be "identify" or "bind"');
      } catch (err) {
        return failRoute(err, configPath);
      }
    },
  });

  routeTable.set('POST /v1/roles/bind', {
    authMode: 'envelope',
    handler: async (ctx) => {
      try {
        assertConfigPath(configPath);
        return await executeRoleBind({ ctx, conn, db, events, configPath, instanceBootId, centerHostId: cleanCenterHostId, allowNonce: false, getLivenessSnapshot });
      } catch (err) {
        return failRoute(err, configPath);
      }
    },
  });

  routeTable.set('POST /v1/subscriptions/save', {
    authMode: 'envelope',
    handler: async (ctx) => {
      try {
        assertConfigPath(configPath);
        const payload = ctx.json;
        if (!isPlainObject(payload)) throw makeHttpError(400, 'INVALID_SUBSCRIPTION', 'Payload must be a JSON object');
        const centerNodeId = ctx.clusterState.centerNodeId;
        const { savedSub, targetScopeKey } = await withConfigLock(
          () => {
            const currentCfg = loadControlConfigStrict(configPath);
            const { preparedSub, incomingId, targetScopeKey: sk } = prepareSubscriptionForSave(
              conn,
              currentCfg,
              payload.subscription,
              ctx.senderNodeId,
              centerNodeId
            );
            let upserted;
            try {
              upserted = upsertSubscription(currentCfg, preparedSub, { ensureUniqueId: !incomingId });
            } catch (err) {
              if (err?.code === 'CHANNEL_CONFLICT') throw makeHttpError(409, 'CHANNEL_CONFLICT', err.message);
              throw makeHttpError(409, 'SUBSCRIPTION_CONFLICT', String(err?.message || err));
            }
            const { config: nextCfg, subscription: nextSub } = upserted;
            try {
              if (nextSub.githubAccountId) {
                resolveScopedGithubAccountStrict(nextCfg, { repo: nextSub.repo, subscription: nextSub });
              }
              for (const m of nextSub.poolMembers || []) {
                if (m.githubAccountId) {
                  resolveScopedGithubAccountStrict(nextCfg, { repo: nextSub.repo, subscription: nextSub, member: m });
                }
              }
            } catch (err) {
              if (err?.code === 'GITHUB_ACCOUNT_NOT_FOUND' || err?.originalCode === 'GITHUB_ACCOUNT_NOT_FOUND') {
                throw makeHttpError(400, 'GITHUB_ACCOUNT_NOT_FOUND', err.message);
              }
              throw makeHttpError(400, 'INVALID_GITHUB_ACCOUNT', String(err?.message || err));
            }
            saveConfig(nextCfg, configPath);
            return { savedSub: nextSub, targetScopeKey: sk };
          },
          { configPath }
        );

        const nowMs = Date.now();
        events.publish({ type: 'scope_updated', data: { scopeKey: targetScopeKey, subscriptionId: savedSub.id } });
        const { directoryHash, scope } = buildScopeAndDirectory(conn, db, configPath, targetScopeKey, {
          senderNodeId: ctx.senderNodeId,
          centerNodeId,
          centerHostId: cleanCenterHostId,
          nowMs,
          getLivenessSnapshot,
        });
        const sanitizedSub = (scope?.subscriptions || []).find((s) => s.id === savedSub.id) || null;
        const warnings = collectTargetBindingWarnings(savedSub, {
          hostRuntimes: listHostRuntimes(conn, { nowMs }),
          controlNodeId: centerNodeId,
          nowMs,
        });
        return {
          status: 200,
          body: {
            ok: true,
            proto: 1,
            subscription: sanitizedSub,
            warnings,
            labelSyncResult: null,
            labelSyncWarning: '',
            labelSyncSkipped: true,
            directoryHash,
            scope,
            controlEpoch: ctx.clusterState.controlEpoch,
            saltEpoch: ctx.clusterState.saltEpoch,
            instanceBootId,
          },
        };
      } catch (err) {
        return failRoute(err, configPath);
      }
    },
  });

  routeTable.set('POST /v1/subscriptions/delete', {
    authMode: 'envelope',
    handler: async (ctx) => {
      try {
        assertConfigPath(configPath);
        const payload = ctx.json;
        if (!isPlainObject(payload)) throw makeHttpError(400, 'INVALID_SUBSCRIPTION_ID', 'Payload must be a JSON object');
        const subscriptionId = typeof payload.subscriptionId === 'string' ? payload.subscriptionId.trim() : '';
        if (!subscriptionId) throw makeHttpError(400, 'INVALID_SUBSCRIPTION_ID', 'subscriptionId is required');

        const centerNodeId = ctx.clusterState.centerNodeId;
        const { targetScopeKey } = await withConfigLock(
          () => {
            const currentCfg = loadControlConfigStrict(configPath);
            const existing = (currentCfg.subscriptions || []).find((s) => s.id === subscriptionId) || null;
            if (!existing) throw makeHttpError(404, 'SUBSCRIPTION_NOT_FOUND', `Subscription not found: ${subscriptionId}`);
            if (isControlBoundToOtherNode(existing, ctx.senderNodeId, centerNodeId)) {
              throw makeHttpError(403, 'CONTROL_ROLE_PROTECTED', 'Control role is bound to another node');
            }
            const sk = resolveSubscriptionScopeKey(existing);
            const res = removeSubscription(currentCfg, subscriptionId);
            saveConfig(res.config, configPath);
            deleteSubscriptionData(conn, subscriptionId);
            return { targetScopeKey: sk };
          },
          { configPath }
        );

        const nowMs = Date.now();
        events.publish({ type: 'scope_updated', data: { scopeKey: targetScopeKey, subscriptionId } });
        const { directoryHash, scope } = buildScopeAndDirectory(conn, db, configPath, targetScopeKey, {
          senderNodeId: ctx.senderNodeId,
          centerNodeId,
          centerHostId: cleanCenterHostId,
          nowMs,
          getLivenessSnapshot,
        });
        return {
          status: 200,
          body: {
            ok: true,
            proto: 1,
            deleted: true,
            subscriptionId,
            scopeKey: targetScopeKey,
            directoryHash,
            scope,
            controlEpoch: ctx.clusterState.controlEpoch,
            saltEpoch: ctx.clusterState.saltEpoch,
            instanceBootId,
          },
        };
      } catch (err) {
        return failRoute(err, configPath);
      }
    },
  });

  routeTable.set('POST /v1/repos/preset', {
    authMode: 'envelope',
    handler: async (ctx) => {
      try {
        assertConfigPath(configPath);
        const payload = ctx.json;
        if (!isPlainObject(payload)) throw makeHttpError(400, 'INVALID_PRESET_PAYLOAD', 'Preset payload must be a JSON object');
        const preset = typeof payload.preset === 'string' ? payload.preset.trim() : '';
        if (preset !== 'simple' && preset !== 'factory-v3') {
          throw makeHttpError(400, 'INVALID_PRESET', 'preset must be "simple" or "factory-v3"');
        }
        const parsedScope = parseScopeKey(payload.scopeKey);
        if (!parsedScope) throw makeHttpError(400, 'INVALID_SCOPE_KEY', 'Valid scopeKey is required');
        const targetScopeKey = parsedScope.scopeKey;
        const replaceExisting = Boolean(payload.replaceExisting);
        const centerNodeId = ctx.clusterState.centerNodeId;

        await withConfigLock(
          () => {
            const currentCfg = loadControlConfigStrict(configPath);
            const repoEntry = (currentCfg.repos || []).find((r) => r.scopeKey === targetScopeKey) || null;
            if (!repoEntry) throw makeHttpError(404, 'REPO_NOT_FOUND', `Repository scope "${targetScopeKey}" is not configured`);
            const oldSubs = (currentCfg.subscriptions || []).filter((s) => resolveSubscriptionScopeKey(s) === targetScopeKey);
            if (replaceExisting) {
              for (const s of oldSubs) {
                if (isControlBoundToOtherNode(s, ctx.senderNodeId, centerNodeId)) {
                  throw makeHttpError(403, 'CONTROL_ROLE_PROTECTED', 'Control role is bound to another node');
                }
              }
            }
            const authLogin = resolveCachedAuthLogin(conn, repoEntry);
            applyRepoPreset(currentCfg, {
              repo: repoEntry.repo,
              scopeKey: targetScopeKey,
              preset,
              localPath: repoEntry.localPath || '',
              authLogin,
              replaceExisting,
              configPath,
            });
            if (replaceExisting) {
              for (const oldSub of oldSubs) deleteSubscriptionData(conn, oldSub.id);
            }
          },
          { configPath }
        );

        const nowMs = Date.now();
        events.publish({ type: 'scope_updated', data: { scopeKey: targetScopeKey, preset } });
        const { directoryHash, directory, scope } = buildScopeAndDirectory(conn, db, configPath, targetScopeKey, {
          senderNodeId: ctx.senderNodeId,
          centerNodeId,
          centerHostId: cleanCenterHostId,
          nowMs,
          getLivenessSnapshot,
        });
        return {
          status: 200,
          body: {
            ok: true,
            proto: 1,
            preset,
            scopeKey: targetScopeKey,
            repo: directory.repos[0] || null,
            subscriptions: scope?.subscriptions || [],
            directoryHash,
            scope,
            controlEpoch: ctx.clusterState.controlEpoch,
            saltEpoch: ctx.clusterState.saltEpoch,
            instanceBootId,
          },
        };
      } catch (err) {
        return failRoute(err, configPath);
      }
    },
  });

  routeTable.set('POST /v1/slots/release', {
    authMode: 'envelope',
    handler: async (ctx) => {
      try {
        assertConfigPath(configPath);
        const payload = ctx.json;
        if (!isPlainObject(payload)) throw makeHttpError(400, 'INVALID_RELEASE_PAYLOAD', 'Release payload must be a JSON object');
        const parsedScope = parseScopeKey(payload.scopeKey);
        if (!parsedScope) throw makeHttpError(400, 'INVALID_SCOPE_KEY', 'Valid scopeKey is required');
        const targetScopeKey = parsedScope.scopeKey;
        const cfg = loadControlConfigStrict(configPath);
        if (!(cfg.repos || []).some((r) => r.scopeKey === targetScopeKey)) {
          throw makeHttpError(404, 'REPO_NOT_FOUND', `Repository scope "${targetScopeKey}" is not configured`);
        }

        const hasNumber = payload.number !== undefined && payload.number !== null && payload.number !== '';
        if (hasNumber && (typeof payload.number !== 'number' || !Number.isInteger(payload.number) || payload.number <= 0)) {
          throw makeHttpError(400, 'INVALID_NUMBER', 'number must be a positive integer');
        }
        for (const key of ['subscriptionId', 'memberId', 'slot']) {
          if (payload[key] !== undefined && typeof payload[key] !== 'string') {
            throw makeHttpError(400, 'INVALID_RELEASE_PAYLOAD', `${key} must be a string`);
          }
        }
        const subscriptionId = typeof payload.subscriptionId === 'string' ? payload.subscriptionId.trim() : '';
        const memberId = typeof payload.memberId === 'string' ? payload.memberId.trim() : '';
        const slot = typeof payload.slot === 'string' ? payload.slot.trim() : '';
        if (!subscriptionId && !memberId && !hasNumber && !slot) {
          throw makeHttpError(400, 'MISSING_RELEASE_SELECTOR', 'At least one selector (subscriptionId, memberId, number, or slot) is required');
        }

        const released = releaseOccupancy(conn, {
          scopeKey: targetScopeKey,
          subscriptionId,
          memberId,
          ...(hasNumber ? { number: payload.number } : {}),
          slot,
        });
        const nowMs = Date.now();
        events.publish({ type: 'scope_updated', data: { scopeKey: targetScopeKey, released } });
        const { directoryHash, scope } = buildScopeAndDirectory(conn, db, configPath, targetScopeKey, {
          senderNodeId: ctx.senderNodeId,
          centerNodeId: ctx.clusterState.centerNodeId,
          centerHostId: cleanCenterHostId,
          nowMs,
          getLivenessSnapshot,
        });
        return {
          status: 200,
          body: {
            ok: true,
            proto: 1,
            scopeKey: targetScopeKey,
            released,
            directoryHash,
            scope,
            controlEpoch: ctx.clusterState.controlEpoch,
            saltEpoch: ctx.clusterState.saltEpoch,
            instanceBootId,
          },
        };
      } catch (err) {
        return failRoute(err, configPath);
      }
    },
  });
}
