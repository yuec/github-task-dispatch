import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  MAX_OUTGOING_FILES,
  drainChannelInbox,
  lacksFileWriteScope,
  listChannelProviders,
  readControlChannelAttachment,
  readControlChannelHistory,
  readOutgoingFiles,
  sendControlChannelMessage,
} from './channels/index.mjs';
import {
  bindConversation,
  normalizeConversationId,
  normalizeRepoSlug,
  removeRepo,
  removeSubscription,
  ROUTE_MODES,
  saveConfig,
  upsertRepo,
  upsertSubscription,
} from './config.mjs';
import { executeDispatchTarget } from './dispatcher.mjs';
import { applyRepoPreset, initFactoryRepository } from './factory-init.mjs';
import { extractItemSignals } from './factory-protocol.mjs';
import {
  checkGhAuth,
  postGitHubComment,
  syncRepo,
  syncSingleTask,
} from './github-sync.mjs';
import { runTickOnce } from './orchestrator.mjs';
import { getToolchainStatus } from './paths.mjs';
import { selectDispatchTargets } from './pool-scheduler.mjs';
import {
  connectRepoSmart,
  detectWorkspaceRepo,
  findLocalRepoPath,
  importFactoryConfig,
  rememberRepoLocalPath,
} from './workspace.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');

const poolMemberSchema = z.object({
  memberId: z.string().optional(),
  unit: z.string(),
  windowMode: z.enum(['bound', 'ephemeral']).optional(),
  conversationId: z.string().optional(),
  model: z.string().optional(),
  fallbackModels: z.array(z.string()).optional(),
  modelFamily: z.string().optional(),
  capabilities: z.array(z.string()).optional(),
  maxConcurrent: z.number().optional(),
  enabled: z.boolean().optional(),
});

const roleSubscriptionInputSchema = z.object({
  id: z.string().optional(),
  repo: z.string().min(1),
  name: z.string().optional(),
  unit: z.string().min(1),
  role: z.enum(['control', 'planner', 'sensor', 'worker', 'judge', 'custom']).optional(),
  enabled: z.boolean().optional(),
  routeMode: z.enum(ROUTE_MODES).optional(),
  conversationId: z.string().optional(),
  maxConcurrent: z.number().optional(),
  model: z.string().optional(),
  fallbackModels: z.array(z.string()).optional(),
  playbookPath: z.string().optional(),
  promptTemplate: z.string().optional(),
  cooldownSec: z.number().optional(),
  rules: z
    .object({
      itemKinds: z.array(z.enum(['issue', 'pr'])).optional(),
      matchAllOpen: z.boolean().optional(),
      allLabels: z.array(z.string()).optional(),
      anyLabels: z.array(z.string()).optional(),
      excludeLabels: z.array(z.string()).optional(),
      wakeAgentIds: z.array(z.string()).optional(),
      watchMentions: z.array(z.string()).optional(),
      allowSelfWakeMarkers: z.boolean().optional(),
      respectLeases: z.boolean().optional(),
      bestOf2Enabled: z.boolean().optional(),
      bestOf2Slots: z.array(z.string()).optional(),
    })
    .optional(),
  poolMembers: z.array(poolMemberSchema).optional(),
});

export function getPluginVersion() {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
    return String(manifest?.version || '1.0.0');
  } catch {
    return '1.0.0';
  }
}

export function getSidecarHealth(db) {
  const hb = db.getKv('sidecar_heartbeat', null);
  if (!hb) {
    return {
      running: false,
      status: 'not_started',
      lastTickAt: 0,
      lastError: '',
      updatedAt: 0,
      stale: false,
    };
  }
  const stale = Date.now() - Number(hb.updatedAt || 0) > 90_000;
  return {
    ...hb,
    stale,
    running: !stale && hb.status !== 'stopped',
  };
}

export async function detectWorkspaceContext(db, { workspacePath = '', hostPaths = [] } = {}) {
  const saved = db.getKv('workspace_context', null);
  const candidates = Array.from(
    new Set([
      ...(workspacePath && String(workspacePath).trim() ? [String(workspacePath).trim()] : []),
      ...(Array.isArray(hostPaths) ? hostPaths : []),
      ...(saved?.localPath ? [saved.localPath] : []),
      process.cwd(),
    ].map((p) => String(p || '').trim()).filter(Boolean))
  );

  let primaryInfo = null;
  for (const p of candidates) {
    const info = await detectWorkspaceRepo(p);
    if (!info) continue;
    rememberRepoLocalPath(db, info.repo, info.localPath);
    if (!primaryInfo) {
      primaryInfo = info;
      db.setKv('workspace_context', info, Date.now());
    }
  }
  return primaryInfo || saved;
}

