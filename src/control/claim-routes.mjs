import { ROUTE_MODES, normalizeConversationId } from '../shared/config.mjs';
import {
  collectEnvelopePathPrefixes,
  validateRemoteTaskEnvelope,
} from '../shared/cluster/remote-task-envelope.mjs';
import {
  claimPendingPaneDispatch,
  reclaimStalePaneDispatchClaimsWithRows,
  settlePendingPaneDispatch,
} from '../shared/db/pane-dispatch.mjs';
import {
  checkBodyNodeId,
  formatSanitizedClaimedDispatch,
  isValidControlHostId,
  resolveVerifiedWorkerConversationId,
} from '../shared/dispatch-routing.mjs';
import { parseScopeKey } from '../shared/scope-key.mjs';
import { publishDispatchQueued } from './events.mjs';

const ALLOWED_ACK_STATUSES = new Set(['sent', 'queued', 'started', 'unconfirmed', 'failed']);

/**
 * Register `POST /v1/dispatches/claim` and `POST /v1/dispatches/ack` routes on the Control server.
 */
export function registerControlClaimRoutes(
  routeTable,
  {
    conn,
    events,
    configPath = '',
    autoPromoter = null,
    formatClaimedDispatch = formatSanitizedClaimedDispatch,
    validateEnvelope = validateRemoteTaskEnvelope,
  } = {}
) {
  routeTable.set('POST /v1/dispatches/claim', {
    authMode: 'envelope',
    handler: async (ctx) => {
      const payload = ctx.json;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return {
          status: 400,
          body: { ok: false, code: 'INVALID_CLAIM', error: 'Claim body must be a JSON object' },
        };
      }
      const nodeErr = checkBodyNodeId(payload, ctx.senderNodeId);
      if (nodeErr) return nodeErr;
      const parsedScope = parseScopeKey(payload.scopeKey);
      if (!parsedScope) {
        return { status: 400, body: { ok: false, code: 'INVALID_SCOPE_KEY', error: 'Invalid scopeKey' } };
      }
      const hostId = typeof payload.hostId === 'string' ? payload.hostId.trim() : '';
      if (!isValidControlHostId(hostId)) {
        return { status: 400, body: { ok: false, code: 'INVALID_HOST_ID', error: 'Invalid hostId' } };
      }
      let routeModes;
      if (payload.routeModes !== undefined) {
        if (
          !Array.isArray(payload.routeModes) ||
          payload.routeModes.some((m) => typeof m !== 'string' || !ROUTE_MODES.includes(m.trim()))
        ) {
          return {
            status: 400,
            body: { ok: false, code: 'INVALID_ROUTE_MODES', error: 'Invalid routeModes' },
          };
        }
        routeModes = payload.routeModes.map((m) => m.trim());
      }
      const rawConvId = payload.conversationId;
      if (rawConvId !== undefined && rawConvId !== null && typeof rawConvId !== 'string') {
        return {
          status: 400,
          body: { ok: false, code: 'INVALID_CONVERSATION_ID', error: 'Invalid conversationId' },
        };
      }
      const trimmedConvId = typeof rawConvId === 'string' ? rawConvId.trim() : '';
      const conversationId = trimmedConvId ? normalizeConversationId(trimmedConvId) : '';
      if (trimmedConvId && !conversationId) {
        return {
          status: 400,
          body: { ok: false, code: 'INVALID_CONVERSATION_ID', error: 'Invalid conversationId' },
        };
      }
      const isWorkerClaim =
        !trimmedConvId &&
        Array.isArray(routeModes) &&
        routeModes.length > 0 &&
        routeModes.every((m) => m === 'pool' || m === 'per-role' || m === 'ephemeral');
      if (!conversationId && !isWorkerClaim) {
        return {
          status: 400,
          body: { ok: false, code: 'INVALID_CONVERSATION_ID', error: 'Invalid conversationId' },
        };
      }
      const nowMs = Date.now();
      const { rows: reclaimedRows } = reclaimStalePaneDispatchClaimsWithRows(conn, nowMs, {
        scopeKey: parsedScope.scopeKey,
      });
      for (const reclaimedRow of reclaimedRows) {
        if (reclaimedRow.status === 'pending_pane') {
          publishDispatchQueued(events, reclaimedRow, ctx.clusterState.centerNodeId);
        }
      }
      const paneId = typeof payload.paneId === 'string' ? payload.paneId.trim() : '';
      const maxAttempts = isWorkerClaim ? 20 : 1;
      const isControlLocal = ctx.senderNodeId === ctx.clusterState.centerNodeId;
      let claimedRow = null;
      let verifiedConvId = '';
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const row = claimPendingPaneDispatch(conn, {
          scopeKey: parsedScope.scopeKey,
          conversationId,
          paneId: paneId || (conversationId ? `conversation:${conversationId}` : 'worker'),
          targetNodeId: ctx.senderNodeId,
          targetHostId: hostId,
          isControlLocal,
          allowEmptyConversationId: isWorkerClaim,
          ...(routeModes !== undefined ? { routeModes } : {}),
          nowMs,
        });
        if (!row) break;
        if (isWorkerClaim && (row.route_mode === 'per-role' || row.route_mode === 'pool')) {
          const resolved = resolveVerifiedWorkerConversationId(row, {
            configPath,
            senderNodeId: ctx.senderNodeId,
            hostId,
            centerNodeId: ctx.clusterState.centerNodeId,
          });
          if (!resolved.ok) {
            const failedRow = settlePendingPaneDispatch(conn, {
              eventKey: row.event_key,
              deliveryId: row.delivery_id,
              requireDeliveryId: true,
              conversationId: row.target_conversation_id,
              nodeId: ctx.senderNodeId,
              hostId,
              status: 'failed',
              detail: resolved.reason || 'target_binding_changed_or_missing',
              nowMs,
            });
            if (failedRow) {
              events.publish({
                type: 'dispatch_acked',
                data: {
                  eventKey: failedRow.event_key,
                  scopeKey: failedRow.scope_key,
                  status: failedRow.status,
                  nodeId: ctx.senderNodeId,
                  hostId,
                },
              });
            }
            continue;
          }
          verifiedConvId = resolved.conversationId;
          if (verifiedConvId && !String(row.target_conversation_id || '').trim()) {
            conn
              .prepare(
                "UPDATE dispatch_log SET target_conversation_id = ? WHERE id = ? AND status = 'pane_claimed' AND delivery_id = ?"
              )
              .run(verifiedConvId, Number(row.id), row.delivery_id);
          }
        }
        claimedRow = row;
        break;
      }
      if (!claimedRow) {
        return { status: 200, body: { ok: true, proto: 1, dispatch: null, dispatches: [] } };
      }
      const extraPrefixes = isControlLocal ? [] : collectEnvelopePathPrefixes(conn, configPath);
      const dispatch = formatClaimedDispatch(claimedRow, conn, configPath, {
        includeTargetConversationId: isWorkerClaim,
        isControlLocal,
        clusterState: ctx.clusterState,
        ...(isWorkerClaim && (claimedRow.route_mode === 'per-role' || claimedRow.route_mode === 'pool')
          ? { targetConversationId: verifiedConvId }
          : {}),
      });
      const envValidation = validateEnvelope(dispatch?.envelope, {
        requireSanitized: !isControlLocal,
        extraPrefixes,
      });
      if (!envValidation.ok) {
        const safeError = String(envValidation.error || 'Invalid RemoteTaskEnvelope');
        const failedRow = settlePendingPaneDispatch(conn, {
          eventKey: claimedRow.event_key,
          deliveryId: claimedRow.delivery_id,
          requireDeliveryId: true,
          conversationId: verifiedConvId || claimedRow.target_conversation_id,
          nodeId: ctx.senderNodeId,
          hostId,
          status: 'failed',
          detail: `INVALID_REMOTE_ENVELOPE: ${safeError}`,
          nowMs,
        });
        if (failedRow) {
          events.publish({
            type: 'dispatch_acked',
            data: {
              eventKey: failedRow.event_key,
              scopeKey: failedRow.scope_key,
              status: failedRow.status,
              nodeId: ctx.senderNodeId,
              hostId,
            },
          });
        }
        return {
          status: 500,
          body: {
            ok: false,
            code: 'INVALID_REMOTE_ENVELOPE',
            error: safeError,
          },
        };
      }
      events.publish({
        type: 'dispatch_claimed',
        data: {
          eventKey: dispatch.eventKey,
          scopeKey: dispatch.scopeKey,
          claimedNodeId: ctx.senderNodeId,
          claimedHostId: hostId,
        },
      });
      return { status: 200, body: { ok: true, proto: 1, dispatch, dispatches: [dispatch] } };
    },
  });

  routeTable.set('POST /v1/dispatches/ack', {
    authMode: 'envelope',
    handler: async (ctx) => {
      const payload = ctx.json;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return {
          status: 400,
          body: { ok: false, code: 'INVALID_ACK', error: 'Ack body must be a JSON object' },
        };
      }
      const nodeErr = checkBodyNodeId(payload, ctx.senderNodeId);
      if (nodeErr) return nodeErr;
      const eventKey = typeof payload.eventKey === 'string' ? payload.eventKey.trim() : '';
      const deliveryId = typeof payload.deliveryId === 'string' ? payload.deliveryId.trim() : '';
      const hostId = typeof payload.hostId === 'string' ? payload.hostId.trim() : '';
      const status = payload.status !== undefined ? String(payload.status || '').trim() : '';
      if (!eventKey || !deliveryId || !isValidControlHostId(hostId)) {
        return {
          status: 400,
          body: {
            ok: false,
            code: 'INVALID_ACK',
            error: 'eventKey, deliveryId, and valid hostId are required',
          },
        };
      }
      if (
        payload.conversationId !== undefined &&
        payload.conversationId !== null &&
        typeof payload.conversationId !== 'string'
      ) {
        return {
          status: 400,
          body: { ok: false, code: 'INVALID_CONVERSATION_ID', error: 'Invalid conversationId' },
        };
      }
      const rawConvId = typeof payload.conversationId === 'string' ? payload.conversationId.trim() : '';
      const conversationId = rawConvId ? normalizeConversationId(rawConvId) : '';
      if (rawConvId && !conversationId) {
        return {
          status: 400,
          body: { ok: false, code: 'INVALID_CONVERSATION_ID', error: 'Invalid conversationId' },
        };
      }
      if (
        payload.sessionId !== undefined &&
        payload.sessionId !== null &&
        typeof payload.sessionId !== 'string'
      ) {
        return {
          status: 400,
          body: { ok: false, code: 'INVALID_SESSION_ID', error: 'Invalid sessionId' },
        };
      }
      const rawSessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';
      const sessionId = rawSessionId ? normalizeConversationId(rawSessionId) : '';
      if (rawSessionId && !sessionId) {
        return {
          status: 400,
          body: { ok: false, code: 'INVALID_SESSION_ID', error: 'Invalid sessionId' },
        };
      }
      if (status && !ALLOWED_ACK_STATUSES.has(status)) {
        return {
          status: 400,
          body: { ok: false, code: 'INVALID_ACK', error: `Invalid ack status "${status}"` },
        };
      }
      const nowMs = Date.now();
      const settled = settlePendingPaneDispatch(conn, {
        eventKey,
        deliveryId,
        requireDeliveryId: true,
        conversationId,
        sessionId,
        nodeId: ctx.senderNodeId,
        hostId,
        status,
        success: Boolean(payload.success),
        detail: typeof payload.detail === 'string' ? payload.detail : '',
        nowMs,
      });
      if (!settled) {
        return {
          status: 409,
          body: {
            ok: false,
            code: 'ACK_REJECTED',
            error: 'Dispatch claim not found or mismatched deliveryId/nodeId/hostId/conversationId',
          },
        };
      }
      if (!settled.idempotent) {
        if (['sent', 'queued', 'started', 'unconfirmed'].includes(settled.status)) {
          const effectiveConvId =
            settled.route_mode === 'ephemeral' && sessionId
              ? sessionId
              : conversationId || String(settled.target_conversation_id || '');
          const createdAt = Number(settled.created_at);
          const hasValidCreatedAt = Number.isFinite(createdAt) && createdAt > 0;
          const guardSql = hasValidCreatedAt
            ? `AND (delivery_id = ? OR (delivery_id = '' AND acquired_at <= ?))`
            : `AND delivery_id = ?`;
          const params = [
            effectiveConvId,
            deliveryId,
            settled.subscription_id,
            settled.scope_key,
            Number(settled.number),
            settled.slot || 'default',
            deliveryId,
            ...(hasValidCreatedAt ? [createdAt] : []),
          ];
          conn
            .prepare(
              `UPDATE worker_occupancy SET conversation_id = ?, delivery_id = ?
               WHERE subscription_id = ? AND scope_key = ? AND number = ? AND slot = ? AND status = 'busy'
                 ${guardSql}`
            )
            .run(...params);
        } else if (settled.status === 'pending_pane') {
          publishDispatchQueued(events, settled, ctx.clusterState.centerNodeId);
        }
        events.publish({
          type: 'dispatch_acked',
          data: {
            eventKey: settled.event_key,
            scopeKey: settled.scope_key,
            status: settled.status,
            nodeId: ctx.senderNodeId,
            hostId,
          },
        });
      }
      if (settled.status === 'failed' && autoPromoter) {
        await autoPromoter.promote({ scopeKeys: [settled.scope_key], useLiveSnapshot: true });
      }
      return {
        status: 200,
        body: { ok: true, proto: 1, eventKey: settled.event_key, status: settled.status, detail: settled.detail },
      };
    },
  });
}
