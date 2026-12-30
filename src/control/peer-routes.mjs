import { collectBoundRolesForNode } from '../shared/cluster/peer-revoke.mjs';
import { NODE_ID_RE, resolveTargetScope } from '../shared/cluster/target-binding.mjs';
import { revokePeerAndRotateSalt } from '../shared/db/cluster-state.mjs';
import { checkBodyNodeId } from '../shared/dispatch-routing.mjs';
import { getPendingRebindsMap } from '../shared/pending-rebinds-store.mjs';
import { isPlainObject } from './mutation-helpers.mjs';
import { collectProjectionPathPrefixes, readControlConfig, sanitizeProjectionText } from './state-projection.mjs';

function isPendingRebindAffectedForNode(entry, subById, nodeId) {
  if (!entry || typeof entry !== 'object') return false;
  if (String(entry.targetNodeId || '').trim() === nodeId) return true;
  if (String(entry.requestedByNodeId || '').trim() === nodeId) return true;
  const cleanSubId = String(entry.subscriptionId || '').trim();
  const sub = cleanSubId ? subById.get(cleanSubId) : null;
  if (!sub) return false;
  const cleanMemberId = String(entry.memberId || '').trim();
  if (cleanMemberId) {
    const member = (Array.isArray(sub.poolMembers) ? sub.poolMembers : []).find(
      (m) => m && typeof m === 'object' && String(m.memberId || '').trim() === cleanMemberId
    );
    return member ? resolveTargetScope(sub, member).nodeId === nodeId : false;
  }
  return resolveTargetScope(sub).nodeId === nodeId;
}

/**
 * Register Control peer lifecycle routes (`POST /v1/peers/self-revoke`) on `routeTable`.
 */
export function registerControlPeerRoutes(
  routeTable,
  { conn, db = null, events = null, configPath = '', autoPromoter = null } = {}
) {
  const cleanConfigPath = String(configPath || '').trim();

  routeTable.set('POST /v1/peers/self-revoke', {
    authMode: 'envelope',
    handler: async (ctx) => {
      const payload = ctx.json;
      if (!isPlainObject(payload)) {
        return {
          status: 400,
          body: {
            ok: false,
            code: 'INVALID_SELF_REVOKE_PAYLOAD',
            error: 'Self-revoke payload must be a JSON object',
          },
        };
      }

      const nodeErr = checkBodyNodeId(payload, ctx.senderNodeId);
      if (nodeErr) return nodeErr;

      const senderNodeId = String(ctx.senderNodeId || '').trim();
      if (!NODE_ID_RE.test(senderNodeId)) {
        return {
          status: 403,
          body: { ok: false, code: 'FORBIDDEN', error: 'Invalid senderNodeId' },
        };
      }
      if (senderNodeId === ctx.clusterState.centerNodeId) {
        return {
          status: 403,
          body: {
            ok: false,
            code: 'SELF_REVOKE_FORBIDDEN',
            error: 'Center node cannot self-revoke',
          },
        };
      }

      const res = revokePeerAndRotateSalt(conn, senderNodeId, { nowMs: Date.now() });
      if (res.status === 'not_found') {
        return {
          status: 403,
          body: { ok: false, code: 'UNTRUSTED_PEER', error: 'Peer is not registered as a trusted peer' },
        };
      }
      if (res.status === 'already_revoked') {
        return {
          status: 403,
          body: { ok: false, code: 'PEER_REVOKED', error: 'Peer has already been revoked' },
        };
      }

      const sanitizeWarn = (err, currentCfg = null) =>
        sanitizeProjectionText(String(err?.message || err || 'unknown error'), {
          extraPrefixes: collectProjectionPathPrefixes(conn, cleanConfigPath, currentCfg),
        });

      try {
        events?.closePeer?.(senderNodeId, 'PEER_REVOKED');
      } catch (err) {
        console.warn(
          '[control-peer-routes] event_callback_failed: closePeer failed after self-revoke:',
          sanitizeWarn(err)
        );
      }

      try {
        events?.publish?.({
          type: 'peer_revoked',
          data: { nodeId: senderNodeId, saltEpoch: res.saltEpoch },
        });
      } catch (err) {
        console.warn(
          '[control-peer-routes] event_publish_failed: publish peer_revoked failed after self-revoke:',
          sanitizeWarn(err)
        );
      }

      let cfg = null;
      if (!cleanConfigPath) {
        console.warn(
          '[control-peer-routes] config_unavailable: empty configPath after self-revoke; returning empty affectedRoles'
        );
      } else {
        try {
          cfg = readControlConfig(cleanConfigPath);
          if (!cfg) {
            console.warn(
              '[control-peer-routes] config_unavailable: config file missing after self-revoke; returning empty affectedRoles'
            );
          }
        } catch (err) {
          console.warn(
            '[control-peer-routes] config_unavailable: readControlConfig failed after self-revoke:',
            sanitizeWarn(err, cfg)
          );
          cfg = null;
        }
      }

      let affectedRoles = [];
      if (cfg) {
        try {
          const extraPrefixes = collectProjectionPathPrefixes(conn, cleanConfigPath, cfg);
          affectedRoles = collectBoundRolesForNode(cfg, senderNodeId, { extraPrefixes });
        } catch (err) {
          console.warn(
            '[control-peer-routes] collectBoundRolesForNode failed after self-revoke:',
            sanitizeWarn(err, cfg)
          );
          affectedRoles = [];
        }
      }

      let promotedRebindCount = 0;
      if (autoPromoter && cleanConfigPath) {
        try {
          const pendingMap = getPendingRebindsMap(db || conn);
          const entries = Object.values(pendingMap);
          if (entries.length > 0) {
            const subById = new Map();
            for (const sub of Array.isArray(cfg?.subscriptions) ? cfg.subscriptions : []) {
              if (sub && typeof sub === 'object' && typeof sub.id === 'string' && sub.id.trim()) {
                subById.set(sub.id.trim(), sub);
              }
            }
            const matched = entries.filter((entry) =>
              isPendingRebindAffectedForNode(entry, subById, senderNodeId)
            );
            if (matched.length > 0) {
              const hasEmptyScope = matched.some((entry) => !String(entry.scopeKey || '').trim());
              const scopeKeys = hasEmptyScope
                ? null
                : Array.from(
                    new Set(matched.map((entry) => String(entry.scopeKey || '').trim()).filter(Boolean))
                  );
              const promoRes = await autoPromoter.promote({ useLiveSnapshot: true, scopeKeys });
              promotedRebindCount = Array.isArray(promoRes?.promoted) ? promoRes.promoted.length : 0;
            }
          }
        } catch (err) {
          console.warn('[control-peer-routes] autoPromoter failed after self-revoke:', sanitizeWarn(err, cfg));
          promotedRebindCount = 0;
        }
      }

      return {
        status: 200,
        body: {
          ok: true,
          status: 'revoked',
          nodeId: senderNodeId,
          revokedAt: res.revokedAt,
          saltEpoch: res.saltEpoch,
          reconciledDispatchCount: res.reconciledDispatchCount,
          promotedRebindCount,
          affectedBoundCount: affectedRoles.length,
          affectedRoles,
        },
      };
    },
  });
}
