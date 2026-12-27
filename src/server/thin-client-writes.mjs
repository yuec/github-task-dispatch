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
import { buildClientUiState } from './client-state.mjs';
import { extractMetaConversationId, jsonToolResponse } from './mcp-utils.mjs';
import {
  cancelAllThinClientHandshakeWaits,
  handleThinClientWaitHandshake,
} from './thin-client-handshake-wait.mjs';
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

export { cancelAllThinClientHandshakeWaits };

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
  const convId =
    extractCallConversationIdCompat(extra, args?.conversationId, hostAdapter) ||
    normalizeConversationId(extraClientFields?.identifiedSession?.conversationId || '');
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
      if (
        targetScopeKey &&
        getActiveThinClient() === client &&
        client.getState?.()?.connectionState === 'online' &&
        typeof client.getScopeSnapshot === 'function'
      ) {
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
      buildMutationUiState,
      buildThinClientErrorResponse,
    });
  }

  const finalizeMutationState = (res, fallbackScopeKey = '', extraClientFields = {}) => {
    const scopeKey = resolveMutationScopeKey(res, fallbackScopeKey);
    const { clientSnapshot, uiState } = buildMutationUiState({
      client, cfg, hostAdapter, extra, args, scopeKey, extraClientFields,
    });
    if (
      scopeKey &&
      getActiveThinClient() === client &&
      client.getState?.()?.connectionState === 'online'
    ) {
      commitThinClientScopeSnapshot(scopeKey, clientSnapshot);
    }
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
