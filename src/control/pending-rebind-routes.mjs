import { normalizeCenterHostId } from '../shared/cluster/target-binding.mjs';
import { reclaimStalePaneDispatchClaimsWithRows } from '../shared/db/pane-dispatch.mjs';
import { checkBodyNodeId } from '../shared/dispatch-routing.mjs';
import { applyPendingRebind, cancelPendingRebind, promoteReadyPendingRebinds } from '../shared/operations/pending-rebinds.mjs';
import { publishDispatchQueued } from './events.mjs';
import {
  assertConfigPath,
  buildScopeAndDirectory,
  failRoute,
  isPlainObject,
  loadControlConfigStrict,
  makeHttpError,
  parseOptionalExpectedRevision,
} from './mutation-helpers.mjs';
import { collectProjectionPathPrefixes, sanitizeProjectionText } from './state-projection.mjs';

/**
 * Create a serialized auto-promotion trigger for Control Server transition, ack, and release hooks.
 */
export function createControlAutoPromoter({
  db = null,
  conn = null,
  events = null,
  configPath = '',
  centerNodeId = '',
  centerHostId = '',
  getLivenessSnapshot = null,
  getLiveLivenessSnapshot = null,
  centerLivenessProbe = 'none',
  onRebindSettled = null,
} = {}) {
  const cleanCenterHostId = normalizeCenterHostId(centerHostId);
  const effectiveProbe = String(centerLivenessProbe || '').trim().toLowerCase() === 'api' ? 'api' : 'none';
  let inFlight = Promise.resolve();

  const runPromote = ({ scopeKeys = null, useLiveSnapshot = false } = {}) => {
    const task = inFlight.then(async () => {
      let livenessAvailable = true;
      let localConversations = [];
      if (effectiveProbe === 'api') {
        const readSnap = useLiveSnapshot ? getLiveLivenessSnapshot : getLivenessSnapshot;
        if (typeof readSnap === 'function') {
          const snap = await readSnap();
          livenessAvailable = snap?.livenessProbe === 'api';
          localConversations = Array.isArray(snap?.localConversations) ? snap.localConversations : [];
        } else {
          livenessAvailable = false;
        }
      }
      return await promoteReadyPendingRebinds({
        db,
        conn,
        configPath,
        centerNodeId,
        centerHostId: cleanCenterHostId,
        livenessProbe: effectiveProbe,
        livenessAvailable,
        localConversations,
        scopeKeys,
        events,
        onControlSettled: onRebindSettled,
      });
    });
    inFlight = task.catch((err) => {
      console.warn('[control-auto-promote] promotion pass failed:', err?.message || err);
    });
    return task;
  };

  return { promote: runPromote };
}

/**
 * Register `POST /v1/roles/pending-rebind` onto the Control Server route table.
 */
