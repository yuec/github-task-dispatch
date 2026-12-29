import {
  evaluateControlReplyWindowGate,
  resolveEffectiveChannelThreadTarget,
  resolveReplyAuthTargetFromScope,
} from '../shared/channels/index.mjs';
import {
  DEFAULT_WRITE_TIMEOUT_MS,
  stripThinClientLocalFields,
} from '../client/control-client-mutations.mjs';
import { handleThinClientRepoAction } from './thin-client-repo-writes.mjs';
import { normalizeConversationId } from '../shared/config.mjs';
import { getHostAdapters } from '../shared/hosts/index.mjs';
import {
  detectHostConversationFromEnv,
  normalizeHostAdapter,
  normalizeIdentifyNonce,
} from '../shared/operations.mjs';
import { parseScopeKey } from '../shared/scope-key.mjs';
import { pickRoleGuardErrorFields } from '../shared/role-bind-guard.mjs';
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
  'ui_pending_rebind',
  'ui_save_subscription',
  'ui_delete_subscription',
  'ui_apply_preset',
  'ui_release_slot',
  'ui_list_github_repos',
  'ui_connect_repo',
]);

export { cancelAllThinClientHandshakeWaits };

export function buildControlWritePendingResponse(action = '', detail = '') {
  return jsonToolResponse(
    {
      ok: false,
      code: 'CONTROL_WRITE_PENDING',
      errorCode: 'CONTROL_WRITE_PENDING',
      ...(action ? { action } : {}),
      error:
        detail ||
        'Thin Client write actions targeting cluster state are pending Wave 2; local DB/config mutations are blocked.',
    },
    `CONTROL_WRITE_PENDING${action ? ` (${action})` : ''}`
  );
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
  const guardFields = {
    ...pickRoleGuardErrorFields(err),
    ...pickRoleGuardErrorFields(err?.body),
  };
  return jsonToolResponse(
    {
      ok: false,
      code,
      errorCode: code,
      ...(action ? { action } : {}),
      ...guardFields,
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

function buildMutationUiState({
  client,
  cfg,
  hostAdapter,
  extra,
  args,
  scopeKey = '',
  extraClientFields = {},
  fallbackScope = null,
}) {
  let baseClientState =
    scopeKey && typeof client.getScopeSnapshot === 'function'
      ? client.getScopeSnapshot(scopeKey)
      : client.getState();
  if (baseClientState?.scope == null && fallbackScope) {
    const baseCfg =
      baseClientState?.config && typeof baseClientState.config === 'object'
        ? baseClientState.config
        : {};
    baseClientState = {
      ...(baseClientState && typeof baseClientState === 'object' ? baseClientState : {}),
      ...(scopeKey ? { activeScopeKey: scopeKey, scopeKey } : {}),
      scope: fallbackScope,
      config: {
        ...baseCfg,
        subscriptions: Array.isArray(fallbackScope.subscriptions) ? fallbackScope.subscriptions : [],
      },
    };
  }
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
      const summaryText = res.pending
        ? `Pending rebind queued for ${res.unit || subscriptionId} -> ${res.pendingRebind?.targetConversationId || convId} (revision ${res.pendingRebind?.revision || 1}) via ${detectedHost}; active binding remains unchanged until idle. Reply briefly and do not post to GitHub.`
        : res.noop
          ? `Window already matched ${res.unit || subscriptionId} (${res.conversationId || convId}) via ${detectedHost} (no-op). Reply briefly and do not post to GitHub.`
          : `Window bound to ${res.unit || subscriptionId} (${res.conversationId || convId}) via ${detectedHost}. Reply briefly and do not post to GitHub.`;
      return jsonToolResponse(
        {
          ok: true,
          action: 'bind',
          ...res,
          pending: Boolean(res.pending),
          noop: Boolean(res.noop),
          pendingRebind: res.pendingRebind ?? null,
          host: detectedHost,
          identitySource,
        },
        summaryText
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

  const finalizeMutationState = (res, fallbackScopeKey = '', extraClientFields = {}, fallbackScope = null) => {
    const scopeKey = resolveMutationScopeKey(res, fallbackScopeKey);
    const { clientSnapshot, uiState } = buildMutationUiState({
      client, cfg, hostAdapter, extra, args, scopeKey, extraClientFields, fallbackScope,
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
      const boundConversationId = res.pending
        ? ''
        : res.conversationId !== undefined
          ? res.conversationId
          : isClearingMode
            ? ''
            : convId;
      return jsonToolResponse({
        ok: true,
        pending: Boolean(res.pending),
        noop: Boolean(res.noop),
        pendingRebind: res.pendingRebind ?? null,
        boundConversationId,
        displaced: res.displaced || [],
        lastBindEvent: res.lastBindEvent || null,
        state,
      });
    }

    if (action === 'ui_pending_rebind') {
      const clean = stripThinClientLocalFields(rawParams);
      const res = await client.resolvePendingRebind({
        subscriptionId: String(clean.subscriptionId || '').trim(),
        ...(clean.memberId !== undefined ? { memberId: String(clean.memberId || '').trim() } : {}),
        action: String(clean.action || '').trim(),
        ...(clean.expectedRevision !== undefined ? { expectedRevision: clean.expectedRevision } : {}),
        ...(clean.scopeKey ? { scopeKey: clean.scopeKey } : {}),
      });
      const state = finalizeMutationState(
        res,
        clean.scopeKey || '',
        res.lastBindEvent ? { lastBindEvent: res.lastBindEvent } : {}
      );
      return jsonToolResponse({
        ...res,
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

    if (action === 'ui_list_github_repos' || action === 'ui_connect_repo') {
      return await handleThinClientRepoAction({
        action,
        rawParams,
        client,
        resolveMutationScopeKey,
        finalizeMutationState,
      });
    }

    throw new Error(`Unsupported Thin Client write action: ${action}`);
  } catch (err) {
    return buildThinClientErrorResponse(action, err);
  }
}

function findSubscriptionInClientState(cs, cleanSubId) {
  if (!cleanSubId || !cs || typeof cs !== 'object') return null;
  const subs = Array.isArray(cs?.scope?.subscriptions)
    ? cs.scope.subscriptions
    : Array.isArray(cs?.config?.subscriptions)
      ? cs.config.subscriptions
      : [];
  return subs.find((s) => String(s?.id || '').trim() === cleanSubId) || null;
}

/**
 * Handle Thin Client `ui_channel_action` requests:
 * - Resolves target scope/subscription before dispatching;
 * - Allows online read-only `ui_channel_list_messages` via Center `/v1/channels/messages`;
 * - Enforces local + Center Control window gate on `ui_channel_send_message` with `identifyNonce`.
 */
export async function handleThinClientChannelAction({
  action,
  args,
  extra,
  cfg,
  hostAdapter,
  stateRuntime,
  resolveThinClientState,
  getActiveThinClient,
  offlineAllowedActions,
}) {
  const rawParams = args?.params && typeof args.params === 'object' ? args.params : {};
  const paramScopeKey = typeof rawParams.scopeKey === 'string' ? rawParams.scopeKey.trim() : '';
  const paramRepo = typeof rawParams.repo === 'string' ? rawParams.repo.trim() : '';
  const subId = typeof rawParams.subscriptionId === 'string' ? rawParams.subscriptionId.trim() : '';

  let clientState = await resolveThinClientState(cfg, {
    scopeKey: paramScopeKey,
    repo: paramRepo,
    hostAdapter,
  });
  if (clientState?.connectionState !== 'online' && !offlineAllowedActions?.has(action)) {
    return buildControlOfflineResponse(action);
  }

  const client = getActiveThinClient();
  let sub = findSubscriptionInClientState(clientState, subId);
  if (!sub && subId && clientState?.connectionState === 'online') {
    const inferredSk = client?.findSubscriptionScopeKey?.(subId) || '';
    if (inferredSk) {
      clientState = await resolveThinClientState(cfg, { scopeKey: inferredSk, hostAdapter });
      sub = findSubscriptionInClientState(clientState, subId);
    }
    if (!sub) {
      const scopeCandidates = Array.isArray(clientState?.directory?.configuredScopeKeys)
        ? clientState.directory.configuredScopeKeys
        : Array.isArray(clientState?.config?.repos)
          ? clientState.config.repos.map((r) => String(r?.scopeKey || '').trim()).filter(Boolean)
          : [];
      for (const sk of scopeCandidates) {
        if (!sk || clientState?.scope?.scopeKey === sk) continue;
        const nextCs = await resolveThinClientState(cfg, { scopeKey: sk, hostAdapter });
        const found = findSubscriptionInClientState(nextCs, subId);
        if (found) {
          clientState = nextCs;
          sub = found;
          break;
        }
      }
    }
  }

  if (action === 'ui_channel_list_messages') {
    if (!client || typeof client.listChannelMessages !== 'function') {
      return buildControlOfflineResponse(action);
    }
    try {
      const res = await client.listChannelMessages({
        ...rawParams,
        ...(sub ? { subscriptionId: sub.id } : subId ? { subscriptionId: subId } : {}),
      });
      return jsonToolResponse(res);
    } catch (err) {
      return buildThinClientErrorResponse(action, err);
    }
  }

  const identifyNonce = normalizeIdentifyNonce(args?.identifyNonce || extra?._gtdIdentifyNonce || '');
  if (action === 'ui_channel_send_message' && identifyNonce) {
    const targetThread = resolveEffectiveChannelThreadTarget({
      clientState,
      sub,
      channelId: rawParams.channelId || '',
      threadId: rawParams.threadId || '',
      issueNumber: rawParams.issueNumber ?? null,
      repo: rawParams.repo || '',
    });
    if (targetThread.repoMismatch) {
      return buildThinClientErrorResponse(action, new Error('Repository mismatch for target subscription'));
    }
    const authTarget = resolveReplyAuthTargetFromScope({
      clientState,
      sub,
      channelId: rawParams.channelId || '',
      threadId: targetThread.threadId,
      issueNumber: rawParams.issueNumber ?? null,
      repo: rawParams.repo || '',
    });
    if (authTarget.requiresControlGate) {
      let convId = stateRuntime.extractCallConversationId(extra, args?.conversationId);
      let callerHostId = '';
      if (!convId && client && typeof client.getHandshakeStatus === 'function') {
        try {
          const statusRes = await client.getHandshakeStatus({ action: 'identify', nonce: identifyNonce });
          convId = normalizeConversationId(statusRes?.identifiedSession?.conversationId || '');
          callerHostId = String(
            statusRes?.identifiedSession?.host || statusRes?.identifiedSession?.hostId || ''
          ).trim();
        } catch {
          convId = '';
        }
      }
      const localNodeId = String(clientState?.localNodeId || '').trim();
      const localHostId = String(hostAdapter?.id || stateRuntime?.hostAdapterId || '').trim();
      const gate = evaluateControlReplyWindowGate({
        subFound: authTarget.found,
        requiresControlGate: true,
        authSub: authTarget.authSub,
        callerConvId: convId,
        localNodeId,
        localHostId,
        callerHostId,
        isClusterWrite: true,
      });
      if (!gate.allowed) {
        return jsonToolResponse(
          {
            ok: false,
            code: gate.code || 'CONTROL_WINDOW_REQUIRED',
            errorCode: gate.code || 'CONTROL_WINDOW_REQUIRED',
            action,
            error: gate.error,
          },
          `${gate.code || 'CONTROL_WINDOW_REQUIRED'} (ui_channel_send_message)`
        );
      }
      if (!client || typeof client.sendControlChannelMessage !== 'function') {
        return buildControlOfflineResponse(action);
      }
      const targetScopeKey = String(sub.scopeKey || clientState?.activeScopeKey || '').trim();
      try {
        const sendRes = await client.sendControlChannelMessage({
          ...rawParams,
          subscriptionId: sub.id,
          ...(localHostId ? { hostId: localHostId } : {}),
          ...(targetScopeKey ? { scopeKey: targetScopeKey } : {}),
          conversationId: convId,
          identifyNonce,
        });
        const { clientSnapshot, uiState } = buildMutationUiState({
          client,
          cfg,
          hostAdapter,
          extra,
          args,
          scopeKey: targetScopeKey,
        });
        if (
          targetScopeKey &&
          getActiveThinClient() === client &&
          client.getState?.()?.connectionState === 'online'
        ) {
          commitThinClientScopeSnapshot(targetScopeKey, clientSnapshot);
        }
        if (sendRes?.ok === false) {
          return jsonToolResponse({
            ...sendRes,
            ok: false,
            state: uiState,
          });
        }
        return jsonToolResponse({
          ok: true,
          pending: Boolean(sendRes?.pending),
          sent: sendRes?.sent || null,
          state: uiState,
        });
      } catch (err) {
        if (err?.code === 'CONTROL_OFFLINE') {
          return buildControlOfflineResponse(action, err.message);
        }
        const errCode = String(err?.code || err?.errorCode || 'CHANNEL_SEND_FAILED').trim();
        return jsonToolResponse(
          {
            ok: false,
            ...(err?.body && typeof err.body === 'object' ? err.body : {}),
            code: errCode,
            errorCode: errCode,
            action,
            error: String(err?.message || errCode),
          },
          `${errCode} (${action}): ${String(err?.message || errCode)}`
        );
      }
    }
  }

  return buildControlWritePendingResponse(action);
}

export { DEFAULT_WRITE_TIMEOUT_MS };