export async function resolveLocalPathForRepo(
  db,
  cfg,
  repoSlug,
  { explicitLocalPath = '', hostPaths = [] } = {}
) {
  const trimmed = String(explicitLocalPath || '').trim();
  if (trimmed) {
    return { localPath: trimmed, autoDetected: false };
  }
  const configuredLocal = String(
    (cfg?.repos || []).find((r) => r.repo === repoSlug)?.localPath || ''
  ).trim();
  if (configuredLocal && fs.existsSync(configuredLocal)) {
    try {
      if (fs.statSync(configuredLocal).isDirectory()) {
        rememberRepoLocalPath(db, repoSlug, configuredLocal);
        return { localPath: configuredLocal, autoDetected: true };
      }
    } catch {
      // ignore invalid path
    }
  }

  const savedWs = db.getKv('workspace_context', null);
  const knownPaths = [
    ...(Array.isArray(hostPaths) ? hostPaths : []),
    ...(savedWs?.localPath ? [savedWs.localPath] : []),
    ...(cfg?.repos || []).map((r) => r.localPath).filter(Boolean),
    process.cwd(),
  ];

  const found = findLocalRepoPath(repoSlug, { db, knownPaths });
  if (found) {
    rememberRepoLocalPath(db, repoSlug, found);
    return { localPath: found, autoDetected: true };
  }
  return { localPath: '', autoDetected: false };
}

export function buildChannelInboxSummary(db, subIds) {
  const channelInboxRows = subIds?.size
    ? db
        .listChannelInboxItems({
          statuses: ['pending', 'waiting_target', 'claimed', 'failed', 'blocked_hop_limit'],
          limit: 50,
        })
        .filter((i) => subIds.has(i.subscription_id))
    : [];
  return {
    pendingCount: channelInboxRows.filter((i) => i.status === 'pending' || i.status === 'claimed')
      .length,
    waitingTargetCount: channelInboxRows.filter((i) => i.status === 'waiting_target').length,
    failedCount: channelInboxRows.filter((i) => i.status === 'failed').length,
    blockedHopCount: channelInboxRows.filter((i) => i.status === 'blocked_hop_limit').length,
    items: channelInboxRows.slice(0, 20),
  };
}

export function buildChannelRuntimeSnapshot(db, cfg) {
  const subIds = new Set((cfg?.subscriptions || []).map((s) => s.id));
  const channelCursors = subIds.size
    ? db.listChannelCursors().filter((c) => subIds.has(c.subscription_id))
    : [];
  const channelRuntimeStatus = db.getKv('channel_runtime_status', {}) || {};
  const channelInboxSummary = buildChannelInboxSummary(db, subIds);
  return {
    subIds,
    channelCursors,
    channelRuntimeStatus,
    channelInboxSummary,
  };
}

export async function performManualTrigger(
  db,
  cfg,
  { repo, number, subscriptionId = '', slot = '', dryRun = false, force = true }
) {
  const slug = normalizeRepoSlug(repo);
  const item = db.getRepoItem(slug, Number(number));
  if (!item) {
    throw new Error(
      `Task not cached locally yet: ${slug}#${number}. Run "dispatch task read --repo ${slug} --number ${number} --refresh" first.`
    );
  }
  const sub =
    (subscriptionId
      ? cfg.subscriptions.find((s) => s.id === subscriptionId)
      : cfg.subscriptions.find((s) => s.repo === slug && s.enabled)) || null;
  if (!sub) {
    throw new Error(
      `No matching subscription found for ${slug} (subscriptionId=${subscriptionId || 'auto'})`
    );
  }

  const nowMs = Date.now();
  const events = db.listRepoEvents(slug, Number(number));
  const signals = extractItemSignals(item, events, nowMs);
  const { targets } = selectDispatchTargets(db, sub, item, signals, {
    nowMs,
    slotOverride: slot,
    force,
  });

  if (targets.length === 0) {
    throw new Error(`Scheduler returned no targets for ${sub.id}`);
  }

  const results = [];
  for (const target of targets) {
    const res = await executeDispatchTarget(db, cfg, {
      subscription: sub,
      target,
      item,
      signals,
      triggerReason: 'manual_trigger',
      ignoreCooldown: true,
      force,
      dryRun,
      nowMs,
    });
    results.push(res);
  }

  return results.length === 1 ? results[0] : { ...results[0], results };
}

