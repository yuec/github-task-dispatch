import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { readAgentRules } from '../shared/channels/control-contract.mjs';
import { loadConfig, normalizeConversationId } from '../shared/config.mjs';
import { closeSharedDb, getSharedDb } from '../shared/db.mjs';
import { getHostAdapters, resolveActiveHostAdapter } from '../shared/hosts/index.mjs';
import { toRoleGuardErrorPayload } from '../shared/role-bind-guard.mjs';
import {
  detectHostConversationFromEnv,
  getIdentifyNonceResult,
  getPluginVersion,
  normalizeHostAdapter,
  normalizeIdentifyNonce,
  opBindConversation,
  opIdentifyWindow,
  resolveConversationRepo,
  setConversationRepoBinding,
} from '../shared/operations.mjs';
import { registerBusinessFlowActions } from './actions/business-flows.mjs';
import { registerChannelActions } from './actions/channel.mjs';
import { registerControlActions } from './actions/control.mjs';
import { registerGithubAccountActions } from './actions/github-accounts.mjs';
import { cancelAllActiveHandshakeWaits } from './actions/handshake-wait.mjs';
import { registerPaneActions } from './actions/pane.mjs';
import { registerRepoActions } from './actions/repo.mjs';
import { registerRoleActions } from './actions/role.mjs';
import { registerSidecarActions } from './actions/sidecar.mjs';
import { registerTaskActions } from './actions/task.mjs';
import { ensureSlackAccountAvatarsWarm, slackOAuthManager } from './channel-runtime.mjs';
import {
  APP_MIME_TYPE,
  APP_ONLY_META,
  APP_URI,
  PLUGIN_ROOT,
  READ_ONLY_TOOL,
  buildScopedExtra,
  collectCallWorkspacePaths,
  extractMetaConversationId,
  findConfiguredRepoSlug,
  jsonToolResponse,
  readBuiltAppHtml,
} from './mcp-utils.mjs';
import { buildClientUiState, isThinClientConfig, saveThinClientConfigPatch } from './client-state.mjs';
import { createManagedSidecarLifecycle } from './sidecar-lifecycle.mjs';
import { createStateRuntime } from './state.mjs';
import {
  detachActiveThinClient,
  getActiveThinClient,
  resolveThinClientState,
} from './thin-client-runtime.mjs';
import { handleThinClientSelfRevoke } from './thin-client-self-revoke.mjs';
import {
  THIN_CLIENT_WRITE_ACTIONS,
  buildControlOfflineResponse,
  buildControlWritePendingResponse,
  cancelAllThinClientHandshakeWaits,
  handleThinClientChannelAction,
  handleThinClientUiAction,
  handleThinClientWindowHandshake,
} from './thin-client-writes.mjs';

const CONTROL_OFFLINE_ALLOWED_ACTIONS = new Set([
  'ui_check_health',
  'ui_open_external_url',
  'ui_list_conversations',
  'ui_pick_directory',
  'ui_control_self_revoke',
]);

// ui_save_config only accepts controlClient; controlServer transitions use ui_control_server_toggle.
const THIN_CLIENT_CONFIG_ALLOWED_KEYS = new Set(['controlClient']);

function isControlOfflineAllowedUiAction(action, rawParams) {
  if (CONTROL_OFFLINE_ALLOWED_ACTIONS.has(action)) return true;
  const params = rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams) ? rawParams : null;
  if (!params) return false;
  if (action === 'ui_control_server_toggle') {
    return params.enabled === true;
  }
  if (action === 'ui_control_pair_accept') {
    return Boolean(
      (typeof params.pairingCode === 'string' && params.pairingCode.trim()) ||
        (typeof params.url === 'string' && params.url.trim())
    );
  }
  if (action === 'ui_save_config') {
    const submittedKeys = Object.entries(params)
      .filter(([, v]) => v !== undefined)
      .map(([k]) => k);
    return (
      submittedKeys.length > 0 &&
      submittedKeys.every((k) => THIN_CLIENT_CONFIG_ALLOWED_KEYS.has(k))
    );
  }
  return false;
}

const CONTROL_ONLINE_ALLOWED_ACTIONS = new Set([
  ...CONTROL_OFFLINE_ALLOWED_ACTIONS,
  'ui_control_pair_accept',
  'ui_control_server_toggle',
  'ui_save_config',
  'ui_heartbeat',
  'ui_claim_pending_dispatch',
  'ui_complete_pending_dispatch',
]);

