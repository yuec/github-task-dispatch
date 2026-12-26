import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createControlClient } from '../client/control-client.mjs';
import { readAgentRules } from '../shared/channels/control-contract.mjs';
import { deriveNodeId, loadOrCreateNodeIdentity } from '../shared/cluster/identity.mjs';
import { createLanDiscovery } from '../shared/cluster/lan-discovery.mjs';
import { loadConfig, normalizeConversationId } from '../shared/config.mjs';
import { closeSharedDb, getSharedDb } from '../shared/db.mjs';
import { getHostAdapters, resolveActiveHostAdapter } from '../shared/hosts/index.mjs';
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
import { getDataDir } from '../shared/paths.mjs';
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

const CONTROL_OFFLINE_ALLOWED_ACTIONS = new Set([
  'ui_check_health',
  'ui_open_external_url',
  'ui_list_conversations',
  'ui_pick_directory',
]);

let activeThinClient = null;
let activeThinClientDiscovery = null;
let activeThinClientConfigKey = '';
let activeThinClientStartPromise = null;
let thinClientGeneration = 0;

function detachActiveThinClient() {
  thinClientGeneration += 1;
  const clientToStop = activeThinClient;
  const discoveryToStop = activeThinClientDiscovery;
  activeThinClient = null;
  activeThinClientDiscovery = null;
  activeThinClientConfigKey = '';
  activeThinClientStartPromise = null;
  if (clientToStop) {
    clientToStop.stop();
  }
  if (discoveryToStop) {
    return discoveryToStop.stop().catch(() => {});
  }
  return Promise.resolve();
}

async function waitForLatestThinClientState() {
  for (let i = 0; i < 4 && activeThinClientStartPromise; i += 1) {
    const pending = activeThinClientStartPromise;
    await pending.catch(() => null);
    if (pending === activeThinClientStartPromise) break;
  }
  return activeThinClient ? activeThinClient.getState() : null;
}

async function resolveThinClientState(cfg) {
  if (!isThinClientConfig(cfg)) {
    await detachActiveThinClient();
    return null;
  }
  const cc = cfg.controlClient || {};
  const nextKey = JSON.stringify(cc);
  if (activeThinClientConfigKey === nextKey) {
    if (activeThinClientStartPromise) {
      await activeThinClientStartPromise;
    }
    if (activeThinClientConfigKey !== nextKey) {
      return await waitForLatestThinClientState();
    }
    if (activeThinClient) {
      return activeThinClient.getState();
    }
  }

  const prevStopPromise = detachActiveThinClient();
  const myGen = ++thinClientGeneration;
  activeThinClientConfigKey = nextKey;

  const startPromise = (async () => {
    await prevStopPromise;
    if (myGen !== thinClientGeneration) return null;

    const dataDir = getDataDir();
    const keyPath = path.join(dataDir, 'identity', 'node.key');
    const identity = fs.existsSync(keyPath) ? loadOrCreateNodeIdentity(dataDir) : null;
    const expectedPubKeyFp = String(cc.expectedPubKeyFp || '').trim().toLowerCase();
    const centerNodeId = /^[0-9a-f]{64}$/.test(expectedPubKeyFp)
      ? deriveNodeId(expectedPubKeyFp)
      : '';

    let client = null;
    let discovery = null;
    const discoveryMode = String(cc.discoveryMode || 'lan').trim().toLowerCase();
    if (discoveryMode === 'lan') {
      const envLanPort = Number(process.env.GITHUB_TASK_DISPATCH_LAN_PORT || 0);
      const rawDiscovery = createLanDiscovery({
        nodeId: identity?.nodeId || '',
        pubKeyFp: identity?.pubKeyFp || '',
        centerNodeId,
        broadcastIntervalMs: 0,
        ...(Number.isInteger(envLanPort) && envLanPort > 0 && envLanPort <= 65535
          ? { port: envLanPort }
          : {}),
        onBeacon: (peer) => {
          if (
            client &&
            myGen === thinClientGeneration &&
            peer?.centerNodeId === centerNodeId &&
            peer?.pubKeyFp === expectedPubKeyFp
          ) {
            client.nudgeDiscovery?.();
          }
        },
      });
      try {
        await rawDiscovery.start();
        if (myGen !== thinClientGeneration) {
          await rawDiscovery.stop().catch(() => {});
          return null;
        }
        discovery = rawDiscovery;
      } catch (err) {
        await rawDiscovery.stop().catch(() => {});
        if (myGen !== thinClientGeneration) return null;
        const startErrDiag = {
          code: String(err?.code || 'DISCOVERY_START_FAILED'),
          iface: 'udp4',
          family: 'IPv4',
          message: String(err?.message || err),
          guidance:
            'LAN UDP discovery failed to start; configure manualUrl or check local network permissions.',
          tsMs: Date.now(),
        };
        discovery = {
          getPeers: () => [],
          getDiagnostics: () => [startErrDiag],
          stop: async () => {},
        };
      }
    }

    client = createControlClient({
      identity,
      centerNodeId,
      expectedPubKeyFp,
      controlClient: cc,
      hostAdapter,
      discovery,
      requestTimeoutMs: 1500,
    });
    if (myGen !== thinClientGeneration) {
      client.stop();
      if (discovery) await discovery.stop().catch(() => {});
      return null;
    }

    await client.start();
    if (myGen !== thinClientGeneration) {
      client.stop();
      if (discovery) await discovery.stop().catch(() => {});
      return null;
    }

    activeThinClientDiscovery = discovery;
    activeThinClient = client;
    return client.getState();
  })();

  activeThinClientStartPromise = startPromise;
  try {
    const res = await startPromise;
    if (myGen === thinClientGeneration && activeThinClient) {
      return activeThinClient.getState();
    }
    if (myGen !== thinClientGeneration) {
      return await waitForLatestThinClientState();
    }
    return res;
  } catch (err) {
    if (myGen === thinClientGeneration) {
      await detachActiveThinClient();
    }
    throw err;
  } finally {
    if (activeThinClientStartPromise === startPromise) {
      activeThinClientStartPromise = null;
    }
  }
}