export async function opStatus(
  db,
  cfg,
  { currentConversationId = '', workspacePath = '', hostPaths = [] } = {}
) {
  const auth = await checkGhAuth();
  db.setKv('gh_auth_cache', { ...auth, checkedAt: Date.now() }, Date.now());
  const workspaceContext = await detectWorkspaceContext(db, { workspacePath, hostPaths });
  const nowMs = Date.now();
  db.reapExpiredOccupancy(nowMs);
  const configuredRepos = new Set((cfg.repos || []).map((r) => r.repo));
  const activeOccupancies = configuredRepos.size
    ? db.listActiveOccupancy({ nowMs }).filter((o) => configuredRepos.has(o.repo))
    : [];
  const recentDispatches = configuredRepos.size
    ? db.listDispatchLogs({ limit: 80 }).filter((l) => configuredRepos.has(l.repo)).slice(0, 15)
    : [];
  const { channelRuntimeStatus, channelInboxSummary } = buildChannelRuntimeSnapshot(db, cfg);

  return {
    version: getPluginVersion(),
    dispatchEnabled: cfg.dispatchEnabled,
    pollIntervalSec: cfg.pollIntervalSec,
    channelPollIntervalSec: cfg.channelPollIntervalSec,
    channelRuntimeStatus,
    channelInboxSummary,
    currentConversationId: normalizeConversationId(currentConversationId),
    workspaceContext,
    sidecar: getSidecarHealth(db),
    auth,
    toolchain: getToolchainStatus(),
    reposCount: cfg.repos.length,
    subscriptionsCount: cfg.subscriptions.length,
    activeOccupancies,
    recentDispatches,
  };
}

export async function opListRepos(db, cfg, { workspacePath = '', hostPaths = [] } = {}) {
  const workspaceContext = await detectWorkspaceContext(db, { workspacePath, hostPaths });
  return {
    workspaceContext,
    repos: cfg.repos,
    subscriptions: cfg.subscriptions,
  };
}

export function opUpsertRepo(cfg, args) {
  const { config: nextCfg, repo } = upsertRepo(cfg, args);
  const saved = saveConfig(nextCfg);
  return {
    repo,
    totalRepos: saved.repos.length,
    config: saved,
  };
}

export function opRemoveRepo(db, cfg, { repo }) {
  const { config: nextCfg, removed, removedRepo } = removeRepo(cfg, repo);
  let saved = cfg;
  if (removed) {
    const removedSubIds = cfg.subscriptions
      .filter((s) => s.repo === removedRepo)
      .map((s) => s.id);
    saved = saveConfig(nextCfg);
    if (removedRepo) {
      db.deleteRepoData(removedRepo, { subscriptionIds: removedSubIds });
      const rawLast = db.getKv('ui_last_active_repo', '');
      const prevLast = typeof rawLast === 'string' ? rawLast : rawLast?.repo || '';
      if (prevLast === removedRepo) {
        db.setKv('ui_last_active_repo', saved.repos[0]?.repo || '', Date.now());
      }
    }
  }
  return {
    removed,
    repo: removedRepo || repo,
    config: saved,
  };
}

export async function opImportFactory(
  db,
  cfg,
  { localPath = '', repo = '', dryRun = false, hostPaths = [] } = {}
) {
  let effectivePath = String(localPath || '').trim();
  if (!effectivePath && !repo) {
    const ws = await detectWorkspaceContext(db, { hostPaths });
    if (ws?.localPath) effectivePath = ws.localPath;
  }
  return importFactoryConfig(cfg, {
    localPath: effectivePath,
    repo: repo || '',
    dryRun: Boolean(dryRun),
  });
}

export async function opConnectRepo(db, cfg, { repo, localPath = '', sync = true }) {
  return connectRepoSmart(db, cfg, {
    repo,
    localPath: localPath || '',
    sync: sync !== false,
  });
}

export function opUpsertRole(cfg, args) {
  const parsed = roleSubscriptionInputSchema.parse(args || {});
  const { config: nextCfg, subscription } = upsertSubscription(cfg, parsed);
  const saved = saveConfig(nextCfg);
  return { subscription, config: saved };
}

