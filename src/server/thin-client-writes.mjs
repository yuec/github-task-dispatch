import crypto from 'node:crypto';
import {
  DEFAULT_WRITE_TIMEOUT_MS,
  stripThinClientLocalFields,
} from '../client/control-client-mutations.mjs';
import { normalizeConversationId } from '../shared/config.mjs';
import { getHostAdapters } from '../shared/hosts/index.mjs';
import {
  detectHostConversationFromEnv,
  normalizeHostAdapter,
  normalizeIdentifyNonce,
} from '../shared/operations.mjs';
import { parseScopeKey } from '../shared/scope-key.mjs';
import {
  buildHandshakeWaitKey,
  resolveHandshakeWaitTimeoutMs,
} from './actions/handshake-wait.mjs';
import { buildClientUiState } from './client-state.mjs';
import { extractMetaConversationId, jsonToolResponse } from './mcp-utils.mjs';
import {
  commitThinClientScopeSnapshot,
  resolveRequestedScopeKey,
} from './thin-client-runtime.mjs';

export const THIN_CLIENT_WRITE_ACTIONS = new Set([
  'ui_wait_handshake',
  'ui_bind_conversation',
  'ui_save_subscription',
  'ui_delete_subscription',
  'ui_apply_preset',
  'ui_release_slot',
]);

const activeThinWaits = new Map();

/**
 * Cancel all active Thin Client `ui_wait_handshake` waits (called on MCP server shutdown/exit).
 */
export function cancelAllThinClientHandshakeWaits(reason = 'shutdown') {
  for (const entry of [...activeThinWaits.values()]) {
    entry.cancel(reason);
  }
}

export function buildControlOfflineResponse(action = '', detail = '') {
  return jsonToolResponse(
    {
      ok: false,
      code: 'CONTROL_OFFLINE',
      errorCode: 'CONTROL_OFFLINE',
      ...(action ? { action } : {}),
      error: detail || 'Control plane is offline; write actions are disabled in readonly snapshot mode.',
    },
    `CONTROL_OFFLINE${action ? ` (${action})` : ''}`
  );
}

export function buildThinClientErrorResponse(action, err) {
  const code = String(err?.code || err?.errorCode || 'CONTROL_MUTATION_FAILED').trim() || 'CONTROL_MUTATION_FAILED';
  const message = String(err?.message || code);
  if (code === 'CONTROL_OFFLINE') {
    return buildControlOfflineResponse(action, message);
  }
  return jsonToolResponse(
    {
      ok: false,
      code,
      errorCode: code,
      ...(action ? { action } : {}),
      error: message,
    },
    `${code}${action ? ` (${action})` : ''}: ${message}`
  );
}

function resolveMutationScopeKey(resBody, fallbackScopeKey = '') {
  const raw = resBody?.scope?.scopeKey || resBody?.scopeKey || fallbackScopeKey || '';
  const clean = String(raw || '').trim();
  if (!clean) return '';
  return parseScopeKey(clean)?.scopeKey || clean;
}

function resolveUniqueRepoScopeKey(clientState, rawRepo) {
  const slug = String(rawRepo || '').trim().toLowerCase();
  if (!slug) return '';
  const repos = Array.isArray(clientState?.directory?.repos)
    ? clientState.directory.repos
    : Array.isArray(clientState?.config?.repos)
      ? clientState.config.repos
      : [];
  const matches = repos.filter((r) => String(r?.repo || '').trim().toLowerCase() === slug);
  if (matches.length === 1 && matches[0]?.scopeKey) {
    return String(matches[0].scopeKey).trim();
  }
  return '';
}

function buildMutationUiState({ client, cfg, hostAdapter, extra, args, scopeKey = '', extraClientFields = {} }) {
  const baseClientState =
    scopeKey && typeof client.getScopeSnapshot === 'function'
      ? client.getScopeSnapshot(scopeKey)
      : client.getState();
  const convId = extractCallConversationIdCompat(extra, args?.conversationId, hostAdapter);
  return {
    clientSnapshot: baseClientState,
    uiState: buildClientUiState({
      clientState: { ...baseClientState, ...extraClientFields },
      cfg,
      hostAdapter,
      currentConversationId: convId,
    }),
  };
}