const hostAdapter = resolveActiveHostAdapter(process.env);
const sidecarLifecycle = createManagedSidecarLifecycle({
  hostAdapter,
  pluginRoot: PLUGIN_ROOT,
});

const MCP_SERVER_INSTRUCTIONS = [
  'GitHub Task Dispatch orchestrates Factory v3 role subscriptions, worker pools, and Slack control channels.',
  'The canonical GitHub Task Dispatch Agent Rules below are loaded once for this host session. Incoming messages use the compact shared envelope and do not repeat the reply contract.',
  readAgentRules(PLUGIN_ROOT),
  'When a prompt starts with a `gtd: handshake` YAML Frontmatter header (`---\\ngtd: handshake | action: identify\\n...\\n---`), call MCP tool `window_handshake({ action: "identify", nonce })` preserving any provided `nonce`, reply briefly confirming identification, and never post to GitHub.',
  'When a prompt starts with a `gtd: handshake` YAML Frontmatter header (`---\\ngtd: handshake | action: bind ...\\n...\\n---`), call MCP tool `window_handshake({ action: "bind", subscriptionId, memberId, model, fallbackModels, nonce })` mapping frontmatter `sub` -> `subscriptionId`, `member` -> `memberId`, `model` -> `model`, `fallback` -> `fallbackModels` (array), and `nonce` -> `nonce`, reply briefly confirming binding, and never post to GitHub.',
  'Only fall back to the local `dispatch-roles` CLI (`window identify` / `window bind`) if `window_handshake` returns `needsCliFallback: true`.',
].join(' ');

const server = new McpServer(
  {
    name: 'github-task-dispatch',
    version: getPluginVersion(),
  },
  {
    instructions: MCP_SERVER_INSTRUCTIONS,
  }
);

const stateRuntime = createStateRuntime({
  hostAdapter,
  sidecarWatch: sidecarLifecycle.sidecarWatch,
  slackOAuthManager,
  server,
});

// Register Single-File HTML MCP App Resource
server.registerResource(
  'task-dispatch-ui',
  APP_URI,
  {
    title: 'GitHub Task Dispatch UI',
    description: 'Interactive Factory v3 stage kanban, worker pool configurator, and task inspector.',
    mimeType: APP_MIME_TYPE,
    _meta: {
      ui: {
        prefersBorder: true,
        permissions: {
          clipboardWrite: {},
        },
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: APP_MIME_TYPE,
        text: readBuiltAppHtml(),
        _meta: {
          ui: {
            prefersBorder: true,
            permissions: {
              clipboardWrite: {},
            },
          },
        },
      },
    ],
  })
);