export function opRemoveRole(db, cfg, { subscriptionId }) {
  const cleanId = String(subscriptionId || '').trim();
  if (!cleanId) {
    throw new Error('subscriptionId is required');
  }
  const { config: nextCfg, removed } = removeSubscription(cfg, cleanId);
  let saved = cfg;
  if (removed) {
    saved = saveConfig(nextCfg);
    db.deleteSubscriptionData(cleanId);
  }
  return { removed, subscriptionId: cleanId, config: saved };
}

export async function opApplyPreset(
  db,
  cfg,
  { repo, preset, replaceExisting = false, hostPaths = [] }
) {
  const authLogin = db.getKv('gh_auth_cache', null)?.login || '';
  const slug = normalizeRepoSlug(repo);
  const { localPath } = await resolveLocalPathForRepo(db, cfg, slug, { hostPaths });
  const res = applyRepoPreset(cfg, {
    repo,
    preset,
    localPath,
    authLogin,
    replaceExisting: Boolean(replaceExisting),
  });
  return {
    preset: res.preset,
    repo: res.repo,
    subscriptions: res.subscriptions,
    config: res.config,
  };
}

export async function opInitFactory(
  db,
  cfg,
  {
    repo,
    localPath = '',
    syncLabels = true,
    writeScaffold = true,
    overwrite = false,
    applySubscriptions = true,
    replaceExisting = false,
    dryRun = false,
    hostPaths = [],
  }
) {
  const slug = normalizeRepoSlug(repo);
  const ws = await detectWorkspaceContext(db, { hostPaths });
  const { localPath: resolvedLocalPath, autoDetected } = await resolveLocalPathForRepo(
    db,
    cfg,
    slug,
    { explicitLocalPath: localPath || '', hostPaths }
  );
  const authLogin = db.getKv('gh_auth_cache', null)?.login || '';

  const res = await initFactoryRepository(cfg, {
    repo,
    localPath: resolvedLocalPath,
    authLogin,
    syncLabels: syncLabels !== false,
    writeScaffold: writeScaffold !== false,
    overwrite: Boolean(overwrite),
    applySubscriptions: applySubscriptions !== false,
    replaceExisting: Boolean(replaceExisting),
    dryRun: Boolean(dryRun),
  });
  res.autoDetected = autoDetected;

  if (!dryRun && res.localPath && ws?.repo === res.repo) {
    await detectWorkspaceContext(db, { workspacePath: res.localPath, hostPaths });
  }
  return res;
}

export async function opBindConversation(
  db,
  cfg,
  { subscriptionId, memberId = '', conversationId = '', windowMode = '', model, fallbackModels }
) {
  const mode = windowMode || '';
  const convId = mode === 'ephemeral' ? '' : normalizeConversationId(conversationId || '');
  if (mode !== 'ephemeral' && !convId) {
    throw new Error(
      'Could not detect conversationId from ANTIGRAVITY_CONVERSATION_ID; pass --conversation explicitly or use --mode ephemeral.'
    );
  }
  const res = bindConversation(cfg, {
    subscriptionId,
    memberId,
    conversationId: convId,
    windowMode: mode,
    model,
    fallbackModels,
  });
  saveConfig(res.config);
  const nowMs = Date.now();
  db.setKv(
    'last_bind_event',
    {
      subscriptionId: res.subscription.id,
      memberId: res.member?.memberId || '',
      conversationId: convId,
      windowMode: mode || res.member?.windowMode || res.subscription.routeMode,
      boundAt: nowMs,
    },
    nowMs
  );
  if (mode !== 'ephemeral' && convId) {
    db.setKv('identified_window', { conversationId: convId, identifiedAt: nowMs }, nowMs);
  }
  if (
    res.config.dispatchEnabled === true &&
    res.subscription.role === 'control' &&
    (mode === 'ephemeral' || Boolean(convId))
  ) {
    await drainChannelInbox(db, res.config, { subscriptionId: res.subscription.id }).catch(() => {});
  }
  return {
    subscriptionId: res.subscription.id,
    memberId: res.member?.memberId || null,
    unit: res.member?.unit || res.subscription.unit,
    windowMode: mode || res.member?.windowMode || res.subscription.routeMode,
    conversationId: convId,
    displaced: res.displaced || [],
  };
}

