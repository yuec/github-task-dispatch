import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { listLocalConversations, openInSystemBrowser } from '../shared/antigravity.mjs';
import {
  MAX_OUTGOING_FILES,
  SLACK_PENDING_APP_PREFIX,
  SLACK_PENDING_BY_NAME_PREFIX,
  addMissingSlackBotScopes,
  computeSlackScopeGap,
  createSlackBotApp,
  createSlackOAuthSessionManager,
  decodePanelFiles,
  deleteChannelSecret,
  discoverSlackBotAppId,
  drainChannelInbox,
  fetchSlackAvatarDataUrl,
  fetchSlackBotAvatarUrl,
  findDuplicateSlackAccount,
  getChannelProvider,
  getChannelSecret,
  getSafeSlackAppFactorySummary,
  isAllowedSlackAvatarUrl,
  isTerminalSlackRefreshError,
  lacksFileWriteScope,
  listChannelProviders,
  maskSecret,
  readCachedAvatarDataUrl,
  readControlChannelAttachment,
  readControlChannelHistory,
  resolveEffectiveOAuthRedirectUri,
  saveSlackAppFactory,
  sendControlChannelMessage,
  setChannelSecret,
  syncSlackWorkspaceUsers,
} from '../shared/channels/index.mjs';
import {
  bindConversation,
  loadConfig,
  normalizeConversationId,
  normalizeHumanChannelConfig,
  normalizeRepoSlug,
  removeChannelAccount,
  removeRepo,
  removeSubscription,
  saveConfig,
  upsertChannelAccount,
  upsertRepo,
  upsertSubscription,
} from '../shared/config.mjs';
import { closeSharedDb, getSharedDb } from '../shared/db.mjs';
import { applyRepoPreset, initFactoryRepository } from '../shared/factory-init.mjs';
import {
  checkGhAuth,
  listAccessibleRepos,
  postGitHubComment,
  syncRepo,
  syncSingleTask,
} from '../shared/github-sync.mjs';
import {
  buildChannelRuntimeSnapshot,
  detectWorkspaceContext as detectWorkspaceContextShared,
  getPluginVersion,
  getSidecarHealth,
  performManualTrigger,
  resolveLocalPathForRepo as resolveLocalPathForRepoShared,
} from '../shared/operations.mjs';
import { runTickOnce } from '../shared/orchestrator.mjs';
import { getToolchainStatus } from '../shared/paths.mjs';
import {
  connectRepoSmart,
  importFactoryConfig,
  pickLocalDirectory,
  rememberRepoLocalPath,
} from '../shared/workspace.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');
const DIST_APP_HTML = path.join(PLUGIN_ROOT, 'dist', 'app.html');
const APP_URI = 'ui://task-dispatch/app.html';
const APP_MIME_TYPE = 'text/html;profile=mcp-app';

const slackOAuthManager = createSlackOAuthSessionManager({
  onAuthorized: async ({
    accessToken,
    botUserId,
    installerUserId,
    appId,
    clientId,
    clientSecret,
    teamId,
    teamName,
    scope,
    botName,
    label,
    existingAccountRecordId,
  }) => {
    const provider = getChannelProvider('slack');
    if (!provider) {
      throw new Error('Slack 渠道适配器未注册');
    }
    const verified = await provider.verifyCredentials({ botToken: accessToken });
    const cfg = loadConfig();
    const cleanExistingId = String(existingAccountRecordId || '').trim();
    const existingAccount = cleanExistingId
      ? (cfg.channelAccounts || []).find((a) => a.id === cleanExistingId) || null
      : null;
    const recordId = existingAccount?.id || `chacct:slack:${randomUUID().slice(0, 8)}`;
    const existingSecret = existingAccount ? getChannelSecret(recordId) || {} : {};
    const cleanAppId = String(appId || existingAccount?.appId || existingSecret.appId || '').trim();

    const nextSecret = {
      ...existingSecret,
      botToken: accessToken,
      ...(cleanAppId ? { appId: cleanAppId } : {}),
      ...(clientId ? { clientId } : {}),
      ...(clientSecret ? { clientSecret } : {}),
    };
    setChannelSecret(recordId, nextSecret);

    if (cleanAppId) {
      deleteChannelSecret(`${SLACK_PENDING_APP_PREFIX}${cleanAppId}`);
    }
    const normBotName = String(botName || existingAccount?.accountName || verified.accountName || '')
      .trim()
      .toLowerCase();
    if (normBotName) {
      deleteChannelSecret(`${SLACK_PENDING_BY_NAME_PREFIX}${normBotName}`);
    }

    const effectiveAppToken = String(nextSecret.appToken || '').trim();
    const { config: nextCfg, account: savedAccount } = upsertChannelAccount(cfg, {
      id: recordId,
      provider: 'slack',
      label:
        String(label || '').trim() ||
        existingAccount?.label ||
        [verified.workspaceName || teamName, verified.accountName || botName]
          .filter(Boolean)
          .join(' / ') ||
        'Slack Bot',
      appId: cleanAppId,
      workspaceId: verified.workspaceId || teamId || existingAccount?.workspaceId || '',
      workspaceName: verified.workspaceName || teamName || existingAccount?.workspaceName || '',
      accountId: verified.accountId || botUserId || existingAccount?.accountId || '',
      botId: verified.botId || existingAccount?.botId || '',
      accountName: verified.accountName || botName || existingAccount?.accountName || '',
      installerUserId: String(installerUserId || existingAccount?.installerUserId || '').trim(),
      scopes: verified.scopes?.length
        ? verified.scopes
        : Array.isArray(scope) && scope.length
          ? scope
          : existingAccount?.scopes || [],
      tokenMask: maskSecret(accessToken),
      transportMode: existingAccount?.transportMode || (effectiveAppToken ? 'socket' : 'polling'),
      hasAppToken: Boolean(effectiveAppToken),
      appTokenMask: effectiveAppToken ? maskSecret(effectiveAppToken) : '',
    });
    const savedCfg = saveConfig(nextCfg);

    try {
      const db = getSharedDb();
      let syncedUsers = [];
      try {
        syncedUsers = await syncSlackWorkspaceUsers({ botToken: accessToken });
        if (Array.isArray(syncedUsers) && syncedUsers.length > 0) {
          db.upsertChannelUsers(recordId, syncedUsers);
        }
      } catch {
        // non-fatal; daemon or message polling retries user sync
      }
      await syncSlackAccountAvatar(db, savedCfg, savedAccount, accessToken, { syncedUsers });
    } catch {
      // non-fatal
    }

    return {
      accountRecordId: recordId,
      accountName: verified.accountName || botName || '',
      workspaceName: verified.workspaceName || teamName || '',
      installerUserId: String(installerUserId || existingAccount?.installerUserId || '').trim(),
      appId: cleanAppId,
    };
  },
});

function readBuiltAppHtml() {
  const override = process.env.GITHUB_TASK_DISPATCH_APP_HTML?.trim();
  const target = override ? path.resolve(override) : DIST_APP_HTML;
  if (fs.existsSync(target)) {
    return fs.readFileSync(target, 'utf8');
  }
  return `<!doctype html><html><body style="font-family:system-ui;padding:16px"><h3>GitHub Task Dispatch UI not built yet</h3><p>Run <code>npm run build</code> in <code>${PLUGIN_ROOT}</code>.</p></body></html>`;
}

function extractCallConversationId(extra, argConvId = '') {
  const explicit = normalizeConversationId(argConvId);
  if (explicit) return explicit;
  const meta = extra?._meta && typeof extra._meta === 'object' ? extra._meta : null;
  const fromMeta =
    normalizeConversationId(meta?.conversationId) ||
    normalizeConversationId(meta?.['com.google.antigravity/conversationId']) ||
    normalizeConversationId(meta?.['com.google.antigravity/message']?.conversationId);
  if (fromMeta) return fromMeta;
  return normalizeConversationId(process.env.ANTIGRAVITY_CONVERSATION_ID || '');
}

async function collectCallWorkspacePaths({ workspacePath = '', extra = null } = {}) {
  const candidatePaths = [];
  if (workspacePath && String(workspacePath).trim()) {
    candidatePaths.push(String(workspacePath).trim());
  }
  const meta = extra?._meta;
  if (Array.isArray(meta?.workspacePaths)) {
    candidatePaths.push(...meta.workspacePaths);
  } else if (typeof meta?.workspacePath === 'string' && meta.workspacePath.trim()) {
    candidatePaths.push(meta.workspacePath.trim());
  }
  if (candidatePaths.length === 0) {
    try {
      if (server.server.getClientCapabilities?.()?.roots) {
        const rootsRes = await Promise.race([
          server.server.listRoots(),
          new Promise((resolve) => setTimeout(() => resolve(null), 600)),
        ]);
        const roots = Array.isArray(rootsRes?.roots) ? rootsRes.roots : [];
        for (const r of roots) {
          if (typeof r?.uri === 'string' && r.uri.startsWith('file://')) {
            try {
              candidatePaths.push(fileURLToPath(r.uri));
            } catch {
              // ignore malformed file URI
            }
          }
        }
      }
    } catch {
      // ignore if host does not support roots
    }
  }
  return Array.from(new Set(candidatePaths.map((p) => String(p || '').trim()).filter(Boolean)));
}

async function detectWorkspaceContext(db, { workspacePath = '', extra = null } = {}) {
  const hostPaths = await collectCallWorkspacePaths({ workspacePath, extra });
  return detectWorkspaceContextShared(db, { workspacePath, hostPaths });
}

async function resolveLocalPathForRepo(
  db,
  cfg,
  repoSlug,
  { explicitLocalPath = '', extra = null } = {}
) {
  const hostPaths = await collectCallWorkspacePaths({ extra });
  return resolveLocalPathForRepoShared(db, cfg, repoSlug, { explicitLocalPath, hostPaths });
}

function jsonToolResponse(payload, summaryText = '') {
  const text = summaryText || JSON.stringify(payload, null, 2);
  return {
    content: [{ type: 'text', text }],
    structuredContent: payload,
  };
}

const TITLE_CACHE_TTL_MS = 20_000;
let convTitlesCacheAt = 0;