function extractCallConversationIdCompat(extra, argConvId = '', hostAdapter = null) {
  const explicit = normalizeConversationId(argConvId);
  if (explicit) return explicit;
  const fromMeta = extractMetaConversationId(extra, hostAdapter);
  if (fromMeta) return fromMeta;
  return detectHostConversationFromEnv(process.env).conversationId;
}

function resolveDetectedHost({ args, extra, hostAdapter, hasNativeHook, detectedEnv }) {
  const meta = extra?._meta && typeof extra._meta === 'object' ? extra._meta : null;
  const inferHostFromMeta = (m) => {
    if (!m || typeof m !== 'object') return '';
    if (hostAdapter?.extractMetaConversationId?.(m)) return hostAdapter.id;
    for (const adapter of getHostAdapters()) {
      if (adapter.id !== hostAdapter?.id && adapter.extractMetaConversationId(m)) {
        return adapter.id;
      }
    }
    return '';
  };
  return (
    normalizeHostAdapter(args?.host || '') ||
    (hasNativeHook ? hostAdapter?.id || '' : '') ||
    detectedEnv.host ||
    inferHostFromMeta(meta) ||
    normalizeHostAdapter(hostAdapter?.id || '') ||
    'mcp'
  );
}

/**
 * Handle MCP `window_handshake` (`identify` / `bind`) in online Thin Client mode
 * by forwarding signed `proto: 1` requests to Center without touching local SQLite.
 */