export function opIdentifyWindow(db, { conversationId = '' }) {
  const convId = normalizeConversationId(conversationId || '');
  if (!convId) {
    throw new Error(
      'Could not detect conversationId from ANTIGRAVITY_CONVERSATION_ID; pass --conversation explicitly.'
    );
  }
  const now = Date.now();
  db.setKv('identified_window', { conversationId: convId, identifiedAt: now }, now);
  return { conversationId: convId };
}

export function opListTasks(
  db,
  { repo = '', stage = '', priority = '', state = 'open', kind = '', query = '', limit = 100 } = {}
) {
  const items = db.listRepoItems({
    repo: repo ? normalizeRepoSlug(repo) : '',
    stage: stage || '',
    priority: priority || '',
    state: state || 'open',
    kind: kind || '',
    query: query || '',
    limit: limit || 100,
  });
  return { count: items.length, tasks: items };
}

export async function opReadTask(db, { repo, number, refresh = false }) {
  const slug = normalizeRepoSlug(repo);
  const num = Number(number);
  if (!slug || !Number.isFinite(num) || num <= 0) {
    throw new Error('Valid --repo and --number are required');
  }
  if (refresh) {
    await syncSingleTask(db, slug, num);
  }
  const item = db.getRepoItem(slug, num);
  if (!item) {
    throw new Error(`Task not found: ${slug}#${num}. Pass --refresh to fetch from GitHub.`);
  }
  const events = db.listRepoEvents(slug, num);
  const signals = extractItemSignals(item, events);
  const dispatchLogs = db.listDispatchLogs({ repo: slug, number: num, limit: 20 });
  return {
    item,
    signals,
    events,
    dispatchLogs,
  };
}

export async function opTriggerTask(
  db,
  cfg,
  { repo, number, subscriptionId = '', slot = '', dryRun = false, force = true }
) {
  return performManualTrigger(db, cfg, {
    repo,
    number,
    subscriptionId: subscriptionId || '',
    slot: slot || '',
    dryRun: Boolean(dryRun),
    force: force !== false,
  });
}

export function opReleaseSlot(
  db,
  { repo = '', number, subscriptionId = '', memberId = '', slot = '' } = {}
) {
  const released = db.releaseOccupancy({
    repo: repo ? normalizeRepoSlug(repo) : '',
    number,
    subscriptionId: subscriptionId || '',
    memberId: memberId || '',
    slot: slot || '',
  });
  return { released };
}

export async function opReplyTask(db, { repo, number, body, dryRun = false }) {
  const slug = normalizeRepoSlug(repo);
  const num = Number(number);
  const text = String(body || '').trim();
  if (!slug || !Number.isFinite(num) || num <= 0) {
    throw new Error('Valid --repo and --number are required');
  }
  if (!text) {
    throw new Error('Comment body cannot be empty');
  }
  if (dryRun) {
    return { dryRun: true, repo: slug, number: num, body: text };
  }
  const comment = await postGitHubComment(slug, num, text);
  await syncSingleTask(db, slug, num);
  return { posted: true, id: comment.id, html_url: comment.html_url };
}

export async function opSyncNow(
  db,
  cfg,
  { repo = '', forceFull = false, evaluateOnly = false } = {}
) {
  if (repo) {
    const slug = normalizeRepoSlug(repo);
    const targetRepo = cfg.repos.find((r) => r.repo === slug);
    if (!targetRepo) throw new Error(`Repo not configured: ${slug}`);
    return syncRepo(db, targetRepo, { forceFull: Boolean(forceFull) });
  }
  if (evaluateOnly) {
    return runTickOnce(db, cfg, { skipSync: true });
  }
  return runTickOnce(db, cfg);
}

export function opUpdateConfig(cfg, args) {
  const saved = saveConfig({
    ...cfg,
    ...(args.dispatchEnabled !== undefined ? { dispatchEnabled: args.dispatchEnabled } : {}),
    ...(args.pollIntervalSec !== undefined ? { pollIntervalSec: args.pollIntervalSec } : {}),
    ...(args.channelPollIntervalSec !== undefined
      ? { channelPollIntervalSec: args.channelPollIntervalSec }
      : {}),
    ...(args.defaultModel !== undefined ? { defaultModel: args.defaultModel } : {}),
    ...(args.defaultFallbackModels !== undefined
      ? { defaultFallbackModels: args.defaultFallbackModels }
      : {}),
    ...(args.notifyDesktop !== undefined ? { notifyDesktop: args.notifyDesktop } : {}),
    ...(args.defaultOccupancyTtlMin !== undefined
      ? { defaultOccupancyTtlMin: args.defaultOccupancyTtlMin }
      : {}),
  });
  return {
    dispatchEnabled: saved.dispatchEnabled,
    pollIntervalSec: saved.pollIntervalSec,
    channelPollIntervalSec: saved.channelPollIntervalSec,
    defaultModel: saved.defaultModel,
    defaultFallbackModels: saved.defaultFallbackModels,
    notifyDesktop: saved.notifyDesktop,
    defaultOccupancyTtlMin: saved.defaultOccupancyTtlMin,
  };
}

