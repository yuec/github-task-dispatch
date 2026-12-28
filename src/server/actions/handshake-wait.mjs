import { collectProjectionPathPrefixes, sanitizeProjectionText } from '../../control/state-projection.mjs';
import { loadConfig, normalizeConversationId } from '../../shared/config.mjs';
import { getSharedDb } from '../../shared/db.mjs';
import { watchHandshakeSignals } from '../../shared/handshake-events.mjs';
import { getBindEventRecord } from '../../shared/operations/handshake-store.mjs';
import { getPendingRebind, sanitizePendingRebindRecord } from '../../shared/operations/pending-rebinds.mjs';
import { getConfigPath } from '../../shared/paths.mjs';
import { getIdentifyNonceResult, normalizeIdentifyNonce } from '../../shared/operations/session.mjs';
import { jsonToolResponse } from '../mcp-utils.mjs';

export const DEFAULT_HANDSHAKE_WAIT_TIMEOUT_MS = 20_000;
export const MAX_HANDSHAKE_WAIT_TIMEOUT_MS = 25_000;

const registeredCoordinators = new Set();

/**
 * Clamp requested long-poll window duration to `[0, MAX_HANDSHAKE_WAIT_TIMEOUT_MS]`.
 */
export function resolveHandshakeWaitTimeoutMs(rawTimeout) {
  if (rawTimeout === undefined || rawTimeout === null || !Number.isFinite(Number(rawTimeout))) {
    return DEFAULT_HANDSHAKE_WAIT_TIMEOUT_MS;
  }
  return Math.max(0, Math.min(MAX_HANDSHAKE_WAIT_TIMEOUT_MS, Math.floor(Number(rawTimeout))));
}

/**
 * Cancel all active handshake wait coordinators (used during MCP server shutdown).
 */
export function cancelAllActiveHandshakeWaits(reason = 'shutdown') {
  for (const coordinator of registeredCoordinators) {
    coordinator.cancelActiveWait(reason);
  }
}

/**
 * Build the per-target bucket key for `ui_wait_handshake` concurrency control.
 */
export function buildHandshakeWaitKey({ action, nonce = '', subscriptionId = '', memberId = '' }) {
  if (action === 'identify') {
    return `identify:${normalizeIdentifyNonce(nonce)}`;
  }
  return `bind:${String(subscriptionId || '').trim()}:${String(memberId || '').trim()}`;
}

/**
 * Create a per-key bucketed event-driven long-poll coordinator for `ui_wait_handshake`.
 */
