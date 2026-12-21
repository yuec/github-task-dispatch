import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { SIDECAR_BOOT_MS, watchManagedSidecar } from './managed-sidecar.mjs';
import { buildAgentStatesForRepo } from '../shared/agent-state.mjs';
import {
  ensureManagedSidecarRunning,
  getHostAdapters,
  registerManagedSidecarOwner,
  releaseManagedSidecarOwner,
  openInSystemBrowser,
  readSidecarLockMetadata,
  resolveActiveHostAdapter,
  setSidecarLifecyclePaused,
  setSidecarPaused,
  stopManagedSidecar,
  waitForManagedSidecarStopped,
} from '../shared/hosts/index.mjs';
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
  discoverSlackBotAppIdResult,
  drainChannelInbox,
  fetchSlackAvatarDataUrl,
  fetchSlackBotAvatarUrl,
  findDuplicateSlackAccount,
  getChannelProvider,
  getChannelSecret,
  getSafeSlackAppFactorySummary,
  slackTeamId,
  isAllowedSlackAvatarUrl,
  isChannelScopedSlackError,
  isSlackAccountUnhealthy,
  isTerminalSlackRefreshError,
  lacksFileWriteScope,
  listChannelProviders,
  maskSecret,
  readCachedAvatarDataUrl,
  readControlChannelAttachment,
  readControlChannelHistory,
  relayAssistantChannelReply,
  resolveEffectiveOAuthRedirectUri,
  saveSlackAppFactory,
  sendControlChannelMessage,
  setChannelSecret,
  syncSlackWorkspaceUsers,
} from '../shared/channels/index.mjs';
import { readAgentRules } from '../shared/channels/control-contract.mjs';
import {
  bindConversation,
  collectAccountBoundRepos,
  collectOccupiedChannelBindings,
  findMatchingChannelAccount,
  findSameRepoChannelBinding,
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
  withConfigLock,
} from '../shared/config.mjs';
import { closeSharedDb, getSharedDb } from '../shared/db.mjs';
import { applyRepoPreset, initFactoryRepository, syncMissingRepoLabels } from '../shared/factory-init.mjs';
import { computeFactoryConfigHash } from '../shared/factory-protocol.mjs';
import {
  ensureRepoGithubProject,
  importRepoItemsToProject,
  MISSING_PROJECT_SCOPE_HINT,
  redactSensitiveText,
} from '../shared/github-projects.mjs';
import {
  checkGhAuth,
  listAccessibleRepos,
  listRepoLabels,
  postGitHubComment,
  syncRepo,
  syncSingleTask,
} from '../shared/github-sync.mjs';
import {
  buildChannelRuntimeSnapshot,
  buildHostInfo,
  clearConversationRepoBinding,
  clearConversationRepoBindingsForRepo,
  detectHostConversationFromEnv,
  detectWorkspaceContext as detectWorkspaceContextShared,
  ensureSubscriptionLabelsSynced,
  getIdentifyNonceResult,
  getPluginVersion,
  getSidecarHealth,
  normalizeHostAdapter,
  normalizeIdentifyNonce,
  opBindConversation,
  opFactoryLabelWorkflowTemplate,
  opIdentifyWindow,
  opSyncLabels,
  performManualTrigger,
  readSchemaVersion,
  readSidecarPauseState,
  readUnconfirmedDeliveries,
  resolveConversationRepo,
  resolveLocalPathForRepo as resolveLocalPathForRepoShared,
  setConversationRepoBinding,
} from '../shared/operations.mjs';
import { runTickOnce } from '../shared/orchestrator.mjs';
import { getDataDir, getToolchainStatus } from '../shared/paths.mjs';
import {
  connectRepoSmart,
  importFactoryConfig,
  pickLocalDirectory,
  recordFactoryConfigSyncBaseline,
  rememberRepoLocalPath,
} from '../shared/workspace.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');
const DIST_APP_HTML = path.join(PLUGIN_ROOT, 'dist', 'app.html');
const APP_URI = 'ui://task-dispatch/app.html';
const APP_MIME_TYPE = 'text/html;profile=mcp-app';
const hostAdapter = resolveActiveHostAdapter(process.env);
const sidecarWatch = watchManagedSidecar(hostAdapter, startManagedSidecar);
const panelManagedSidecar = hostAdapter.capabilities.sidecarHost === 'managed-child' &&
  hostAdapter.capabilities.sidecarControl === 'panel-managed';
const sidecarLifecycleDataDir = panelManagedSidecar ? getDataDir() : '';
let sidecarOwner = null;
let sidecarLifecycleReleased = false;

async function prepareManagedSidecarLifecycle() {
  if (!panelManagedSidecar) return;
  sidecarOwner = registerManagedSidecarOwner(sidecarLifecycleDataDir, { hostId: hostAdapter.id });
  if (sidecarOwner.hadActiveOwners) return;

  setSidecarLifecyclePaused(sidecarLifecycleDataDir, true);
  try {
    stopManagedSidecar({ dataDir: sidecarLifecycleDataDir });
  } catch {
    // A concurrent shutdown can remove the lock before the signal is sent.
  }
  let stopped = await waitForManagedSidecarStopped({ dataDir: sidecarLifecycleDataDir });
  if (!stopped) {
    try {
      stopManagedSidecar({ dataDir: sidecarLifecycleDataDir, signal: 'SIGKILL' });
    } catch {
      // The follow-up wait below reports whether the process actually exited.
    }
    stopped = await waitForManagedSidecarStopped({ dataDir: sidecarLifecycleDataDir });
  }
  if (!stopped) {
    throw new Error('旧 Sidecar 未能退出，已保留生命周期暂停状态');
  }
  sidecarWatch.resetBackoff();
}

function releaseManagedSidecarLifecycle() {
  if (!panelManagedSidecar || !sidecarOwner || sidecarLifecycleReleased) return;
  sidecarLifecycleReleased = true;
  const result = releaseManagedSidecarOwner(sidecarOwner);
  if (!result.lastOwner) return;
  setSidecarLifecyclePaused(sidecarLifecycleDataDir, true);
  try {
    stopManagedSidecar({ dataDir: sidecarLifecycleDataDir });
  } catch {
    // Process teardown remains best effort. A later plugin start retries cleanup.
  }
}

async function resolveFactoryTarget(cfg, { teamId, accountId, subscriptionId } = {}) {
  const requested = slackTeamId(teamId);
  const boundId = cfg.subscriptions?.find(s => s.id === subscriptionId)?.humanChannel?.accountId;
  const account = cfg.channelAccounts?.find(a => a.provider === 'slack' && a.id === (accountId || boundId));
  if ((accountId || boundId) && !account) throw new Error('找不到指定的 Slack Bot');
  let boundTeam = slackTeamId(account?.workspaceId);
  // Very old bot records can lack a workspace. Verify their own bot token
  // before using a configuration credential, even if only one is saved.
  if (account && !boundTeam) {
    const secret = getChannelSecret(account.id);
    if (secret?.botToken) {
      const verified = await getChannelProvider('slack').verifyCredentials(secret);
      boundTeam = slackTeamId(verified.workspaceId);
    }
    if (!boundTeam) throw new Error('无法确认 Slack Bot 所属工作区，请重新验证 Bot');
  }
  if (boundTeam && requested && boundTeam !== requested) {
    throw new Error('所选工作区与已绑定的 Slack Bot 不符');
  }
  return boundTeam || requested;
}