export function opChannelList(db, cfg) {
  const controlBindings = cfg.subscriptions
    .filter((s) => s.role === 'control')
    .map((s) => ({
      subscriptionId: s.id,
      repo: s.repo,
      unit: s.unit,
      humanChannel: s.humanChannel,
    }));
  return {
    providers: listChannelProviders(),
    accounts: cfg.channelAccounts || [],
    controlBindings,
    cursors: db.listChannelCursors(),
  };
}

export async function opChannelRead(
  db,
  cfg,
  { subscriptionId, channelId = '', threadId = '', limit = 30, refresh = true }
) {
  if (!subscriptionId) {
    throw new Error('subscriptionId is required');
  }
  return readControlChannelHistory(db, cfg, {
    subscriptionId,
    channelId: channelId || '',
    threadId: threadId || '',
    limit: limit || 30,
    refresh: refresh !== false,
  });
}

export async function opChannelSend(
  db,
  cfg,
  {
    subscriptionId,
    text = '',
    filePaths = [],
    channelId = '',
    threadId = '',
    repo = '',
    issueNumber = null,
    dryRun = false,
  }
) {
  if (!subscriptionId) {
    throw new Error('subscriptionId is required');
  }
  const files = readOutgoingFiles(filePaths);
  if (files.length > MAX_OUTGOING_FILES) {
    throw new Error(`Too many attachments (max ${MAX_OUTGOING_FILES})`);
  }
  let res;
  try {
    res = await sendControlChannelMessage(db, cfg, {
      subscriptionId,
      text: text || '',
      channelId: channelId || '',
      threadId: threadId || '',
      repo: repo || '',
      issueNumber: issueNumber ?? null,
      files,
      dryRun: Boolean(dryRun),
    });
  } catch (err) {
    if (!lacksFileWriteScope(files, err)) throw err;
    throw new Error(
      '当前 Control Bot 缺少 files:write 权限，附件和文字都没有发出。请在侧栏渠道设置中点击补齐权限，或在 Slack App OAuth & Permissions 添加 files:write 后重新安装应用。'
    );
  }
  if (res.pending) {
    return {
      ...res,
      pending: true,
      attachedFiles: files.map((f) => f.name),
    };
  }
  return res;
}

export async function opChannelReadFile(
  db,
  cfg,
  { subscriptionId, fileId, channelId = '', messageId = '', refresh = false, includeBase64 = true }
) {
  if (!subscriptionId || !fileId) {
    throw new Error('subscriptionId and fileId are required');
  }
  const res = await readControlChannelAttachment(db, cfg, {
    subscriptionId,
    fileId,
    channelId: channelId || '',
    messageId: messageId || '',
    refresh: Boolean(refresh),
  });

  const localPath = res.localPath || res.filePath || '';
  const wantBase64 = includeBase64 !== false;
  const isInlineReady = Boolean(res.inlineImageIncluded ?? res.inlineImage);
  const inlineImageIncluded = Boolean(wantBase64 && isInlineReady && res.base64Data);
  const inlineSkippedReason =
    res.inlineSkippedReason ||
    (!wantBase64 && res.isImage
      ? 'include_base64_false'
      : res.isImage && !isInlineReady
        ? 'exceeds_inline_limit'
        : undefined);

  return {
    structured: {
      ok: Boolean(res.ok),
      provider: res.provider,
      subscriptionId: res.subscriptionId,
      channelId: res.channelId,
      fileId: res.fileId,
      name: res.name,
      mimeType: res.mimeType,
      size: res.size,
      isImage: Boolean(res.isImage),
      cached: Boolean(res.cached),
      localPath,
      sha256: res.sha256,
      inlineImageIncluded,
      ...(inlineSkippedReason ? { inlineSkippedReason } : {}),
    },
    base64Data: inlineImageIncluded ? res.base64Data : '',
  };
}