export async function handleThinClientWindowHandshake({
  args,
  extra,
  cfg,
  hostAdapter,
  resolveThinClientState,
  getActiveThinClient,
}) {
  const clientState = await resolveThinClientState(cfg, { hostAdapter });
  if (clientState?.connectionState !== 'online') {
    return buildControlOfflineResponse('window_handshake');
  }
  const client = getActiveThinClient();
  if (!client) {
    return buildControlOfflineResponse('window_handshake');
  }

  const action = args?.action === 'bind' ? 'bind' : 'identify';
  const cleanNonce = normalizeIdentifyNonce(args?.nonce || '');
  const explicitConv = normalizeConversationId(args?.conversationId || '');
  const metaConv = extractMetaConversationId(extra, hostAdapter);
  const detectedEnv = detectHostConversationFromEnv(process.env);
  const hasNativeHook = Boolean(
    hostAdapter?.capabilities?.lifecycleHooks === 'native-hook' &&
      hostAdapter?.isActiveInEnv?.(process.env)
  );

  let convId = '';
  let identitySource = '';
  if (explicitConv) {
    convId = explicitConv;
    identitySource = 'explicit';
  } else if (metaConv) {
    convId = metaConv;
    identitySource = 'meta';
  } else if (detectedEnv.conversationId) {
    convId = detectedEnv.conversationId;
    identitySource = 'env';
  } else if (action === 'bind' && cleanNonce) {
    try {
      const statusRes = await client.getHandshakeStatus({ action: 'identify', nonce: cleanNonce });
      const lookedUp = normalizeConversationId(statusRes?.identifiedSession?.conversationId || '');
      if (lookedUp) {
        convId = lookedUp;
        identitySource = 'nonce_lookup';
      }
    } catch (err) {
      return buildThinClientErrorResponse('window_handshake', err);
    }
  }

  if (!convId && !hasNativeHook) {
    const mcpSess = normalizeConversationId(extra?.sessionId || '');
    if (mcpSess) {
      convId = normalizeConversationId(`mcp:${mcpSess}`);
      identitySource = 'mcp_session';
    } else if (cleanNonce) {
      convId = normalizeConversationId(`session:${cleanNonce}`);
      identitySource = 'nonce_session';
    }
  }

  if (!convId) {
    const subStr = String(args?.subscriptionId || '').trim();
    const memStr = String(args?.memberId || '').trim();
    const fallbackHint = hostAdapter.getHandshakeFallbackHint();
    return jsonToolResponse(
      {
        ok: false,
        action,
        needsCliFallback: true,
        ...(cleanNonce ? { nonce: cleanNonce } : {}),
        ...(subStr ? { subscriptionId: subStr } : {}),
        ...(memStr ? { memberId: memStr } : {}),
        error: hasNativeHook
          ? fallbackHint
          : 'Could not determine conversationId; pass conversationId or nonce.',
      },
      hasNativeHook
        ? `needsCliFallback=true: ${fallbackHint}`
        : 'Could not determine conversationId; pass conversationId or nonce.'
    );
  }

  const detectedHost = resolveDetectedHost({ args, extra, hostAdapter, hasNativeHook, detectedEnv });

  if (action === 'bind') {
    const subscriptionId = String(args?.subscriptionId || '').trim();
    if (!subscriptionId) {
      return buildThinClientErrorResponse(
        'window_handshake',
        Object.assign(new Error('subscriptionId is required when action="bind"'), {
          code: 'INVALID_SUBSCRIPTION_ID',
        })
      );
    }
    try {
      const res = await client.bindHandshake({
        subscriptionId,
        memberId: String(args?.memberId || '').trim(),
        conversationId: convId,
        windowMode: 'bound',
        hostId: detectedHost,
        ...(cleanNonce ? { nonce: cleanNonce } : {}),
        ...(args?.model !== undefined ? { model: args.model } : {}),
        ...(args?.fallbackModels !== undefined ? { fallbackModels: args.fallbackModels } : {}),
      });
      const targetScopeKey = resolveMutationScopeKey(res, '');
      if (targetScopeKey && typeof client.getScopeSnapshot === 'function') {
        commitThinClientScopeSnapshot(targetScopeKey, client.getScopeSnapshot(targetScopeKey));
      }
      return jsonToolResponse(
        {
          ok: true,
          action: 'bind',
          ...res,
          host: detectedHost,
          identitySource,
        },
        `Window bound to ${res.unit || subscriptionId} (${res.conversationId || convId}) via ${detectedHost}. Reply briefly and do not post to GitHub.`
      );
    } catch (err) {
      return buildThinClientErrorResponse('window_handshake', err);
    }
  }

  try {
    const res = await client.identifyHandshake({
      hostId: detectedHost,
      conversationId: convId,
      nonce: cleanNonce,
    });
    return jsonToolResponse(
      {
        ok: true,
        action: 'identify',
        ...res,
        conversationId: convId,
        ...(cleanNonce ? { nonce: cleanNonce } : {}),
        host: detectedHost,
        identitySource,
      },
      `Window identified (${convId}) via ${detectedHost}. Reply briefly and do not post to GitHub.`
    );
  } catch (err) {
    return buildThinClientErrorResponse('window_handshake', err);
  }
}