// Main MCP UI Entrypoint Tool
server.registerTool(
  'open_task_dispatch',
  {
    title: 'GitHub Task Dispatch',
    annotations: READ_ONLY_TOOL,
    description:
      'Open or focus the GitHub Task Dispatch Factory v3 kanban, worker pool manager, and task inspector UI.',
    inputSchema: {
      repo: z.string().optional().describe('Optional owner/repo filter to focus.'),
      scopeKey: z.string().optional().describe('Optional repository scopeKey to focus.'),
      subscriptionId: z.string().optional().describe('Optional subscription ID to focus.'),
      view: z.enum(['board', 'roles', 'logs']).optional().describe('Optional initial UI view tab.'),
      workspacePath: z.string().optional().describe('Optional workspace directory path for auto-detecting factory/config.json.'),
      conversationId: z.string().optional().describe('Optional current host conversation/thread ID.'),
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      ...hostAdapter.getUiToolMeta(),
    },
  },
  async (args, extra) => {
    let cfg = loadConfig();
    if (!isThinClientConfig(cfg)) sidecarLifecycle.ensureStandaloneLifecycleActive();
    if (isThinClientConfig(cfg)) {
      const clientState = await resolveThinClientState(cfg, {
        scopeKey: args?.scopeKey || '',
        repo: args?.repo || '',
        hostAdapter,
      });
      const convId = stateRuntime.extractCallConversationId(extra, args?.conversationId);
      const projected = buildClientUiState({
        clientState,
        cfg,
        hostAdapter,
        currentConversationId: convId,
        workspaceContext: args?.workspacePath ? { localPath: args.workspacePath } : null,
      });
      return jsonToolResponse(
        {
          ...projected,
          initialFocus: {
            repo: args?.repo || '',
            ...(args?.scopeKey ? { scopeKey: args.scopeKey } : {}),
            subscriptionId: args?.subscriptionId || '',
            view: args?.view ?? hostAdapter.getDefaultView(),
          },
        },
        `GitHub Task Dispatch (${projected.controlMode}): ${projected.connectionState}`
      );
    }
    const db = getSharedDb();
    cfg = await ensureSlackAccountAvatarsWarm(db, cfg).catch(() => cfg);
    const convId = stateRuntime.extractCallConversationId(extra, args?.conversationId);
    const workspaceContext = await stateRuntime.detectWorkspaceContext(db, {
      workspacePath: args?.workspacePath || '',
      extra,
      conversationId: convId,
      allowGlobalFallback: false,
    });

    const matchedArgRepo = args?.repo ? findConfiguredRepoSlug(cfg, args.repo) : '';
    if (matchedArgRepo && convId) {
      setConversationRepoBinding(db, convId, matchedArgRepo);
    }

    const sessionRepo = convId
      ? resolveConversationRepo(db, cfg, convId, { workspaceContext })
      : '';
    stateRuntime.registerPullOnlyPaneOwner(db, cfg, {
      conversationId: convId,
      workspaceContext,
      sessionRepo,
    });
    const conversationTitles = await stateRuntime.resolveConversationTitles(db);
    const state = await stateRuntime.buildStateForCall(db, cfg, extra, {
      currentConversationId: convId,
      workspaceContext,
      sessionRepo,
      conversationTitles,
    });
    return jsonToolResponse(
      {
        ...state,
        initialFocus: {
          repo: args?.repo || '',
          ...(args?.scopeKey ? { scopeKey: args.scopeKey } : {}),
          subscriptionId: args?.subscriptionId || '',
          view: args?.view ?? hostAdapter.getDefaultView(),
        },
      },
      `GitHub Task Dispatch ready: ${cfg.repos.length} repos, ${cfg.subscriptions.length} subscriptions, autoDispatch=${cfg.dispatchEnabled}`
    );
  }
);

