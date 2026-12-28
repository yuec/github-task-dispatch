import { normalizeCenterHostId } from '../shared/cluster/target-binding.mjs';
import { checkBodyNodeId } from '../shared/dispatch-routing.mjs';
import { applyPendingRebind, cancelPendingRebind } from '../shared/operations/pending-rebinds.mjs';
import {
  assertConfigPath,
  buildScopeAndDirectory,
  failRoute,
  isPlainObject,
  makeHttpError,
} from './mutation-helpers.mjs';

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

        const rawAction = typeof payload.action === 'string' ? payload.action.trim() : '';
        const action = rawAction === 'applyNow' ? 'apply' : rawAction;
        if (action !== 'apply' && action !== 'cancel') {
          throw makeHttpError(400, 'INVALID_PENDING_REBIND_ACTION', 'action must be "apply" or "cancel"');
        }

        let expectedRevision;
        if (payload.expectedRevision !== undefined && payload.expectedRevision !== null) {
          const rev = Number(payload.expectedRevision);
          if (!Number.isInteger(rev) || rev < 0) {
            throw makeHttpError(400, 'INVALID_REVISION', 'expectedRevision must be a non-negative integer');
          }
          expectedRevision = rev;
        }

        const centerNodeId = ctx.clusterState.centerNodeId;
        let result;
        if (action === 'cancel') {
          result = await cancelPendingRebind({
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
            events,
          });
          const { subscription: _sub, config: _cfg, ...publicFields } = applied;
          result = publicFields;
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