async function resolveConversationTitles(db, { forceRefresh = false } = {}) {
  const persisted = db.getKv('conversation_titles', {}) || {};
  const nowMs = Date.now();
  if (!forceRefresh && convTitlesCacheAt && nowMs - convTitlesCacheAt < TITLE_CACHE_TTL_MS) {
    return persisted;
  }
  try {
    const res = await listLocalConversations({ pageSize: 50, timeoutMs: 800 });
    convTitlesCacheAt = nowMs;
    if (!res?.available || !Array.isArray(res.conversations)) {
      return persisted;
    }
    let changed = false;
    const merged = { ...persisted };
    for (const c of res.conversations) {
      if (c?.id && c?.title && merged[c.id] !== c.title) {
        merged[c.id] = c.title;
        changed = true;
      }
    }
    if (changed) {
      db.setKv('conversation_titles', merged, nowMs);
    }
    return merged;
  } catch {
    return persisted;
  }
}

const AVATAR_WARM_TTL_MS = 5 * 60_000;
const avatarWarmAttemptAt = new Map();

async function syncSlackAccountAvatar(
  db,
  cfg,
  account,
  botToken,
  { syncedUsers = [] } = {}
) {
  let nextCfg = cfg;
  let nextAcct = account;
  if (!account || account.provider !== 'slack') {
    return { cfg: nextCfg, account: nextAcct, avatarUrl: '' };
  }

  let candidateUrl = '';
  if (Array.isArray(syncedUsers) && syncedUsers.length > 0 && account.accountId) {
    candidateUrl = String(
      syncedUsers.find((u) => u?.id === account.accountId)?.avatar_url || ''
    ).trim();
  }
  if (!candidateUrl && account.accountId && typeof db?.getChannelUser === 'function') {
    candidateUrl = String(db.getChannelUser(account.id, account.accountId)?.avatar_url || '').trim();
  }
  if (!candidateUrl && botToken) {
    candidateUrl = await fetchSlackBotAvatarUrl({
      botToken,
      botId: account.botId,
      userId: account.accountId,
    }).catch(() => '');
  }
  if (!candidateUrl && account.avatarUrl && isAllowedSlackAvatarUrl(account.avatarUrl)) {
    candidateUrl = account.avatarUrl;
  }

  if (candidateUrl && isAllowedSlackAvatarUrl(candidateUrl)) {
    if (candidateUrl !== account.avatarUrl) {
      const latestCfg = loadConfig();
      const latestAcct =
        (latestCfg.channelAccounts || []).find((a) => a.id === account.id) || account;
      const upserted = upsertChannelAccount(latestCfg, {
        ...latestAcct,
        avatarUrl: candidateUrl,
      });
      nextCfg = saveConfig(upserted.config);
      nextAcct = upserted.account;
    }
    await fetchSlackAvatarDataUrl(candidateUrl).catch(() => '');
  }

  return { cfg: nextCfg, account: nextAcct, avatarUrl: candidateUrl || nextAcct?.avatarUrl || '' };
}

async function ensureSlackAccountAvatarsWarm(db, cfg) {
  let nextCfg = cfg;
  const nowMs = Date.now();
  const accounts = (cfg?.channelAccounts || []).filter((a) => a?.provider === 'slack');
  for (const acct of accounts) {
    const hasCached = acct.avatarUrl && Boolean(readCachedAvatarDataUrl(acct.avatarUrl));
    if (hasCached) continue;
    const lastAttempt = avatarWarmAttemptAt.get(acct.id) || 0;
    if (nowMs - lastAttempt < AVATAR_WARM_TTL_MS) continue;
    avatarWarmAttemptAt.set(acct.id, nowMs);

    const secret = getChannelSecret(acct.id);
    if (!secret?.botToken) continue;
    try {
      const res = await syncSlackAccountAvatar(db, nextCfg, acct, secret.botToken);
      nextCfg = res.cfg;
    } catch {
      // non-fatal best-effort warmup
    }
  }
  return nextCfg;
}

function buildUiState(
  db,
  cfg,
  { currentConversationId = '', workspaceContext = null, conversationTitles = null } = {}
) {
  const nowMs = Date.now();
  db.reapExpiredOccupancy(nowMs);
  const sidecar = getSidecarHealth(db);
  const auth = db.getKv('gh_auth_cache', null) || { ok: false, login: '', error: '' };
  const configuredRepos = new Set((cfg.repos || []).map((r) => r.repo));
  const tasks = configuredRepos.size
    ? db.listRepoItems({ state: 'open', limit: 250 }).filter((t) => configuredRepos.has(t.repo))
    : [];
  const occupancies = configuredRepos.size
    ? db.listActiveOccupancy({ nowMs }).filter((o) => configuredRepos.has(o.repo))
    : [];
  const dispatchLogs = configuredRepos.size
    ? db.listDispatchLogs({ limit: 80 }).filter((l) => configuredRepos.has(l.repo))
    : [];
  const syncStates = {};
  for (const r of cfg.repos || []) {
    syncStates[r.repo] = db.getRepoSyncState(r.repo);
  }

  const pendingPaneCount = db.countPendingPaneDispatches();
  const { subIds, channelCursors, channelRuntimeStatus, channelInboxSummary } =
    buildChannelRuntimeSnapshot(db, cfg);

  const channelScopeGaps = {};
  const channelAccountAvatars = {};
  for (const acct of cfg.channelAccounts || []) {
    if (acct.provider === 'slack') {
      const gap = computeSlackScopeGap(acct.scopes);
      if (gap) {
        channelScopeGaps[acct.id] = gap;
      }
    }
    if (acct.avatarUrl) {
      const dataUrl = readCachedAvatarDataUrl(acct.avatarUrl);
      if (dataUrl) {
        channelAccountAvatars[acct.id] = dataUrl;
      }
    }
  }

  const rawLastActive = db.getKv('ui_last_active_repo', '');
  const rawLastSlug =
    typeof rawLastActive === 'string'
      ? rawLastActive
      : typeof rawLastActive?.repo === 'string'
        ? rawLastActive.repo
        : '';
  const normLastSlug = normalizeRepoSlug(rawLastSlug) || String(rawLastSlug || '').trim();
  const lastActiveRepo = configuredRepos.has(normLastSlug) ? normLastSlug : '';

  const taskChannelThreads = subIds.size
    ? db.listTaskChannelThreads({ limit: 500 }).filter((t) => subIds.has(t.subscription_id))
    : [];

  return {
    version: getPluginVersion(),
    config: cfg,
    currentConversationId,
    workspaceContext,
    lastActiveRepo,
    conversationTitles: conversationTitles || db.getKv('conversation_titles', {}) || {},
    lastBindEvent: db.getKv('last_bind_event', null),
    identifiedWindow: db.getKv('identified_window', null),
    channelProviders: listChannelProviders(),
    channelAccountAvatars,
    channelCursors,
    channelRuntimeStatus,
    channelInboxSummary,
    channelScopeGaps,
    taskChannelThreads,
    channelAppFactory: {
      slack: getSafeSlackAppFactorySummary({ db, cfg }),
    },
    channelOAuthStatus: slackOAuthManager.getStatus(),
    sidecar,
    auth,
    toolchain: getToolchainStatus(),
    syncStates,
    tasks,
    occupancies,
    dispatchLogs,
    pendingPaneCount,
  };
}

const server = new McpServer({
  name: 'github-task-dispatch',
  version: getPluginVersion(),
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

const READ_ONLY_TOOL = Object.freeze({ readOnlyHint: true, openWorldHint: true });

// Main Antigravity UI Entrypoint Tool
server.registerTool(
  'open_task_dispatch',
  {
    title: 'GitHub Task Dispatch',
    annotations: READ_ONLY_TOOL,
    description:
      'Open or focus the GitHub Task Dispatch Factory v3 kanban, worker pool manager, and task inspector UI in Antigravity.',
    inputSchema: {
      repo: z.string().optional().describe('Optional owner/repo filter to focus.'),
      subscriptionId: z.string().optional().describe('Optional subscription ID to focus.'),
      view: z.enum(['board', 'roles', 'logs']).optional().describe('Optional initial UI view tab.'),
      workspacePath: z.string().optional().describe('Optional workspace directory path for auto-detecting factory/config.json.'),
      conversationId: z.string().optional().describe('Optional current Antigravity conversationId.'),
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'GitHub Task Dispatch', hideFloatingComposer: true },
          { type: 'global', title: 'GitHub Task Dispatch' },
        ],
      },
    },
  },
  async (args, extra) => {
    const db = getSharedDb();
    let cfg = loadConfig();
    cfg = await ensureSlackAccountAvatarsWarm(db, cfg).catch(() => cfg);
    const workspaceContext = await detectWorkspaceContext(db, {
      workspacePath: args?.workspacePath || '',
      extra,
    });
    const convId =
      extractCallConversationId(extra, args?.conversationId) ||
      normalizeConversationId(workspaceContext?.conversationId || '');

    if (workspaceContext?.repo) {
      db.registerActivePaneOwner(workspaceContext.repo, extra?.sessionId || 'ui', {
        conversationId: convId,
      });
    }

    const conversationTitles = await resolveConversationTitles(db);
    const state = buildUiState(db, cfg, {
      currentConversationId: convId,
      workspaceContext,
      conversationTitles,
    });
    return jsonToolResponse(
      { ...state, initialFocus: { repo: args?.repo || '', subscriptionId: args?.subscriptionId || '', view: args?.view || '' } },
      `GitHub Task Dispatch ready: ${cfg.repos.length} repos, ${cfg.subscriptions.length} subscriptions, autoDispatch=${cfg.dispatchEnabled}`
    );
  }
);

// ---------- App-Only RPC Tools ----------
const APP_ONLY_META = { ui: { visibility: ['app'] } };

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

server.registerTool(
  'ui_get_state',
  {
    title: 'UI Get State',
    description: 'App-only snapshot loader.',
    inputSchema: { conversationId: z.string().optional() },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    let cfg = loadConfig();
    cfg = await ensureSlackAccountAvatarsWarm(db, cfg).catch(() => cfg);
    const workspaceContext = await detectWorkspaceContext(db, { extra });
    const convId =
      extractCallConversationId(extra, args?.conversationId) ||
      normalizeConversationId(workspaceContext?.conversationId || '');
    const conversationTitles = await resolveConversationTitles(db);
    return jsonToolResponse(
      buildUiState(db, cfg, { currentConversationId: convId, workspaceContext, conversationTitles })
    );
  }
);

registerUiAction(
  'ui_read_task',
  {
    title: 'UI Read Task',
    description: 'App-only task timeline reader.',
    inputSchema: { repo: z.string(), number: z.number(), refresh: z.boolean().optional() },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const db = getSharedDb();
    const slug = normalizeRepoSlug(args.repo);
    const num = Number(args.number);
    const existing = db.getRepoItem(slug, num);
    if (args.refresh || !existing || !existing.events_synced_at) {
      await syncSingleTask(db, slug, num);
    }
    db.clearUnreadForItem(slug, num);
    const item = db.getRepoItem(slug, num);
    const events = db.listRepoEvents(slug, num);
    const logs = db.listDispatchLogs({ repo: slug, number: num, limit: 30 });
    return jsonToolResponse({ item, events, dispatchLogs: logs });
  }
);