server.registerTool(
  'window_handshake',
  {
    title: 'Window Handshake',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    description:
      'Identify the current chat window for the GitHub Task Dispatch sidebar or bind it to a role subscription across Antigravity, Claude, ChatGPT/Codex, and generic MCP hosts.',
    inputSchema: {
      action: z
        .enum(['identify', 'bind'])
        .default('identify')
        .describe('Handshake action: identify current chat window or bind it to a subscription.'),
      nonce: z.string().optional().describe('Optional pane handshake nonce supplied by the sidebar.'),
      subscriptionId: z.string().optional().describe('Subscription ID required when action="bind".'),
      memberId: z.string().optional().describe('Optional worker pool member ID when action="bind".'),
      model: z.string().optional().describe('Optional model declaration copied from the role binding.'),
      fallbackModels: z.array(z.string()).optional().describe('Optional fallback models copied from the role binding.'),
      conversationId: z.string().optional().describe('Optional explicit host conversation/thread ID.'),
      projectId: z.string().optional().describe('Optional host project ID injected by lifecycle hooks or caller.'),
      workspacePath: z.string().optional().describe('Optional local workspace directory path.'),
      host: z
        .string()
        .optional()
        .describe('Optional host adapter identifier (e.g. antigravity, claude, chatgpt, codex, mcp).'),
    },
  },
  async (args, extra) => {
    const cfg = loadConfig();
    if (isThinClientConfig(cfg)) {
      return await handleThinClientWindowHandshake({
        args,
        extra,
        cfg,
        hostAdapter,
        resolveThinClientState,
        getActiveThinClient,
      });
    }
    const db = getSharedDb();
    const action = args?.action === 'bind' ? 'bind' : 'identify';
    const cleanNonce = normalizeIdentifyNonce(args?.nonce || '');
    const explicitConv = normalizeConversationId(args?.conversationId || '');
    const metaConv = extractMetaConversationId(extra, hostAdapter);
    const detectedEnv = detectHostConversationFromEnv(process.env);
    const hasNativeHook = Boolean(
      hostAdapter.capabilities.lifecycleHooks === 'native-hook' &&
        hostAdapter.isActiveInEnv(process.env)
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
      const lookedUp = normalizeConversationId(getIdentifyNonceResult(db, cleanNonce)?.conversationId || '');
      if (lookedUp) {
        convId = lookedUp;
        identitySource = 'nonce_lookup';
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

    const meta = extra?._meta && typeof extra._meta === 'object' ? extra._meta : null;
    const inferHostFromMeta = (m) => {
      if (!m || typeof m !== 'object') return '';
      if (hostAdapter.extractMetaConversationId(m)) return hostAdapter.id;
      for (const adapter of getHostAdapters()) {
        if (adapter.id !== hostAdapter.id && adapter.extractMetaConversationId(m)) {
          return adapter.id;
        }
      }
      return '';
    };

    const detectedHost =
      normalizeHostAdapter(args?.host || '') ||
      (hasNativeHook ? hostAdapter.id : '') ||
      detectedEnv.host ||
      inferHostFromMeta(meta) ||
      'mcp';

    const hasExplicitWs = Boolean(
      (args?.workspacePath && String(args.workspacePath).trim()) ||
        (Array.isArray(meta?.workspacePaths) && meta.workspacePaths.length > 0) ||
        (typeof meta?.workspacePath === 'string' && meta.workspacePath.trim())
    );
    const hostPaths =
      hasExplicitWs || !hasNativeHook
        ? await collectCallWorkspacePaths({ workspacePath: args?.workspacePath || '', extra, server })
        : [];

    if (action === 'bind') {
      const subscriptionId = String(args?.subscriptionId || '').trim();
      if (!subscriptionId) {
        throw new Error('subscriptionId is required when action="bind"');
      }
      let res;
      try {
        res = await opBindConversation(db, cfg, {
          subscriptionId,
          memberId: String(args?.memberId || '').trim(),
          conversationId: convId,
          projectId: String(args?.projectId || '').trim(),
          nonce: cleanNonce,
          model: args?.model,
          fallbackModels: args?.fallbackModels,
          workspacePath: args?.workspacePath || '',
          hostPaths,
          host: detectedHost,
          hostAdapter,
          env: process.env,
        });
      } catch (err) {
        if (err?.code === 'ROLE_ALREADY_BOUND') {
          const payload = toRoleGuardErrorPayload(err);
          return jsonToolResponse(payload, `${payload.code}: ${payload.error}`);
        }
        throw err;
      }
      const summaryText = res.pending
        ? `Pending rebind queued for ${res.unit || subscriptionId} -> ${res.pendingRebind?.targetConversationId || convId} (revision ${res.pendingRebind?.revision || 1}) via ${detectedHost}; active binding remains unchanged until idle. Reply briefly and do not post to GitHub.`
        : res.noop
          ? `Window already matched ${res.unit || subscriptionId} (${res.conversationId}) via ${detectedHost} (no-op). Reply briefly and do not post to GitHub.`
          : `Window bound to ${res.unit || subscriptionId} (${res.conversationId}) via ${detectedHost}. Reply briefly and do not post to GitHub.`;
      return jsonToolResponse(
        {
          ok: true,
          action: 'bind',
          ...res,
          host: detectedHost,
          identitySource,
        },
        summaryText
      );
    }

    const res = await opIdentifyWindow(db, {
      conversationId: convId,
      projectId: String(args?.projectId || '').trim(),
      nonce: cleanNonce,
      workspacePath: args?.workspacePath || '',
      hostPaths,
      host: detectedHost,
      hostAdapter,
      env: process.env,
    });
    return jsonToolResponse(
      {
        ok: true,
        action: 'identify',
        ...res,
        host: detectedHost,
        identitySource,
      },
      `Window identified (${res.conversationId}) via ${detectedHost}${res.repo ? ` for ${res.repo}` : ''}. Reply briefly and do not post to GitHub.`
    );
  }
);

// ---------- App-Only RPC Tools ----------

const uiActionHandlers = new Map();
const uiChannelActionHandlers = new Map();

function registerUiAction(name, { inputSchema = {} } = {}, handler) {
  const schema = z.object(inputSchema || {});
  const entry = { schema, handler };
  if (name.startsWith('ui_channel_')) {
    uiChannelActionHandlers.set(name, entry);
  } else {
    uiActionHandlers.set(name, entry);
  }
}

const actionContext = {
  hostAdapter, sidecarWatch: sidecarLifecycle.sidecarWatch,
  startManagedSidecar: sidecarLifecycle.startManagedSidecar,
  ensureStandaloneLifecycleActive: sidecarLifecycle.ensureStandaloneLifecycleActive,
  stateRuntime, detachThinClient: detachActiveThinClient, getControlClient: getActiveThinClient,
};

registerPaneActions(registerUiAction, actionContext);
registerTaskActions(registerUiAction, actionContext);
registerRepoActions(registerUiAction, actionContext);
registerRoleActions(registerUiAction, actionContext);
registerSidecarActions(registerUiAction, actionContext);
registerChannelActions(registerUiAction, actionContext);
registerGithubAccountActions(registerUiAction, actionContext);
registerBusinessFlowActions(registerUiAction, actionContext);
registerControlActions(registerUiAction, actionContext);

server.registerTool(
  'ui_get_state',
  {
    title: 'UI Get State',
    description: 'App-only snapshot loader.',
    inputSchema: {
      scopeKey: z.string().optional(),
      repo: z.string().optional(),
      conversationId: z.string().optional(),
      identifyNonce: z.string().optional(),
      workspacePath: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    let cfg = loadConfig();
    if (!isThinClientConfig(cfg)) sidecarLifecycle.ensureStandaloneLifecycleActive();
    if (isThinClientConfig(cfg)) {
      const clientState = await resolveThinClientState(cfg, {
        scopeKey: args?.scopeKey || '',
        repo: args?.repo || '',
        hostAdapter,
      });
      const identifyNonce = normalizeIdentifyNonce(
        args?.identifyNonce || extra?._gtdIdentifyNonce || ''
      );
      let identifiedSession = null;
      if (identifyNonce && clientState?.connectionState === 'online') {
        const client = getActiveThinClient();
        if (client && typeof client.getHandshakeStatus === 'function') {
          try {
            const statusRes = await client.getHandshakeStatus({ action: 'identify', nonce: identifyNonce });
            identifiedSession = statusRes?.identifiedSession || null;
          } catch (err) {
            if (process.env.GTD_DEBUG === '1') {
              console.error('[mcp-server] getHandshakeStatus failed:', err?.message || err);
            }
            identifiedSession = null;
          }
        }
      }
      const convId =
        stateRuntime.extractCallConversationId(extra, args?.conversationId) ||
        normalizeConversationId(identifiedSession?.conversationId || '');
      return jsonToolResponse(
        buildClientUiState({
          clientState: identifyNonce ? { ...clientState, identifiedSession } : clientState,
          cfg,
          hostAdapter,
          currentConversationId: convId,
          workspaceContext: args?.workspacePath ? { localPath: args.workspacePath } : null,
        })
      );
    }
    const db = getSharedDb();
    cfg = await ensureSlackAccountAvatarsWarm(db, cfg).catch(() => cfg);
    const identifyNonce = normalizeIdentifyNonce(
      args?.identifyNonce || extra?._gtdIdentifyNonce || ''
    );
    const identifiedSession = identifyNonce ? getIdentifyNonceResult(db, identifyNonce) : null;
    const convId =
      stateRuntime.extractCallConversationId(extra, args?.conversationId) ||
      normalizeConversationId(identifiedSession?.conversationId || '');
    const workspaceContext = await stateRuntime.detectWorkspaceContext(db, {
      workspacePath: args?.workspacePath || '',
      extra,
      conversationId: convId,
      allowGlobalFallback: false,
    });
    const conversationTitles = await stateRuntime.resolveConversationTitles(db);
    return jsonToolResponse(
      await stateRuntime.buildStateForCall(db, cfg, extra, {
        currentConversationId: convId,
        workspacePath: args?.workspacePath || '',
        workspaceContext,
        conversationTitles,
        identifyNonce,
        identifiedSession,
      })
    );
  }
);

server.registerTool(
  'ui_action',
  {
    title: 'UI Action Dispatcher',
    description: 'App-only dispatcher for UI repository, role, binding, and task actions.',
    inputSchema: {
      action: z.string().min(1),
      params: z.record(z.string(), z.any()).optional(),
      conversationId: z.string().optional(),
      identifyNonce: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const action = String(args?.action || '').trim();
    const cfg = loadConfig();
    if (action === 'ui_control_self_revoke' && isThinClientConfig(cfg)) {
      return await handleThinClientSelfRevoke({ args, extra, cfg, hostAdapter, stateRuntime, ensureStandaloneLifecycleActive: sidecarLifecycle.ensureStandaloneLifecycleActive });
    }
    if (isThinClientConfig(cfg)) {
      if (action === 'ui_check_health' && args?.params?.startSidecar) {
        throw new Error('当前处于 Thin Client 模式，禁止启动本地 Sidecar。');
      }
      const healthScopeKey =
        action === 'ui_check_health' ? String(args?.params?.scopeKey || '').trim() : '';
      const clientState = await resolveThinClientState(cfg, {
        ...(healthScopeKey ? { scopeKey: healthScopeKey } : {}),
        hostAdapter,
      });
      if (clientState?.connectionState !== 'online' && !isControlOfflineAllowedUiAction(action, args?.params)) {
        return buildControlOfflineResponse(action);
      }
      if (action === 'ui_check_health') {
        const convId = stateRuntime.extractCallConversationId(extra, args?.conversationId);
        const projected = buildClientUiState({
          clientState,
          cfg,
          hostAdapter,
          currentConversationId: convId,
        });
        return jsonToolResponse({
          ok: clientState?.connectionState === 'online',
          controlMode: projected.controlMode,
          connectionState: projected.connectionState,
          readonlySnapshot: projected.readonlySnapshot,
          offlineReason: projected.offlineReason,
          lastSyncedAt: projected.lastSyncedAt,
          hostRuntimes: projected.hostRuntimes,
          networkDiagnostics: projected.networkDiagnostics,
          state: projected,
        });
      }
      if (action === 'ui_save_config') {
        const rawSaveParams = args?.params && typeof args.params === 'object' ? args.params : {};
        const submittedKeys = Object.entries(rawSaveParams)
          .filter(([, v]) => v !== undefined)
          .map(([k]) => k);
        const disallowedKeys = submittedKeys.filter((k) => !THIN_CLIENT_CONFIG_ALLOWED_KEYS.has(k));
        if (disallowedKeys.length > 0) {
          return buildControlWritePendingResponse(
            action,
            `Thin Client ui_save_config updates are restricted to controlClient in Wave 1 (use ui_control_server_toggle for controlServer; blocked keys: ${disallowedKeys.join(', ')}).`
          );
        }
        const saveEntry = uiActionHandlers.get(action);
        if (!saveEntry) throw new Error(`Unknown UI action: ${action}`);
        const parsedSave = saveEntry.schema.parse(rawSaveParams);
        const strippedKeys = submittedKeys.filter((k) => parsedSave[k] === undefined);
        if (strippedKeys.length > 0) {
          return buildControlWritePendingResponse(
            action,
            `Thin Client ui_save_config rejected unsupported keys: ${strippedKeys.join(', ')}.`
          );
        }
        const convId = stateRuntime.extractCallConversationId(extra, args?.conversationId);
        const res = await saveThinClientConfigPatch({
          parsedParams: parsedSave,
          hostAdapter,
          currentConversationId: convId,
          resolveThinClientState: async () => {
            const latestCfg = loadConfig();
            if (!isThinClientConfig(latestCfg)) {
              await detachActiveThinClient();
              return null;
            }
            return await resolveThinClientState(latestCfg, { hostAdapter });
          },
          detachActiveThinClient,
        });
        if (res.thinClient) return jsonToolResponse({ ok: true, state: res.state });
        const scopedExtra = buildScopedExtra(extra, args, hostAdapter);
        return saveEntry.handler(parsedSave, scopedExtra, {
          preSavedConfig: res.saved,
          savedAtMs: res.nowMs,
        });
      }
      if (action === 'ui_pick_directory' && process.env.GITHUB_TASK_DISPATCH_DISABLE_OSASCRIPT === '1') {
        return jsonToolResponse({ ok: false, canceled: true, path: '' });
      }
      if (action === 'ui_control_server_toggle' && args?.params?.enabled !== true) {
        return buildControlWritePendingResponse(action);
      }
      if (THIN_CLIENT_WRITE_ACTIONS.has(action)) {
        return await handleThinClientUiAction({
          action,
          args,
          extra,
          cfg,
          hostAdapter,
          getActiveThinClient,
        });
      }
      if (action === 'ui_control_claim_epoch') {
        return buildControlWritePendingResponse(action, 'Thin Client cannot claim Control epoch; run recovery on the Control node.');
      }
      if (!CONTROL_ONLINE_ALLOWED_ACTIONS.has(action)) {
        return buildControlWritePendingResponse(action);
      }
    }
    if (!isThinClientConfig(cfg)) sidecarLifecycle.ensureStandaloneLifecycleActive();
    const entry = uiActionHandlers.get(action);
    if (!entry) {
      throw new Error(`Unknown UI action: ${action}`);
    }
    const rawParams = args?.params && typeof args.params === 'object' ? args.params : {};
    const parsed = entry.schema.parse(rawParams);
    const scopedExtra = buildScopedExtra(extra, args, hostAdapter);
    return entry.handler(parsed, scopedExtra);
  }
);

server.registerTool(
  'ui_channel_action',
  {
    title: 'UI Channel Action Dispatcher',
    description:
      'App-only dispatcher for UI Slack/channel onboarding, OAuth, messaging, and attachment actions.',
    inputSchema: {
      action: z.string().min(1),
      params: z.record(z.string(), z.any()).optional(),
      conversationId: z.string().optional(),
      identifyNonce: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const action = String(args?.action || '').trim();
    const cfg = loadConfig();
    if (isThinClientConfig(cfg)) {
      return await handleThinClientChannelAction({
        action,
        args,
        extra,
        cfg,
        hostAdapter,
        stateRuntime,
        resolveThinClientState,
        getActiveThinClient,
        offlineAllowedActions: CONTROL_OFFLINE_ALLOWED_ACTIONS,
      });
    }
    if (!isThinClientConfig(cfg)) sidecarLifecycle.ensureStandaloneLifecycleActive();
    const entry = uiChannelActionHandlers.get(action);
    if (!entry) {
      throw new Error(`Unknown UI channel action: ${action}`);
    }
    const rawParams = args?.params && typeof args.params === 'object' ? args.params : {};
    const parsed = entry.schema.parse(rawParams);
    const scopedExtra = buildScopedExtra(extra, args, hostAdapter);
    return entry.handler(parsed, scopedExtra);
  }
);

async function handleExit() {
  await detachActiveThinClient();
  cancelAllActiveHandshakeWaits('shutdown');
  cancelAllThinClientHandshakeWaits('shutdown');
  sidecarLifecycle.releaseManagedSidecarLifecycle();
  sidecarLifecycle.sidecarWatch.close();
  slackOAuthManager.close();
  closeSharedDb();
  process.exit(0);
}

process.on('SIGINT', handleExit);
process.on('SIGTERM', handleExit);
process.on('exit', () => {
  void detachActiveThinClient();
  cancelAllActiveHandshakeWaits('exit');
  cancelAllThinClientHandshakeWaits('exit');
  sidecarLifecycle.releaseManagedSidecarLifecycle();
  sidecarLifecycle.sidecarWatch.close();
  slackOAuthManager.close();
});

const bootCfg = loadConfig();
const bootThinClient = isThinClientConfig(bootCfg);
const bootThinClientSnapshot = bootThinClient ? sidecarLifecycle.captureThinClientBootSnapshot() : null;
if (!bootThinClient) await sidecarLifecycle.prepareManagedSidecarLifecycle();
const transport = new StdioServerTransport();
await server.connect(transport);
if (bootThinClient) {
  const postConnectCfg = loadConfig();
  if (isThinClientConfig(postConnectCfg)) {
    void sidecarLifecycle.stopOrphanedManagedSidecarOnThinClient({ expectedPairing: bootCfg.controlClient, preSnapshot: bootThinClientSnapshot });
    void resolveThinClientState(postConnectCfg, { hostAdapter }).catch(() => {});
  } else sidecarLifecycle.ensureStandaloneLifecycleActive();
} else sidecarLifecycle.resumeAfterConnect();
