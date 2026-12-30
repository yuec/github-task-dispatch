import { collectBoundRolesForNode } from '../shared/cluster/peer-revoke.mjs';
import { NODE_ID_RE, resolveTargetScope } from '../shared/cluster/target-binding.mjs';
import { revokePeerAndRotateSalt } from '../shared/db/cluster-state.mjs';
import { checkBodyNodeId } from '../shared/dispatch-routing.mjs';
import { getPendingRebindsMap } from '../shared/pending-rebinds-store.mjs';
import { isPlainObject } from './mutation-helpers.mjs';
import { collectProjectionPathPrefixes, readControlConfig, sanitizeProjectionText } from './state-projection.mjs';

function safeTrim(value) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value).trim();
  return '';
}

function safeErrorCode(err) {
  try {
    const code = err && typeof err === 'object' ? err.code : '';
    return typeof code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(code.trim()) ? code.trim() : '';
  } catch {
    return '';
  }
}

function safeErrorText(err) {
  try {
    if (err && typeof err === 'object' && typeof err.message === 'string' && err.message.trim()) {
      return err.message;
    }
    if (typeof err === 'string' && err.trim()) {
      return err;
    }
    const code = safeErrorCode(err);
    if (code) return `error code=${code}`;
    if (err !== null && err !== undefined && typeof err !== 'object') {
      return String(err);
    }
    return 'unknown error';
  } catch {
    return 'unknown error';
  }
}

function safeWarn(tag, fallbackMsg, err = null, { conn = null, cleanConfigPath = '', currentCfg = null } = {}) {
  try {
    let extraPrefixes = [];
    try {
      extraPrefixes = collectProjectionPathPrefixes(conn, cleanConfigPath, currentCfg);
    } catch {
      try {
        extraPrefixes = collectProjectionPathPrefixes(conn, cleanConfigPath, null);
      } catch {
        extraPrefixes = [];
      }
    }
    const rawMsg = err === null ? fallbackMsg : `${fallbackMsg}: ${safeErrorText(err)}`;
    const sanitized = sanitizeProjectionText(rawMsg, { extraPrefixes });
    console.warn(`${tag} ${sanitized}`);
    return true;
  } catch {
    try {
      console.warn(`${tag} ${fallbackMsg}`);
      return true;
    } catch {
      return false;
    }
  }
}

function isPendingRebindAffectedForNode(entry, subById, nodeId) {
  if (!entry || typeof entry !== 'object') return false;
  if (safeTrim(entry.targetNodeId) === nodeId) return true;
  if (safeTrim(entry.requestedByNodeId) === nodeId) return true;
  const cleanSubId = safeTrim(entry.subscriptionId);
  const sub = cleanSubId ? subById.get(cleanSubId) : null;
  if (!sub) return false;
  const cleanMemberId = safeTrim(entry.memberId);
  if (cleanMemberId) {
    const member = (Array.isArray(sub.poolMembers) ? sub.poolMembers : []).find(
      (m) => m && typeof m === 'object' && safeTrim(m.memberId) === cleanMemberId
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
  const cleanConfigPath = safeTrim(configPath);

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

      const senderNodeId = safeTrim(ctx.senderNodeId);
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

      try {
        events?.closePeer?.(senderNodeId, 'PEER_REVOKED');
      } catch (err) {
        safeWarn('[control-peer-routes] event_callback_failed:', 'closePeer failed after self-revoke', err, {
          conn,
          cleanConfigPath,
        });
      }

      try {
        events?.publish?.({
          type: 'peer_revoked',
          data: { nodeId: senderNodeId, saltEpoch: res.saltEpoch },
        });
      } catch (err) {
        safeWarn('[control-peer-routes] event_publish_failed:', 'publish peer_revoked failed after self-revoke', err, {
          conn,
          cleanConfigPath,
        });
      }

      let cfg = null;
      if (!cleanConfigPath) {
        safeWarn(
          '[control-peer-routes] config_unavailable:',
          'empty configPath after self-revoke; returning empty affectedRoles',
          null,
          { conn, cleanConfigPath }
        );
      } else {
        try {
          cfg = readControlConfig(cleanConfigPath);
          if (!cfg) {
            safeWarn(
              '[control-peer-routes] config_unavailable:',
              'config file missing after self-revoke; returning empty affectedRoles',
              null,
              { conn, cleanConfigPath }
            );
          }
        } catch (err) {
          safeWarn(
            '[control-peer-routes] config_unavailable:',
            'readControlConfig failed after self-revoke',
            err,
            { conn, cleanConfigPath, currentCfg: null }
          );
          cfg = null;
        }
      }

      let affectedRoles = [];
      if (cfg) {
        let extraPrefixes = [];
        try {
          extraPrefixes = collectProjectionPathPrefixes(conn, cleanConfigPath, cfg);
        } catch (err) {
          safeWarn(
            '[control-peer-routes] config_prefix_unavailable:',
            'collectProjectionPathPrefixes failed after self-revoke',
            err,
            { conn, cleanConfigPath, currentCfg: null }
          );
          try {
            extraPrefixes = collectProjectionPathPrefixes(conn, cleanConfigPath, null);
          } catch {
            extraPrefixes = [];
          }
        }
        try {
          affectedRoles = collectBoundRolesForNode(cfg, senderNodeId, { extraPrefixes });
        } catch (err) {
          safeWarn(
            '[control-peer-routes] collectBoundRolesForNode failed after self-revoke:',
            'collectBoundRolesForNode failed after self-revoke',
            err,
            { conn, cleanConfigPath, currentCfg: null }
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
              const sid = sub && typeof sub === 'object' ? safeTrim(sub.id) : '';
              if (sid) subById.set(sid, sub);
            }
            const matched = entries.filter((entry) =>
              isPendingRebindAffectedForNode(entry, subById, senderNodeId)
            );
            if (matched.length > 0) {
              const hasEmptyScope = matched.some((entry) => !safeTrim(entry.scopeKey));
              const scopeKeys = hasEmptyScope
                ? null
                : Array.from(new Set(matched.map((entry) => safeTrim(entry.scopeKey)).filter(Boolean)));
              const promoRes = await autoPromoter.promote({ useLiveSnapshot: true, scopeKeys });
              promotedRebindCount = Array.isArray(promoRes?.promoted) ? promoRes.promoted.length : 0;
            }
          }
        } catch (err) {
          safeWarn(
            '[control-peer-routes] autoPromoter failed after self-revoke:',
            'autoPromoter failed after self-revoke',
            err,
            { conn, cleanConfigPath, currentCfg: null }
          );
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