async function handleThinClientWaitHandshake({
  params,
  args,
  extra,
  cfg,
  hostAdapter,
  client,
  stateRuntime,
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
      return { action: 'identify', conversationId: matchedConvId, identifiedSession: sess };
    }
    const statusRes = await client.getHandshakeStatus({
      action: 'bind',
      subscriptionId,
      ...(memberId ? { memberId } : {}),
    });
    const bindEvent = statusRes?.lastBindEvent || statusRes?.bindEvent || null;
    const latestClient = client.getState();
    const targetSub = (latestClient?.config?.subscriptions || []).find((s) => s.id === subscriptionId);
    const currentConvId = memberId
      ? (targetSub?.poolMembers || []).find((m) => m.memberId === memberId)?.conversationId || ''
      : targetSub?.conversationId || '';
    const matchedBindEvent = Boolean(
      bindEvent &&
        bindEvent.subscriptionId === subscriptionId &&
        (bindEvent.memberId || '') === memberId &&
        Number(bindEvent.boundAt || 0) >= startedAt &&
        (Boolean(bindEvent.conversationId) || (statusRes?.windowBound && bindEvent.windowMode === 'bound'))
    );
    if (!((currentConvId && currentConvId !== prevConvId) || matchedBindEvent)) {
      return null;
    }
    const finalConvId = normalizeConversationId(currentConvId || bindEvent?.conversationId || '');
    return {
      action: 'bind',
      conversationId: finalConvId,
      lastBindEvent: bindEvent,
      scopeHint: targetSub?.scopeKey || '',
    };
  };

  const buildMatchedPayload = (match) => {
    if (match.action === 'identify') {
      const state = buildState('', { identifiedSession: match.identifiedSession });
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
    const state = buildState(match.scopeHint, { lastBindEvent: match.lastBindEvent });
    return {
      matched: true,
      timedOut: false,
      cancelled: false,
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
    return {
      matched: false,
      timedOut: true,
      cancelled: false,
      action,
      state: buildState('', { identifiedSession }),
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

/**
 * Handle Thin Client online `ui_action` mutations (`ui_wait_handshake`,
 * `ui_bind_conversation`, `ui_save_subscription`, `ui_delete_subscription`,
 * `ui_apply_preset`, `ui_release_slot`) with strict zero-SQLite/zero-local-config guarantees.
 */
export async function handleThinClientUiAction({
  action,
  args,
  extra,
  cfg,
  hostAdapter,
  getActiveThinClient,
  stateRuntime,
}) {
  const client = getActiveThinClient();
  if (!client || client.getState()?.connectionState !== 'online') {
    return buildControlOfflineResponse(action);
  }
  const rawParams = args?.params && typeof args.params === 'object' ? args.params : {};

  if (action === 'ui_wait_handshake') {
    return await handleThinClientWaitHandshake({
      params: rawParams,
      args,
      extra,
      cfg,
      hostAdapter,
      client,
      stateRuntime,
    });
  }

  const finalizeMutationState = (res, fallbackScopeKey = '', extraClientFields = {}) => {
    const scopeKey = resolveMutationScopeKey(res, fallbackScopeKey);
    const { clientSnapshot, uiState } = buildMutationUiState({
      client, cfg, hostAdapter, extra, args, scopeKey, extraClientFields,
    });
    if (scopeKey) commitThinClientScopeSnapshot(scopeKey, clientSnapshot);
    return uiState;
  };

  try {
    if (action === 'ui_bind_conversation') {
      const clean = stripThinClientLocalFields(rawParams);
      const windowMode = clean.windowMode || 'bound';
      const isClearingMode = windowMode === 'ephemeral' || windowMode === 'unbind';
      let convId = '';
      if (!isClearingMode) {
        convId = extractCallConversationIdCompat(extra, clean.conversationId || args?.conversationId, hostAdapter);
        const nonce = normalizeIdentifyNonce(args?.identifyNonce || extra?._gtdIdentifyNonce || '');
        if (!convId && nonce) {
          const statusRes = await client.getHandshakeStatus({ action: 'identify', nonce });
          convId = normalizeConversationId(statusRes?.identifiedSession?.conversationId || '');
        }
        if (!convId) {
          return buildThinClientErrorResponse(
            action,
            Object.assign(new Error('No conversationId available to bind'), { code: 'INVALID_CONVERSATION_ID' })
          );
        }
      }
      const res = await client.bindRole({
        subscriptionId: String(clean.subscriptionId || '').trim(),
        ...(clean.memberId !== undefined ? { memberId: String(clean.memberId || '').trim() } : {}),
        windowMode,
        ...(isClearingMode ? {} : { conversationId: convId }),
        ...(clean.model !== undefined ? { model: clean.model } : {}),
        ...(clean.fallbackModels !== undefined ? { fallbackModels: clean.fallbackModels } : {}),
        ...(clean.nodeId !== undefined ? { nodeId: clean.nodeId } : {}),
        ...(clean.hostId !== undefined ? { hostId: clean.hostId } : {}),
      });
      const state = finalizeMutationState(res, '', res.lastBindEvent ? { lastBindEvent: res.lastBindEvent } : {});
      return jsonToolResponse({
        ok: true,
        boundConversationId: res.conversationId || convId || '',
        displaced: res.displaced || [],
        lastBindEvent: res.lastBindEvent || null,
        state,
      });
    }

    if (action === 'ui_save_subscription') {
      const rawSub = rawParams && typeof rawParams === 'object' && 'subscription' in rawParams ? rawParams.subscription : null;
      if (!rawSub || typeof rawSub !== 'object' || Array.isArray(rawSub)) {
        return buildThinClientErrorResponse(
          action,
          Object.assign(new Error('subscription object is required'), { code: 'INVALID_SUBSCRIPTION' })
        );
      }
      const subPayload = stripThinClientLocalFields(rawSub);
      if (!subPayload.scopeKey && subPayload.repo) {
        const inferredScope = resolveUniqueRepoScopeKey(client.getState(), subPayload.repo);
        if (inferredScope) subPayload.scopeKey = inferredScope;
      }
      const res = await client.saveSubscription({ subscription: subPayload });
      const state = finalizeMutationState(res, subPayload.scopeKey || '');
      return jsonToolResponse({
        ok: true,
        subscription: res.subscription || null,
        warnings: res.warnings || [],
        labelSyncResult: res.labelSyncResult ?? null,
        labelSyncWarning: res.labelSyncWarning || '',
        labelSyncSkipped: Boolean(res.labelSyncSkipped),
        state,
      });
    }

    if (action === 'ui_delete_subscription') {
      const subscriptionId = String(rawParams?.subscriptionId || '').trim();
      const res = await client.deleteSubscription({ subscriptionId });
      const state = finalizeMutationState(res);
      return jsonToolResponse({
        ok: true,
        deleted: Boolean(res.deleted),
        subscriptionId: res.subscriptionId || subscriptionId,
        state,
      });
    }

    if (action === 'ui_apply_preset') {
      const clean = stripThinClientLocalFields(rawParams);
      const targetScopeKey = resolveRequestedScopeKey(client.getState(), {
        scopeKey: clean.scopeKey || '',
        repo: clean.repo || '',
      });
      const res = await client.applyPreset({
        scopeKey: targetScopeKey,
        preset: clean.preset,
        ...(clean.replaceExisting !== undefined ? { replaceExisting: Boolean(clean.replaceExisting) } : {}),
      });
      const state = finalizeMutationState(res, targetScopeKey);
      return jsonToolResponse({
        ok: true,
        presetResult: {
          preset: res.preset,
          repo: res.repo?.repo || clean.repo || '',
          subscriptions: res.subscriptions || [],
        },
        state,
      });
    }

    if (action === 'ui_release_slot') {
      const clean = stripThinClientLocalFields(rawParams);
      const targetScopeKey = resolveRequestedScopeKey(client.getState(), {
        scopeKey: clean.scopeKey || '',
        repo: clean.repo || '',
      });
      const res = await client.releaseSlot({
        scopeKey: targetScopeKey,
        ...(clean.subscriptionId !== undefined ? { subscriptionId: clean.subscriptionId } : {}),
        ...(clean.memberId !== undefined ? { memberId: clean.memberId } : {}),
        ...(clean.number !== undefined ? { number: clean.number } : {}),
        ...(clean.slot !== undefined ? { slot: clean.slot } : {}),
      });
      const state = finalizeMutationState(res, targetScopeKey);
      return jsonToolResponse({
        ok: true,
        released: res.released,
        state,
      });
    }

    throw new Error(`Unsupported Thin Client write action: ${action}`);
  } catch (err) {
    return buildThinClientErrorResponse(action, err);
  }
}

export { DEFAULT_WRITE_TIMEOUT_MS };