function purgePendingSlackBotSecrets({ appId = '', botNames = [], teamId = '' } = {}) {
  const cleanAppId = String(appId || '').trim();
  if (cleanAppId) {
    deleteChannelSecret(`${SLACK_PENDING_APP_PREFIX}${cleanAppId}`);
  }
  const cleanTeamId = String(teamId || '').trim().toLowerCase();
  const nameKeys = new Set(
    (Array.isArray(botNames) ? botNames : [])
      .map((n) => String(n || '').trim().toLowerCase())
      .filter(Boolean)
  );
  for (const nameKey of nameKeys) {
    deleteChannelSecret(`${SLACK_PENDING_BY_NAME_PREFIX}${nameKey}`);
    if (cleanTeamId) {
      deleteChannelSecret(`${SLACK_PENDING_BY_NAME_PREFIX}${cleanTeamId}:${nameKey}`);
    }
  }
}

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
    if (teamId && slackTeamId(verified.workspaceId) !== slackTeamId(teamId)) {
      throw new Error('Slack Bot 工作区与授权工作区不符，已保留原绑定');
    }
    const cleanExistingId = String(existingAccountRecordId || '').trim();
    const cleanIncomingAppId = String(appId || '').trim();
    const { savedCfg, savedAccount, recordId } = await withConfigLock(async () => {
      const cfg = loadConfig();
      const existingAccount = findMatchingChannelAccount(cfg, {
        provider: 'slack',
        id: cleanExistingId,
        workspaceId: verified.workspaceId || teamId || '',
        botId: verified.botId || '',
        appId: cleanIncomingAppId,
      });
      if (existingAccount?.workspaceId && slackTeamId(existingAccount.workspaceId) !== slackTeamId(verified.workspaceId || teamId)) {
        throw new Error('无法用其他工作区的授权覆盖现有 Bot');
      }
      const acctRecordId = existingAccount?.id || `chacct:slack:${randomUUID().slice(0, 8)}`;
      const existingSecret = existingAccount ? getChannelSecret(acctRecordId) || {} : {};
      const cleanAppId =
        cleanIncomingAppId || String(existingAccount?.appId || existingSecret.appId || '').trim();

      const nextSecret = {
        ...existingSecret,
        botToken: accessToken,
        ...(cleanAppId ? { appId: cleanAppId } : {}),
        ...(clientId ? { clientId } : {}),
        ...(clientSecret ? { clientSecret } : {}),
      };
      setChannelSecret(acctRecordId, nextSecret);

      purgePendingSlackBotSecrets({
        appId: cleanAppId,
        botNames: [botName, existingAccount?.accountName, verified.accountName],
        teamId: verified.workspaceId || teamId || '',
      });

      const effectiveAppToken = String(nextSecret.appToken || '').trim();
      const { config: nextCfg, account: upsertedAccount } = upsertChannelAccount(cfg, {
        id: acctRecordId,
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
      const persistedCfg = saveConfig(nextCfg);
      return { savedCfg: persistedCfg, savedAccount: upsertedAccount, recordId: acctRecordId };
    });

    try {
      const db = getSharedDb();
      clearAccountRuntimeErrors(db, savedCfg, recordId);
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
      installerUserId: String(installerUserId || savedAccount?.installerUserId || '').trim(),
      appId: savedAccount?.appId || '',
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

function extractMetaConversationId(extra) {
  const meta = extra?._meta && typeof extra._meta === 'object' ? extra._meta : null;
  if (!meta) return '';
  const fromHost = normalizeConversationId(hostAdapter.extractMetaConversationId(meta) || '');
  if (fromHost) return fromHost;
  for (const adapter of getHostAdapters()) {
    if (adapter.id === hostAdapter.id) continue;
    const fromAdapter = normalizeConversationId(adapter.extractMetaConversationId(meta) || '');
    if (fromAdapter) return fromAdapter;
  }
  const candidates = [
    meta.conversationId,
    meta.threadId,
    meta.chatId,
    meta.sessionId,
    meta['com.anthropic.claude/conversationId'],
    meta['claude/sessionId'],
    meta['openai/conversationId'],
    meta['openai/threadId'],
  ];
  for (const raw of candidates) {
    const convId = normalizeConversationId(raw || '');
    if (convId) return convId;
  }
  return '';
}

function extractCallConversationId(extra, argConvId = '') {
  const explicit = normalizeConversationId(argConvId);
  if (explicit) return explicit;
  const fromMeta = extractMetaConversationId(extra);
  if (fromMeta) return fromMeta;
  return detectHostConversationFromEnv(process.env).conversationId;
}

function buildScopedExtra(extra, args) {
  const argConvId = normalizeConversationId(args?.conversationId || '');
  const metaConvId = extractMetaConversationId(extra);
  const identifyNonce = normalizeIdentifyNonce(args?.identifyNonce || '');
  if (!argConvId && !identifyNonce) {
    return extra;
  }
  const baseObj = extra && typeof extra === 'object' ? extra : {};
  const cloned = Object.assign(Object.create(Object.getPrototypeOf(baseObj)), baseObj);
  const nextMeta =
    baseObj._meta && typeof baseObj._meta === 'object' ? { ...baseObj._meta } : {};
  if (argConvId && !metaConvId) {
    nextMeta.conversationId = argConvId;
  }
  cloned._meta = nextMeta;
  if (identifyNonce) {
    cloned._gtdIdentifyNonce = identifyNonce;
  }
  return cloned;
}

function resolveCallConversationIdentity(db, extra, argConvId = '') {
  const explicit = extractCallConversationId(extra, argConvId);
  const identifyNonce = normalizeIdentifyNonce(extra?._gtdIdentifyNonce || '');
  const identifiedSession = identifyNonce ? getIdentifyNonceResult(db, identifyNonce) : null;
  const convId = explicit || normalizeConversationId(identifiedSession?.conversationId || '');
  return { convId, identifyNonce, identifiedSession };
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

function findConfiguredRepoSlug(cfg, rawRepo) {
  const slug = normalizeRepoSlug(rawRepo);
  if (!slug) return '';
  const lower = slug.toLowerCase();
  return (cfg?.repos || []).find((r) => String(r?.repo || '').toLowerCase() === lower)?.repo || '';
}

async function detectWorkspaceContext(
  db,
  { workspacePath = '', extra = null, conversationId = '', allowGlobalFallback = false } = {}
) {
  const meta = extra?._meta && typeof extra._meta === 'object' ? extra._meta : null;
  const hasExplicitPaths = Boolean(
    (workspacePath && String(workspacePath).trim()) ||
      (Array.isArray(meta?.workspacePaths) && meta.workspacePaths.length > 0) ||
      (typeof meta?.workspacePath === 'string' && meta.workspacePath.trim())
  );
  const convId = normalizeConversationId(conversationId || extractCallConversationId(extra));
  const hostPaths = hasExplicitPaths ? await collectCallWorkspacePaths({ workspacePath, extra }) : [];
  return detectWorkspaceContextShared(db, {
    workspacePath,
    hostPaths,
    conversationId: convId,
    allowGlobalFallback,
  });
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

const SESSIONS_SNAPSHOT_CACHE_TTL_MS = 2_500;
const TITLE_CACHE_TTL_MS = 20_000;
let convTitlesCacheAt = 0;
let sessionsSnapshotCacheAt = 0;
let sessionsSnapshotCache = [];
let sessionsSnapshotInFlight = null;

async function resolveHostSessionsSnapshot(db, { forceRefresh = false } = {}) {
  if (hostAdapter.capabilities.livenessProbe !== 'api' || typeof hostAdapter.listSessions !== 'function') {
    return [];
  }
  const nowMs = Date.now();
  if (!forceRefresh && sessionsSnapshotCacheAt && nowMs - sessionsSnapshotCacheAt < SESSIONS_SNAPSHOT_CACHE_TTL_MS) {
    return sessionsSnapshotCache;
  }
  if (sessionsSnapshotInFlight) {
    return sessionsSnapshotInFlight;
  }
  sessionsSnapshotInFlight = (async () => {
    try {
      const res = await hostAdapter.listSessions({
        pageSize: 50,
        timeoutMs: 800,
        env: process.env,
        background: !forceRefresh,
      });
      const fetchedAt = Date.now();
      sessionsSnapshotCacheAt = fetchedAt;
      const list = Array.isArray(res?.sessions) ? res.sessions : [];
      if (!res?.available) {
        sessionsSnapshotCache = [];
        return [];
      }
      sessionsSnapshotCache = list;
      convTitlesCacheAt = fetchedAt;
      if (db && list.length > 0) {
        const persisted = db.getKv('conversation_titles', {}) || {};
        let changed = false;
        const merged = { ...persisted };
        for (const c of list) {
          if (c?.id && c?.title && merged[c.id] !== c.title) {
            merged[c.id] = c.title;
            changed = true;
          }
        }
        if (changed) {
          db.setKv('conversation_titles', merged, fetchedAt);
        }
      }
      return list;
    } catch {
      sessionsSnapshotCache = [];
      sessionsSnapshotCacheAt = Date.now();
      return [];
    } finally {
      sessionsSnapshotInFlight = null;
    }
  })();
  return sessionsSnapshotInFlight;
}

async function resolveConversationTitles(db, { forceRefresh = false } = {}) {
  const persisted = db.getKv('conversation_titles', {}) || {};
  const nowMs = Date.now();
  if (!forceRefresh && convTitlesCacheAt && nowMs - convTitlesCacheAt < TITLE_CACHE_TTL_MS) {
    return persisted;
  }
  if (hostAdapter.capabilities.livenessProbe !== 'api' || typeof hostAdapter.listSessions !== 'function') {
    return persisted;
  }
  await resolveHostSessionsSnapshot(db, { forceRefresh });
  return db.getKv('conversation_titles', {}) || persisted;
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
      const updated = await withConfigLock(async () => {
        const latestCfg = loadConfig();
        const latestAcct =
          (latestCfg.channelAccounts || []).find((a) => a.id === account.id) || account;
        const upserted = upsertChannelAccount(latestCfg, {
          ...latestAcct,
          avatarUrl: candidateUrl,
        });
        const persisted = saveConfig(upserted.config);
        return { cfg: persisted, account: upserted.account };
      });
      nextCfg = updated.cfg;
      nextAcct = updated.account;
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

// The board only needs a short local preview for its own bound channel.
// Keep files, private Slack links and unredacted message payloads out of state.
function safeChannelText(text) {
  return redactSensitiveText(text).replace(/https?:\/\/(?:files|downloads)\.slack\.com\/[^\s>|]*/gi, '[附件]');
}

function getDeskPreview(db, cfg, repo) {
  if (!repo) return null;
  const ready = cfg.subscriptions.filter(s => s.repo === repo && s.humanChannel?.enabled
    && s.humanChannel.provider && s.humanChannel.accountId && s.humanChannel.channelId);
  const sub = ready.find(s => s.role === 'control') || ready[0];
  if (!sub) return null;
  const { provider, accountId, channelId } = sub.humanChannel;
  const [row] = db.listChannelMessages({ subscriptionId: sub.id, provider, channelId, limit: 1 });
  if (!row) return null;
  const snippet = value => safeChannelText(value).replace(/https?:\/\/\S+/gi, '[链接]').replace(/\s+/g, ' ').trim();
  return {
    repo, subscriptionId: sub.id, accountId, channelId,
    sender: snippet(row.sender_name).slice(0, 36),
    text: snippet(row.text).slice(0, 100) || (row.attachments?.length ? '[附件]' : ''),
    isReply: Boolean(row.thread_id && row.thread_id !== row.message_id),
    createdAtMs: row.created_at_ms,
  };
}

function registerPullOnlyPaneOwner(
  db,
  cfg,
  { conversationId = '', workspaceContext = null, sessionRepo = '' } = {}
) {
  if (hostAdapter.capabilities.dispatchTransport !== 'pull-only') return '';
  const convId = normalizeConversationId(conversationId);
  if (!convId) return '';
  const repo = findConfiguredRepoSlug(cfg, sessionRepo || workspaceContext?.repo || '');
  if (!repo) return '';
  db.registerActivePaneOwner(repo, `conversation:${convId}`, {
    conversationId: convId,
  });
  return repo;
}

function buildUiState(
  db,
  cfg,
  {
    currentConversationId = '',
    workspaceContext = null,
    conversationTitles = null,
    sessionRepo = '',
    identifiedSession = null,
    localConversations = null,
    livenessProbe = hostAdapter.capabilities.livenessProbe,
    livenessObservations = null,
  } = {}
) {
  const nowMs = Date.now();
  registerPullOnlyPaneOwner(db, cfg, {
    conversationId: currentConversationId,
    workspaceContext,
    sessionRepo,
  });
  db.reapExpiredOccupancy(nowMs);
  const sidecar = sidecarWatch.health(db, cfg, getSidecarHealth(db, { cfg }));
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

  const taskChannelThreads = subIds.size
    ? db.listTaskChannelThreads({ limit: 500 }).filter((t) => subIds.has(t.subscription_id))
    : [];

  const rawSyncStore = db.getKv('factory_config_sync', {});
  const factoryConfigDrift = {};
  if (rawSyncStore && typeof rawSyncStore === 'object') {
    for (const repoSlug of configuredRepos) {
      if (rawSyncStore[repoSlug] && typeof rawSyncStore[repoSlug] === 'object') {
        factoryConfigDrift[repoSlug] = rawSyncStore[repoSlug];
      }
    }
  }

  const queuedBusyLogs = configuredRepos.size
    ? db.listQueuedBusyDispatches('', 200).filter((l) => configuredRepos.has(l.repo))
    : [];
  const inboxItemsForAgents = subIds.size
    ? db
        .listChannelInboxItems({
          statuses: ['pending', 'waiting_target', 'claimed', 'queued', 'started'],
          limit: 200,
        })
        .filter((i) => subIds.has(i.subscription_id))
    : [];
  const agentStates = {};
  const syncSummary = {};
  const resolvedObservations =
    livenessObservations ?? (db ? db.getKv('lease_liveness_observations', {}) : {}) ?? {};
  for (const r of cfg.repos || []) {
    const res = buildAgentStatesForRepo({
      cfg,
      repo: r.repo,
      subscriptions: cfg.subscriptions || [],
      tasks,
      occupancies,
      dispatchLogs,
      queuedBusyLogs,
      channelInboxItems: inboxItemsForAgents,
      channelCursors,
      channelRuntimeStatus,
      syncState: syncStates[r.repo],
      sidecar,
      localConversations: Array.isArray(localConversations) ? localConversations : [],
      livenessProbe,
      livenessObservations: resolvedObservations,
      nowMs,
    });
    agentStates[r.repo] = res.agents;
    syncSummary[r.repo] = res.syncSummary;
  }

  return {
    version: getPluginVersion(),
    schemaVersion: readSchemaVersion(db),
    config: cfg,
    currentConversationId,
    workspaceContext,
    sessionRepo,
    identifiedSession,
    factoryConfigDrift,
    conversationTitles: conversationTitles || db.getKv('conversation_titles', {}) || {},
    lastBindEvent: db.getKv('last_bind_event', null),
    identifiedWindow: db.getKv('identified_window', null),
    channelProviders: listChannelProviders(),
    channelAccountAvatars,
    channelCursors,
    channelRuntimeStatus,
    channelInboxSummary,
    channelPreview: getDeskPreview(db, cfg, sessionRepo),
    channelScopeGaps,
    taskChannelThreads,
    channelAppFactory: {
      slack: getSafeSlackAppFactorySummary({ db, cfg }),
    },
    channelOAuthStatus: slackOAuthManager.getStatus(),
    sidecar,
    sidecarPause: readSidecarPauseState(db),
    unconfirmedDeliveries: readUnconfirmedDeliveries(db),
    auth,
    hostInfo: buildHostInfo(hostAdapter),
    toolchain: getToolchainStatus(),
    syncStates,
    tasks,
    occupancies,
    dispatchLogs,
    pendingPaneCount,
    agentStates,
    syncSummary,
  };
}

function clearAccountRuntimeErrors(db, cfg, accountId, { channelId = '', keepRuntimeEntry = false } = {}) {
  const cleanId = String(accountId || '').trim();
  if (!cleanId || !db) return;
  const cleanChannel = String(channelId || '').trim();
  for (const sub of cfg?.subscriptions || []) {
    if (sub?.humanChannel?.accountId === cleanId) {
      if (!cleanChannel || !sub.humanChannel?.channelId || sub.humanChannel.channelId === cleanChannel) {
        db.clearChannelCursorError?.(sub.id);
      }
    }
  }
  const rt = db.getKv('channel_runtime_status', {});
  if (rt && typeof rt === 'object' && Object.prototype.hasOwnProperty.call(rt, cleanId)) {
    const entry = rt[cleanId];
    if (keepRuntimeEntry && entry && typeof entry === 'object') {
      if (entry.lastError || entry.status === 'error') {
        const nextStatus =
          entry.status === 'error'
            ? entry.transportMode === 'socket'
              ? 'connected'
              : 'polling'
            : entry.status;
        db.setKv(
          'channel_runtime_status',
          {
            ...rt,
            [cleanId]: {
              ...entry,
              status: nextStatus,
              lastError: '',
              updatedAt: Date.now(),
            },
          },
          Date.now()
        );
      }
    } else {
      const nextRt = { ...rt };
      delete nextRt[cleanId];
      db.setKv('channel_runtime_status', nextRt, Date.now());
    }
  }
}

const ACCOUNT_LIVE_FATAL_ERR_RE =
  /account_inactive|token_revoked|invalid_auth|not_authed|missing_scope/i;

function recordLiveSlackError(db, cfg, { sub = null, channelId = '', err = null } = {}) {
  const errMsg = String(err?.message || err || '').trim();
  const slackError = String(err?.slackError || '').trim();
  if (!db || !sub || !errMsg) {
    return { recorded: false, errorScope: '', slackError, errMsg };
  }
  const providerId = sub.humanChannel?.provider || 'slack';
  const targetChannel = String(channelId || sub.humanChannel?.channelId || '').trim();
  const accountId = String(sub.humanChannel?.accountId || '').trim();
  const nowMs = Date.now();
  const isChannelErr = isChannelScopedSlackError(errMsg, slackError);
  const isAccountFatal = ACCOUNT_LIVE_FATAL_ERR_RE.test(`${slackError} ${errMsg}`);

  if (isChannelErr) {
    if (targetChannel) {
      db.upsertChannelCursor(sub.id, providerId, targetChannel, {
        lastPollAt: nowMs,
        lastError: errMsg,
        nowMs,
      });
    }
    return { recorded: true, errorScope: 'channel', slackError, errMsg };
  }

  if (isAccountFatal) {
    if (targetChannel) {
      db.upsertChannelCursor(sub.id, providerId, targetChannel, {
        lastPollAt: nowMs,
        lastError: errMsg,
        nowMs,
      });
    }
    if (accountId) {
      const rt = db.getKv('channel_runtime_status', {}) || {};
      const prevEntry = rt[accountId] && typeof rt[accountId] === 'object' ? rt[accountId] : null;
      const acct = (cfg?.channelAccounts || []).find((a) => a.id === accountId) || null;
      const nextEntry = {
        ...(prevEntry || {}),
        accountId,
        provider: prevEntry?.provider || providerId,
        transportMode:
          prevEntry?.transportMode ||
          (acct?.transportMode === 'socket' ? 'socket' : 'polling'),
        status: 'error',
        lastError: errMsg,
        updatedAt: nowMs,
      };
      db.setKv('channel_runtime_status', { ...rt, [accountId]: nextEntry }, nowMs);
    }
    return { recorded: true, errorScope: 'account', slackError, errMsg };
  }

  return { recorded: false, errorScope: '', slackError, errMsg };
}

async function refreshSlackAccountScopes(cfg, accountId, provider, secret) {
  const cleanId = String(accountId || '').trim();
  if (
    !cleanId ||
    !provider ||
    provider.id !== 'slack' ||
    typeof provider.verifyCredentials !== 'function' ||
    !secret?.botToken
  ) {
    return cfg;
  }
  try {
    const verified = await provider.verifyCredentials(secret);
    const nextScopes = Array.from(
      new Set(
        (Array.isArray(verified?.scopes) ? verified.scopes : [])
          .map((s) => String(s || '').trim())
          .filter(Boolean)
      )
    );
    if (nextScopes.length === 0) {
      return cfg;
    }
    const existingAcct = (cfg?.channelAccounts || []).find((a) => a.id === cleanId);
    if (!existingAcct) return cfg;
    const prevKey = [...(existingAcct.scopes || [])].sort().join(',');
    const nextKey = [...nextScopes].sort().join(',');
    if (prevKey === nextKey) {
      return cfg;
    }
    return await withConfigLock(async () => {
      const latestCfg = loadConfig();
      const latestAcct = (latestCfg.channelAccounts || []).find((a) => a.id === cleanId);
      if (!latestAcct) return latestCfg;
      const latestPrevKey = [...(latestAcct.scopes || [])].sort().join(',');
      if (latestPrevKey === nextKey) return latestCfg;
      const { config: patchedCfg } = upsertChannelAccount(latestCfg, {
        ...latestAcct,
        scopes: nextScopes,
      });
      return saveConfig(patchedCfg);
    });
  } catch {
    return cfg;
  }
}

async function buildStateForCall(db, cfg, extra, overrides = {}) {
  const identifyNonce =
    overrides.identifyNonce !== undefined
      ? normalizeIdentifyNonce(overrides.identifyNonce)
      : normalizeIdentifyNonce(extra?._gtdIdentifyNonce || '');
  const identifiedSession =
    overrides.identifiedSession !== undefined
      ? overrides.identifiedSession
      : identifyNonce
        ? getIdentifyNonceResult(db, identifyNonce)
        : null;
  const currentConversationId =
    overrides.currentConversationId !== undefined
      ? normalizeConversationId(overrides.currentConversationId)
      : extractCallConversationId(extra) ||
        normalizeConversationId(identifiedSession?.conversationId || '');
  let workspaceContext =
    overrides.workspaceContext !== undefined
      ? overrides.workspaceContext
      : await detectWorkspaceContext(db, {
          extra,
          conversationId: currentConversationId,
          allowGlobalFallback: false,
        });
  if (!workspaceContext && identifiedSession?.localPath) {
    workspaceContext = {
      localPath: identifiedSession.localPath,
      repo: identifiedSession.repo || '',
      hasFactoryConfig: Boolean(identifiedSession.hasFactoryConfig),
      factoryConfigPath: identifiedSession.factoryConfigPath || '',
      detectedAt: Number(identifiedSession.identifiedAt || Date.now()),
    };
  }
  const sessionRepo =
    overrides.sessionRepo !== undefined
      ? overrides.sessionRepo
      : currentConversationId
        ? resolveConversationRepo(db, cfg, currentConversationId, { workspaceContext })
        : '';
  const localConversations =
    overrides.localConversations !== undefined
      ? overrides.localConversations
      : await resolveHostSessionsSnapshot(db, {
          forceRefresh: Boolean(overrides.forceRefreshSessions),
        });
  return buildUiState(db, cfg, {
    ...overrides,
    workspaceContext,
    currentConversationId,
    sessionRepo,
    identifiedSession,
    localConversations,
    livenessProbe: overrides.livenessProbe ?? hostAdapter.capabilities.livenessProbe,
  });
}

async function resolveAuthLogin(db) {
  let authLogin = db.getKv('gh_auth_cache', null)?.login || '';
  if (!authLogin) {
    try {
      const auth = await checkGhAuth();
      if (auth?.ok && auth.login) {
        authLogin = auth.login;
        db.setKv('gh_auth_cache', { ...auth, checkedAt: Date.now() }, Date.now());
      }
    } catch {
      // non-fatal
    }
  }
  return authLogin;
}

const MCP_SERVER_INSTRUCTIONS = [
  'GitHub Task Dispatch orchestrates Factory v3 role subscriptions, worker pools, and Slack control channels.',
  'The canonical GitHub Task Dispatch Agent Rules below are loaded once for this host session. Incoming messages use the compact shared envelope and do not repeat the reply contract.',
  readAgentRules(PLUGIN_ROOT),
  'When a prompt starts with `[GitHub Task Dispatch Identify]`, call MCP tool `window_handshake({ action: "identify", nonce })` preserving any provided `nonce`, reply briefly confirming identification, and never post to GitHub.',
  'When a prompt starts with `[GitHub Task Dispatch Bind]`, call MCP tool `window_handshake({ action: "bind", subscriptionId, memberId, model, nonce })` preserving provided parameters, reply briefly confirming binding, and never post to GitHub.',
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
    const db = getSharedDb();
    let cfg = loadConfig();
    cfg = await ensureSlackAccountAvatarsWarm(db, cfg).catch(() => cfg);
    const convId = extractCallConversationId(extra, args?.conversationId);
    const workspaceContext = await detectWorkspaceContext(db, {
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
    registerPullOnlyPaneOwner(db, cfg, {
      conversationId: convId,
      workspaceContext,
      sessionRepo,
    });
    const conversationTitles = await resolveConversationTitles(db);
    const state = await buildStateForCall(db, cfg, extra, {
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
      workspacePath: z.string().optional().describe('Optional local workspace directory path.'),
      host: z
        .string()
        .optional()
        .describe('Optional host adapter identifier (e.g. antigravity, claude, chatgpt, codex, mcp).'),
    },
  },
  async (args, extra) => {
    const db = getSharedDb();
    const action = args?.action === 'bind' ? 'bind' : 'identify';
    const cleanNonce = normalizeIdentifyNonce(args?.nonce || '');
    const explicitConv = normalizeConversationId(args?.conversationId || '');
    const metaConv = extractMetaConversationId(extra);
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
        ? await collectCallWorkspacePaths({ workspacePath: args?.workspacePath || '', extra })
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
        nonce: cleanNonce,
        model: args?.model,
        fallbackModels: args?.fallbackModels,
        workspacePath: args?.workspacePath || '',
        hostPaths,
        host: detectedHost,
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
      nonce: cleanNonce,
      workspacePath: args?.workspacePath || '',
      hostPaths,
      host: detectedHost,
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
    inputSchema: {
      conversationId: z.string().optional(),
      identifyNonce: z.string().optional(),
      workspacePath: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    let cfg = loadConfig();
    cfg = await ensureSlackAccountAvatarsWarm(db, cfg).catch(() => cfg);
    const identifyNonce = normalizeIdentifyNonce(
      args?.identifyNonce || extra?._gtdIdentifyNonce || ''
    );
    const identifiedSession = identifyNonce ? getIdentifyNonceResult(db, identifyNonce) : null;
    const convId =
      extractCallConversationId(extra, args?.conversationId) ||
      normalizeConversationId(identifiedSession?.conversationId || '');
    const workspaceContext = await detectWorkspaceContext(db, {
      workspacePath: args?.workspacePath || '',
      extra,
      conversationId: convId,
      allowGlobalFallback: false,
    });
    const conversationTitles = await resolveConversationTitles(db);
    return jsonToolResponse(
      await buildStateForCall(db, cfg, extra, {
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

async function resolvePullOnlyPaneCall(db, cfg, args, extra) {
  const { convId } = resolveCallConversationIdentity(db, extra);
  const workspaceContext = await detectWorkspaceContext(db, {
    workspacePath: args?.workspacePath || '',
    extra,
    conversationId: convId,
    allowGlobalFallback: false,
  });
  const sessionRepo = convId
    ? resolveConversationRepo(db, cfg, convId, { workspaceContext })
    : '';
  const requestedRepo = args?.repo ? findConfiguredRepoSlug(cfg, args.repo) : '';
  const boundRepo = findConfiguredRepoSlug(cfg, sessionRepo || workspaceContext?.repo || '');
  const repoMismatch = Boolean(requestedRepo && boundRepo && requestedRepo !== boundRepo);
  const currentRepo = requestedRepo || boundRepo;
  return { convId, workspaceContext, sessionRepo, repo: currentRepo, boundRepo, repoMismatch };
}

registerUiAction(
  'ui_heartbeat',
  {
    title: 'UI Pane Heartbeat',
    description: 'App-only active pane heartbeat for pull-only hosts.',
    inputSchema: {
      repo: z.string().optional(),
      workspacePath: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const pane = await resolvePullOnlyPaneCall(db, cfg, args, extra);
    const registeredRepo = registerPullOnlyPaneOwner(db, cfg, {
      conversationId: pane.convId,
      workspaceContext: pane.workspaceContext,
      sessionRepo: pane.repo || pane.sessionRepo,
    });
    return jsonToolResponse({
      ok: Boolean(registeredRepo),
      repo: registeredRepo || pane.repo,
      conversationId: pane.convId,
      pendingPaneCount: db.countPendingPaneDispatches(),
    });
  }
);

registerUiAction(
  'ui_claim_pending_dispatch',
  {
    title: 'UI Claim Pending Pane Dispatch',
    description: 'App-only atomic claim of the next pull-only pane dispatch.',
    inputSchema: {
      repo: z.string().optional(),
      workspacePath: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const pane = await resolvePullOnlyPaneCall(db, cfg, args, extra);
    if (hostAdapter.capabilities.dispatchTransport !== 'pull-only') {
      return jsonToolResponse({ ok: false, reason: 'host_does_not_use_pull_only', dispatches: [] });
    }
    if (pane.repoMismatch) {
      return jsonToolResponse({ ok: false, reason: 'repo_mismatch', dispatches: [] });
    }
    if (!pane.convId || !pane.repo) {
      return jsonToolResponse({
        ok: false,
        reason: !pane.convId ? 'missing_conversation' : 'missing_repo_binding',
        dispatches: [],
      });
    }

    registerPullOnlyPaneOwner(db, cfg, {
      conversationId: pane.convId,
      workspaceContext: pane.workspaceContext,
      sessionRepo: pane.repo,
    });
    const row = db.claimPendingPaneDispatch({
      repo: pane.repo,
      conversationId: pane.convId,
      paneId: `conversation:${pane.convId}`,
    });
    if (!row) {
      return jsonToolResponse({
        ok: true,
        repo: pane.repo,
        conversationId: pane.convId,
        dispatches: [],
        pendingPaneCount: db.countPendingPaneDispatches(),
      });
    }

    return jsonToolResponse({
      ok: true,
      repo: pane.repo,
      conversationId: pane.convId,
      dispatches: [
        {
          eventKey: row.event_key,
          deliveryId: row.delivery_id,
          repo: row.repo,
          unit: row.unit,
          slot: row.slot,
          routeMode: row.route_mode,
          prompt: safeChannelText(row.prompt_preview || ''),
          createdAt: row.created_at,
        },
      ],
      pendingPaneCount: db.countPendingPaneDispatches(),
    });
  }
);

registerUiAction(
  'ui_complete_pending_dispatch',
  {
    title: 'UI Complete Pending Pane Dispatch',
    description: 'App-only acknowledgement or rollback for a pane injection.',
    inputSchema: {
      eventKey: z.string().min(1),
      success: z.boolean(),
      detail: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const result = db.settlePendingPaneDispatch({
      eventKey: args.eventKey,
      conversationId: resolveCallConversationIdentity(db, extra).convId,
      success: Boolean(args.success),
      detail: args.detail || '',
    });
    return jsonToolResponse({
      ok: Boolean(result),
      status: result?.status || '',
      eventKey: args.eventKey,
      pendingPaneCount: db.countPendingPaneDispatches(),
    });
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
    const rawRepo = String(args?.repo || '').trim();
    let slug = '';
    if (rawRepo) {
      slug = normalizeRepoSlug(rawRepo);
      if (!slug) {
        throw new Error(`Invalid repository slug (expected owner/name): ${args.repo}`);
      }
    }
    const res = slug
      ? await syncRepo(
          db,
          cfg.repos.find((r) => r.repo === slug) || { repo: slug },
          { forceFull: true }
        )
      : await runTickOnce(db, cfg);
    const latestCfg = loadConfig();
    return jsonToolResponse({
      syncResult: res,
      state: await buildStateForCall(db, latestCfg, extra),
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
    }
    const slug = normalizeRepoSlug(args.repo);
    const { localPath } = await resolveLocalPathForRepo(db, cfg, slug, {
      explicitLocalPath: args?.localPath || '',
      extra,
    });
    const res = await withConfigLock(
      async () => {
        const currentCfg = loadConfig();
        return connectRepoSmart(db, currentCfg, {
          repo: args.repo,
          localPath,
          sync: true,
        });
      },
      { timeoutMs: 15_000 }
    );
    if (res?.repo?.repo) {
      const { convId: callerConvId } = resolveCallConversationIdentity(db, extra);
      if (callerConvId) {
        setConversationRepoBinding(db, callerConvId, res.repo.repo);
      }
    }
    const latestCfg = loadConfig();
    return jsonToolResponse({
      connectResult: res,
      state: await buildStateForCall(db, latestCfg, extra),
    });
  }
);

registerUiAction(
  'ui_import_factory',
  {
    title: 'UI Import Factory Config',
    description: 'App-only factory/config.json importer.',
    inputSchema: {
      localPath: z.string().optional(),
      repo: z.string().optional(),
      dryRun: z.boolean().optional(),
      syncMissingLabels: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    let effectivePath = String(args?.localPath || '').trim();
    const rawRepo = String(args?.repo || '').trim();
    const slug = rawRepo ? normalizeRepoSlug(rawRepo) : '';
    if (rawRepo && !slug) {
      throw new Error(`Invalid repository slug: ${args.repo}`);
    }
    if (!effectivePath && slug) {
      const resolved = await resolveLocalPathForRepo(db, cfg, slug, { extra });
      if (resolved?.localPath) {
        effectivePath = resolved.localPath;
      }
    }
    const dryRun = Boolean(args?.dryRun);
    const res = dryRun
      ? await importFactoryConfig(cfg, {
          localPath: effectivePath,
          repo: slug || '',
          dryRun: true,
        })
      : await withConfigLock(async () => {
          const currentCfg = loadConfig();
          return importFactoryConfig(currentCfg, {
            localPath: effectivePath,
            repo: slug || '',
            dryRun: false,
          });
        });
    let labelSyncResult = null;
    let labelSyncWarning = '';
    if (!dryRun && res?.applied && res?.repo?.repo) {
      if (res?.repo?.localPath) {
        rememberRepoLocalPath(db, res.repo.repo, res.repo.localPath);
      }
      if (res?.configHash) {
        recordFactoryConfigSyncBaseline(db, res.repo.repo, {
          configHash: res.configHash,
          source: res.configSource || 'local',
        });
      }
      if (args?.syncMissingLabels !== false && Array.isArray(res.declaredLabels) && res.declaredLabels.length > 0) {
        try {
          labelSyncResult = await syncMissingRepoLabels(res.repo.repo, {
            labels: res.declaredLabels,
            dryRun: false,
          });
        } catch (err) {
          labelSyncWarning = String(err?.stderr || err?.message || err || '同步缺失标签失败').trim();
        }
      }
    }
    const latestCfg = dryRun ? res.config || cfg : loadConfig();
    return jsonToolResponse({
      importResult: res,
      labelSyncResult,
      labelSyncWarning,
      state: await buildStateForCall(db, latestCfg, extra),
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
    const { saved, savedRepo } = await withConfigLock(async () => {
      const cfg = loadConfig();
      const { config: nextCfg, repo } = upsertRepo(cfg, {
        ...args,
        ...localPathPatch,
      });
      return { saved: saveConfig(nextCfg), savedRepo: repo };
    });
    if (savedRepo?.localPath) {
      rememberRepoLocalPath(db, savedRepo.repo, savedRepo.localPath);
    }
    return jsonToolResponse({
      state: await buildStateForCall(db, saved, extra),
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
    const { saved, removed, removedRepo, removedSubIds } = await withConfigLock(async () => {
      const cfg = loadConfig();
      const { config: nextCfg, removed: didRemove, removedRepo: delRepo } = removeRepo(cfg, args.repo);
      const oldSubIds = didRemove && delRepo
        ? cfg.subscriptions.filter((s) => s.repo === delRepo).map((s) => s.id)
        : [];
      const persisted = didRemove ? saveConfig(nextCfg) : cfg;
      return { saved: persisted, removed: didRemove, removedRepo: delRepo, removedSubIds: oldSubIds };
    });
    if (removed && removedRepo) {
      db.deleteRepoData(removedRepo, { subscriptionIds: removedSubIds });
      clearConversationRepoBindingsForRepo(db, removedRepo);
      const syncStore = db.getKv('factory_config_sync', {});
      if (syncStore && typeof syncStore === 'object' && Object.prototype.hasOwnProperty.call(syncStore, removedRepo)) {
        const nextStore = { ...syncStore };
        delete nextStore[removedRepo];
        db.setKv('factory_config_sync', nextStore, Date.now());
      }
    }
    return jsonToolResponse({ state: await buildStateForCall(db, saved, extra) });
  }
);

registerUiAction(
  'ui_bind_conversation_repo',
  {
    title: 'UI Bind Conversation Repository',
    description:
      'App-only helper to associate the active conversation with an already-configured repository.',
    inputSchema: {
      repo: z.string(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const canonicalSlug = findConfiguredRepoSlug(cfg, args.repo);
    if (!canonicalSlug) {
      throw new Error(`Repository not configured: ${args.repo}`);
    }
    const { convId, identifyNonce, identifiedSession } = resolveCallConversationIdentity(
      db,
      extra,
      args.conversationId
    );
    if (!convId) {
      throw new Error('No conversationId available to bind repository');
    }
    setConversationRepoBinding(db, convId, canonicalSlug);
    return jsonToolResponse({
      sessionRepo: canonicalSlug,
      state: await buildStateForCall(db, cfg, extra, {
        currentConversationId: convId,
        sessionRepo: canonicalSlug,
        identifyNonce,
        identifiedSession,
      }),
    });
  }
);

registerUiAction(
  'ui_unbind_conversation_repo',
  {
    title: 'UI Unbind Conversation Repository',
    description:
      'App-only helper to clear the active conversation repository association without deleting global repo config.',
    inputSchema: {
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const { convId, identifyNonce, identifiedSession } = resolveCallConversationIdentity(
      db,
      extra,
      args.conversationId
    );
    if (!convId) {
      throw new Error('No conversationId available to unbind repository');
    }
    const cleared = clearConversationRepoBinding(db, convId);
    return jsonToolResponse({
      cleared,
      state: await buildStateForCall(db, cfg, extra, {
        currentConversationId: convId,
        sessionRepo: '',
        identifyNonce,
        identifiedSession,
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
    const slug = normalizeRepoSlug(args.repo);
    const authLogin = await resolveAuthLogin(db);
    const { localPath } = await resolveLocalPathForRepo(db, cfg, slug, { extra });
    const { res, prevSubIds } = await withConfigLock(async () => {
      const currentCfg = loadConfig();
      const oldSubIds = (currentCfg.subscriptions || [])
        .filter((s) => s.repo === slug)
        .map((s) => s.id);
      const applied = applyRepoPreset(currentCfg, {
        repo: args.repo,
        preset: args.preset,
        localPath,
        authLogin,
        replaceExisting: Boolean(args.replaceExisting),
      });
      return { res: applied, prevSubIds: oldSubIds };
    });
    if (args.replaceExisting) {
      for (const oldSubId of prevSubIds) {
        db.deleteSubscriptionData(oldSubId);
      }
    }
    const latestCfg = loadConfig();
    return jsonToolResponse({
      presetResult: {
        preset: res.preset,
        repo: res.repo,
        subscriptions: res.subscriptions,
      },
      state: await buildStateForCall(db, latestCfg, extra),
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
      createGithubProject: z.boolean().optional(),
      githubProjectTitle: z.string().optional(),
      includeClosedProjectItems: z.boolean().optional(),
      dryRun: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const { convId: callerConvId } = resolveCallConversationIdentity(db, extra);
    let workspaceContext = await detectWorkspaceContext(db, {
      extra,
      conversationId: callerConvId,
      allowGlobalFallback: false,
    });
    const slug = normalizeRepoSlug(args.repo);
    const { localPath: resolvedLocalPath, autoDetected } = await resolveLocalPathForRepo(
      db,
      cfg,
      slug,
      { explicitLocalPath: args?.localPath || '', extra }
    );
    const authLogin = await resolveAuthLogin(db);
    const dryRun = Boolean(args.dryRun);
    const createGithubProject = Boolean(args.createGithubProject);

    let res;
    let prevSubIds = [];
    if (dryRun) {
      res = await initFactoryRepository(cfg, {
        repo: args.repo,
        localPath: resolvedLocalPath,
        authLogin,
        syncLabels: args.syncLabels !== false,
        writeScaffold: args.writeScaffold !== false,
        overwrite: Boolean(args.overwrite),
        applySubscriptions: args.applySubscriptions !== false,
        replaceExisting: Boolean(args.replaceExisting),
        createGithubProject,
        githubProjectTitle: args.githubProjectTitle || '',
        dryRun: true,
      });
    } else {
      const locked = await withConfigLock(
        async () => {
          const currentCfg = loadConfig();
          const oldSubIds = (currentCfg.subscriptions || [])
            .filter((s) => s.repo === slug)
            .map((s) => s.id);
          const initRes = await initFactoryRepository(currentCfg, {
            repo: args.repo,
            localPath: resolvedLocalPath,
            authLogin,
            syncLabels: args.syncLabels !== false,
            writeScaffold: args.writeScaffold !== false,
            overwrite: Boolean(args.overwrite),
            applySubscriptions: args.applySubscriptions !== false,
            replaceExisting: Boolean(args.replaceExisting),
            createGithubProject: false,
            dryRun: false,
          });
          return { initRes, oldSubIds };
        },
        { timeoutMs: 15_000 }
      );
      res = locked.initRes;
      prevSubIds = locked.oldSubIds;

      if (createGithubProject) {
        if (!Array.isArray(res.warnings)) res.warnings = [];
        try {
          const currentRepo = (loadConfig().repos || []).find((r) => r.repo === slug) || null;
          const projectRes = await ensureRepoGithubProject({
            repo: slug,
            mode: 'factory-v3',
            title: args.githubProjectTitle || '',
            existingProject: currentRepo?.githubProject || null,
          });
          if (projectRes?.ok && projectRes.project) {
            await withConfigLock(
              async () => {
                const latest = loadConfig();
                const { config: patched } = upsertRepo(latest, {
                  repo: slug,
                  githubProject: projectRes.project,
                });
                saveConfig(patched);
              },
              { timeoutMs: 10_000 }
            );
            const items = listRepoItemsForProjectSync(db, slug, {
              includeClosed: Boolean(args.includeClosedProjectItems),
            });
            let importResult = null;
            if (items.length > 0) {
              importResult = await importRepoItemsToProject({
                repo: slug,
                project: projectRes.project,
                items,
                mode: 'factory-v3',
                includeClosed: Boolean(args.includeClosedProjectItems),
              });
              if (Array.isArray(importResult?.warnings) && importResult.warnings.length > 0) {
                res.warnings.push(
                  `部分任务同步到 GitHub 看板失败: ${importResult.warnings.slice(0, 3).join('; ')}`
                );
              }
            }
            res.githubProjectResult = { ...projectRes, importResult };
          } else {
            const hint = projectRes?.hint || MISSING_PROJECT_SCOPE_HINT;
            const reasonText = projectRes?.error || '未获得 project 权限或看板创建失败';
            res.warnings.push(`已跳过 GitHub Projects 看板创建（${reasonText}；可执行 ${hint}）`);
            res.githubProjectResult = projectRes || {
              ok: false,
              skipped: true,
              reason: 'github_project_error',
              hint,
            };
          }
        } catch (projErr) {
          const msg = redactSensitiveText(
            String(projErr?.stderr || projErr?.message || projErr || 'GitHub Project setup failed')
          ).trim();
          res.warnings.push(`已跳过 GitHub Projects 看板创建（${msg}；可执行 ${MISSING_PROJECT_SCOPE_HINT}）`);
          res.githubProjectResult = {
            ok: false,
            skipped: true,
            reason: 'github_project_error',
            hint: MISSING_PROJECT_SCOPE_HINT,
            error: msg,
          };
        }
      }
    }
    res.autoDetected = autoDetected;

    if (!dryRun && res.localPath) {
      rememberRepoLocalPath(db, slug, res.localPath);
      const localCfgPath = path.join(path.resolve(res.localPath), 'factory', 'config.json');
      if (fs.existsSync(localCfgPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(localCfgPath, 'utf8'));
          const configHash = computeFactoryConfigHash(parsed);
          if (configHash) {
            recordFactoryConfigSyncBaseline(db, slug, { configHash, source: 'local' });
          }
        } catch {
          // non-fatal
        }
      }
      if (workspaceContext?.repo === res.repo) {
        workspaceContext = await detectWorkspaceContext(db, {
          workspacePath: res.localPath,
          extra,
          conversationId: callerConvId,
          allowGlobalFallback: false,
        });
      }
    }

    if (!dryRun && args.replaceExisting) {
      for (const oldSubId of prevSubIds) {
        db.deleteSubscriptionData(oldSubId);
      }
    }
    const latestCfg = dryRun ? res.config || cfg : loadConfig();
    return jsonToolResponse({
      initResult: res,
      state: await buildStateForCall(db, latestCfg, extra, { workspaceContext }),
    });
  }
);

function listRepoItemsForProjectSync(db, repoSlug, { includeClosed = false, maxClosed = 20 } = {}) {
  const openItems = db.listRepoItems({ repo: repoSlug, state: 'open', limit: 250 });
  if (!includeClosed) return openItems;
  const closedLimit = Math.max(1, Math.min(100, Number(maxClosed) || 20));
  const closedItems = db.listRepoItems({ repo: repoSlug, state: 'closed', limit: closedLimit });
  return [...openItems, ...closedItems];
}

registerUiAction(
  'ui_setup_github_project',
  {
    title: 'UI Setup GitHub Project',
    description: 'App-only one-way GitHub Projects v2 board creator and item syncer.',
    inputSchema: {
      repo: z.string(),
      mode: z.enum(['factory-v3', 'simple']).optional(),
      title: z.string().optional(),
      syncItems: z.boolean().optional(),
      includeClosed: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const slug = normalizeRepoSlug(args.repo);
    if (!slug) {
      throw new Error(`Invalid repository slug: ${args.repo}`);
    }
    const db = getSharedDb();
    const cfg = loadConfig();
    const existingRepo = (cfg.repos || []).find((r) => r.repo === slug) || null;
    const repoSubs = (cfg.subscriptions || []).filter((s) => s.repo === slug);
    const inferredMode =
      repoSubs.length > 0 && repoSubs.every((s) => s.rules?.matchAllOpen)
        ? 'simple'
        : 'factory-v3';
    const mode = args.mode || existingRepo?.githubProject?.mode || inferredMode;

    const projectRes = await ensureRepoGithubProject({
      repo: slug,
      mode,
      title: args.title || '',
      existingProject: existingRepo?.githubProject || null,
    });

    if (!projectRes?.ok || !projectRes.project) {
      return jsonToolResponse({
        ok: false,
        skipped: Boolean(projectRes?.skipped ?? true),
        reason: projectRes?.reason || 'github_project_error',
        hint: projectRes?.hint || MISSING_PROJECT_SCOPE_HINT,
        error: projectRes?.error || '创建或同步 GitHub Projects 看板失败',
        projectResult: projectRes,
        state: await buildStateForCall(db, cfg, extra),
      });
    }

    const savedCfg = await withConfigLock(
      async () => {
        const latest = loadConfig();
        const { config: patched } = upsertRepo(latest, {
          repo: slug,
          githubProject: projectRes.project,
        });
        return saveConfig(patched);
      },
      { timeoutMs: 10_000 }
    );

    let importResult = null;
    if (args.syncItems !== false) {
      let items = listRepoItemsForProjectSync(db, slug, {
        includeClosed: Boolean(args.includeClosed),
      });
      if (items.length === 0) {
        const savedRepo = (savedCfg.repos || []).find((r) => r.repo === slug);
        if (savedRepo) {
          await syncRepo(db, savedRepo, { skipDetails: true }).catch(() => {});
          items = listRepoItemsForProjectSync(db, slug, {
            includeClosed: Boolean(args.includeClosed),
          });
        }
      }
      importResult = await importRepoItemsToProject({
        repo: slug,
        project: projectRes.project,
        items,
        mode,
        includeClosed: Boolean(args.includeClosed),
      });
    }

    const latestCfg = loadConfig();
    return jsonToolResponse({
      ok: true,
      skipped: false,
      projectResult: projectRes,
      project: projectRes.project,
      importResult,
      hint: projectRes.hint,
      state: await buildStateForCall(db, latestCfg, extra),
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
    description: 'App-only subscription upsert with optional additive label sync.',
    inputSchema: {
      subscription: z.record(z.string(), z.any()),
      syncMissingLabels: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const { saved, subscription } = await withConfigLock(async () => {
      const cfg = loadConfig();
      const { config: nextCfg, subscription: nextSub } = upsertSubscription(cfg, args.subscription, {
        ensureUniqueId: !args.subscription?.id,
      });
      return { saved: saveConfig(nextCfg), subscription: nextSub };
    });
    let labelSyncResult = null;
    let labelSyncWarning = '';
    if (args?.syncMissingLabels !== false && subscription?.repo) {
      try {
        const res = await ensureSubscriptionLabelsSynced(subscription.repo, subscription);
        if (!res?.skipped) {
          labelSyncResult = res;
        }
      } catch (err) {
        labelSyncWarning = String(err?.stderr || err?.message || err || '自动补齐 GitHub 标签失败').trim();
      }
    }
    return jsonToolResponse({
      subscription,
      labelSyncResult,
      labelSyncWarning,
      state: await buildStateForCall(db, saved, extra),
    });
  }
);

registerUiAction(
  'ui_list_repo_labels',
  {
    title: 'UI List Repository Labels',
    description: 'App-only repository GitHub labels fetcher for rule autocomplete.',
    inputSchema: { repo: z.string() },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const slug = normalizeRepoSlug(args.repo);
    if (!slug) {
      throw new Error(`Invalid repository slug: ${args.repo}`);
    }
    try {
      const labels = await listRepoLabels(slug);
      return jsonToolResponse({ repo: slug, labels, error: '' });
    } catch (err) {
      return jsonToolResponse({
        repo: slug,
        labels: [],
        error: String(err?.stderr || err?.message || err || '获取仓库标签失败').trim(),
      });
    }
  }
);

registerUiAction(
  'ui_sync_repo_labels',
  {
    title: 'UI Sync Repository Missing Labels',
    description: 'App-only additive sync for missing workflow and role labels.',
    inputSchema: {
      repo: z.string(),
      labels: z.array(z.string()).optional(),
      includeStandard: z.boolean().optional(),
      dryRun: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const labelSyncResult = await opSyncLabels(db, cfg, {
      repo: args.repo,
      labels: args.labels || [],
      includeStandard: Boolean(args.includeStandard),
      dryRun: Boolean(args.dryRun),
    });
    const latestCfg = loadConfig();
    return jsonToolResponse({
      labelSyncResult,
      state: await buildStateForCall(db, latestCfg, extra),
    });
  }
);

registerUiAction(
  'ui_get_label_workflow_template',
  {
    title: 'UI Get Label Sync Workflow Template',
    description: 'App-only generator for optional GitHub Actions additive label-sync YAML.',
    inputSchema: { repo: z.string().optional() },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const cfg = loadConfig();
    const slug = args?.repo ? normalizeRepoSlug(args.repo) : '';
    const repoEntry = slug ? (cfg.repos || []).find((r) => r.repo === slug) : null;
    return jsonToolResponse(
      opFactoryLabelWorkflowTemplate({
        factoryConfigPath: repoEntry?.factoryConfigPath || 'factory/config.json',
      })
    );
  }
);

registerUiAction(
  'ui_dismiss_factory_drift',
  {
    title: 'UI Dismiss Factory Config Drift Banner',
    description: 'App-only dismissal for remote or local factory/config.json update alerts.',
    inputSchema: {
      repo: z.string(),
      hash: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const slug = normalizeRepoSlug(args.repo);
    if (!slug) {
      throw new Error(`Invalid repository slug: ${args.repo}`);
    }
    const store = db.getKv('factory_config_sync', {});
    if (store && typeof store === 'object' && store[slug]) {
      const prev = store[slug];
      const dismissedHash = String(args.hash || prev.latestHash || '').trim();
      db.setKv(
        'factory_config_sync',
        {
          ...store,
          [slug]: {
            ...prev,
            dismissedHash,
            hasUpdate: false,
          },
        },
        Date.now()
      );
    }
    return jsonToolResponse({
      state: await buildStateForCall(db, cfg, extra),
    });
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
  async (args, extra) => {
    const db = getSharedDb();
    const { saved, removed } = await withConfigLock(async () => {
      const cfg = loadConfig();
      const res = removeSubscription(cfg, args.subscriptionId);
      return {
        saved: res.removed ? saveConfig(res.config) : cfg,
        removed: res.removed,
      };
    });
    if (removed) {
      db.deleteSubscriptionData(args.subscriptionId);
    }
    return jsonToolResponse({ state: await buildStateForCall(db, saved, extra) });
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
      fallbackModels: z.array(z.string()).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const { convId: callerConvId } = resolveCallConversationIdentity(db, extra);
    const workspaceContext = await detectWorkspaceContext(db, {
      extra,
      conversationId: callerConvId,
      allowGlobalFallback: false,
    });
    const windowMode = args?.windowMode || '';
    const convId =
      windowMode === 'ephemeral'
        ? ''
        : extractCallConversationId(extra, args.conversationId) ||
          (!args?.conversationId ? callerConvId : '');
    if (windowMode !== 'ephemeral' && !convId) {
      throw new Error('No conversationId available to bind');
    }
    const { saved, res } = await withConfigLock(async () => {
      const cfg = loadConfig();
      const bound = bindConversation(cfg, {
        subscriptionId: args.subscriptionId,
        memberId: args.memberId || '',
        conversationId: convId,
        windowMode,
        model: args.model,
        fallbackModels: args.fallbackModels,
      });
      return { saved: saveConfig(bound.config), res: bound };
    });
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
    if (windowMode !== 'ephemeral' && convId) {
      setConversationRepoBinding(db, convId, res.subscription.repo, { nowMs: boundAt });
      if (!args?.conversationId) {
        db.setKv('identified_window', { conversationId: convId, identifiedAt: boundAt }, boundAt);
      }
    }
    if (saved.dispatchEnabled === true && res.subscription.role === 'control' && (windowMode === 'ephemeral' || Boolean(convId))) {
      await drainChannelInbox(db, saved, { subscriptionId: res.subscription.id }).catch(() => {});
    }
    const latestCfg = loadConfig();
    const conversationTitles = await resolveConversationTitles(db);
    return jsonToolResponse({
      boundConversationId: convId,
      displaced: res.displaced || [],
      state: await buildStateForCall(db, latestCfg, extra, {
        currentConversationId: callerConvId,
        workspaceContext,
        conversationTitles,
      }),
    });
  }
);

registerUiAction(
  'ui_list_conversations',
  {
    title: 'UI List Host Conversations',
    description: 'App-only local host conversation list reader.',
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    if (hostAdapter.capabilities.livenessProbe !== 'api' || typeof hostAdapter.listSessions !== 'function') {
      return jsonToolResponse({ available: false, conversations: [] });
    }
    const res = await hostAdapter.listSessions({ pageSize: 30, env: process.env });
    return jsonToolResponse({
      available: Boolean(res?.available),
      conversations: Array.isArray(res?.sessions) ? res.sessions : [],
    });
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
  async (args, extra) => {
    const db = getSharedDb();
    const saved = await withConfigLock(async () => {
      const cfg = loadConfig();
      return saveConfig({
        ...cfg,
        ...(args.dispatchEnabled !== undefined ? { dispatchEnabled: args.dispatchEnabled } : {}),
        ...(args.pollIntervalSec !== undefined ? { pollIntervalSec: args.pollIntervalSec } : {}),
        ...(args.channelPollIntervalSec !== undefined
          ? { channelPollIntervalSec: args.channelPollIntervalSec }
          : {}),
      });
    });
    if (args.dispatchEnabled === true) void sidecarWatch.check();
    return jsonToolResponse({ state: await buildStateForCall(db, saved, extra) });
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
  async (args, extra) => {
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
    const latestCfg = loadConfig();
    return jsonToolResponse({
      triggerResult: res,
      state: await buildStateForCall(db, latestCfg, extra),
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
  async (args, extra) => {
    const db = getSharedDb();
    const released = db.releaseOccupancy({
      repo: args?.repo || '',
      number: args?.number,
      subscriptionId: args?.subscriptionId || '',
      memberId: args?.memberId || '',
      slot: args?.slot || '',
    });
    const cfg = loadConfig();
    return jsonToolResponse({
      released,
      state: await buildStateForCall(db, cfg, extra),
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
  async (args, extra) => {
    const slug = normalizeRepoSlug(args.repo);
    const num = Number(args.number);
    const comment = await postGitHubComment(slug, num, args.body);
    const db = getSharedDb();
    let syncWarning = '';
    try {
      await syncSingleTask(db, slug, num);
    } catch (err) {
      syncWarning = String(err?.message || err || 'Sync after comment failed');
    }
    const item = db.getRepoItem(slug, num);
    const events = db.listRepoEvents(slug, num);
    const latestCfg = loadConfig();
    return jsonToolResponse({
      posted: true,
      commentId: comment.id,
      item,
      events,
      syncWarning,
      state: await buildStateForCall(db, latestCfg, extra),
    });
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

async function startManagedSidecar(db, manual = false) {
  if (
    hostAdapter.capabilities.sidecarHost !== 'managed-child' ||
    hostAdapter.capabilities.sidecarControl !== 'panel-managed'
  ) {
    throw new Error('当前宿主不支持从面板启动 Sidecar。');
  }
  if (manual) setSidecarPaused(getDataDir(), false);
  const { lockPath } = await ensureManagedSidecarRunning({
    dataDir: getDataDir(),
    hostId: hostAdapter.id,
    daemonScript: path.join(PLUGIN_ROOT, 'src/sidecar/daemon.mjs'),
  });
  // Two panels can race to start. Only the lock owner's heartbeat confirms readiness.
  const deadline = Date.now() + SIDECAR_BOOT_MS;
  const cfg = loadConfig();
  do {
    const owner = readSidecarLockMetadata(lockPath);
    const health = getSidecarHealth(db, { cfg });
    if (owner?.pid && health.running && health.pid === owner.pid) return;
    await delay(50);
  } while (Date.now() < deadline);
  throw new Error('未收到 Sidecar 启动心跳，请检查当前宿主的 Sidecar 状态。');
}

registerUiAction(
  'ui_check_health',
  {
    title: 'UI Check Runtime Health',
    description: 'Check GitHub auth and Sidecar health, optionally starting the panel-managed Sidecar on request.',
    inputSchema: { startSidecar: z.boolean().optional() },
    _meta: APP_ONLY_META,
  },
  async ({ startSidecar }, extra) => {
    const db = getSharedDb();
    if (startSidecar) await startManagedSidecar(db, true);
    const nowMs = Date.now();
    const auth = await checkGhAuth();
    db.setKv('gh_auth_cache', { ...auth, checkedAt: nowMs }, nowMs);
    const latestCfg = loadConfig();
    const sidecar = getSidecarHealth(db, { cfg: latestCfg });
    const conversationTitles = await resolveConversationTitles(db);
    return jsonToolResponse({
      schemaVersion: readSchemaVersion(db),
      sidecar,
      sidecarPause: readSidecarPauseState(db),
      unconfirmedDeliveries: readUnconfirmedDeliveries(db),
      auth,
      state: await buildStateForCall(db, latestCfg, extra, { conversationTitles }),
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
      credentials: z.record(z.string(), z.string()).optional(),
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

    let effectiveTransportMode =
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
    let effectiveAppToken = String(mergedCreds.appToken || '').trim();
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
    if (
      effectiveTransportMode === 'socket' &&
      typeof provider.openSocketConnection === 'function'
    ) {
      await provider.openSocketConnection({ appToken: effectiveAppToken });
    }
    const explicitAppId = String(args.appId || '').trim();
    const incomingBotToken = String(incomingCreds.botToken || '').trim();
    const botTokenChanged =
      Boolean(incomingBotToken) &&
      incomingBotToken !== String(existingSecret?.botToken || '').trim();
    let cleanAppId = explicitAppId
      ? explicitAppId
      : botTokenChanged
        ? ''
        : String(existingAccount?.appId || existingSecret.appId || '').trim();
    if (
      provider.id === 'slack' &&
      (!cleanAppId || (botTokenChanged && !explicitAppId)) &&
      effectiveBotToken
    ) {
      const discovered = await discoverSlackBotAppIdResult({
        botToken: effectiveBotToken,
        botId: verified.botId,
        appId: '',
      }).catch(() => ({ appId: '' }));
      cleanAppId = String(discovered?.appId || '').trim();
    }
    if (cleanAppId) {
      mergedCreds.appId = cleanAppId;
    } else {
      delete mergedCreds.appId;
    }

    const matchedByBot = !requestedId
      ? findMatchingChannelAccount(cfg, {
          provider: provider.id,
          workspaceId: verified.workspaceId || '',
          botId: verified.botId || '',
          appId: cleanAppId,
        })
      : null;
    const effectiveExisting = existingAccount || matchedByBot || null;
    if (provider.id === 'slack' && effectiveExisting?.workspaceId &&
        slackTeamId(effectiveExisting.workspaceId) !== slackTeamId(verified.workspaceId)) {
      throw new Error('该 Bot 属于其他 Slack 工作区，请单独接入，原有绑定已保留');
    }
    const deduplicated = Boolean(!requestedId && matchedByBot);
    const recordId =
      requestedId || matchedByBot?.id || `chacct:${provider.id}:${randomUUID().slice(0, 8)}`;

    const hasIncomingAppTokenKey = Object.prototype.hasOwnProperty.call(incomingCreds, 'appToken');
    if (deduplicated) {
      const dedupSecret = getChannelSecret(recordId) || {};
      const preservedAppToken = String(dedupSecret.appToken || '').trim();
      if (
        !args.transportMode &&
        matchedByBot?.transportMode === 'socket' &&
        !hasIncomingAppTokenKey &&
        preservedAppToken
      ) {
        effectiveTransportMode = 'socket';
      }
      for (const [k, v] of Object.entries(dedupSecret)) {
        if (
          k === 'updatedAt' ||
          k === 'botToken' ||
          k === 'appId' ||
          v === undefined ||
          v === null
        ) {
          continue;
        }
        if (k === 'appToken') {
          if (
            !hasIncomingAppTokenKey &&
            effectiveTransportMode === 'socket' &&
            preservedAppToken &&
            !mergedCreds.appToken
          ) {
            mergedCreds.appToken = preservedAppToken;
          }
          continue;
        }
        const trimmed = String(v).trim();
        if (trimmed && !mergedCreds[k]) {
          mergedCreds[k] = trimmed;
        }
      }
    }

    const botChanged = Boolean(
      existingAccount &&
        ((verified.botId && existingAccount.botId !== verified.botId) ||
          (verified.accountId && existingAccount.accountId !== verified.accountId))
    );

    let pendingBotName = '';
    if (cleanAppId && provider.id === 'slack') {
      const pendingKey = `${SLACK_PENDING_APP_PREFIX}${cleanAppId}`;
      const pendingApp = getChannelSecret(pendingKey);
      if (pendingApp?.teamId && slackTeamId(pendingApp.teamId) !== slackTeamId(verified.workspaceId)) {
        throw new Error('待安装应用与 Bot 所属的 Slack 工作区不符');
      }
      if (pendingApp) {
        pendingBotName = String(pendingApp.botName || '').trim().toLowerCase();
        if (!mergedCreds.clientId && pendingApp.clientId) {
          mergedCreds.clientId = String(pendingApp.clientId).trim();
        }
        if (!mergedCreds.clientSecret && pendingApp.clientSecret) {
          mergedCreds.clientSecret = String(pendingApp.clientSecret).trim();
        }
      }
    }

    for (const [k, v] of Object.entries(mergedCreds)) {
      if (v === undefined || v === null) {
        delete mergedCreds[k];
        continue;
      }
      const trimmed = String(v).trim();
      if (trimmed) {
        mergedCreds[k] = trimmed;
      } else {
        delete mergedCreds[k];
      }
    }
    effectiveAppToken = String(mergedCreds.appToken || '').trim();

    if (provider.id === 'slack') {
      purgePendingSlackBotSecrets({
        appId: cleanAppId,
        botNames: [pendingBotName, verified.accountName, effectiveExisting?.accountName],
        teamId: verified.workspaceId || '',
      });
    }

    setChannelSecret(recordId, mergedCreds);
    const primaryToken =
      effectiveBotToken ||
      Object.entries(mergedCreds)
        .filter(([k]) => k !== 'appToken')
        .map(([, v]) => String(v || '').trim())
        .find(Boolean) ||
      '';

    const { saved: savedAfterUpsert, account: upsertedAccount } = await withConfigLock(async () => {
      const latestCfg = loadConfig();
      const latestExisting =
        (latestCfg.channelAccounts || []).find((a) => a.id === recordId) || effectiveExisting;
      const { config: nextCfg, account } = upsertChannelAccount(latestCfg, {
        id: recordId,
        provider: provider.id,
        label:
          String(args.label || '').trim() ||
          latestExisting?.label ||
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
            : String(latestExisting?.installerUserId || '').trim(),
        scopes: verified.scopes?.length
          ? verified.scopes
          : latestExisting?.scopes || [],
        tokenMask: maskSecret(primaryToken),
        transportMode: effectiveTransportMode,
        hasAppToken: Boolean(effectiveAppToken),
        appTokenMask: effectiveAppToken ? maskSecret(effectiveAppToken) : '',
      });
      return { saved: saveConfig(nextCfg), account };
    });

    let saved = savedAfterUpsert;
    let savedAccount = upsertedAccount;
    clearAccountRuntimeErrors(db, saved, recordId);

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
    const latestCfg = loadConfig();
    return jsonToolResponse({
      account: savedAccount,
      botChanged,
      deduplicated,
      verifyResult: {
        accountName: verified.accountName,
        workspaceName: verified.workspaceName,
      },
      state: await buildStateForCall(db, latestCfg, extra),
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
    const { saved, removed, affectedSubIds, affectedRepos, deletedAccount } = await withConfigLock(async () => {
      const cfg = loadConfig();
      const targetAccount = (cfg.channelAccounts || []).find((a) => a.id === args.accountId) || null;
      const subIds = (cfg.subscriptions || [])
        .filter((s) => s.humanChannel?.accountId === args.accountId)
        .map((s) => s.id);
      const repos = Array.from(
        new Set(
          collectAccountBoundRepos(cfg, args.accountId)
            .map((entry) => entry.repo)
            .filter(Boolean)
        )
      );
      const { config: nextCfg, removed: didRemove } = removeChannelAccount(cfg, args.accountId);
      const persisted = didRemove ? saveConfig(nextCfg) : cfg;
      return {
        saved: persisted,
        removed: didRemove,
        affectedSubIds: subIds,
        affectedRepos: didRemove ? repos : [],
        deletedAccount: didRemove ? targetAccount : null,
      };
    });
    for (const subId of affectedSubIds) {
      db.resetChannelCursor(subId);
      db.dismissChannelInboxForSubscription(subId);
    }
    deleteChannelSecret(args.accountId);
    if (deletedAccount && (!deletedAccount.provider || deletedAccount.provider === 'slack')) {
      purgePendingSlackBotSecrets({
        appId: deletedAccount.appId,
        botNames: [deletedAccount.accountName],
        teamId: deletedAccount.workspaceId,
      });
    }
    db.deleteChannelUsers(args.accountId);
    clearAccountRuntimeErrors(db, saved, args.accountId);
    if (slackOAuthManager.getStatus()?.existingAccountRecordId === args.accountId) {
      slackOAuthManager.cancel();
    }
    return jsonToolResponse({
      removed,
      affectedRepos,
      state: await buildStateForCall(db, saved, extra),
    });
  }
);

registerUiAction(
  'ui_channel_list_targets',
  {
    title: 'UI List Channel Conversations',
    description: 'App-only channel targets discovery.',
    inputSchema: {
      accountId: z.string(),
      subscriptionId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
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

    const cleanSubId = String(args.subscriptionId || '').trim();
    if (cleanSubId) {
      const existingSub = (cfg.subscriptions || []).find((s) => s.id === cleanSubId);
      if (existingSub && existingSub.role !== 'control') {
        throw new Error('仅 Control 角色支持绑定外部需求群');
      }
      if (existingSub) {
        const otherRepoBinding = findSameRepoChannelBinding(cfg, {
          repo: existingSub.repo,
          excludeSubscriptionId: existingSub.id,
        });
        if (otherRepoBinding) {
          const otherCh = otherRepoBinding.humanChannel || {};
          const otherLabel = otherCh.channelName ? `#${otherCh.channelName}` : otherCh.channelId;
          throw new Error(
            `仓库 ${existingSub.repo} 已绑定需求群 ${otherLabel}，同一仓库仅支持绑定一个需求群`
          );
        }
      }
    }
    const rawChannels = await provider.listConversations(secret, { db, accountId: account.id });
    const latestCfg = await refreshSlackAccountScopes(cfg, account.id, provider, secret);
    const occupiedMap = collectOccupiedChannelBindings(latestCfg, {
      accountId: account.id,
      excludeSubscriptionId: String(args.subscriptionId || '').trim(),
    });
    const channels = (Array.isArray(rawChannels) ? rawChannels : []).map((c) => {
      const occ = occupiedMap.get(c.id);
      return occ
        ? {
            ...c,
            occupiedByRepo: occ.repo,
            occupiedBySubscriptionId: occ.subscriptionId,
          }
        : c;
    });
    return jsonToolResponse({
      channels,
      state: await buildStateForCall(db, latestCfg, extra),
    });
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
      subscriptionId: z.string().optional(),
      channelName: z.string().optional(),
      inviteUserIds: z.array(z.string()).optional(),
      listUsersOnly: z.boolean().optional(),
      skipInvite: z.boolean().optional(),
      autoSuffixOnNameTaken: z.boolean().optional(),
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

    const cleanSubId = String(args.subscriptionId || '').trim();
    if (cleanSubId) {
      const existingSub = (cfg.subscriptions || []).find((s) => s.id === cleanSubId);
      if (existingSub && existingSub.role !== 'control') {
        throw new Error('仅 Control 角色支持绑定外部需求群');
      }
      if (existingSub) {
        const otherRepoBinding = findSameRepoChannelBinding(cfg, {
          repo: existingSub.repo,
          excludeSubscriptionId: existingSub.id,
        });
        if (otherRepoBinding) {
          const otherCh = otherRepoBinding.humanChannel || {};
          const otherLabel = otherCh.channelName ? `#${otherCh.channelName}` : otherCh.channelId;
          throw new Error(
            `仓库 ${existingSub.repo} 已绑定需求群 ${otherLabel}，同一仓库仅支持绑定一个需求群`
          );
        }
      }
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
      const teamId = slackTeamId(account.workspaceId);
      const factoryUserId = teamId ? getSafeSlackAppFactorySummary({ db, cfg, teamId }).userId : '';
      if (factoryUserId) {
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

    const hasExplicitChannelName = Boolean(String(args.channelName || '').trim());
    const autoSuffixOnNameTaken =
      args.autoSuffixOnNameTaken === true ||
      (!hasExplicitChannelName && args.autoSuffixOnNameTaken !== false);
    const occupiedMap = collectOccupiedChannelBindings(cfg, {
      accountId: account.id,
      excludeSubscriptionId: String(args.subscriptionId || '').trim(),
    });

    try {
      const result = await provider.ensurePrivateChannel(secret, {
        repo: args.repo,
        channelName: targetName,
        inviteUserIds,
        botUserId: account.accountId || '',
        autoSuffixOnNameTaken,
        excludeChannelIds: Array.from(occupiedMap.keys()),
        privateOnly: true,
      });
      if (result?.ok === false && result?.nameTaken) {
        return jsonToolResponse({
          ok: false,
          nameTaken: true,
          slackError: String(result.slackError || 'name_taken'),
          channelName: String(result.channelName || targetName),
          suggestedChannelName: String(result.suggestedChannelName || `${targetName}-2`),
          error:
            result.error ||
            `频道名 #${result.channelName || targetName} 已被占用，请更换频道名后重试`,
          users: nonBotUsers,
        });
      }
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
      if (err?.slackError === 'name_taken' || String(err?.message || '').includes('name_taken')) {
        let suggestedChannelName = '';
        if (typeof provider.listConversations === 'function') {
          try {
            const visible = await provider.listConversations(secret, { db, accountId: account.id });
            const takenNames = new Set(
              (Array.isArray(visible) ? visible : [])
                .map((c) => String(c?.name || '').trim().toLowerCase())
                .filter(Boolean)
            );
            const match = targetName.match(/^(.*?)-([2-9]\d*)$/);
            const base = (match ? match[1] : targetName).replace(/[-_]+$/g, '') || 'ctrl';
            let n = match ? Number(match[2]) + 1 : 2;
            for (let i = 0; i < 100; i += 1) {
              const suffix = `-${n}`;
              const maxBase = Math.max(1, 80 - suffix.length);
              const candidate = `${base.slice(0, maxBase).replace(/[-_]+$/g, '') || 'ctrl'}${suffix}`;
              if (!takenNames.has(candidate)) {
                suggestedChannelName = candidate;
                break;
              }
              n += 1;
            }
          } catch {
            // fallback below
          }
        }
        if (!suggestedChannelName) {
          const match = targetName.match(/^(.*?)-([2-9]\d*)$/);
          const base = (match ? match[1] : targetName).replace(/[-_]+$/g, '') || 'ctrl';
          const n = match ? Number(match[2]) + 1 : 2;
          const suffix = `-${n}`;
          suggestedChannelName = `${base.slice(0, Math.max(1, 80 - suffix.length)).replace(/[-_]+$/g, '') || 'ctrl'}${suffix}`;
        }
        return jsonToolResponse({
          ok: false,
          nameTaken: true,
          slackError: 'name_taken',
          channelName: targetName,
          suggestedChannelName,
          error:
            err?.message ||
            `频道名 #${targetName} 已被工作区中不可见或已归档的频道占用，可改用 #${suggestedChannelName}`,
          users: nonBotUsers,
        });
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
      humanChannel: z.record(z.string(), z.any()),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const {
      saved,
      targetChanged,
      subId,
      nextEnabled,
      nextAccountId,
      nextChannelId,
      channelChanged,
      accountChanged,
    } = await withConfigLock(async () => {
      const cfg = loadConfig();
      const existing = cfg.subscriptions.find((s) => s.id === args.subscriptionId);
      if (!existing) {
        throw new Error(`Subscription not found: ${args.subscriptionId}`);
      }
      const nextChannel = normalizeHumanChannelConfig(args.humanChannel);
      if (nextChannel.enabled && existing.role !== 'control') {
        throw new Error('仅 Control 角色支持绑定外部需求群');
      }
      if (
        nextChannel.enabled &&
        nextChannel.provider === 'slack' &&
        nextChannel.accountId &&
        !(cfg.channelAccounts || []).some((a) => a.id === nextChannel.accountId)
      ) {
        throw new Error('未找到对应的 Slack Bot 账号，请重新连接或选择可用 Bot');
      }
      const prevCh = existing.humanChannel || {};
      const changed =
        !nextChannel.enabled ||
        prevCh.provider !== nextChannel.provider ||
        prevCh.channelId !== nextChannel.channelId ||
        prevCh.accountId !== nextChannel.accountId;

      const { config: nextCfg } = upsertSubscription(cfg, {
        ...existing,
        humanChannel: nextChannel,
      });
      return {
        saved: saveConfig(nextCfg),
        targetChanged: changed,
        subId: existing.id,
        nextEnabled: nextChannel.enabled,
        nextAccountId: nextChannel.accountId || '',
        nextChannelId: nextChannel.channelId || '',
        channelChanged: (prevCh.channelId || '') !== (nextChannel.channelId || ''),
        accountChanged: (prevCh.accountId || '') !== (nextChannel.accountId || ''),
      };
    });
    if (targetChanged) {
      db.resetChannelCursor(subId);
      db.dismissChannelInboxForSubscription(subId);
      if (nextEnabled && nextAccountId) {
        const rt = db.getKv('channel_runtime_status', {});
        if (accountChanged || (channelChanged && !isSlackAccountUnhealthy(nextAccountId, rt))) {
          clearAccountRuntimeErrors(db, saved, nextAccountId, {
            channelId: nextChannelId,
            keepRuntimeEntry: true,
          });
        }
      }
    }

    return jsonToolResponse({
      state: await buildStateForCall(db, saved, extra),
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
  async (args, extra) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const sub = cfg.subscriptions.find((s) => s.id === args.subscriptionId);
    const defaultText = `[GitHub Task Dispatch] 联通测试成功 (${sub?.repo || ''} Control 已连接)`;
    let res;
    try {
      res = await sendControlChannelMessage(db, cfg, {
        subscriptionId: args.subscriptionId,
        channelId: args.channelId || '',
        text: String(args.text || '').trim() || defaultText,
      });
    } catch (err) {
      recordLiveSlackError(db, cfg, {
        sub,
        channelId: args.channelId || sub?.humanChannel?.channelId || '',
        err,
      });
      throw err;
    }
    const acctId = sub?.humanChannel?.accountId || '';
    if (acctId) {
      clearAccountRuntimeErrors(db, cfg, acctId, {
        channelId: args.channelId || sub?.humanChannel?.channelId || '',
        keepRuntimeEntry: true,
      });
      const provider = getChannelProvider(sub?.humanChannel?.provider || 'slack');
      const secret = getChannelSecret(acctId);
      if (provider && secret) {
        await refreshSlackAccountScopes(cfg, acctId, provider, secret);
      }
    }
    const latestCfg = loadConfig();
    return jsonToolResponse({
      ...res,
      state: await buildStateForCall(db, latestCfg, extra),
    });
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
    let singleSubId = String(args?.subscriptionId || '').trim();
    const hasExplicitId = args?.id !== undefined && args?.id !== null;
    let missingTargetId = false;
    if (!singleSubId && hasExplicitId) {
      const targetRow = db.getChannelInboxById?.(args.id);
      if (targetRow?.subscription_id) {
        singleSubId = String(targetRow.subscription_id).trim();
      } else {
        missingTargetId = true;
      }
    }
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
    const drainResult =
      missingTargetId && scopedSubIds === undefined
        ? {
            dispatchedCount: 0,
            failedCount: 0,
            waitingTargetCount: 0,
            retriedCount: 0,
            deferredCount: 0,
            skipped: true,
          }
        : await drainChannelInbox(db, cfg, {
            subscriptionId: singleSubId,
            ...(scopedSubIds !== undefined ? { subscriptionIds: scopedSubIds } : {}),
          }).catch((err) => ({
            dispatchedCount: 0,
            failedCount: 1,
            error: String(err?.message || err || 'Retry failed'),
          }));
    const latestCfg = loadConfig();
    return jsonToolResponse({
      resetCount,
      drainResult,
      dispatchEnabled: latestCfg.dispatchEnabled === true,
      state: await buildStateForCall(db, latestCfg, extra),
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
    return jsonToolResponse({
      dismissed,
      state: await buildStateForCall(db, cfg, extra),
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
      teamId: z.string().optional(),
      accountId: z.string().optional(),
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
      teamId: await resolveFactoryTarget(cfg, args),
      configRefreshToken: args?.configRefreshToken || '',
      configToken: args?.configToken || '',
      oauthRedirectUri: args?.oauthRedirectUri,
      clear: Boolean(args?.clear),
    });
    let savedCfg = loadConfig();
    if (args?.oauthRedirectUri !== undefined) {
      savedCfg = await withConfigLock(async () => {
        const latestCfg = loadConfig();
        return saveConfig({
          ...latestCfg,
          channelFactoryMeta: {
            ...(latestCfg.channelFactoryMeta || {}),
            slack: {
              ...(latestCfg.channelFactoryMeta?.slack || {}),
              oauthRedirectUri: res.oauthRedirectUri || '',
            },
          },
        });
      });
    }
    return jsonToolResponse({
      appFactory: res.summary,
      cleared: res.cleared,
      state: await buildStateForCall(db, savedCfg, extra),
    });
  }
);

async function buildFactoryReauthResponse({ db, cfg, extra, err, fields = {} }) {
  const latestCfg = cfg || loadConfig();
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
    state: await buildStateForCall(db, latestCfg, extra),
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
      teamId: z.string().optional(),
      newWorkspace: z.boolean().optional(),
      displayName: z.string().optional(),
      socketMode: z.boolean().optional(),
      label: z.string().optional(),
      allowDuplicate: z.boolean().optional(),
      manualInstall: z.boolean().optional(),
      autoOpenBrowser: z.boolean().optional(),
      configRefreshToken: z.string().optional(),
      subscriptionId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const incomingRefreshToken = String(args.configRefreshToken || '').trim();
    if (args.newWorkspace && (!incomingRefreshToken || args.teamId)) {
      throw new Error('添加 Slack 工作区需要新的 Refresh Token');
    }
    // An explicit selection applies to a new bot only. Existing bots stay
    // pinned to their own workspace for upgrades and credential changes.
    let targetTeam = args.newWorkspace ? '' : slackTeamId(args.teamId) || await resolveFactoryTarget(cfg, args);
    let refreshTokenSaved = false;
    if (incomingRefreshToken) {
      try {
        const saved = await saveSlackAppFactory({
          db, teamId: targetTeam,
          cfg,
          configRefreshToken: incomingRefreshToken,
        });
        targetTeam = saved.summary.teamId;
        refreshTokenSaved = true;
      } catch (err) {
        if (isTerminalSlackRefreshError(err) || err?.slackError === 'token_expired') {
          return buildFactoryReauthResponse({ db, cfg: loadConfig(), extra, err });
        }
        throw err;
      }
    }
    const latestCfg = loadConfig();
    const factorySummary = getSafeSlackAppFactorySummary({ db, cfg: latestCfg, teamId: targetTeam });
    if (!targetTeam && !factorySummary.teamId && factorySummary.workspaces.length > 1) {
      throw new Error('请先选择 Slack 工作区');
    }
    const factoryTeamId = String(factorySummary?.teamId || '').trim();
    const runtimeStatus = db.getKv('channel_runtime_status', {});
    if (!args.allowDuplicate) {
      const existingAccount = findDuplicateSlackAccount(latestCfg, args.botName, {
        runtimeStatus,
        excludeInactive: true,
        workspaceId: factoryTeamId,
      });
      if (existingAccount) {
        return jsonToolResponse({
          duplicate: true,
          teamId: factoryTeamId,
          refreshTokenSaved,
          existingAccount,
          state: await buildStateForCall(db, latestCfg, extra),
        });
      }
    }
    const rawSameName = findDuplicateSlackAccount(latestCfg, args.botName, {
      workspaceId: factoryTeamId,
    });
    const hasDeadSameName = Boolean(
      rawSameName && isSlackAccountUnhealthy(rawSameName.id, runtimeStatus)
    );

    const redirectUri = resolveEffectiveOAuthRedirectUri({
      cfg: latestCfg,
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
        teamId: factoryTeamId,
        bypassPendingCache: hasDeadSameName,
      });
    } catch (err) {
      if (isTerminalSlackRefreshError(err) || err?.slackError === 'token_expired') {
        return buildFactoryReauthResponse({ db, cfg: loadConfig(), extra, err });
      }
      if (refreshTokenSaved) {
        return jsonToolResponse({
          duplicate: false,
          mode: 'create_error',
          teamId: factoryTeamId,
          refreshTokenSaved: true,
          errorCode: String(err?.slackError || '').trim(),
          errorMessage: err?.message || String(err),
          state: await buildStateForCall(db, loadConfig(), extra),
        });
      }
      throw err;
    }

    let mode = 'manual_install';
    let oauthStatus = null;
    let oauthError = '';
    if (redirectUri) {
      try {
        oauthStatus = await slackOAuthManager.start({
          teamId: factoryTeamId,
          clientId: created.clientId,
          clientSecret: created.clientSecret,
          appId: created.appId,
          botName: created.botName,
          label: String(args.label || '').trim(),
          socketMode: Boolean(args.socketMode),
          subscriptionId: String(args.subscriptionId || '').trim(),
          redirectUri,
          existingAccountRecordId: '',
        });
        mode = 'oauth';
      } catch (err) {
        mode = 'manual_install';
        oauthStatus = null;
        oauthError = err?.message || String(err);
      }
    }

    const targetUrl = oauthStatus?.authorizeUrl || created.installPageUrl || '';
    const browserOpened =
      args.autoOpenBrowser === true &&
      targetUrl &&
      process.env.GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN !== '1'
        ? await openInSystemBrowser(targetUrl)
        : false;

    return jsonToolResponse({
      duplicate: false,
      reusedPending: Boolean(created.reusedPending),
      teamId: factoryTeamId,
      mode,
      appId: created.appId,
      botName: created.botName,
      socketMode: created.socketMode,
      installPageUrl: created.installPageUrl,
      socketTokenPageUrl: created.socketTokenPageUrl,
      oauthStatus,
      ...(oauthError ? { oauthError } : {}),
      refreshTokenSaved,
      browserOpened: Boolean(browserOpened),
      state: await buildStateForCall(db, loadConfig(), extra),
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
  async (args, extra) => {
    const db = getSharedDb();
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
    let result;
    try {
      result = await provider.joinConversation(secret, { channelId: args.channelId });
    } catch (err) {
      if (err?.slackError === 'missing_scope' || String(err?.message || '').includes('missing_scope')) {
        return jsonToolResponse(
          {
            ok: false,
            slackError: 'missing_scope',
            needed: String(err?.needed || 'channels:join'),
            error: err?.message || 'Slack Bot 权限不足 (missing_scope)',
          },
          err?.message || 'missing_scope'
        );
      }
      throw err;
    }
    clearAccountRuntimeErrors(db, cfg, acct.id, {
      channelId: args.channelId,
      keepRuntimeEntry: true,
    });
    await refreshSlackAccountScopes(cfg, acct.id, provider, secret);
    const latestCfg = loadConfig();
    return jsonToolResponse({
      ...result,
      state: await buildStateForCall(db, latestCfg, extra),
    });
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
      teamId: z.string().optional(),
      appId: z.string().optional(),
      subscriptionId: z.string().optional(),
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
    const teamId = await resolveFactoryTarget(cfg, args);
    const secret = getChannelSecret(acct.id) || {};
    if (!secret.botToken) {
      throw new Error('缺少 Slack Bot Token，请重新连接 Bot');
    }

    const preAppId = String(args.appId || acct.appId || secret.appId || '').trim();
    const preInstallPageUrl = preAppId
      ? `https://api.slack.com/apps/${encodeURIComponent(preAppId)}/oauth`
      : 'https://api.slack.com/apps';
    const incomingRefreshToken = String(args.configRefreshToken || '').trim();
    let refreshTokenSaved = false;
    if (incomingRefreshToken) {
      try {
        await saveSlackAppFactory({
          db, teamId,
          cfg,
          configRefreshToken: incomingRefreshToken,
        });
        refreshTokenSaved = true;
      } catch (err) {
        if (isTerminalSlackRefreshError(err) || err?.slackError === 'token_expired') {
          const gap = computeSlackScopeGap(acct.scopes);
          return buildFactoryReauthResponse({
            db,
            cfg: loadConfig(),
            extra,
            err,
            fields: {
              updated: false,
              addedScopes: gap?.missing || [],
              appId: preAppId,
              installPageUrl: preInstallPageUrl,
              browserOpened: false,
            },
          });
        }
        throw err;
      }
    }

    const appIdLookup = await discoverSlackBotAppIdResult({
      botToken: secret.botToken,
      botId: acct.botId,
      appId: preAppId,
    });
    const appId = String(appIdLookup?.appId || '').trim();
    if (!appId) {
      const gap = computeSlackScopeGap(acct.scopes);
      return jsonToolResponse({
        mode: 'app_not_found',
        updated: false,
        refreshTokenSaved,
        appId: '',
        installPageUrl: 'https://api.slack.com/apps',
        addedScopes: gap?.missing || [],
        browserOpened: false,
        errorCode: String(appIdLookup?.errorCode || 'app_id_not_found'),
        errorMessage:
          appIdLookup?.errorMessage ||
          '未能识别该 Bot 对应的 Slack App ID，请前往 api.slack.com/apps 手动补充缺失权限后重新连接。',
        state: await buildStateForCall(db, loadConfig(), extra),
      });
    }

    const installPageUrl = `https://api.slack.com/apps/${encodeURIComponent(appId)}/oauth`;
    const factorySummary = getSafeSlackAppFactorySummary({ db, cfg, teamId });
    if (!factorySummary.configured) {
      const gap = computeSlackScopeGap(acct.scopes);
      const browserOpened =
        args.autoOpenBrowser === true &&
        installPageUrl &&
        process.env.GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN !== '1'
          ? await openInSystemBrowser(installPageUrl)
          : false;
      return jsonToolResponse({
        mode: 'manual_install',
        factoryMissing: true,
        updated: false,
        refreshTokenSaved,
        addedScopes: gap?.missing || [],
        appId,
        installPageUrl,
        browserOpened: Boolean(browserOpened),
        state: await buildStateForCall(db, loadConfig(), extra),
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
        db, teamId: factorySummary.teamId,
        appId,
        redirectUri: clientId && clientSecret && redirectUri ? redirectUri : '',
      });
    } catch (err) {
      if (isTerminalSlackRefreshError(err) || err?.slackError === 'token_expired') {
        const gap = computeSlackScopeGap(acct.scopes);
        return buildFactoryReauthResponse({
          db,
          cfg: loadConfig(),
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
          state: await buildStateForCall(db, loadConfig(), extra),
        });
      }
      if (refreshTokenSaved) {
        const gap = computeSlackScopeGap(acct.scopes);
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
          state: await buildStateForCall(db, loadConfig(), extra),
        });
      }
      throw err;
    }

    if (appId !== acct.appId || appId !== secret.appId) {
      setChannelSecret(acct.id, { ...secret, appId });
      cfg = await withConfigLock(async () => {
        const latestCfg = loadConfig();
        const latestAcct = (latestCfg.channelAccounts || []).find((a) => a.id === acct.id) || acct;
        const { config: patchedCfg } = upsertChannelAccount(latestCfg, { ...latestAcct, appId });
        return saveConfig(patchedCfg);
      });
    }

    let mode = 'manual_install';
    let oauthStatus = null;
    let oauthError = '';
    if (redirectUri && clientId && clientSecret) {
      try {
        oauthStatus = await slackOAuthManager.start({
          teamId: factorySummary.teamId,
          clientId,
          clientSecret,
          appId,
          botName: acct.accountName || acct.label || 'Control',
          label: acct.label || '',
          socketMode: acct.transportMode === 'socket',
          subscriptionId: String(args.subscriptionId || '').trim(),
          redirectUri,
          existingAccountRecordId: acct.id,
        });
        mode = 'oauth';
      } catch (err) {
        mode = 'manual_install';
        oauthStatus = null;
        oauthError = err?.message || String(err);
      }
    }

    const targetUrl = oauthStatus?.authorizeUrl || installPageUrl || '';
    const browserOpened =
      args.autoOpenBrowser === true &&
      targetUrl &&
      process.env.GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN !== '1'
        ? await openInSystemBrowser(targetUrl)
        : false;

    return jsonToolResponse({
      mode,
      factoryMissing: false,
      updated: upgraded.updated,
      addedScopes: upgraded.addedScopes,
      appId,
      installPageUrl,
      oauthStatus,
      ...(oauthError ? { oauthError } : {}),
      refreshTokenSaved,
      browserOpened: Boolean(browserOpened),
      state: await buildStateForCall(db, loadConfig(), extra),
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
    return jsonToolResponse({
      oauthStatus,
      state: await buildStateForCall(db, cfg, extra),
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
      before: z.object({ createdAtMs: z.number().int().nonnegative(), messageId: z.string().min(1).max(256) }).optional(),
      limit: z.number().int().min(1).max(200).optional(),
      refresh: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const db = getSharedDb();
    let cfg = loadConfig();
    const sub = (cfg.subscriptions || []).find((s) => s.id === String(args.subscriptionId || '').trim());
    if (!sub) {
      throw new Error(`未找到角色订阅：${args.subscriptionId}`);
    }
    const ch = sub.humanChannel;
    if (!ch?.enabled || !ch.provider || !ch.accountId) {
      throw new Error(`角色「${sub.name}」尚未启用外部沟通渠道`);
    }

    let account = (cfg.channelAccounts || []).find((a) => a.id === ch.accountId) || null;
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
        const prevCursor = db.getChannelCursor(sub.id, ch.provider, targetChannel);
        if (
          prevCursor?.last_error &&
          !/is_archived|目标 Slack 频道已归档/i.test(prevCursor.last_error)
        ) {
          db.clearChannelCursorError?.(sub.id);
        }
      } catch (err) {
        syncWarning = err?.message || String(err);
        recordLiveSlackError(db, cfg, { sub, channelId: targetChannel, err });
      }
      const provider = getChannelProvider(ch.provider);
      const secret = getChannelSecret(ch.accountId);
      if (provider && secret) {
        const refreshedCfg = await refreshSlackAccountScopes(cfg, ch.accountId, provider, secret);
        if (refreshedCfg) {
          cfg = refreshedCfg;
          account = (cfg.channelAccounts || []).find((a) => a.id === ch.accountId) || account;
        }
      }
    }

    const { messages: rows, hasMore } = targetChannel
      ? db.listChannelMessagePage({
          subscriptionId: sub.id,
          provider: ch.provider,
          channelId: targetChannel,
          threadId,
          limit,
          topLevelOnly: !threadId,
          query,
          before: args.before,
        })
      : { messages: [], hasMore: false };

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
        sender_name: safeChannelText(row.sender_name || row.sender_id || 'unknown'),
        senderAvatarDataUrl,
        bot_id: row.bot_id || '',
        is_bot: Boolean(row.is_bot),
        isSelfBot,
        direction: row.direction || 'inbound',
        text: safeChannelText(row.text),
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

    const channelCursor = targetChannel
      ? db.getChannelCursor(sub.id, ch.provider, targetChannel) || null
      : null;
    const rtMap = db.getKv('channel_runtime_status', {}) || {};
    const accountRuntime =
      ch.accountId && rtMap && typeof rtMap === 'object' ? rtMap[ch.accountId] || null : null;

    return jsonToolResponse({
      subscriptionId: sub.id,
      provider: ch.provider,
      channelId: targetChannel,
      channelName: ch.channelName || targetChannel,
      threadId,
      messages,
      hasMore,
      knownUsers,
      scopeGap: ch.provider === 'slack' ? computeSlackScopeGap(account?.scopes || []) : null,
      channelCursor,
      accountRuntime,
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
    const sub = (cfg.subscriptions || []).find((s) => s.id === args.subscriptionId) || null;
    const files = decodePanelFiles(args.files);
    const { convId: callerConvId } = resolveCallConversationIdentity(db, extra);
    const workspaceContext = await detectWorkspaceContext(db, {
      extra,
      conversationId: callerConvId,
      allowGlobalFallback: false,
    });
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
        // Calls from the rendered panel carry the pane identify nonce and are
        // human UI sends. A host assistant invoking this app-only workflow has
        // no pane nonce and must use the shared assistant completion path.
        source: extra?._gtdIdentifyNonce ? 'ui_sent' : 'agent_sent',
      });
    } catch (err) {
      if (lacksFileWriteScope(files, err)) {
        const latestCfg = loadConfig();
        return jsonToolResponse({
          ok: false,
          missingScope: true,
          neededScope: 'files:write',
          error: '当前 Bot 缺少 files:write 权限，附件和文字未发出。请前往渠道设置一键补齐权限。',
          state: await buildStateForCall(db, latestCfg, extra, { workspaceContext }),
        });
      }
      const rec = recordLiveSlackError(db, cfg, {
        sub,
        channelId: args.channelId || sub?.humanChannel?.channelId || '',
        err,
      });
      if (rec.recorded) {
        const latestCfg = loadConfig();
        return jsonToolResponse({
          ok: false,
          slackError: rec.slackError,
          errorScope: rec.errorScope,
          error: rec.errMsg,
          state: await buildStateForCall(db, latestCfg, extra, { workspaceContext }),
        });
      }
      throw err;
    }

    const acctId = sub?.humanChannel?.accountId || '';
    if (acctId) {
      const rt = db.getKv('channel_runtime_status', {});
      const chId = res?.channelId || args.channelId || sub?.humanChannel?.channelId || '';
      if (!isSlackAccountUnhealthy(acctId, rt)) {
        clearAccountRuntimeErrors(db, cfg, acctId, {
          channelId: chId,
          keepRuntimeEntry: true,
        });
      } else if (sub) {
        db.clearChannelCursorError?.(sub.id);
      }
    }

    const latestCfg = loadConfig();
    return jsonToolResponse({
      ok: true,
      pending: Boolean(res.pending),
      sent: res,
      state: await buildStateForCall(db, latestCfg, extra, { workspaceContext }),
    });
  }
);

registerUiAction(
  'ui_channel_relay_assistant',
  {
    title: 'UI Relay Assistant Reply to Control Channel',
    description: 'App-only idempotent relay of a host assistant answer into the originating Control channel thread.',
    inputSchema: {
      subscriptionId: z.string().min(1),
      provider: z.string().optional(),
      channelId: z.string().min(1),
      threadId: z.string().min(1),
      messageId: z.string().optional(),
      text: z.string().min(1),
      replyKey: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const db = getSharedDb();
    const cfg = loadConfig();
    const res = await relayAssistantChannelReply(db, cfg, {
      subscriptionId: args.subscriptionId,
      provider: args.provider || '',
      channelId: args.channelId,
      threadId: args.threadId,
      messageId: args.messageId || '',
      text: args.text,
      replyKey: args.replyKey || '',
    });
    return jsonToolResponse({
      ok: true,
      ...res,
      state: await buildStateForCall(db, loadConfig(), extra),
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
      conversationId: z.string().optional(),
      identifyNonce: z.string().optional(),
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
    const scopedExtra = buildScopedExtra(extra, args);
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
    const entry = uiChannelActionHandlers.get(action);
    if (!entry) {
      throw new Error(`Unknown UI channel action: ${action}`);
    }
    const rawParams = args?.params && typeof args.params === 'object' ? args.params : {};
    const parsed = entry.schema.parse(rawParams);
    const scopedExtra = buildScopedExtra(extra, args);
    return entry.handler(parsed, scopedExtra);
  }
);

function handleExit() {
  releaseManagedSidecarLifecycle();
  sidecarWatch.close();
  slackOAuthManager.close();
  closeSharedDb();
  process.exit(0);
}

process.on('SIGINT', handleExit);
process.on('SIGTERM', handleExit);
process.on('exit', () => {
  releaseManagedSidecarLifecycle();
  slackOAuthManager.close();
});

await prepareManagedSidecarLifecycle();
const transport = new StdioServerTransport();
await server.connect(transport);
if (panelManagedSidecar) setSidecarLifecyclePaused(sidecarLifecycleDataDir, false);
sidecarWatch.begin();