function buildControlOfflineResponse(action = '') {
  return jsonToolResponse(
    {
      ok: false,
      code: 'CONTROL_OFFLINE',
      errorCode: 'CONTROL_OFFLINE',
      ...(action ? { action } : {}),
      error: 'Control plane is offline; write actions are disabled in readonly snapshot mode.',
    },
    `CONTROL_OFFLINE${action ? ` (${action})` : ''}`
  );
}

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
    if (isThinClientConfig(cfg)) {
      const clientState = await resolveThinClientState(cfg);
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
      const clientState = await resolveThinClientState(cfg);
      if (clientState?.connectionState !== 'online') {
        return buildControlOfflineResponse('window_handshake');
      }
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
      const cfg = loadConfig();
      const res = await opBindConversation(db, cfg, {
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
      return jsonToolResponse(
        {
          ok: true,
          action: 'bind',
          ...res,
          host: detectedHost,
          identitySource,
        },
        `Window bound to ${res.unit || subscriptionId} (${res.conversationId}) via ${detectedHost}. Reply briefly and do not post to GitHub.`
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
  hostAdapter,
  sidecarWatch: sidecarLifecycle.sidecarWatch,
  startManagedSidecar: sidecarLifecycle.startManagedSidecar,
  stateRuntime, detachThinClient: detachActiveThinClient,
  getControlClient: () => activeThinClient,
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
      conversationId: z.string().optional(),
      identifyNonce: z.string().optional(),
      workspacePath: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    let cfg = loadConfig();
    if (isThinClientConfig(cfg)) {
      const clientState = await resolveThinClientState(cfg);
      const convId = stateRuntime.extractCallConversationId(extra, args?.conversationId);
      return jsonToolResponse(
        buildClientUiState({
          clientState,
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
    if (isThinClientConfig(cfg)) {
      const clientState = await resolveThinClientState(cfg);
      if (clientState?.connectionState !== 'online' && !CONTROL_OFFLINE_ALLOWED_ACTIONS.has(action)) {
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
        const saveEntry = uiActionHandlers.get(action);
        if (!saveEntry) throw new Error(`Unknown UI action: ${action}`);
        const parsedSave = saveEntry.schema.parse(args?.params && typeof args.params === 'object' ? args.params : {});
        const convId = stateRuntime.extractCallConversationId(extra, args?.conversationId);
        const res = await saveThinClientConfigPatch({ parsedParams: parsedSave, hostAdapter, currentConversationId: convId, resolveThinClientState, detachActiveThinClient });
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
    }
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
      const clientState = await resolveThinClientState(cfg);
      if (clientState?.connectionState !== 'online' && !CONTROL_OFFLINE_ALLOWED_ACTIONS.has(action)) {
        return buildControlOfflineResponse(action);
      }
    }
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
  sidecarLifecycle.releaseManagedSidecarLifecycle();
  sidecarLifecycle.sidecarWatch.close();
  slackOAuthManager.close();
});

const bootCfg = loadConfig();
const bootThinClient = isThinClientConfig(bootCfg);
if (!bootThinClient) {
  await sidecarLifecycle.prepareManagedSidecarLifecycle();
}
const transport = new StdioServerTransport();
await server.connect(transport);
if (bootThinClient) {
  void resolveThinClientState(bootCfg).catch(() => {});
} else {
  sidecarLifecycle.resumeAfterConnect();
}