export function createHandshakeWaitCoordinator({
  stateRuntime,
  getDb = getSharedDb,
  getConfig = loadConfig,
  watchSignalsFn = watchHandshakeSignals,
} = {}) {
  const activeWaits = new Map();

  const coordinator = {
    hasActiveWait: (waitKey = '') => (waitKey ? activeWaits.has(waitKey) : activeWaits.size > 0),
    getActiveWaitCount: () => activeWaits.size,
    cancelActiveWait: (reason = 'cancelled', waitKey = '') => {
      if (waitKey) {
        const entry = activeWaits.get(waitKey);
        if (entry) entry.cancel(reason);
        return;
      }
      for (const entry of [...activeWaits.values()]) {
        entry.cancel(reason);
      }
    },
    async waitForHandshake(args = {}, extra = null) {
      const action = args?.action === 'bind' ? 'bind' : 'identify';
      const cleanNonce = normalizeIdentifyNonce(args?.nonce || '');
      const stateNonce = cleanNonce || normalizeIdentifyNonce(extra?._gtdIdentifyNonce || '');
      const subscriptionId = String(args?.subscriptionId || '').trim();
      const memberId = String(args?.memberId || '').trim();
      const prevConvId = normalizeConversationId(args?.prevConvId || '');
      const startedAt = Number.isFinite(Number(args?.startedAt)) ? Number(args.startedAt) : 0;
      const waitTimeoutMs = resolveHandshakeWaitTimeoutMs(args?.waitTimeoutMs);

      if (action === 'identify' && !cleanNonce) {
        throw new Error('nonce is required when action="identify"');
      }
      if (action === 'bind' && !subscriptionId) {
        throw new Error('subscriptionId is required when action="bind"');
      }

      if (extra?.signal?.aborted) {
        return jsonToolResponse({
          matched: false,
          timedOut: false,
          cancelled: true,
          reason: 'aborted',
          action,
          state: null,
        });
      }

      const waitKey = buildHandshakeWaitKey({
        action,
        nonce: cleanNonce,
        subscriptionId,
        memberId,
      });

      // Enforce single active wait per target bucket key without cancelling unrelated windows/targets.
      const existingWait = activeWaits.get(waitKey);
      if (existingWait) {
        existingWait.cancel('superseded');
      }

      const db = getDb();

      const checkMatchSync = () => {
        if (action === 'identify') {
          const identifiedSession = getIdentifyNonceResult(db, cleanNonce);
          const matchedConvId = normalizeConversationId(identifiedSession?.conversationId || '');
          if (!matchedConvId) return null;
          return {
            action: 'identify',
            conversationId: matchedConvId,
            identifiedSession,
            cfg: getConfig(),
          };
        }

        const cfg = getConfig();
        const centerNodeId = String(db?.getClusterState?.()?.centerNodeId || '').trim();
        const pendingRebind = getPendingRebind(db, { subscriptionId, memberId });
        if (pendingRebind && Number(pendingRebind.requestedAtMs || 0) >= startedAt) {
          const extraPrefixes = collectProjectionPathPrefixes(db?.conn || db, getConfigPath(), cfg);
          const safePending = sanitizePendingRebindRecord(pendingRebind, {
            senderNodeId: centerNodeId,
            centerNodeId,
            allowStandaloneLocal: !centerNodeId,
            sanitizeReasonFn: (text) => sanitizeProjectionText(text, { extraPrefixes }),
          });
          return {
            action: 'bind',
            pending: true,
            pendingRebind: safePending,
            conversationId: normalizeConversationId(safePending?.targetConversationId || ''),
            cfg,
          };
        }

        const bindEvt = getBindEventRecord(db, { subscriptionId, memberId });
        const targetSub = (cfg.subscriptions || []).find((s) => s.id === subscriptionId);
        const targetMember = memberId
          ? (targetSub?.poolMembers || []).find((m) => m.memberId === memberId)
          : null;
        const currentConvId = targetMember
          ? targetMember.conversationId || ''
          : memberId
            ? ''
            : targetSub?.conversationId || '';
        const matchedBindEvent = Boolean(
          bindEvt &&
            bindEvt.subscriptionId === subscriptionId &&
            (bindEvt.memberId || '') === memberId &&
            Number(bindEvt.boundAt || 0) >= startedAt &&
            (Boolean(bindEvt.conversationId) || bindEvt.noop === true)
        );
        if (!((currentConvId && currentConvId !== prevConvId) || matchedBindEvent)) {
          return null;
        }
        const targetOwner = String(
          targetMember?.nodeId || targetSub?.nodeId || bindEvt?.nodeId || centerNodeId || ''
        ).trim();
        const isLocalOwner =
          (Boolean(centerNodeId) && targetOwner === centerNodeId) ||
          (!centerNodeId && !targetOwner);
        const finalId = isLocalOwner
          ? normalizeConversationId(currentConvId || bindEvt?.conversationId || '')
          : '';
        const safeBindEvent = bindEvt
          ? {
              ...bindEvt,
              conversationId: isLocalOwner ? String(bindEvt.conversationId || '') : '',
            }
          : null;
        return {
          action: 'bind',
          pending: false,
          conversationId: finalId,
          lastBindEvent: safeBindEvent,
          cfg,
        };
      };

      const buildMatchedPayload = async (match) => {
        const conversationTitles = await stateRuntime.resolveConversationTitles(db);
        if (match.action === 'identify') {
          const state = await stateRuntime.buildStateForCall(db, match.cfg, extra, {
            currentConversationId: match.conversationId,
            identifyNonce: cleanNonce,
            identifiedSession: match.identifiedSession,
            conversationTitles,
          });
          return {
            matched: true,
            timedOut: false,
            cancelled: false,
            action: 'identify',
            conversationId: match.conversationId,
            identifiedSession: match.identifiedSession,
            state,
          };
        }

        const callerConvId = stateRuntime.extractCallConversationId(extra);
        const stateConvId = callerConvId || match.conversationId;
        const state = await stateRuntime.buildStateForCall(db, match.cfg, extra, {
          ...(stateConvId ? { currentConversationId: stateConvId } : {}),
          ...(stateNonce ? { identifyNonce: stateNonce } : {}),
          conversationTitles,
        });
        if (match.pending) {
          return {
            matched: true,
            timedOut: false,
            cancelled: false,
            pending: true,
            pendingRebind: match.pendingRebind,
            action: 'bind',
            conversationId: match.conversationId,
            state,
          };
        }
        return {
          matched: true,
          timedOut: false,
          cancelled: false,
          pending: false,
          ...(match.lastBindEvent?.noop ? { noop: true } : {}),
          action: 'bind',
          conversationId: match.conversationId,
          lastBindEvent: match.lastBindEvent,
          state,
        };
      };

      const buildTimeoutPayload = async () => {
        const cfg = getConfig();
        const conversationTitles = await stateRuntime.resolveConversationTitles(db);
        const state = await stateRuntime.buildStateForCall(db, cfg, extra, {
          ...(stateNonce ? { identifyNonce: stateNonce } : {}),
          conversationTitles,
        });
        return {
          matched: false,
          timedOut: true,
          cancelled: false,
          action,
          state,
        };
      };

      const makeErrorPayload = (err) => ({
        matched: false,
        timedOut: false,
        cancelled: true,
        reason: 'error',
        action,
        error: String(err?.message || err || 'Handshake wait failed'),
        state: null,
      });

      // Check SQLite truth source immediately before subscribing to avoid missed-signal races.
      try {
        const initialMatch = checkMatchSync();
        if (initialMatch) {
          return jsonToolResponse(await buildMatchedPayload(initialMatch));
        }
      } catch (err) {
        return jsonToolResponse(makeErrorPayload(err));
      }

      return new Promise((resolve) => {
        let settled = false;
        let timer = null;
        let signalWatcher = null;
        const abortSignal = extra?.signal;

        const cleanup = () => {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          if (signalWatcher) {
            signalWatcher.close();
            signalWatcher = null;
          }
          if (abortSignal && typeof abortSignal.removeEventListener === 'function') {
            abortSignal.removeEventListener('abort', onAbort);
          }
          if (activeWaits.get(waitKey) === waitEntry) {
            activeWaits.delete(waitKey);
          }
        };

        const finish = (payloadPromiseOrValue) => {
          if (settled) return;
          settled = true;
          cleanup();
          Promise.resolve(payloadPromiseOrValue)
            .then((payload) => resolve(jsonToolResponse(payload)))
            .catch((err) => {
              resolve(jsonToolResponse(makeErrorPayload(err)));
            });
        };

        const tryCheckMatch = () => {
          try {
            return { ok: true, match: checkMatchSync() };
          } catch (err) {
            finish(makeErrorPayload(err));
            return { ok: false, match: null };
          }
        };

        const onAbort = () => {
          finish({
            matched: false,
            timedOut: false,
            cancelled: true,
            reason: 'aborted',
            action,
            state: null,
          });
        };

        const waitEntry = {
          cancel: (reason = 'cancelled') => {
            finish({
              matched: false,
              timedOut: false,
              cancelled: true,
              reason,
              action,
              state: null,
            });
          },
        };
        activeWaits.set(waitKey, waitEntry);

        if (abortSignal && typeof abortSignal.addEventListener === 'function') {
          abortSignal.addEventListener('abort', onAbort, { once: true });
        }

        try {
          signalWatcher = watchSignalsFn({
            db,
            onSignal: () => {
              if (settled) return;
              const { ok, match } = tryCheckMatch();
              if (!ok) return;
              if (match) {
                finish(buildMatchedPayload(match));
              }
            },
          });
          if (settled && signalWatcher) {
            signalWatcher.close();
            signalWatcher = null;
          }
        } catch (err) {
          finish(makeErrorPayload(err));
          return;
        }

        const postCheck = tryCheckMatch();
        if (!postCheck.ok || settled) {
          return;
        }
        if (postCheck.match) {
          finish(buildMatchedPayload(postCheck.match));
          return;
        }

        timer = setTimeout(() => {
          if (settled) return;
          const { ok, match } = tryCheckMatch();
          if (!ok) return;
          if (match) {
            finish(buildMatchedPayload(match));
            return;
          }
          finish(buildTimeoutPayload());
        }, waitTimeoutMs);
      });
    },
  };

  registeredCoordinators.add(coordinator);
  return coordinator;
}
