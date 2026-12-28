import crypto from 'node:crypto';
import { normalizeConversationId } from '../shared/config.mjs';
import { normalizeIdentifyNonce } from '../shared/operations.mjs';
import {
  buildHandshakeWaitKey,
  resolveHandshakeWaitTimeoutMs,
} from './actions/handshake-wait.mjs';
import { jsonToolResponse } from './mcp-utils.mjs';
import { resolveRequestedScopeKey } from './thin-client-runtime.mjs';

const activeThinWaits = new Map();

/**
 * Cancel all active Thin Client `ui_wait_handshake` waits (called on MCP server shutdown/exit).
 */
export function cancelAllThinClientHandshakeWaits(reason = 'shutdown') {
  for (const entry of [...activeThinWaits.values()]) {
    entry.cancel(reason);
  }
}

/**
 * Handle Thin Client `ui_wait_handshake` (`identify` / `bind`) with SSE/Poll wakeup
 * and scope-aware state snapshot resolution.
 */
export async function handleThinClientWaitHandshake({
  params,
  args,
  extra,
  cfg,
  hostAdapter,
  client,
  buildMutationUiState,
  buildThinClientErrorResponse,
}) {
  const action = params?.action === 'bind' ? 'bind' : 'identify';
  const cleanNonce = normalizeIdentifyNonce(params?.nonce || '');
  const stateNonce = cleanNonce || normalizeIdentifyNonce(extra?._gtdIdentifyNonce || '');
  const subscriptionId = String(params?.subscriptionId || '').trim();
  const memberId = String(params?.memberId || '').trim();
  const prevConvId = normalizeConversationId(params?.prevConvId || '');
  const startedAt = Number.isFinite(Number(params?.startedAt)) ? Number(params.startedAt) : 0;
  const waitTimeoutMs = resolveHandshakeWaitTimeoutMs(params?.waitTimeoutMs);

  if (action === 'identify' && !cleanNonce) {
    return buildThinClientErrorResponse(
      'ui_wait_handshake',
      Object.assign(new Error('nonce is required when action="identify"'), { code: 'INVALID_NONCE' })
    );
  }
  if (action === 'bind' && !subscriptionId) {
    return buildThinClientErrorResponse(
      'ui_wait_handshake',
      Object.assign(new Error('subscriptionId is required when action="bind"'), {
        code: 'INVALID_SUBSCRIPTION_ID',
      })
    );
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

  const waitKey = buildHandshakeWaitKey({ action, nonce: cleanNonce, subscriptionId, memberId });
  const existingWait = activeThinWaits.get(waitKey);
  if (existingWait) existingWait.cancel('superseded');

  const expectedNonceHash = cleanNonce
    ? crypto.createHash('sha256').update(cleanNonce, 'utf8').digest('hex')
    : '';

  const rawScopeParam = String(params?.scopeKey ?? args?.scopeKey ?? '').trim();
  const rawRepoParam = String(params?.repo ?? args?.repo ?? '').trim();
  const baseClientState = client.getState();
  let resolvedScopeKey =
    rawScopeParam || rawRepoParam
      ? resolveRequestedScopeKey(baseClientState, { scopeKey: rawScopeParam, repo: rawRepoParam })
      : '';
  if (!resolvedScopeKey && action === 'bind' && typeof client.findSubscriptionScopeKey === 'function') {
    resolvedScopeKey = client.findSubscriptionScopeKey(subscriptionId);
  }
  if (!resolvedScopeKey && baseClientState?.activeScopeKey) {
    resolvedScopeKey = String(baseClientState.activeScopeKey).trim();
  }
  let probedUnresolvedScope = false;

  const ensureScopeSnapshot = async (scopeHint, { forceRefresh = false, allowOfflineFallback = false } = {}) => {
    const sk = String(scopeHint || '').trim();
    if (!sk) return '';
    const snap = typeof client.getScopeSnapshot === 'function' ? client.getScopeSnapshot(sk) : null;
    if ((!snap?.scope || forceRefresh) && typeof client.fetchScopeState === 'function') {
      try {
        await client.fetchScopeState(sk);
      } catch (err) {
        if (!allowOfflineFallback && err?.code === 'CONTROL_OFFLINE') throw err;
      }
    }
    return sk;
  };

  const resolveBindScopeKey = async (statusRes = null) => {
    if (resolvedScopeKey) return resolvedScopeKey;
    const hintScope = statusRes?.scopeKey || statusRes?.pendingRebind?.scopeKey || '';
    if (hintScope) {
      resolvedScopeKey = resolveRequestedScopeKey(client.getState(), { scopeKey: hintScope });
      if (resolvedScopeKey) return resolvedScopeKey;
    }
    if (typeof client.findSubscriptionScopeKey === 'function') {
      resolvedScopeKey = client.findSubscriptionScopeKey(subscriptionId);
      if (resolvedScopeKey) return resolvedScopeKey;
    }
    if (!probedUnresolvedScope && typeof client.fetchScopeState === 'function') {
      probedUnresolvedScope = true;
      const latest = client.getState();
      const candidates =
        Array.isArray(latest?.configuredScopeKeys) && latest.configuredScopeKeys.length > 0
          ? latest.configuredScopeKeys
          : (latest?.directory?.repos || []).map((r) => r?.scopeKey).filter(Boolean);
      for (const sk of candidates) {
        const cleanSk = String(sk || '').trim();
        if (!cleanSk) continue;
        try {
          const snap = await client.fetchScopeState(cleanSk);
          if ((snap?.config?.subscriptions || []).some((s) => s.id === subscriptionId)) {
            resolvedScopeKey = cleanSk;
            return resolvedScopeKey;
          }
        } catch (err) {
          if (err?.code === 'CONTROL_OFFLINE') throw err;
        }
      }
    }
    return '';
  };

  const buildState = (scopeHint = '', extraFields = {}) =>
    buildMutationUiState({
      client,
      cfg,
      hostAdapter,
      extra,
      args,
      scopeKey: scopeHint,
      extraClientFields: extraFields,
    }).uiState;

  const checkMatchAsync = async () => {
    if (action === 'identify') {
      const statusRes = await client.getHandshakeStatus({ action: 'identify', nonce: cleanNonce });
      const sess = statusRes?.identifiedSession || null;
      const matchedConvId = normalizeConversationId(sess?.conversationId || '');
      if (!matchedConvId) return null;
      return {
        action: 'identify',
        conversationId: matchedConvId,
        identifiedSession: sess,
        scopeHint: resolvedScopeKey,
      };
    }
    const statusRes = await client.getHandshakeStatus({
      action: 'bind',
      subscriptionId,
      ...(memberId ? { memberId } : {}),
    });
    const pendingRebind = statusRes?.pendingRebind || null;
    if (
      pendingRebind &&
      pendingRebind.subscriptionId === subscriptionId &&
      (pendingRebind.memberId || '') === memberId &&
      Number(pendingRebind.requestedAtMs || 0) >= startedAt
    ) {
      const pendingScopeHint = await resolveBindScopeKey(statusRes);
      return {
        action: 'bind',
        pending: true,
        pendingRebind,
        conversationId: normalizeConversationId(pendingRebind.targetConversationId || ''),
        scopeHint: pendingScopeHint || pendingRebind.scopeKey || '',
        needsScopeRefresh: Boolean(pendingScopeHint || pendingRebind.scopeKey),
      };
    }
    const bindEvent = statusRes?.lastBindEvent || statusRes?.bindEvent || null;
    const scopeHint = await resolveBindScopeKey(statusRes);
    if (scopeHint) {
      await ensureScopeSnapshot(scopeHint);
    }
    const scopedClient =
      scopeHint && typeof client.getScopeSnapshot === 'function'
        ? client.getScopeSnapshot(scopeHint)
        : client.getState();
    const targetSub = (scopedClient?.config?.subscriptions || []).find((s) => s.id === subscriptionId);
    const currentConvId = memberId
      ? (targetSub?.poolMembers || []).find((m) => m.memberId === memberId)?.conversationId || ''
      : targetSub?.conversationId || '';
    const matchedBindEvent = Boolean(
      bindEvent &&
        bindEvent.subscriptionId === subscriptionId &&
        (bindEvent.memberId || '') === memberId &&
        Number(bindEvent.boundAt || 0) >= startedAt &&
        (Boolean(bindEvent.conversationId) ||
          (statusRes?.windowBound && bindEvent.windowMode === 'bound') ||
          bindEvent.noop === true)
    );
    if (!((currentConvId && currentConvId !== prevConvId) || matchedBindEvent)) {
      return null;
    }
    const finalConvId = normalizeConversationId(currentConvId || bindEvent?.conversationId || '');
    return {
      action: 'bind',
      conversationId: finalConvId,
      lastBindEvent: bindEvent,
      scopeHint: scopeHint || targetSub?.scopeKey || '',
      needsScopeRefresh: Boolean(
        (scopeHint || targetSub?.scopeKey) && matchedBindEvent && finalConvId && currentConvId !== finalConvId
      ),
    };
  };

  const buildMatchedPayload = async (match) => {
    if (match.action === 'identify') {
      const scopeHint = await ensureScopeSnapshot(match.scopeHint || resolvedScopeKey, {
        allowOfflineFallback: true,
      });
      const state = buildState(scopeHint, { identifiedSession: match.identifiedSession });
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
    const scopeHint = await ensureScopeSnapshot(match.scopeHint || resolvedScopeKey, {
      forceRefresh: Boolean(match.needsScopeRefresh),
      allowOfflineFallback: true,
    });
    if (match.pending) {
      const state = buildState(scopeHint);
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
    const state = buildState(scopeHint, { lastBindEvent: match.lastBindEvent });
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
    let identifiedSession = null;
    if (stateNonce) {
      try {
        const res = await client.getHandshakeStatus({ action: 'identify', nonce: stateNonce });
        identifiedSession = res?.identifiedSession || null;
      } catch (err) {
        if (process.env.GTD_DEBUG === '1') {
          console.error('[thin-client-writes] timeout identify probe failed:', err?.message || err);
        }
        identifiedSession = null;
      }
    }
    const scopeHint = await ensureScopeSnapshot(resolvedScopeKey, { allowOfflineFallback: true });
    return {
      matched: false,
      timedOut: true,
      cancelled: false,
      action,
      state: buildState(scopeHint, { identifiedSession }),
    };
  };

  const makeErrorPayload = (err) => ({
    matched: false,
    timedOut: false,
    cancelled: true,
    reason: 'error',
    ...(err?.code ? { code: err.code, errorCode: err.code } : {}),
    action,
    error: String(err?.message || err || 'Handshake wait failed'),
    state: null,
  });

  return await new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let unsub = null;
    let checking = false;
    let recheckQueued = false;
    const abortSignal = extra?.signal;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (unsub) {
        unsub();
        unsub = null;
      }
      if (abortSignal && typeof abortSignal.removeEventListener === 'function') {
        abortSignal.removeEventListener('abort', onAbort);
      }
      if (activeThinWaits.get(waitKey) === waitEntry) {
        activeThinWaits.delete(waitKey);
      }
    };

    const finish = (payloadPromiseOrValue) => {
      if (settled) return;
      settled = true;
      cleanup();
      Promise.resolve(payloadPromiseOrValue)
        .then((payload) => resolve(jsonToolResponse(payload)))
        .catch((err) => resolve(jsonToolResponse(makeErrorPayload(err))));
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
    activeThinWaits.set(waitKey, waitEntry);

    if (abortSignal && typeof abortSignal.addEventListener === 'function') {
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }

    const runCheck = async () => {
      if (settled) return;
      if (checking) {
        recheckQueued = true;
        return;
      }
      checking = true;
      try {
        do {
          recheckQueued = false;
          const match = await checkMatchAsync();
          if (settled) return;
          if (match) {
            finish(buildMatchedPayload(match));
            return;
          }
        } while (recheckQueued && !settled);
      } catch (err) {
        if (!settled) finish(makeErrorPayload(err));
      } finally {
        checking = false;
      }
    };

    unsub = client.subscribeEvents((evt) => {
      if (settled || !evt) return;
      if (evt.type === 'control_offline') {
        finish(
          makeErrorPayload(
            Object.assign(new Error(String(evt.data?.reason || 'Control plane is offline')), {
              code: 'CONTROL_OFFLINE',
            })
          )
        );
        return;
      }
      if (action === 'identify') {
        if (evt.type === 'handshake_updated') {
          if (evt.data?.kind && evt.data.kind !== 'identify') return;
          if (expectedNonceHash && evt.data?.nonceHash && evt.data.nonceHash !== expectedNonceHash) return;
          void runCheck();
        } else if (evt.type === 'resync') {
          void runCheck();
        }
        return;
      }
      if (
        (evt.type === 'binding_updated' &&
          (!evt.data?.subscriptionId || evt.data.subscriptionId === subscriptionId)) ||
        (evt.type === 'handshake_updated' && evt.data?.kind === 'bind') ||
        evt.type === 'scope_updated' ||
        evt.type === 'resync'
      ) {
        if (
          !resolvedScopeKey &&
          evt.type === 'binding_updated' &&
          evt.data?.subscriptionId === subscriptionId &&
          evt.data?.scopeKey
        ) {
          resolvedScopeKey = resolveRequestedScopeKey(client.getState(), { scopeKey: evt.data.scopeKey });
        }
        void runCheck();
      }
    });

    timer = setTimeout(() => {
      if (settled) return;
      checkMatchAsync()
        .then((match) => {
          if (settled) return;
          if (match) finish(buildMatchedPayload(match));
          else finish(buildTimeoutPayload());
        })
        .catch((err) => {
          if (!settled) finish(makeErrorPayload(err));
        });
    }, waitTimeoutMs);
    timer.unref?.();

    void runCheck();
  });
}