export function registerPendingRebindRoutes(
  routeTable,
  {
    conn,
    db = null,
    events,
    configPath = '',
    instanceBootId = '',
    centerHostId = '',
    getLivenessSnapshot = null,
    getLiveLivenessSnapshot = null,
    centerLivenessProbe = 'none',
    onRebindSettled = null,
  }
) {
  const cleanCenterHostId = normalizeCenterHostId(centerHostId);
  const effectiveProbe = String(centerLivenessProbe || '').trim().toLowerCase() === 'api' ? 'api' : 'none';

  routeTable.set('POST /v1/roles/pending-rebind', {
    authMode: 'envelope',
    handler: async (ctx) => {
      try {
        assertConfigPath(configPath);
        const payload = ctx.json;
        if (!isPlainObject(payload)) {
          throw makeHttpError(400, 'INVALID_PENDING_REBIND_PAYLOAD', 'Pending rebind payload must be a JSON object');
        }
        const nodeErr = checkBodyNodeId(payload, ctx.senderNodeId);
        if (nodeErr) return nodeErr;

        const subscriptionId = typeof payload.subscriptionId === 'string' ? payload.subscriptionId.trim() : '';
        if (!subscriptionId) {
          throw makeHttpError(400, 'INVALID_SUBSCRIPTION_ID', 'subscriptionId is required');
        }
        if (payload.memberId !== undefined && typeof payload.memberId !== 'string') {
          throw makeHttpError(400, 'INVALID_MEMBER_ID', 'memberId must be a string');
        }
        const memberId = typeof payload.memberId === 'string' ? payload.memberId.trim() : '';

        const action = typeof payload.action === 'string' ? payload.action.trim() : '';
        if (action !== 'apply' && action !== 'cancel') {
          throw makeHttpError(400, 'INVALID_PENDING_REBIND_ACTION', 'action must be "apply" or "cancel"');
        }

        const expectedRevision = parseOptionalExpectedRevision(payload.expectedRevision);

        const centerNodeId = ctx.clusterState.centerNodeId;
        let result;
        let settledControlEvt = null;
        if (action === 'cancel') {
          const cancelledRes = await cancelPendingRebind({
            db,
            conn,
            configPath,
            strictConfig: true,
            subscriptionId,
            memberId,
            senderNodeId: ctx.senderNodeId,
            centerNodeId,
            expectedRevision,
            events,
          });
          const { role: cancelledRole, ...publicCancel } = cancelledRes;
          result = publicCancel;
          if (cancelledRes.cancelled && cancelledRole === 'control') {
            settledControlEvt = {
              action: 'cancel',
              subscriptionId,
              memberId: cancelledRes.memberId || '',
              scopeKey: cancelledRes.scopeKey,
              role: 'control',
            };
          }
        } else {
          let livenessAvailable = true;
          let localConversations = [];
          if (effectiveProbe === 'api' && typeof getLiveLivenessSnapshot === 'function') {
            const snap = await getLiveLivenessSnapshot();
            livenessAvailable = snap?.livenessProbe === 'api';
            localConversations = Array.isArray(snap?.localConversations) ? snap.localConversations : [];
          }
          const applied = await applyPendingRebind({
            db,
            conn,
            configPath,
            strictConfig: true,
            subscriptionId,
            memberId,
            senderNodeId: ctx.senderNodeId,
            centerNodeId,
            centerHostId: cleanCenterHostId,
            expectedRevision,
            livenessProbe: effectiveProbe,
            livenessAvailable,
            localConversations,
            beforeBusyCheck: ({ scopeKey, nowMs }) =>
              reclaimStalePaneDispatchClaimsWithRows(conn, nowMs, { scopeKey }),
            events,
          });
          if (applied.subscription?.role === 'control') {
            settledControlEvt = {
              action: 'apply',
              subscriptionId,
              memberId: applied.memberId || '',
              scopeKey: applied.scopeKey,
              role: 'control',
            };
          }
          for (const row of applied.beforeBusyCheckResult?.rows || []) {
            if (row.status === 'pending_pane') {
              publishDispatchQueued(events, row, centerNodeId);
            }
          }
          const rawCfg = loadControlConfigStrict(configPath);
          const extraPrefixes = collectProjectionPathPrefixes(conn, configPath, rawCfg);
          const effectiveOwnerNode = String(applied.nodeId || centerNodeId || '').trim();
          const isLocalOwner = Boolean(ctx.senderNodeId) && effectiveOwnerNode === ctx.senderNodeId;
          const safeLastBindEvent = applied.lastBindEvent
            ? {
                ...applied.lastBindEvent,
                conversationId: isLocalOwner ? String(applied.lastBindEvent.conversationId || '') : '',
              }
            : null;
          const safeDisplaced = (Array.isArray(applied.displaced) ? applied.displaced : []).map((d) => ({
            ...d,
            ...(d?.label !== undefined ? { label: sanitizeProjectionText(d.label, { extraPrefixes }) } : {}),
          }));
          const {
            subscription: _sub,
            config: _cfg,
            nodeId: _nodeId,
            beforeBusyCheckResult: _reclaim,
            ...publicFields
          } = applied;
          result = {
            ...publicFields,
            conversationId: isLocalOwner ? String(applied.conversationId || '') : '',
            lastBindEvent: safeLastBindEvent,
            displaced: safeDisplaced,
          };
        }

        if (settledControlEvt && typeof onRebindSettled === 'function') {
          await onRebindSettled(settledControlEvt);
        }

        const nowMs = Date.now();
        const { directoryHash, scope } = buildScopeAndDirectory(conn, db, configPath, result.scopeKey, {
          senderNodeId: ctx.senderNodeId,
          centerNodeId,
          centerHostId: cleanCenterHostId,
          nowMs,
          getLivenessSnapshot,
        });

        return {
          status: 200,
          body: {
            ...result,
            controlEpoch: ctx.clusterState.controlEpoch,
            saltEpoch: ctx.clusterState.saltEpoch,
            instanceBootId,
            directoryHash,
            scope,
          },
        };
      } catch (err) {
        return failRoute(err, configPath);
      }
    },
  });
}