registerUiAction(
  'ui_sync_now',
  {
    title: 'UI Sync Now',
    description: 'App-only sync trigger.',
    inputSchema: { repo: z.string().optional() },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const res = args?.repo
      ? await syncRepo(
          db,
          cfg.repos.find((r) => r.repo === normalizeRepoSlug(args.repo)) || {
            repo: normalizeRepoSlug(args.repo),
          },
          { forceFull: true }
        )
      : await runTickOnce(db, cfg);
    const workspaceContext = await detectWorkspaceContext(db, { extra });
    return jsonToolResponse({
      syncResult: res,
      state: buildUiState(db, cfg, { workspaceContext }),
    });
  }
);

registerUiAction(
  'ui_connect_repo',
  {
    title: 'UI Connect Repo Smart',
    description: 'App-only smart repo onboarding.',
    inputSchema: {
      repo: z.string(),
      localPath: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const convId = extractCallConversationId(extra);
    const slug = normalizeRepoSlug(args.repo);
    const { localPath } = await resolveLocalPathForRepo(db, cfg, slug, {
      explicitLocalPath: args?.localPath || '',
      extra,
    });
    const res = await connectRepoSmart(db, cfg, {
      repo: args.repo,
      localPath,
      sync: true,
    });
    if (res?.repo?.repo) {
      db.setKv('ui_last_active_repo', res.repo.repo, Date.now());
    }
    const workspaceContext = await detectWorkspaceContext(db, { extra });
    return jsonToolResponse({
      connectResult: res,
      state: buildUiState(db, res.config, { currentConversationId: convId, workspaceContext }),
    });
  }
);

registerUiAction(
  'ui_import_factory',
  {
    title: 'UI Import Factory Config',
    description: 'App-only factory/config.json importer.',
    inputSchema: { localPath: z.string().optional(), repo: z.string().optional(), dryRun: z.boolean().optional() },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const res = await importFactoryConfig(cfg, {
      localPath: args?.localPath || '',
      repo: args?.repo || '',
      dryRun: Boolean(args?.dryRun),
    });
    const workspaceContext = await detectWorkspaceContext(db, { extra });
    return jsonToolResponse({
      importResult: res,
      state: buildUiState(db, res.config || cfg, { workspaceContext }),
    });
  }
);

registerUiAction(
  'ui_save_repo',
  {
    title: 'UI Save Repo',
    description: 'App-only repo upsert.',
    inputSchema: {
      repo: z.string(),
      alias: z.string().optional(),
      localPath: z.string().optional(),
      enabled: z.boolean().optional(),
      allowSelfWakeMarkers: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    let localPathPatch = {};
    if (args.localPath !== undefined) {
      const trimmed = String(args.localPath).trim();
      if (trimmed) {
        let isValidDir = false;
        try {
          isValidDir = fs.existsSync(trimmed) && fs.statSync(trimmed).isDirectory();
        } catch {
          isValidDir = false;
        }
        if (!isValidDir) {
          throw new Error(`本地目录不存在或不是有效文件夹: ${trimmed}`);
        }
      }
      localPathPatch = { localPath: trimmed };
    }
    const { config: nextCfg, repo: savedRepo } = upsertRepo(cfg, {
      ...args,
      ...localPathPatch,
    });
    const saved = saveConfig(nextCfg);
    if (savedRepo?.localPath) {
      rememberRepoLocalPath(db, savedRepo.repo, savedRepo.localPath);
    }
    const workspaceContext = await detectWorkspaceContext(db, { extra });
    return jsonToolResponse({
      state: buildUiState(db, saved, {
        currentConversationId: extractCallConversationId(extra),
        workspaceContext,
      }),
    });
  }
);

registerUiAction(
  'ui_delete_repo',
  {
    title: 'UI Delete Repo',
    description: 'App-only repo delete.',
    inputSchema: { repo: z.string() },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const { config: nextCfg, removed, removedRepo } = removeRepo(cfg, args.repo);
    const saved = removed ? saveConfig(nextCfg) : cfg;
    if (removed && removedRepo) {
      const removedSubIds = cfg.subscriptions
        .filter((s) => s.repo === removedRepo)
        .map((s) => s.id);
      db.deleteRepoData(removedRepo, { subscriptionIds: removedSubIds });
      const rawLast = db.getKv('ui_last_active_repo', '');
      const prevLast = typeof rawLast === 'string' ? rawLast : rawLast?.repo || '';
      if (prevLast === removedRepo) {
        db.setKv('ui_last_active_repo', saved.repos[0]?.repo || '', Date.now());
      }
    }
    const workspaceContext = await detectWorkspaceContext(db, { extra });
    return jsonToolResponse({ state: buildUiState(db, saved, { workspaceContext }) });
  }
);

registerUiAction(
  'ui_set_active_repo',
  {
    title: 'UI Set Active Repository',
    description: 'App-only active repository persistence helper.',
    inputSchema: { repo: z.string() },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const slug = normalizeRepoSlug(args.repo);
    const configured = Boolean(slug && (cfg.repos || []).some((r) => r.repo === slug));
    if (!configured) {
      throw new Error(`Repository not configured: ${args.repo}`);
    }
    db.setKv('ui_last_active_repo', slug, Date.now());
    const workspaceContext = await detectWorkspaceContext(db, { extra });
    return jsonToolResponse({
      lastActiveRepo: slug,
      state: buildUiState(db, cfg, {
        currentConversationId: extractCallConversationId(extra),
        workspaceContext,
      }),
    });
  }
);

registerUiAction(
  'ui_apply_preset',
  {
    title: 'UI Apply Role Preset',
    description: 'App-only role preset template applier.',
    inputSchema: {
      repo: z.string(),
      preset: z.enum(['simple', 'factory-v3']),
      replaceExisting: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const convId = extractCallConversationId(extra);
    const workspaceContext = await detectWorkspaceContext(db, { extra });
    const slug = normalizeRepoSlug(args.repo);
    const prevSubIds = (cfg.subscriptions || [])
      .filter((s) => s.repo === slug)
      .map((s) => s.id);
    const authLogin = db.getKv('gh_auth_cache', null)?.login || '';
    const { localPath } = await resolveLocalPathForRepo(db, cfg, slug, { extra });
    const res = applyRepoPreset(cfg, {
      repo: args.repo,
      preset: args.preset,
      localPath,
      authLogin,
      replaceExisting: Boolean(args.replaceExisting),
    });
    if (args.replaceExisting) {
      const nextSubIds = new Set(
        (res.config?.subscriptions || [])
          .filter((s) => s.repo === slug)
          .map((s) => s.id)
      );
      for (const oldSubId of prevSubIds) {
        if (!nextSubIds.has(oldSubId)) {
          db.deleteSubscriptionData(oldSubId);
        }
      }
    }
    return jsonToolResponse({
      presetResult: {
        preset: res.preset,
        repo: res.repo,
        subscriptions: res.subscriptions,
      },
      state: buildUiState(db, res.config, { currentConversationId: convId, workspaceContext }),
    });
  }
);

registerUiAction(
  'ui_init_factory',
  {
    title: 'UI Initialize Factory v3',
    description: 'App-only Factory v3 repository initializer.',
    inputSchema: {
      repo: z.string(),
      localPath: z.string().optional(),
      syncLabels: z.boolean().optional(),
      writeScaffold: z.boolean().optional(),
      overwrite: z.boolean().optional(),
      applySubscriptions: z.boolean().optional(),
      replaceExisting: z.boolean().optional(),
      dryRun: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const convId = extractCallConversationId(extra);
    let workspaceContext = await detectWorkspaceContext(db, { extra });
    const slug = normalizeRepoSlug(args.repo);
    const prevSubIds = (cfg.subscriptions || [])
      .filter((s) => s.repo === slug)
      .map((s) => s.id);
    const { localPath: resolvedLocalPath, autoDetected } = await resolveLocalPathForRepo(
      db,
      cfg,
      slug,
      { explicitLocalPath: args?.localPath || '', extra }
    );
    const authLogin = db.getKv('gh_auth_cache', null)?.login || '';

    const res = await initFactoryRepository(cfg, {
      repo: args.repo,
      localPath: resolvedLocalPath,
      authLogin,
      syncLabels: args.syncLabels !== false,
      writeScaffold: args.writeScaffold !== false,
      overwrite: Boolean(args.overwrite),
      applySubscriptions: args.applySubscriptions !== false,
      replaceExisting: Boolean(args.replaceExisting),
      dryRun: Boolean(args.dryRun),
    });
    res.autoDetected = autoDetected;

    if (!args.dryRun && res.localPath && workspaceContext?.repo === res.repo) {
      workspaceContext = await detectWorkspaceContext(db, { workspacePath: res.localPath, extra });
    }

    const nextCfg = res.config || cfg;
    if (!args.dryRun && args.replaceExisting) {
      const nextSubIds = new Set(
        (nextCfg.subscriptions || [])
          .filter((s) => s.repo === slug)
          .map((s) => s.id)
      );
      for (const oldSubId of prevSubIds) {
        if (!nextSubIds.has(oldSubId)) {
          db.deleteSubscriptionData(oldSubId);
        }
      }
    }
    return jsonToolResponse({
      initResult: res,
      state: buildUiState(db, nextCfg, { currentConversationId: convId, workspaceContext }),
    });
  }
);

registerUiAction(
  'ui_pick_directory',
  {
    title: 'UI Pick Local Directory',
    description: 'App-only native folder chooser for selecting a local repository checkout directory.',
    inputSchema: {
      defaultPath: z.string().optional(),
      prompt: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const res = await pickLocalDirectory({
      prompt: args?.prompt || '选择 Git 仓库本地目录',
      defaultPath: args?.defaultPath || '',
    });
    return jsonToolResponse(res);
  }
);

registerUiAction(
  'ui_save_subscription',
  {
    title: 'UI Save Subscription',
    description: 'App-only subscription upsert.',
    inputSchema: { subscription: z.record(z.any()) },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const { config: nextCfg } = upsertSubscription(cfg, args.subscription);
    const saved = saveConfig(nextCfg);
    const workspaceContext = await detectWorkspaceContext(db);
    return jsonToolResponse({ state: buildUiState(db, saved, { workspaceContext }) });
  }
);

registerUiAction(
  'ui_delete_subscription',
  {
    title: 'UI Delete Subscription',
    description: 'App-only subscription delete.',
    inputSchema: { subscriptionId: z.string() },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const { config: nextCfg, removed } = removeSubscription(cfg, args.subscriptionId);
    const saved = removed ? saveConfig(nextCfg) : cfg;
    if (removed) {
      db.deleteSubscriptionData(args.subscriptionId);
    }
    const workspaceContext = await detectWorkspaceContext(db);
    return jsonToolResponse({ state: buildUiState(db, saved, { workspaceContext }) });
  }
);

registerUiAction(
  'ui_bind_conversation',
  {
    title: 'UI Bind Conversation',
    description: 'App-only window binding or ephemeral mode switch helper.',
    inputSchema: {
      subscriptionId: z.string(),
      memberId: z.string().optional(),
      conversationId: z.string().optional(),
      windowMode: z.enum(['bound', 'ephemeral']).optional(),
      model: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const workspaceContext = await detectWorkspaceContext(db, { extra });
    const windowMode = args?.windowMode || '';
    const convId =
      windowMode === 'ephemeral'
        ? ''
        : extractCallConversationId(extra, args.conversationId) ||
          normalizeConversationId(workspaceContext?.conversationId || '');
    if (windowMode !== 'ephemeral' && !convId) {
      throw new Error('No conversationId available to bind');
    }
    const cfg = loadConfig();
    const res = bindConversation(cfg, {
      subscriptionId: args.subscriptionId,
      memberId: args.memberId || '',
      conversationId: convId,
      windowMode,
      model: args.model,
    });
    const saved = saveConfig(res.config);
    const boundAt = Date.now();
    db.setKv(
      'last_bind_event',
      {
        subscriptionId: res.subscription.id,
        memberId: res.member?.memberId || '',
        conversationId: convId,
        windowMode: windowMode || res.member?.windowMode || res.subscription.routeMode,
        boundAt,
      },
      boundAt
    );
    if (windowMode !== 'ephemeral' && convId && !args?.conversationId) {
      db.setKv('identified_window', { conversationId: convId, identifiedAt: boundAt }, boundAt);
    }
    if (saved.dispatchEnabled === true && res.subscription.role === 'control' && (windowMode === 'ephemeral' || Boolean(convId))) {
      await drainChannelInbox(db, saved, { subscriptionId: res.subscription.id }).catch(() => {});
    }
    const conversationTitles = await resolveConversationTitles(db);
    return jsonToolResponse({
      boundConversationId: convId,
      displaced: res.displaced || [],
      state: buildUiState(db, saved, { currentConversationId: convId, workspaceContext, conversationTitles }),
    });
  }
);

registerUiAction(
  'ui_list_conversations',
  {
    title: 'UI List Antigravity Conversations',
    description: 'App-only local Antigravity conversation list reader.',
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    const res = await listLocalConversations({ pageSize: 30 });
    return jsonToolResponse(res);
  }
);

registerUiAction(
  'ui_toggle_dispatch',
  {
    title: 'UI Toggle Auto Dispatch',
    description: 'App-only global auto-dispatch and polling toggle.',
    inputSchema: {
      dispatchEnabled: z.boolean().optional(),
      pollIntervalSec: z.number().optional(),
      channelPollIntervalSec: z.number().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const saved = saveConfig({
      ...cfg,
      ...(args.dispatchEnabled !== undefined ? { dispatchEnabled: args.dispatchEnabled } : {}),
      ...(args.pollIntervalSec !== undefined ? { pollIntervalSec: args.pollIntervalSec } : {}),
      ...(args.channelPollIntervalSec !== undefined
        ? { channelPollIntervalSec: args.channelPollIntervalSec }
        : {}),
    });
    const workspaceContext = await detectWorkspaceContext(db);
    return jsonToolResponse({ state: buildUiState(db, saved, { workspaceContext }) });
  }
);

registerUiAction(
  'ui_trigger_dispatch',
  {
    title: 'UI Manual Dispatch',
    description: 'App-only manual dispatch / dry-run preview.',
    inputSchema: {
      repo: z.string(),
      number: z.number(),
      subscriptionId: z.string().optional(),
      slot: z.string().optional(),
      dryRun: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const res = await performManualTrigger(db, cfg, {
      repo: args.repo,
      number: args.number,
      subscriptionId: args.subscriptionId || '',
      slot: args.slot || '',
      dryRun: Boolean(args.dryRun),
      force: true,
    });
    const workspaceContext = await detectWorkspaceContext(db);
    return jsonToolResponse({
      triggerResult: res,
      state: buildUiState(db, cfg, { workspaceContext }),
    });
  }
);

registerUiAction(
  'ui_release_slot',
  {
    title: 'UI Release Occupancy Slot',
    description: 'App-only slot release.',
    inputSchema: {
      repo: z.string().optional(),
      number: z.number().optional(),
      subscriptionId: z.string().optional(),
      memberId: z.string().optional(),
      slot: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const db = getSharedDb();
    const released = db.releaseOccupancy({
      repo: args?.repo || '',
      number: args?.number,
      subscriptionId: args?.subscriptionId || '',
      memberId: args?.memberId || '',
      slot: args?.slot || '',
    });
    const cfg = loadConfig();
    const workspaceContext = await detectWorkspaceContext(db);
    return jsonToolResponse({
      released,
      state: buildUiState(db, cfg, { workspaceContext }),
    });
  }
);

registerUiAction(
  'ui_post_comment',
  {
    title: 'UI Post GitHub Comment',
    description: 'App-only GitHub comment poster.',
    inputSchema: {
      repo: z.string(),
      number: z.number(),
      body: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const slug = normalizeRepoSlug(args.repo);
    const num = Number(args.number);
    const comment = await postGitHubComment(slug, num, args.body);
    const db = getSharedDb();
    await syncSingleTask(db, slug, num);
    const item = db.getRepoItem(slug, num);
    const events = db.listRepoEvents(slug, num);
    return jsonToolResponse({ posted: true, commentId: comment.id, item, events });
  }
);

registerUiAction(
  'ui_list_github_repos',
  {
    title: 'UI List Accessible GitHub Repos',
    description: 'App-only gh repo list fetcher.',
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    const repos = await listAccessibleRepos({ limit: 30 });
    return jsonToolResponse({ repos });
  }
);

registerUiAction(
  'ui_check_health',
  {
    title: 'UI Check Runtime Health',
    description: 'App-only live health re-check for gh CLI auth and Sidecar heartbeat.',
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async (_args, extra) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const nowMs = Date.now();
    const auth = await checkGhAuth();
    db.setKv('gh_auth_cache', { ...auth, checkedAt: nowMs }, nowMs);
    const sidecar = getSidecarHealth(db);
    const workspaceContext = await detectWorkspaceContext(db, { extra });
    const conversationTitles = await resolveConversationTitles(db);
    return jsonToolResponse({
      sidecar,
      auth,
      state: buildUiState(db, cfg, {
        currentConversationId: extractCallConversationId(extra),
        workspaceContext,
        conversationTitles,
      }),
    });
  }
);

// ---------- App-Only Control Human Channel Actions ----------

registerUiAction(
  'ui_channel_save_account',
  {
    title: 'UI Verify & Save Channel Account',
    description: 'App-only channel credential verifier and secret saver.',
    inputSchema: {
      provider: z.string(),
      label: z.string().optional(),
      credentials: z.record(z.string()).optional(),
      accountRecordId: z.string().optional(),
      appId: z.string().optional(),
      installerUserId: z.string().optional(),
      transportMode: z.enum(['polling', 'socket']).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const provider = getChannelProvider(args.provider);
    if (!provider) {
      throw new Error(`未注册的沟通平台: ${args.provider}`);
    }
    const db = getSharedDb();
    const cfg = loadConfig();
    const requestedId = String(args.accountRecordId || '').trim();
    const existingAccount = requestedId
      ? (cfg.channelAccounts || []).find((a) => a.id === requestedId) || null
      : null;
    const existingSecret = requestedId ? getChannelSecret(requestedId) || {} : {};
    const incomingCreds =
      args.credentials && typeof args.credentials === 'object' ? args.credentials : {};

    const effectiveTransportMode =
      args.transportMode || existingAccount?.transportMode || 'polling';

    const mergedCreds = {};
    for (const [k, v] of Object.entries(existingSecret)) {
      if (k === 'updatedAt' || v === undefined || v === null) continue;
      mergedCreds[k] = String(v).trim();
    }
    for (const [k, v] of Object.entries(incomingCreds)) {
      if (v === undefined || v === null) continue;
      const trimmed = String(v).trim();
      if (k === 'appToken') {
        if (trimmed) {
          mergedCreds.appToken = trimmed;
        } else {
          delete mergedCreds.appToken;
        }
      } else if (trimmed) {
        mergedCreds[k] = trimmed;
      }
    }

    const effectiveBotToken = String(mergedCreds.botToken || '').trim();
    const effectiveAppToken = String(mergedCreds.appToken || '').trim();
    const isSlackOrBotToken =
      provider.id === 'slack' ||
      Object.prototype.hasOwnProperty.call(incomingCreds, 'botToken') ||
      Object.prototype.hasOwnProperty.call(existingSecret, 'botToken');

    if (isSlackOrBotToken && !effectiveBotToken) {
      throw new Error('缺少 Bot Token，请填写后再保存');
    }
    if (effectiveTransportMode === 'socket') {
      if (!effectiveAppToken) {
        throw new Error('Socket Mode 需要填写 App-Level Token (xapp-...)');
      }
      if (!effectiveAppToken.startsWith('xapp-')) {
        throw new Error('Slack App-Level Token 格式无效，应以 xapp- 开头');
      }
    }

    const verified = await provider.verifyCredentials(mergedCreds);
    const recordId = requestedId || `chacct:${provider.id}:${randomUUID().slice(0, 8)}`;
    let cleanAppId = String(args.appId || existingAccount?.appId || existingSecret.appId || '').trim();
    if (provider.id === 'slack' && !cleanAppId && effectiveBotToken) {
      cleanAppId = await discoverSlackBotAppId({
        botToken: effectiveBotToken,
        botId: verified.botId,
        appId: cleanAppId,
      }).catch(() => '');
    }
    if (cleanAppId && provider.id === 'slack') {
      const pendingKey = `${SLACK_PENDING_APP_PREFIX}${cleanAppId}`;
      const pendingApp = getChannelSecret(pendingKey);
      if (pendingApp) {
        if (!mergedCreds.appId) mergedCreds.appId = cleanAppId;
        if (!mergedCreds.clientId && pendingApp.clientId) mergedCreds.clientId = pendingApp.clientId;
        if (!mergedCreds.clientSecret && pendingApp.clientSecret) {
          mergedCreds.clientSecret = pendingApp.clientSecret;
        }
        deleteChannelSecret(pendingKey);
      }
    }
    const savedBotName = String(verified.accountName || '').trim().toLowerCase();
    if (provider.id === 'slack' && savedBotName) {
      deleteChannelSecret(`${SLACK_PENDING_BY_NAME_PREFIX}${savedBotName}`);
    }

    setChannelSecret(recordId, mergedCreds);
    const primaryToken =
      effectiveBotToken ||
      Object.entries(mergedCreds)
        .filter(([k]) => k !== 'appToken')
        .map(([, v]) => String(v || '').trim())
        .find(Boolean) ||
      '';

    const { config: nextCfg, account } = upsertChannelAccount(cfg, {
      id: recordId,
      provider: provider.id,
      label:
        String(args.label || '').trim() ||
        existingAccount?.label ||
        [verified.workspaceName, verified.accountName].filter(Boolean).join(' / ') ||
        provider.name,
      appId: cleanAppId,
      workspaceId: verified.workspaceId || '',
      workspaceName: verified.workspaceName || '',
      accountId: verified.accountId || '',
      botId: verified.botId || '',
      accountName: verified.accountName || '',
      installerUserId:
        args.installerUserId !== undefined
          ? String(args.installerUserId || '').trim()
          : String(existingAccount?.installerUserId || '').trim(),
      scopes: verified.scopes || [],
      tokenMask: maskSecret(primaryToken),
      transportMode: effectiveTransportMode,
      hasAppToken: Boolean(effectiveAppToken),
      appTokenMask: effectiveAppToken ? maskSecret(effectiveAppToken) : '',
    });
    let saved = saveConfig(nextCfg);
    let savedAccount = account;
    if (provider.id === 'slack' && effectiveBotToken) {
      let syncedUsers = [];
      try {
        syncedUsers = await syncSlackWorkspaceUsers({ botToken: effectiveBotToken });
        if (Array.isArray(syncedUsers) && syncedUsers.length > 0) {
          db.upsertChannelUsers(recordId, syncedUsers);
        }
      } catch {
        // non-fatal
      }
      try {
        const avatarRes = await syncSlackAccountAvatar(
          db,
          saved,
          savedAccount,
          effectiveBotToken,
          { syncedUsers }
        );
        saved = avatarRes.cfg;
        savedAccount = avatarRes.account;
      } catch {
        // non-fatal
      }
    }
    const workspaceContext = await detectWorkspaceContext(db, { extra });
    return jsonToolResponse({
      account: savedAccount,
      verifyResult: {
        accountName: verified.accountName,
        workspaceName: verified.workspaceName,
      },
      state: buildUiState(db, saved, {
        currentConversationId: extractCallConversationId(extra),
        workspaceContext,
      }),
    });
  }
);

registerUiAction(
  'ui_channel_delete_account',
  {
    title: 'UI Delete Channel Account',
    description: 'App-only channel account deleter.',
    inputSchema: { accountId: z.string() },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const { config: nextCfg, removed } = removeChannelAccount(cfg, args.accountId);
    deleteChannelSecret(args.accountId);
    db.deleteChannelUsers(args.accountId);
    const saved = removed ? saveConfig(nextCfg) : cfg;
    const workspaceContext = await detectWorkspaceContext(db, { extra });
    return jsonToolResponse({
      removed,
      state: buildUiState(db, saved, {
        currentConversationId: extractCallConversationId(extra),
        workspaceContext,
      }),
    });
  }
);

registerUiAction(
  'ui_channel_list_targets',
  {
    title: 'UI List Channel Conversations',
    description: 'App-only channel targets discovery.',
    inputSchema: { accountId: z.string() },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const account = (cfg.channelAccounts || []).find((a) => a.id === args.accountId);
    if (!account) {
      throw new Error('未找到对应的渠道连接账号');
    }
    const provider = getChannelProvider(account.provider);
    if (!provider) {
      throw new Error(`未注册的平台: ${account.provider}`);
    }
    const secret = getChannelSecret(account.id);
    if (!secret) {
      throw new Error('渠道凭证已缺失，请重新验证保存 Token');
    }
    const channels = await provider.listConversations(secret, { db, accountId: account.id });
    return jsonToolResponse({ channels });
  }
);

registerUiAction(
  'ui_channel_create_target',
  {
    title: 'UI Create or Reuse Dedicated Private Control Channel',
    description:
      'App-only tool to idempotently create or reuse a dedicated private Slack channel for a repository and invite workspace human members.',
    inputSchema: {
      accountId: z.string().min(1),
      repo: z.string().min(1),
      channelName: z.string().optional(),
      inviteUserIds: z.array(z.string()).optional(),
      listUsersOnly: z.boolean().optional(),
      skipInvite: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const account = (cfg.channelAccounts || []).find((a) => a.id === args.accountId);
    if (!account) {
      throw new Error('未找到对应的渠道连接账号');
    }
    const provider = getChannelProvider(account.provider);
    if (!provider || typeof provider.ensurePrivateChannel !== 'function') {
      throw new Error(`渠道 ${account.provider} 暂不支持创建专属私有频道`);
    }
    const secret = getChannelSecret(account.id);
    if (!secret) {
      throw new Error('渠道凭证已缺失，请重新验证保存 Token');
    }

    const rawName = String(args.channelName || args.repo || '').trim();
    const targetName =
      typeof provider.normalizeControlChannelName === 'function'
        ? provider.normalizeControlChannelName(rawName)
        : `ctrl-${String(rawName.includes('/') ? rawName.split('/').pop() : rawName)
            .toLowerCase()
            .replace(/[^a-z0-9_-]+/g, '-')
            .replace(/-+/g, '-')
            .replace(/^[-_]+|[-_]+$/g, '') || 'repo'}`.slice(0, 80);

    let nonBotUsers = db.listChannelUsers(account.id, { includeBots: false });
    if (nonBotUsers.length === 0 || args.listUsersOnly === true) {
      if (account.provider === 'slack' && secret.botToken) {
        try {
          const syncedUsers = await syncSlackWorkspaceUsers({ botToken: secret.botToken });
          if (Array.isArray(syncedUsers) && syncedUsers.length > 0) {
            db.upsertChannelUsers(account.id, syncedUsers);
            nonBotUsers = db.listChannelUsers(account.id, { includeBots: false });
          }
          if (!account.avatarUrl) {
            await syncSlackAccountAvatar(db, cfg, account, secret.botToken, { syncedUsers }).catch(
              () => {}
            );
          }
        } catch {
          // Catch missing_scope (e.g. users:read) or transient sync errors without crashing
        }
      }
    }

    if (args.listUsersOnly === true) {
      return jsonToolResponse({
        ok: false,
        needsInviteSelection: true,
        listUsersOnly: true,
        channelName: targetName,
        users: nonBotUsers,
      });
    }

    const explicitInviteIds = Array.isArray(args.inviteUserIds)
      ? Array.from(new Set(args.inviteUserIds.map((u) => String(u || '').trim()).filter(Boolean)))
      : [];

    let inviteUserIds = [];
    if (args.skipInvite === true) {
      inviteUserIds = [];
    } else if (explicitInviteIds.length > 0) {
      inviteUserIds = explicitInviteIds;
    } else if (String(account.installerUserId || '').trim()) {
      inviteUserIds = [String(account.installerUserId).trim()];
    } else {
      const appFactorySummary = getSafeSlackAppFactorySummary({ db, cfg });
      const factoryUserId = String(appFactorySummary?.userId || '').trim();
      const factoryTeamId = String(appFactorySummary?.teamId || '').trim();
      const acctWorkspaceId = String(account.workspaceId || '').trim();
      const workspaceMatches = !factoryTeamId || !acctWorkspaceId || factoryTeamId === acctWorkspaceId;
      if (factoryUserId && workspaceMatches) {
        inviteUserIds = [factoryUserId];
      } else {
        return jsonToolResponse({
          ok: false,
          needsInviteSelection: true,
          channelName: targetName,
          users: nonBotUsers,
        });
      }
    }

    try {
      const result = await provider.ensurePrivateChannel(secret, {
        repo: args.repo,
        channelName: targetName,
        inviteUserIds,
        botUserId: account.accountId || '',
      });
      return jsonToolResponse({
        ...result,
        ok: true,
        users: nonBotUsers,
      });
    } catch (err) {
      if (err?.slackError === 'missing_scope' || String(err?.message || '').includes('missing_scope')) {
        return jsonToolResponse(
          {
            ok: false,
            slackError: 'missing_scope',
            needed: String(err?.needed || 'groups:write'),
            error: err?.message || 'Slack Bot 权限不足 (missing_scope)',
            channelName: targetName,
            users: nonBotUsers,
          },
          err?.message || 'missing_scope'
        );
      }
      throw err;
    }
  }
);

registerUiAction(
  'ui_channel_configure_control',
  {
    title: 'UI Configure Control Human Channel',
    description: 'App-only Control humanChannel updater.',
    inputSchema: {
      subscriptionId: z.string(),
      humanChannel: z.record(z.any()),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const existing = cfg.subscriptions.find((s) => s.id === args.subscriptionId);
    if (!existing) {
      throw new Error(`Subscription not found: ${args.subscriptionId}`);
    }
    const nextChannel = normalizeHumanChannelConfig(args.humanChannel);
    const prevCh = existing.humanChannel || {};
    const targetChanged =
      !nextChannel.enabled ||
      prevCh.provider !== nextChannel.provider ||
      prevCh.channelId !== nextChannel.channelId ||
      prevCh.accountId !== nextChannel.accountId;

    const { config: nextCfg } = upsertSubscription(cfg, {
      ...existing,
      humanChannel: nextChannel,
    });
    const saved = saveConfig(nextCfg);
    if (targetChanged) {
      db.resetChannelCursor(existing.id);
      db.dismissChannelInboxForSubscription(existing.id);
    }

    const workspaceContext = await detectWorkspaceContext(db, { extra });
    return jsonToolResponse({
      state: buildUiState(db, saved, {
        currentConversationId: extractCallConversationId(extra),
        workspaceContext,
      }),
    });
  }
);

registerUiAction(
  'ui_channel_test_send',
  {
    title: 'UI Send Channel Test Message',
    description: 'App-only test sender verifying Control channel connectivity.',
    inputSchema: {
      subscriptionId: z.string(),
      channelId: z.string().optional(),
      text: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const sub = cfg.subscriptions.find((s) => s.id === args.subscriptionId);
    const defaultText = `[GitHub Task Dispatch] 联通测试成功 (${sub?.repo || ''} Control 已连接)`;
    const res = await sendControlChannelMessage(db, cfg, {
      subscriptionId: args.subscriptionId,
      channelId: args.channelId || '',
      text: String(args.text || '').trim() || defaultText,
    });
    return jsonToolResponse(res);
  }
);

registerUiAction(
  'ui_channel_retry_inbox',
  {
    title: 'UI Retry Undelivered Channel Messages',
    description: 'App-only tool to reset failed or waiting Control channel inbox items and drain immediately.',
    inputSchema: {
      id: z.number().optional(),
      subscriptionId: z.string().optional(),
      subscriptionIds: z.array(z.string()).optional(),
      repo: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const singleSubId = String(args?.subscriptionId || '').trim();
    const hasRepoFilter = Boolean(String(args?.repo || '').trim());
    const hasSubIdsFilter = args?.subscriptionIds !== undefined;
    let scopedSubIds;
    if (!singleSubId && (hasSubIdsFilter || hasRepoFilter)) {
      let repoSubIds = null;
      if (hasRepoFilter) {
        const slug = normalizeRepoSlug(args.repo);
        repoSubIds = slug
          ? (cfg.subscriptions || [])
              .filter((s) => s.repo === slug)
              .map((s) => s.id)
          : [];
      }
      let explicitSubIds = null;
      if (hasSubIdsFilter) {
        explicitSubIds = Array.from(
          new Set(
            (Array.isArray(args.subscriptionIds) ? args.subscriptionIds : [])
              .map((s) => String(s || '').trim())
              .filter(Boolean)
          )
        );
      }
      if (repoSubIds !== null && explicitSubIds !== null) {
        const repoSet = new Set(repoSubIds);
        scopedSubIds = explicitSubIds.filter((id) => repoSet.has(id));
      } else if (repoSubIds !== null) {
        scopedSubIds = repoSubIds;
      } else {
        scopedSubIds = explicitSubIds || [];
      }
    }
    const resetCount = db.resetChannelInboxForRetry({
      id: args?.id,
      subscriptionId: singleSubId,
      ...(scopedSubIds !== undefined ? { subscriptionIds: scopedSubIds } : {}),
    });
    const drainResult = await drainChannelInbox(db, cfg, {
      subscriptionId: singleSubId,
      ...(scopedSubIds !== undefined ? { subscriptionIds: scopedSubIds } : {}),
    }).catch((err) => ({
      dispatchedCount: 0,
      failedCount: 1,
      error: String(err?.message || err || 'Retry failed'),
    }));
    const workspaceContext = await detectWorkspaceContext(db, { extra });
    return jsonToolResponse({
      resetCount,
      drainResult,
      state: buildUiState(db, cfg, {
        currentConversationId: extractCallConversationId(extra),
        workspaceContext,
      }),
    });
  }
);

registerUiAction(
  'ui_channel_dismiss_inbox',
  {
    title: 'UI Dismiss Undelivered Channel Message',
    description: 'App-only tool to dismiss an undelivered Control channel inbox item.',
    inputSchema: {
      id: z.number(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const dismissed = db.dismissChannelInboxItem(args.id) > 0;
    const workspaceContext = await detectWorkspaceContext(db, { extra });
    return jsonToolResponse({
      dismissed,
      state: buildUiState(db, cfg, {
        currentConversationId: extractCallConversationId(extra),
        workspaceContext,
      }),
    });
  }
);

registerUiAction(
  'ui_channel_save_app_factory',
  {
    title: 'UI Save Slack App Factory Configuration',
    description:
      'App-only tool to save or clear Slack App Configuration Refresh Token and optional OAuth redirect URI.',
    inputSchema: {
      provider: z.enum(['slack']).optional(),
      configRefreshToken: z.string().optional(),
      configToken: z.string().optional(),
      oauthRedirectUri: z.string().optional(),
      clear: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const res = await saveSlackAppFactory({
      db,
      cfg,
      configRefreshToken: args?.configRefreshToken || '',
      configToken: args?.configToken || '',
      oauthRedirectUri: args?.oauthRedirectUri,
      clear: Boolean(args?.clear),
    });
    let savedCfg = cfg;
    if (args?.oauthRedirectUri !== undefined) {
      savedCfg = saveConfig({
        ...cfg,
        channelFactoryMeta: {
          ...(cfg.channelFactoryMeta || {}),
          slack: {
            ...(cfg.channelFactoryMeta?.slack || {}),
            oauthRedirectUri: res.oauthRedirectUri || '',
          },
        },
      });
    }
    const workspaceContext = await detectWorkspaceContext(db, { extra });
    return jsonToolResponse({
      appFactory: res.summary,
      cleared: res.cleared,
      state: buildUiState(db, savedCfg, {
        currentConversationId: extractCallConversationId(extra),
        workspaceContext,
      }),
    });
  }
);

async function buildFactoryReauthResponse({ db, cfg, extra, err, fields = {} }) {
  const workspaceContext = await detectWorkspaceContext(db, { extra });
  return jsonToolResponse({
    duplicate: false,
    mode: 'factory_reauth_required',
    factoryMissing: false,
    factoryAuthExpired: true,
    errorCode: String(err?.slackError || 'invalid_refresh_token'),
    errorMessage:
      err?.message ||
      'Slack Refresh Token 无效或已被使用/吊销，请在 api.slack.com/apps 重新生成一对配置令牌',
    ...fields,
    state: buildUiState(db, cfg, {
      currentConversationId: extractCallConversationId(extra),
      workspaceContext,
    }),
  });
}

registerUiAction(
  'ui_channel_create_slack_app',
  {
    title: 'UI Create Slack Bot App via Manifest API',
    description:
      'App-only tool to automatically create a Slack Bot App from Refresh Token via apps.manifest.create.',
    inputSchema: {
      botName: z.string().min(1),
      displayName: z.string().optional(),
      socketMode: z.boolean().optional(),
      label: z.string().optional(),
      allowDuplicate: z.boolean().optional(),
      manualInstall: z.boolean().optional(),
      autoOpenBrowser: z.boolean().optional(),
      configRefreshToken: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const incomingRefreshToken = String(args.configRefreshToken || '').trim();
    if (incomingRefreshToken) {
      try {
        await saveSlackAppFactory({
          db,
          cfg,
          configRefreshToken: incomingRefreshToken,
        });
      } catch (err) {
        if (isTerminalSlackRefreshError(err)) {
          return buildFactoryReauthResponse({ db, cfg, extra, err });
        }
        throw err;
      }
    }
    if (!args.allowDuplicate) {
      const existingAccount = findDuplicateSlackAccount(cfg, args.botName);
      if (existingAccount) {
        const workspaceContext = await detectWorkspaceContext(db, { extra });
        return jsonToolResponse({
          duplicate: true,
          existingAccount,
          state: buildUiState(db, cfg, {
            currentConversationId: extractCallConversationId(extra),
            workspaceContext,
          }),
        });
      }
    }

    const redirectUri = resolveEffectiveOAuthRedirectUri({
      cfg,
      manualInstall: Boolean(args.manualInstall),
    });
    let created;
    try {
      created = await createSlackBotApp({
        db,
        botName: args.botName,
        displayName: args.displayName || args.botName,
        socketMode: Boolean(args.socketMode),
        redirectUri,
      });
    } catch (err) {
      if (isTerminalSlackRefreshError(err)) {
        return buildFactoryReauthResponse({ db, cfg, extra, err });
      }
      throw err;
    }

    let mode = 'manual_install';
    let oauthStatus = null;
    if (redirectUri) {
      oauthStatus = await slackOAuthManager.start({
        clientId: created.clientId,
        clientSecret: created.clientSecret,
        appId: created.appId,
        botName: created.botName,
        label: String(args.label || '').trim(),
        socketMode: Boolean(args.socketMode),
        redirectUri,
        existingAccountRecordId: '',
      });
      mode = 'oauth';
    }

    const targetUrl = oauthStatus?.authorizeUrl || created.installPageUrl || '';
    const browserOpened =
      args.autoOpenBrowser === true &&
      targetUrl &&
      process.env.GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN !== '1'
        ? await openInSystemBrowser(targetUrl)
        : false;

    const workspaceContext = await detectWorkspaceContext(db, { extra });
    return jsonToolResponse({
      duplicate: false,
      reusedPending: Boolean(created.reusedPending),
      mode,
      appId: created.appId,
      botName: created.botName,
      socketMode: created.socketMode,
      installPageUrl: created.installPageUrl,
      socketTokenPageUrl: created.socketTokenPageUrl,
      oauthStatus,
      browserOpened: Boolean(browserOpened),
      state: buildUiState(db, cfg, {
        currentConversationId: extractCallConversationId(extra),
        workspaceContext,
      }),
    });
  }
);

registerUiAction(
  'ui_channel_join_target',
  {
    title: 'UI Join Slack Channel',
    description: 'App-only tool to make the selected Bot join a public Slack channel via conversations.join.',
    inputSchema: {
      accountId: z.string().min(1),
      channelId: z.string().min(1),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const cfg = loadConfig();
    const acct = (cfg.channelAccounts || []).find((a) => a.id === args.accountId);
    if (!acct) {
      throw new Error(`未找到渠道账号: ${args.accountId}`);
    }
    const provider = getChannelProvider(acct.provider);
    if (!provider || typeof provider.joinConversation !== 'function') {
      throw new Error(`渠道 ${acct.provider} 暂不支持自动加入频道`);
    }
    const secret = getChannelSecret(acct.id);
    if (!secret) {
      throw new Error('渠道凭证不存在，请重新连接 Bot');
    }
    const result = await provider.joinConversation(secret, { channelId: args.channelId });
    return jsonToolResponse(result);
  }
);

registerUiAction(
  'ui_channel_upgrade_slack_scopes',
  {
    title: 'UI Upgrade Slack Bot Scopes and Re-authorize',
    description:
      'App-only tool to patch missing Bot scopes via apps.manifest.update and trigger in-place OAuth or reinstall.',
    inputSchema: {
      accountId: z.string().min(1),
      configRefreshToken: z.string().optional(),
      manualInstall: z.boolean().optional(),
      autoOpenBrowser: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    let cfg = loadConfig();
    const acct = (cfg.channelAccounts || []).find(
      (a) => a.id === args.accountId && a.provider === 'slack'
    );
    if (!acct) {
      throw new Error(`未找到 Slack 账号: ${args.accountId}`);
    }
    const secret = getChannelSecret(acct.id) || {};
    if (!secret.botToken) {
      throw new Error('缺少 Slack Bot Token，请重新连接 Bot');
    }

    const appId = await discoverSlackBotAppId({
      botToken: secret.botToken,
      botId: acct.botId,
      appId: acct.appId || secret.appId || '',
    });
    if (!appId) {
      throw new Error(
        '未能识别该 Bot 对应的 Slack App ID，请前往 api.slack.com/apps 手动补充缺失权限后重新连接。'
      );
    }

    if (appId !== acct.appId || appId !== secret.appId) {
      setChannelSecret(acct.id, { ...secret, appId });
      const { config: patchedCfg } = upsertChannelAccount(cfg, { ...acct, appId });
      cfg = saveConfig(patchedCfg);
    }

    const installPageUrl = `https://api.slack.com/apps/${encodeURIComponent(appId)}/oauth`;
    const incomingRefreshToken = String(args.configRefreshToken || '').trim();
    let refreshTokenSaved = false;
    if (incomingRefreshToken) {
      try {
        await saveSlackAppFactory({
          db,
          cfg,
          configRefreshToken: incomingRefreshToken,
        });
        refreshTokenSaved = true;
      } catch (err) {
        if (isTerminalSlackRefreshError(err)) {
          const gap = computeSlackScopeGap(acct.scopes);
          return buildFactoryReauthResponse({
            db,
            cfg,
            extra,
            err,
            fields: {
              updated: false,
              addedScopes: gap?.missing || [],
              appId,
              installPageUrl,
              browserOpened: false,
            },
          });
        }
        throw err;
      }
    }

    const factorySummary = getSafeSlackAppFactorySummary({ db, cfg });
    if (!factorySummary.configured) {
      const gap = computeSlackScopeGap(acct.scopes);
      const browserOpened =
        args.autoOpenBrowser === true &&
        installPageUrl &&
        process.env.GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN !== '1'
          ? await openInSystemBrowser(installPageUrl)
          : false;
      const workspaceContext = await detectWorkspaceContext(db, { extra });
      return jsonToolResponse({
        mode: 'manual_install',
        factoryMissing: true,
        updated: false,
        addedScopes: gap?.missing || [],
        appId,
        installPageUrl,
        browserOpened: Boolean(browserOpened),
        state: buildUiState(db, cfg, {
          currentConversationId: extractCallConversationId(extra),
          workspaceContext,
        }),
      });
    }

    const redirectUri = resolveEffectiveOAuthRedirectUri({
      cfg,
      manualInstall: Boolean(args.manualInstall),
    });
    const clientId = String(secret.clientId || '').trim();
    const clientSecret = String(secret.clientSecret || '').trim();
    let upgraded;
    try {
      upgraded = await addMissingSlackBotScopes({
        db,
        appId,
        redirectUri: clientId && clientSecret && redirectUri ? redirectUri : '',
      });
    } catch (err) {
      if (isTerminalSlackRefreshError(err)) {
        const gap = computeSlackScopeGap(acct.scopes);
        return buildFactoryReauthResponse({
          db,
          cfg,
          extra,
          err,
          fields: {
            updated: false,
            addedScopes: gap?.missing || [],
            appId,
            installPageUrl,
            browserOpened: false,
          },
        });
      }
      const errCode = String(err?.slackError || '').trim();
      const errMsg = String(err?.message || '自动补全权限失败');
      const isAppNotFound =
        errCode === 'app_not_found' ||
        errCode === 'invalid_app_id' ||
        /\b(app_not_found|invalid_app_id)\b/i.test(errMsg);
      if (isAppNotFound) {
        const gap = computeSlackScopeGap(acct.scopes);
        const workspaceContext = await detectWorkspaceContext(db, { extra });
        return jsonToolResponse({
          mode: 'app_not_found',
          updated: false,
          refreshTokenSaved,
          appId,
          installPageUrl,
          addedScopes: gap?.missing || [],
          browserOpened: false,
          errorCode: errCode || 'app_not_found',
          errorMessage: errMsg,
          state: buildUiState(db, cfg, {
            currentConversationId: extractCallConversationId(extra),
            workspaceContext,
          }),
        });
      }
      if (refreshTokenSaved) {
        const gap = computeSlackScopeGap(acct.scopes);
        const workspaceContext = await detectWorkspaceContext(db, { extra });
        return jsonToolResponse({
          mode: 'manifest_error',
          updated: false,
          refreshTokenSaved: true,
          appId,
          installPageUrl,
          addedScopes: gap?.missing || [],
          browserOpened: false,
          errorCode: errCode || 'manifest_error',
          errorMessage: errMsg,
          state: buildUiState(db, cfg, {
            currentConversationId: extractCallConversationId(extra),
            workspaceContext,
          }),
        });
      }
      throw err;
    }

    let mode = 'manual_install';
    let oauthStatus = null;
    if (redirectUri && clientId && clientSecret) {
      oauthStatus = await slackOAuthManager.start({
        clientId,
        clientSecret,
        appId,
        botName: acct.accountName || acct.label || 'Control',
        label: acct.label || '',
        socketMode: acct.transportMode === 'socket',
        redirectUri,
        existingAccountRecordId: acct.id,
      });
      mode = 'oauth';
    }

    const targetUrl = oauthStatus?.authorizeUrl || installPageUrl || '';
    const browserOpened =
      args.autoOpenBrowser === true &&
      targetUrl &&
      process.env.GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN !== '1'
        ? await openInSystemBrowser(targetUrl)
        : false;

    const workspaceContext = await detectWorkspaceContext(db, { extra });
    return jsonToolResponse({
      mode,
      factoryMissing: false,
      updated: upgraded.updated,
      addedScopes: upgraded.addedScopes,
      appId,
      installPageUrl,
      oauthStatus,
      browserOpened: Boolean(browserOpened),
      state: buildUiState(db, cfg, {
        currentConversationId: extractCallConversationId(extra),
        workspaceContext,
      }),
    });
  }
);

registerUiAction(
  'ui_channel_oauth_status',
  {
    title: 'UI Slack OAuth Session Status',
    description: 'App-only tool to inspect or cancel an in-flight local Slack OAuth session.',
    inputSchema: {
      action: z.enum(['status', 'cancel']).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const oauthStatus =
      args?.action === 'cancel' ? slackOAuthManager.cancel() : slackOAuthManager.getStatus();
    const workspaceContext = await detectWorkspaceContext(db, { extra });
    return jsonToolResponse({
      oauthStatus,
      state: buildUiState(db, cfg, {
        currentConversationId: extractCallConversationId(extra),
        workspaceContext,
      }),
    });
  }
);

registerUiAction(
  'ui_open_external_url',
  {
    title: 'UI Open External URL in System Browser',
    description:
      'App-only helper to open a validated http/https URL in the user default system browser.',
    inputSchema: {
      url: z.string().min(1).max(32768),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const opened = await openInSystemBrowser(args.url);
    if (!opened) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: '无法使用系统浏览器打开链接，请确认链接为合法的 http/https 地址',
          },
        ],
      };
    }
    return jsonToolResponse({ opened: true, url: args.url }, 'opened');
  }
);

registerUiAction(
  'ui_channel_list_messages',
  {
    title: 'UI List Control Channel Messages',
    description:
      'App-only helper returning enriched cached (or optionally refreshed) channel or thread messages, reply counts, linked GitHub tasks, inbox statuses, and workspace user directory.',
    inputSchema: {
      subscriptionId: z.string().min(1),
      channelId: z.string().optional(),
      threadId: z.string().optional(),
      query: z.string().optional(),
      limit: z.number().int().min(1).max(200).optional(),
      refresh: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const sub = (cfg.subscriptions || []).find((s) => s.id === String(args.subscriptionId || '').trim());
    if (!sub) {
      throw new Error(`未找到角色订阅：${args.subscriptionId}`);
    }
    const ch = sub.humanChannel;
    if (!ch?.enabled || !ch.provider || !ch.accountId) {
      throw new Error(`角色「${sub.name}」尚未启用外部沟通渠道`);
    }

    const account = (cfg.channelAccounts || []).find((a) => a.id === ch.accountId) || null;
    const targetChannel = String(args.channelId || ch.channelId || '').trim();
    const threadId = String(args.threadId || '').trim();
    const query = String(args.query || '').trim();
    const limit = Math.max(1, Math.min(200, Number(args.limit) || 60));

    let syncWarning = '';
    if (args.refresh === true && targetChannel) {
      try {
        await readControlChannelHistory(db, cfg, {
          subscriptionId: sub.id,
          channelId: targetChannel,
          threadId,
          limit,
          refresh: true,
        });
      } catch (err) {
        syncWarning = err?.message || String(err);
      }
    }

    const rows = targetChannel
      ? db.listChannelMessages({
          subscriptionId: sub.id,
          provider: ch.provider,
          channelId: targetChannel,
          threadId,
          limit,
          topLevelOnly: !threadId,
          query,
        })
      : [];

    const replyCounts =
      !threadId && targetChannel
        ? db.getChannelThreadReplyCounts(sub.id, ch.provider, targetChannel)
        : {};

    const threadTaskMap = new Map();
    for (const anchor of db.listTaskChannelThreads({ subscriptionId: sub.id, limit: 500 })) {
      const key = `${anchor.channel_id}::${anchor.thread_id}`;
      if (!threadTaskMap.has(key)) {
        threadTaskMap.set(key, anchor);
      }
    }

    const inboxMap = new Map();
    for (const item of db.listChannelInboxItems({ subscriptionId: sub.id, limit: 200 })) {
      const key = `${item.channel_id}::${item.message_id}`;
      if (!inboxMap.has(key)) {
        inboxMap.set(key, item);
      }
    }

    const repoItemCache = new Map();
    const getCachedRepoItem = (repoSlug, num) => {
      const key = `${repoSlug}#${num}`;
      if (!repoItemCache.has(key)) {
        repoItemCache.set(key, db.getRepoItem(repoSlug, num));
      }
      return repoItemCache.get(key);
    };

    const channelUsers = db.listChannelUsers(ch.accountId, { includeBots: true });
    const userAvatarUrlMap = new Map();
    for (const u of channelUsers) {
      const uid = String(u.user_id || '').trim();
      const rawUrl = String(u.avatar_url || '').trim();
      if (uid && rawUrl) {
        userAvatarUrlMap.set(uid, rawUrl);
      }
    }

    const rowSelfFlag = (row) =>
      Boolean(
        row.direction === 'outbound' ||
          (account?.accountId && row.sender_id === account.accountId) ||
          (account?.botId && row.bot_id === account.botId)
      );

    const resolveSenderRawAvatarUrl = (row, isSelfBot) => {
      if (isSelfBot) {
        return (
          account?.avatarUrl ||
          (account?.accountId ? userAvatarUrlMap.get(account.accountId) : '') ||
          (row.sender_id ? userAvatarUrlMap.get(row.sender_id) : '') ||
          ''
        );
      }
      return row.sender_id ? userAvatarUrlMap.get(row.sender_id) || '' : '';
    };

    const candidateAvatarUrls = new Set();
    if (account?.avatarUrl && isAllowedSlackAvatarUrl(account.avatarUrl)) {
      candidateAvatarUrls.add(account.avatarUrl);
    }
    for (const row of rows) {
      const rawUrl = resolveSenderRawAvatarUrl(row, rowSelfFlag(row));
      if (rawUrl && isAllowedSlackAvatarUrl(rawUrl)) {
        candidateAvatarUrls.add(rawUrl);
      }
    }

    const avatarDataByUrl = new Map();
    await Promise.all(
      Array.from(candidateAvatarUrls)
        .slice(0, 20)
        .map(async (u) => {
          const dataUrl =
            readCachedAvatarDataUrl(u) || (await fetchSlackAvatarDataUrl(u).catch(() => ''));
          if (dataUrl) {
            avatarDataByUrl.set(u, dataUrl);
          }
        })
    );

    const messages = rows.map((row) => {
      const effectiveThreadKey = row.thread_id || row.message_id;
      const replyMeta = !row.thread_id ? replyCounts[row.message_id] || null : null;
      const anchor = threadTaskMap.get(`${row.channel_id}::${effectiveThreadKey}`) || null;
      let linkedTask = null;
      if (anchor) {
        const item = getCachedRepoItem(anchor.repo, anchor.number);
        linkedTask = {
          repo: anchor.repo,
          number: Number(anchor.number),
          kind: item?.kind || 'issue',
          title: item?.title || '',
          state: item?.state || '',
        };
      }
      const inboxItem = inboxMap.get(`${row.channel_id}::${row.message_id}`) || null;
      const attachments = Array.isArray(row.attachments)
        ? row.attachments
            .map((a) => ({
              id: String(a?.id || a?.fileId || '').trim(),
              name: String(a?.name || a?.title || a?.id || 'attachment').trim(),
              title: String(a?.title || a?.name || '').trim(),
              mimeType: String(a?.mimeType || a?.mimetype || 'application/octet-stream').trim(),
              filetype: String(a?.filetype || '').trim(),
              size: Math.max(0, Number(a?.size || 0) || 0),
              isImage: Boolean(a?.isImage),
            }))
            .filter((a) => a.id)
        : [];

      const isSelfBot = rowSelfFlag(row);
      const rawAvatar = resolveSenderRawAvatarUrl(row, isSelfBot);
      const senderAvatarDataUrl = (rawAvatar && avatarDataByUrl.get(rawAvatar)) || '';

      return {
        subscription_id: row.subscription_id,
        provider: row.provider,
        channel_id: row.channel_id,
        message_id: row.message_id,
        thread_id: row.thread_id || '',
        sender_id: row.sender_id || '',
        sender_name: row.sender_name || row.sender_id || 'unknown',
        senderAvatarDataUrl,
        bot_id: row.bot_id || '',
        is_bot: Boolean(row.is_bot),
        isSelfBot,
        direction: row.direction || 'inbound',
        text: row.text || '',
        created_at_ms: Number(row.created_at_ms || 0),
        replyCount: Number(replyMeta?.count || 0),
        latestReplyAtMs: Number(replyMeta?.latestAtMs || 0),
        linkedTask,
        inboxStatus: inboxItem?.status || '',
        inboxId: inboxItem ? Number(inboxItem.id) : null,
        inboxError: inboxItem?.last_error || '',
        attachments,
      };
    });

    const knownUsers = channelUsers.map((u) => {
      const uid = String(u.user_id || '').trim();
      const rawBotId = String(u.bot_id || '').trim();
      const isSelfBot = Boolean(
        (account?.accountId && uid === account.accountId) ||
          (account?.botId && rawBotId && rawBotId === account.botId)
      );
      const resolvedBotId = rawBotId || (isSelfBot ? String(account?.botId || '').trim() : '');
      const rawAvatar =
        String(u.avatar_url || '').trim() ||
        (isSelfBot ? String(account?.avatarUrl || '').trim() : '');
      return {
        id: uid,
        name: String(u.name || '').trim(),
        displayName: String(u.display_name || u.real_name || u.name || uid || '').trim(),
        realName: String(u.real_name || '').trim(),
        botId: resolvedBotId,
        isSelfBot,
        avatarDataUrl:
          (rawAvatar && (avatarDataByUrl.get(rawAvatar) || readCachedAvatarDataUrl(rawAvatar))) || '',
        isBot: Boolean(u.is_bot || isSelfBot),
      };
    });

    if (account?.accountId && !knownUsers.some((u) => u.id === account.accountId || u.isSelfBot)) {
      const selfAvatarUrl = String(account.avatarUrl || '').trim();
      const selfAvatarDataUrl =
        (selfAvatarUrl &&
          (avatarDataByUrl.get(selfAvatarUrl) || readCachedAvatarDataUrl(selfAvatarUrl))) ||
        '';
      knownUsers.unshift({
        id: String(account.accountId).trim(),
        name: String(account.accountName || 'control').trim(),
        displayName: String(account.accountName || 'Control').trim(),
        realName: String(account.accountName || 'Control').trim(),
        botId: String(account.botId || '').trim(),
        isSelfBot: true,
        avatarDataUrl: selfAvatarDataUrl,
        isBot: true,
      });
    }

    return jsonToolResponse({
      subscriptionId: sub.id,
      provider: ch.provider,
      channelId: targetChannel,
      channelName: ch.channelName || targetChannel,
      threadId,
      messages,
      knownUsers,
      scopeGap: ch.provider === 'slack' ? computeSlackScopeGap(account?.scopes || []) : null,
      syncWarning,
    });
  }
);

registerUiAction(
  'ui_channel_send_message',
  {
    title: 'UI Send Control Channel Message',
    description:
      'App-only helper to send a message, thread reply, or up to 10 file attachments via the Control communication channel and return updated UI state.',
    inputSchema: {
      subscriptionId: z.string().min(1),
      channelId: z.string().optional(),
      threadId: z.string().optional(),
      text: z.string().optional(),
      repo: z.string().optional(),
      issueNumber: z.number().int().positive().optional(),
      files: z
        .array(z.object({ name: z.string(), data: z.string() }))
        .max(MAX_OUTGOING_FILES)
        .optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const files = decodePanelFiles(args.files);
    const workspaceContext = await detectWorkspaceContext(db, { extra });
    let res;
    try {
      res = await sendControlChannelMessage(db, cfg, {
        subscriptionId: args.subscriptionId,
        channelId: args.channelId || '',
        threadId: args.threadId || '',
        text: args.text || '',
        repo: args.repo || '',
        issueNumber: args.issueNumber ?? null,
        files,
        source: 'ui_sent',
      });
    } catch (err) {
      if (!lacksFileWriteScope(files, err)) throw err;
      return jsonToolResponse({
        ok: false,
        missingScope: true,
        neededScope: 'files:write',
        error: '当前 Bot 缺少 files:write 权限，附件和文字未发出。请前往渠道设置一键补齐权限。',
      });
    }

    return jsonToolResponse({
      ok: true,
      pending: Boolean(res.pending),
      sent: res,
      state: buildUiState(db, cfg, {
        currentConversationId: extractCallConversationId(extra),
        workspaceContext,
      }),
    });
  }
);

registerUiAction(
  'ui_channel_read_attachment',
  {
    title: 'UI Read Control Channel Attachment',
    description:
      'App-only helper to download/cache a Slack attachment and return its localPath and inline image dataUrl when within size limits.',
    inputSchema: {
      subscriptionId: z.string().min(1),
      fileId: z.string().min(1),
      channelId: z.string().optional(),
      messageId: z.string().optional(),
      refresh: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    try {
      const res = await readControlChannelAttachment(db, cfg, {
        subscriptionId: args.subscriptionId,
        fileId: args.fileId,
        channelId: args.channelId || '',
        messageId: args.messageId || '',
        refresh: Boolean(args.refresh),
      });
      const localPath = res.localPath || res.filePath || '';
      const dataUrl =
        res.inlineImage && res.base64Data
          ? `data:${res.mimeType || 'image/png'};base64,${res.base64Data}`
          : '';
      return jsonToolResponse({
        ok: true,
        fileId: res.fileId,
        name: res.name,
        mimeType: res.mimeType,
        size: res.size,
        isImage: Boolean(res.isImage),
        cached: Boolean(res.cached),
        localPath,
        inlineImage: Boolean(res.inlineImage),
        dataUrl,
      });
    } catch (err) {
      if (err?.slackError === 'missing_scope') {
        return jsonToolResponse({
          ok: false,
          missingScope: true,
          neededScope: 'files:read',
          error: err.message,
        });
      }
      throw err;
    }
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
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const action = String(args?.action || '').trim();
    const entry = uiActionHandlers.get(action);
    if (!entry) {
      throw new Error(`Unknown UI action: ${action}`);
    }
    const rawParams = args?.params && typeof args.params === 'object' ? args.params : {};
    const parsed = entry.schema.parse(rawParams);
    return entry.handler(parsed, extra);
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
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const action = String(args?.action || '').trim();
    const entry = uiChannelActionHandlers.get(action);
    if (!entry) {
      throw new Error(`Unknown UI channel action: ${action}`);
    }
    const rawParams = args?.params && typeof args.params === 'object' ? args.params : {};
    const parsed = entry.schema.parse(rawParams);
    return entry.handler(parsed, extra);
  }
);

function handleExit() {
  slackOAuthManager.close();
  closeSharedDb();
  process.exit(0);
}

process.on('SIGINT', handleExit);
process.on('SIGTERM', handleExit);
process.on('exit', () => {
  slackOAuthManager.close();
});

const transport = new StdioServerTransport();
await server.connect(transport);
