import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { buildAgentStatesForRepo } from './agent-state.mjs';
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
  loadConfig,
  normalizeConversationId,
  normalizeRepoSlug,
  removeRepo,
  removeSubscription,
  ROUTE_MODES,
  saveConfig,
  upsertRepo,
  upsertSubscription,
  withConfigLock,
  withConfigLockSync,
} from './config.mjs';
import { executeDispatchTarget } from './dispatcher.mjs';
import {
  applyRepoPreset,
  initFactoryRepository,
  renderFactoryLabelsSyncWorkflowYaml,
  syncMissingRepoLabels,
} from './factory-init.mjs';
import {
  collectDesiredLabelsForRepo,
  computeFactoryConfigHash,
  extractItemSignals,
} from './factory-protocol.mjs';
import {
  checkGhAuth,
  listRepoLabels,
  postGitHubComment,
  syncRepo,
  syncSingleTask,
} from './github-sync.mjs';
import { runTickOnce } from './orchestrator.mjs';
import {
  HOST_CAPABILITY_ENUMS,
  getHostAdapters,
  resolveActiveHostAdapter,
  sidecarLifecyclePaused,
  sidecarPaused,
} from './hosts/index.mjs';
import { getConfigPath, getDataDir, getToolchainStatus } from './paths.mjs';
import { selectDispatchTargets } from './pool-scheduler.mjs';
import {
  connectRepoSmart,
  detectWorkspaceRepo,
  findLocalRepoPath,
  importFactoryConfig,
  recordFactoryConfigSyncBaseline,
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
  repo: z.string().min(1).optional(),
  name: z.string().optional(),
  description: z.string().optional(),
  unit: z.string().min(1).optional(),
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
  humanChannel: z
    .object({
      enabled: z.boolean().optional(),
      provider: z.string().optional(),
      accountId: z.string().optional(),
      channelId: z.string().optional(),
      channelName: z.string().optional(),
      triggerMode: z.enum(['mention', 'keyword', 'all']).optional(),
      triggerKeywords: z.array(z.string()).optional(),
      notifyOnEscalation: z.boolean().optional(),
      ackReaction: z.boolean().optional(),
      maxAutomatedHops: z.number().optional(),
    })
    .passthrough()
    .optional(),
});

function isProcessAliveSafe(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return null;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    if (err?.code === 'EPERM') return true;
    return false;
  }
}

export function getPluginVersion() {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
    return String(manifest?.version || '1.0.0');
  } catch {
    return '1.0.0';
  }
}

export function getSidecarHealth(db, { cfg = null } = {}) {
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
  let effectiveCfg = cfg;
  if (!effectiveCfg) {
    try {
      effectiveCfg = loadConfig();
    } catch {
      effectiveCfg = null;
    }
  }
  const pollSec = Number(effectiveCfg?.pollIntervalSec ?? 60);
  const ttlMs = Math.max(90_000, (Number.isFinite(pollSec) && pollSec > 0 ? pollSec : 60) * 2000);
  const ttlExpired = Date.now() - Number(hb.updatedAt || 0) > ttlMs;
  const pidAlive = hb.pid ? isProcessAliveSafe(hb.pid) : null;
  const deadPid = pidAlive === false;
  const stale = deadPid || ttlExpired;
  return {
    ...hb,
    stale,
    running: !stale && hb.status !== 'stopped',
  };
}

export function normalizeHostAdapter(raw) {
  const val = String(raw || '').trim().toLowerCase();
  if (!val || !/^[a-z0-9._-]{1,32}$/.test(val)) return '';
  return val;
}

function listConversationEnvCandidates() {
  const vars = new Set();
  for (const adapter of getHostAdapters()) {
    const envVar = String(adapter.getConversationEnvVar?.() || '').trim();
    if (envVar) vars.add(envVar);
  }
  vars.add('CLAUDE_CODE_SESSION_ID');
  vars.add('GTD_CONVERSATION_ID');
  vars.add('MCP_CONVERSATION_ID');
  return Array.from(vars);
}

export function detectHostConversationFromEnv(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  let activeHost = null;
  try {
    activeHost = resolveActiveHostAdapter(source);
  } catch {
    activeHost = null;
  }
  if (activeHost) {
    const adapterConvId = normalizeConversationId(activeHost.detectSessionId(source) || '');
    if (adapterConvId) {
      return {
        conversationId: adapterConvId,
        host: activeHost.id,
        envVar: activeHost.getConversationEnvVar(),
      };
    }
  }
  for (const adapter of getHostAdapters()) {
    if (activeHost && adapter.id === activeHost.id) continue;
    const adapterConvId = normalizeConversationId(adapter.detectSessionId(source) || '');
    if (adapterConvId) {
      return {
        conversationId: adapterConvId,
        host: adapter.id,
        envVar: adapter.getConversationEnvVar(),
      };
    }
  }
  const fallbackHost = normalizeHostAdapter(source.GTD_HOST || '') || 'mcp';
  const fallbackCandidates = [
    ['CLAUDE_CODE_SESSION_ID', 'claude-code'],
    ['GTD_CONVERSATION_ID', fallbackHost],
    ['MCP_CONVERSATION_ID', fallbackHost],
  ];
  for (const [envVar, host] of fallbackCandidates) {
    const conversationId = normalizeConversationId(source[envVar] || '');
    if (conversationId) {
      return { conversationId, host, envVar };
    }
  }
  return { conversationId: '', host: '', envVar: '' };
}

export function normalizeIdentifyNonce(raw) {
  const val = String(raw || '').trim();
  if (!val || val.length < 6 || val.length > 80 || !/^[a-zA-Z0-9._:-]+$/.test(val)) return '';
  return val;
}

const MAX_CONVERSATION_CACHE_ENTRIES = 200;
const IDENTIFY_NONCE_TTL_MS = 30 * 60_000;
const MAX_IDENTIFY_NONCE_ENTRIES = 50;

function trimKvMapByUpdatedAt(entriesMap, maxEntries, tsKey = 'updatedAt') {
  const sorted = Object.entries(entriesMap || {})
    .filter(([, val]) => val && typeof val === 'object')
    .sort((a, b) => Number(b[1]?.[tsKey] || 0) - Number(a[1]?.[tsKey] || 0))
    .slice(0, maxEntries);
  return Object.fromEntries(sorted);
}

export function recordConversationWorkspace(
  db,
  conversationId,
  info = {},
  { nowMs = Date.now() } = {}
) {
  const convId = normalizeConversationId(conversationId);
  if (!db || !convId) return null;
  const entry = {
    conversationId: convId,
    localPath: String(info?.localPath || '').trim(),
    repo: normalizeRepoSlug(info?.repo || ''),
    hasFactoryConfig: Boolean(info?.hasFactoryConfig),
    factoryConfigPath: String(info?.factoryConfigPath || '').trim(),
    detectedAt: Number(info?.detectedAt || nowMs),
    updatedAt: nowMs,
  };
  try {
    const prev = db.getKv('conversation_workspaces', {});
    const map = prev && typeof prev === 'object' ? { ...prev } : {};
    map[convId] = entry;
    db.setKv(
      'conversation_workspaces',
      trimKvMapByUpdatedAt(map, MAX_CONVERSATION_CACHE_ENTRIES, 'updatedAt'),
      nowMs
    );
  } catch {
    // non-fatal
  }
  return entry;
}

export function getConversationWorkspace(db, conversationId) {
  const convId = normalizeConversationId(conversationId);
  if (!db || !convId) return null;
  try {
    const map = db.getKv('conversation_workspaces', {});
    const entry = map && typeof map === 'object' ? map[convId] : null;
    return entry && typeof entry === 'object' ? entry : null;
  } catch {
    return null;
  }
}

export function setConversationRepoBinding(
  db,
  conversationId,
  repo,
  { nowMs = Date.now() } = {}
) {
  const convId = normalizeConversationId(conversationId);
  const slug = normalizeRepoSlug(repo);
  if (!db || !convId || !slug) return '';
  try {
    const prev = db.getKv('conversation_repo_bindings', {});
    const map = prev && typeof prev === 'object' ? { ...prev } : {};
    map[convId] = { repo: slug, updatedAt: nowMs };
    db.setKv(
      'conversation_repo_bindings',
      trimKvMapByUpdatedAt(map, MAX_CONVERSATION_CACHE_ENTRIES, 'updatedAt'),
      nowMs
    );
  } catch {
    // non-fatal
  }
  return slug;
}

export function getConversationRepoBinding(db, conversationId) {
  const convId = normalizeConversationId(conversationId);
  if (!db || !convId) return '';
  try {
    const map = db.getKv('conversation_repo_bindings', {});
    const entry = map && typeof map === 'object' ? map[convId] : null;
    return normalizeRepoSlug(entry?.repo || '');
  } catch {
    return '';
  }
}

export function clearConversationRepoBinding(db, conversationId) {
  const convId = normalizeConversationId(conversationId);
  if (!db || !convId) return false;
  try {
    const prev = db.getKv('conversation_repo_bindings', {});
    if (!prev || typeof prev !== 'object' || !Object.prototype.hasOwnProperty.call(prev, convId)) {
      return false;
    }
    const next = { ...prev };
    delete next[convId];
    db.setKv('conversation_repo_bindings', next, Date.now());
    return true;
  } catch {
    return false;
  }
}

export function clearConversationRepoBindingsForRepo(db, repo) {
  const slug = normalizeRepoSlug(repo);
  if (!db || !slug) return 0;
  const slugLower = slug.toLowerCase();
  try {
    const prev = db.getKv('conversation_repo_bindings', {});
    if (!prev || typeof prev !== 'object') return 0;
    const next = {};
    let removed = 0;
    for (const [convId, entry] of Object.entries(prev)) {
      const entrySlug = normalizeRepoSlug(entry?.repo || '');
      if (entrySlug && entrySlug.toLowerCase() === slugLower) {
        removed += 1;
      } else if (entry && typeof entry === 'object') {
        next[convId] = entry;
      }
    }
    if (removed > 0) {
      db.setKv('conversation_repo_bindings', next, Date.now());
    }
    return removed;
  } catch {
    return 0;
  }
}

export function recordIdentifyNonce(
  db,
  nonce,
  payload = {},
  { nowMs = Date.now() } = {}
) {
  const cleanNonce = normalizeIdentifyNonce(nonce);
  const convId = normalizeConversationId(payload?.conversationId || '');
  if (!db || !cleanNonce || !convId) return null;
  const cleanHost = normalizeHostAdapter(payload?.host || '');
  const entry = {
    nonce: cleanNonce,
    conversationId: convId,
    repo: normalizeRepoSlug(payload?.repo || ''),
    localPath: String(payload?.localPath || '').trim(),
    hasFactoryConfig: Boolean(payload?.hasFactoryConfig),
    factoryConfigPath: String(payload?.factoryConfigPath || '').trim(),
    ...(cleanHost ? { host: cleanHost } : {}),
    identifiedAt: nowMs,
  };
  try {
    const prev = db.getKv('identify_nonces', {});
    const map = {};
    if (prev && typeof prev === 'object') {
      for (const [k, v] of Object.entries(prev)) {
        if (
          v &&
          typeof v === 'object' &&
          nowMs - Number(v.identifiedAt || 0) <= IDENTIFY_NONCE_TTL_MS
        ) {
          map[k] = v;
        }
      }
    }
    map[cleanNonce] = entry;
    db.setKv(
      'identify_nonces',
      trimKvMapByUpdatedAt(map, MAX_IDENTIFY_NONCE_ENTRIES, 'identifiedAt'),
      nowMs
    );
  } catch {
    // non-fatal
  }
  return entry;
}

export function getIdentifyNonceResult(db, nonce, { nowMs = Date.now() } = {}) {
  const cleanNonce = normalizeIdentifyNonce(nonce);
  if (!db || !cleanNonce) return null;
  try {
    const map = db.getKv('identify_nonces', {});
    const entry = map && typeof map === 'object' ? map[cleanNonce] : null;
    if (!entry || typeof entry !== 'object') return null;
    if (nowMs - Number(entry.identifiedAt || 0) > IDENTIFY_NONCE_TTL_MS) {
      return null;
    }
    return normalizeConversationId(entry.conversationId) ? entry : null;
  } catch {
    return null;
  }
}

export function resolveConversationRepo(db, cfg, conversationId, { workspaceContext = null } = {}) {
  const convId = normalizeConversationId(conversationId);
  if (!convId) return '';
  const configured = new Set((cfg?.repos || []).map((r) => r.repo).filter(Boolean));
  if (configured.size === 0) return '';
  const configuredLower = new Map(
    (cfg?.repos || [])
      .filter((r) => r?.repo)
      .map((r) => [String(r.repo).toLowerCase(), r.repo])
  );

  const boundRepo = getConversationRepoBinding(db, convId);
  const canonicalBound = boundRepo ? configuredLower.get(boundRepo.toLowerCase()) || '' : '';
  if (canonicalBound) {
    return canonicalBound;
  }

  const subRepos = [];
  for (const sub of cfg?.subscriptions || []) {
    if (!sub?.repo) continue;
    const canonicalSubRepo = configuredLower.get(String(sub.repo).toLowerCase()) || '';
    if (!canonicalSubRepo) continue;
    const matchedDirect = sub.conversationId === convId;
    const matchedPool =
      sub.routeMode === 'pool' &&
      Array.isArray(sub.poolMembers) &&
      sub.poolMembers.some((m) => m?.conversationId === convId);
    if ((matchedDirect || matchedPool) && !subRepos.includes(canonicalSubRepo)) {
      subRepos.push(canonicalSubRepo);
    }
  }
  const wsSlug = normalizeRepoSlug(workspaceContext?.repo || '');
  const canonicalWsRepo = wsSlug ? configuredLower.get(wsSlug.toLowerCase()) || '' : '';
  if (subRepos.length > 0) {
    if (canonicalWsRepo && subRepos.includes(canonicalWsRepo)) {
      return canonicalWsRepo;
    }
    return subRepos[0];
  }

  if (canonicalWsRepo) {
    return canonicalWsRepo;
  }
  return '';
}

export async function detectWorkspaceContext(
  db,
  { workspacePath = '', hostPaths = [], conversationId = '', allowGlobalFallback = true } = {}
) {
  const convId = normalizeConversationId(conversationId);
  const explicitCandidates = Array.from(
    new Set(
      [
        ...(workspacePath && String(workspacePath).trim() ? [String(workspacePath).trim()] : []),
        ...(Array.isArray(hostPaths) ? hostPaths : []),
      ]
        .map((p) => String(p || '').trim())
        .filter(Boolean)
    )
  );

  if (convId || !allowGlobalFallback) {
    for (const p of explicitCandidates) {
      const info = await detectWorkspaceRepo(p);
      if (!info) continue;
      if (db) rememberRepoLocalPath(db, info.repo, info.localPath);
      if (convId && db) {
        recordConversationWorkspace(db, convId, info);
      }
      return info;
    }
    if (explicitCandidates.length > 0) {
      const emptyInfo = {
        localPath: explicitCandidates[0],
        repo: '',
        hasFactoryConfig: false,
        factoryConfigPath: '',
        detectedAt: Date.now(),
      };
      if (convId && db) {
        recordConversationWorkspace(db, convId, emptyInfo);
        return emptyInfo;
      }
      return null;
    }
    if (convId && db) {
      const convSaved = getConversationWorkspace(db, convId);
      if (convSaved) {
        if (convSaved.repo && convSaved.localPath) {
          const fresh = await detectWorkspaceRepo(convSaved.localPath);
          if (fresh) {
            recordConversationWorkspace(db, convId, fresh);
            return fresh;
          }
        }
        return convSaved;
      }
    }
    return null;
  }

  const saved = db.getKv('workspace_context', null);
  const candidates = Array.from(
    new Set([
      ...explicitCandidates,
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
          subscriptionIds: [...subIds],
          statuses: ['pending', 'waiting_target', 'claimed', 'queued', 'started', 'unconfirmed', 'failed', 'blocked_hop_limit'],
          limit: 50,
        })
        .filter((i) => subIds.has(i.subscription_id))
    : [];
  return {
    pendingCount: channelInboxRows.filter((i) => ['pending', 'claimed', 'queued', 'started'].includes(i.status))
      .length,
    waitingTargetCount: channelInboxRows.filter((i) => i.status === 'waiting_target').length,
    failedCount: channelInboxRows.filter((i) => i.status === 'failed').length,
    blockedHopCount: channelInboxRows.filter((i) => i.status === 'blocked_hop_limit').length,
    items: channelInboxRows.slice(0, 20),
  };
}

function resolveOptionalRepoSlug(repo) {
  if (repo === undefined || repo === null || repo === '') return '';
  const slug = normalizeRepoSlug(repo);
  if (!slug) {
    throw new Error(`Invalid repository slug: ${repo}`);
  }
  return slug;
}

function filterChannelRuntimeStatusForSubs(rawStatus, subs = [], subIds = new Set()) {
  const boundAccountIds = new Set(
    (subs || [])
      .map((s) => String(s?.humanChannel?.accountId || '').trim())
      .filter(Boolean)
  );
  const filtered = {};
  for (const [accountId, entry] of Object.entries(rawStatus || {})) {
    if (!boundAccountIds.has(accountId)) continue;
    if (entry && typeof entry === 'object' && Array.isArray(entry.subscriptionIds)) {
      filtered[accountId] = {
        ...entry,
        subscriptionIds: entry.subscriptionIds.filter((id) => subIds.has(id)),
      };
    } else {
      filtered[accountId] = entry;
    }
  }
  return filtered;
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

export function readSchemaVersion(db) {
  if (!db) return 0;
  if (typeof db.getSchemaVersion === 'function') {
    try {
      const version = Number(db.getSchemaVersion());
      return Number.isInteger(version) && version >= 0 ? version : 0;
    } catch {
      return 0;
    }
  }
  try {
    const row = db.conn?.prepare?.('PRAGMA user_version')?.get?.();
    const version = Number(row?.user_version ?? 0);
    return Number.isInteger(version) && version >= 0 ? version : 0;
  } catch {
    return 0;
  }
}

export function readUnconfirmedDeliveries(db, repo = '') {
  if (!db) return 0;
  const cleanRepo = String(repo || '').trim();
  if (typeof db.countUnconfirmedDeliveries === 'function') {
    try {
      const count = Number(db.countUnconfirmedDeliveries({ repo: cleanRepo }));
      return Number.isFinite(count) && count >= 0 ? count : 0;
    } catch {
      return 0;
    }
  }
  try {
    const row = cleanRepo
      ? db.conn?.prepare?.(`SELECT COUNT(*) AS cnt FROM dispatch_log WHERE status = 'unconfirmed' AND repo = ?`)?.get?.(cleanRepo)
      : db.conn?.prepare?.(`SELECT COUNT(*) AS cnt FROM dispatch_log WHERE status = 'unconfirmed'`)?.get?.();
    const count = Number(row?.cnt ?? 0);
    return Number.isFinite(count) && count >= 0 ? count : 0;
  } catch {
    return 0;
  }
}

function resolveStatusDataDir(db, explicitDataDir = '') {
  const explicit = String(explicitDataDir || '').trim();
  if (explicit) return path.resolve(explicit);
  const dbPath = String(db?.dbPath || '').trim();
  if (dbPath && dbPath !== ':memory:') {
    return path.dirname(path.resolve(dbPath));
  }
  try {
    return getDataDir();
  } catch {
    return '';
  }
}

export function readSidecarPauseState(db, explicitDataDir = '') {
  const dataDir = resolveStatusDataDir(db, explicitDataDir);
  if (!dataDir) {
    return { paused: false, lifecyclePaused: false };
  }
  return {
    paused: sidecarPaused(dataDir),
    lifecyclePaused: sidecarLifecyclePaused(dataDir),
  };
}

export function buildHostInfo(hostAdapter) {
  const capabilities = {};
  const rawCaps = hostAdapter?.capabilities && typeof hostAdapter.capabilities === 'object'
    ? hostAdapter.capabilities
    : {};
  for (const key of Object.keys(HOST_CAPABILITY_ENUMS)) {
    if (Object.prototype.hasOwnProperty.call(rawCaps, key)) {
      capabilities[key] = rawCaps[key];
    }
  }
  for (const [key, value] of Object.entries(rawCaps)) {
    if (!Object.prototype.hasOwnProperty.call(capabilities, key)) {
      capabilities[key] = value;
    }
  }
  return {
    id: hostAdapter.id,
    name: hostAdapter.name,
    capabilities,
  };
}

export async function opStatus(
  db,
  cfg,
  {
    currentConversationId = '',
    workspacePath = '',
    hostPaths = [],
    repo = '',
    localConversations = null,
    dataDir = '',
  } = {}
) {
  const scopedSlug = resolveOptionalRepoSlug(repo);
  const auth = await checkGhAuth();
  db.setKv('gh_auth_cache', { ...auth, checkedAt: Date.now() }, Date.now());
  const workspaceContext = await detectWorkspaceContext(db, { workspacePath, hostPaths });
  const nowMs = Date.now();
  db.reapExpiredOccupancy(nowMs);

  const hostAdapter = resolveActiveHostAdapter(process.env);
  const hostInfo = buildHostInfo(hostAdapter);
  const schemaVersion = readSchemaVersion(db);
  const sidecarPause = readSidecarPauseState(db, dataDir);

  if (!scopedSlug) {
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
      schemaVersion,
      dispatchEnabled: cfg.dispatchEnabled,
      pollIntervalSec: cfg.pollIntervalSec,
      channelPollIntervalSec: cfg.channelPollIntervalSec,
      channelRuntimeStatus,
      channelInboxSummary,
      currentConversationId: normalizeConversationId(currentConversationId),
      workspaceContext,
      sidecar: getSidecarHealth(db, { cfg }),
      sidecarPause,
      unconfirmedDeliveries: readUnconfirmedDeliveries(db),
      auth,
      hostInfo,
      toolchain: getToolchainStatus(),
      reposCount: cfg.repos.length,
      subscriptionsCount: cfg.subscriptions.length,
      activeOccupancies,
      recentDispatches,
    };
  }

  const slugLower = scopedSlug.toLowerCase();
  const matchedRepos = (cfg.repos || []).filter(
    (r) => normalizeRepoSlug(r.repo).toLowerCase() === slugLower
  );
  const matchedSubs = (cfg.subscriptions || []).filter(
    (s) => normalizeRepoSlug(s.repo).toLowerCase() === slugLower
  );
  const canonicalRepo = matchedRepos[0]?.repo || matchedSubs[0]?.repo || scopedSlug;
  const scopedCfg = {
    ...cfg,
    repos: matchedRepos,
    subscriptions: matchedSubs,
  };
  const configuredRepos = new Set(matchedRepos.map((r) => r.repo));
  const activeOccupancies = configuredRepos.size
    ? db
        .listActiveOccupancy({ repo: canonicalRepo, nowMs })
        .filter((o) => configuredRepos.has(o.repo))
    : [];
  const recentDispatches = configuredRepos.size
    ? db
        .listDispatchLogs({ repo: canonicalRepo, limit: 80 })
        .filter((l) => configuredRepos.has(l.repo))
        .slice(0, 15)
    : [];
  const {
    subIds,
    channelCursors,
    channelRuntimeStatus: rawChannelRuntimeStatus,
    channelInboxSummary,
  } = buildChannelRuntimeSnapshot(db, scopedCfg);
  const channelRuntimeStatus = filterChannelRuntimeStatusForSubs(
    rawChannelRuntimeStatus,
    matchedSubs,
    subIds
  );

  const rawSidecar = getSidecarHealth(db, { cfg: scopedCfg });
  const sidecar = {
    ...rawSidecar,
    ...(Array.isArray(rawSidecar.syncedRepos)
      ? {
          syncedRepos: rawSidecar.syncedRepos.filter(
            (r) => normalizeRepoSlug(r).toLowerCase() === slugLower
          ),
        }
      : {}),
    ...(Object.prototype.hasOwnProperty.call(rawSidecar, 'activeOccupancies')
      ? { activeOccupancies: activeOccupancies.length }
      : {}),
  };

  const scopedWorkspaceContext =
    workspaceContext &&
    workspaceContext.repo &&
    normalizeRepoSlug(workspaceContext.repo).toLowerCase() !== slugLower
      ? null
      : workspaceContext;

  const syncState = db.getRepoSyncState(canonicalRepo);
  const tasks = configuredRepos.size
    ? db.listRepoItems({ repo: canonicalRepo, limit: 250 })
    : [];
  const dispatchLogsForAgents = configuredRepos.size
    ? db.listDispatchLogs({ repo: canonicalRepo, limit: 120 })
    : [];
  const queuedBusyLogs =
    configuredRepos.size && typeof db.listQueuedBusyDispatches === 'function'
      ? db
          .listQueuedBusyDispatches('', 200)
          .filter((l) => normalizeRepoSlug(l.repo).toLowerCase() === slugLower)
      : [];
  const inboxItemsForAgents = subIds.size
    ? db
        .listChannelInboxItems({
          subscriptionIds: [...subIds],
          statuses: ['pending', 'waiting_target', 'claimed', 'queued', 'started'],
          limit: 200,
        })
        .filter((i) => subIds.has(i.subscription_id))
    : [];
  let resolvedConversations = Array.isArray(localConversations) ? localConversations : [];
  if (
    !Array.isArray(localConversations) &&
    hostAdapter.capabilities.livenessProbe === 'api' &&
    typeof hostAdapter.listSessions === 'function'
  ) {
    try {
      const sRes = await hostAdapter.listSessions({ pageSize: 50, timeoutMs: 800, env: process.env });
      if (sRes?.available && Array.isArray(sRes.sessions)) {
        resolvedConversations = sRes.sessions;
      }
    } catch {
      resolvedConversations = [];
    }
  }
  const agentStateRes = buildAgentStatesForRepo({
    cfg,
    repo: canonicalRepo,
    subscriptions: matchedSubs,
    tasks,
    occupancies: activeOccupancies,
    dispatchLogs: dispatchLogsForAgents,
    queuedBusyLogs,
    channelInboxItems: inboxItemsForAgents,
    channelCursors,
    channelRuntimeStatus,
    syncState,
    sidecar,
    localConversations: resolvedConversations,
    livenessProbe: hostInfo.capabilities.livenessProbe,
    livenessObservations: db.getKv('lease_liveness_observations', {}),
    nowMs,
  });

  return {
    version: getPluginVersion(),
    schemaVersion,
    repo: canonicalRepo,
    dispatchEnabled: cfg.dispatchEnabled,
    pollIntervalSec: cfg.pollIntervalSec,
    channelPollIntervalSec: cfg.channelPollIntervalSec,
    channelRuntimeStatus,
    channelInboxSummary,
    currentConversationId: normalizeConversationId(currentConversationId),
    workspaceContext: scopedWorkspaceContext,
    sidecar,
    sidecarPause,
    unconfirmedDeliveries: readUnconfirmedDeliveries(db, canonicalRepo),
    auth,
    hostInfo,
    toolchain: getToolchainStatus(),
    reposCount: matchedRepos.length,
    subscriptionsCount: matchedSubs.length,
    activeOccupancies,
    recentDispatches,
    syncState,
    agentStates: agentStateRes.agents,
    syncSummary: agentStateRes.syncSummary,
  };
}

export async function opListRepos(
  db,
  cfg,
  { workspacePath = '', hostPaths = [], repo = '' } = {}
) {
  const scopedSlug = resolveOptionalRepoSlug(repo);
  const workspaceContext = await detectWorkspaceContext(db, { workspacePath, hostPaths });
  if (!scopedSlug) {
    return {
      workspaceContext,
      repos: cfg.repos,
      subscriptions: cfg.subscriptions,
    };
  }
  const slugLower = scopedSlug.toLowerCase();
  return {
    workspaceContext,
    repos: (cfg.repos || []).filter(
      (r) => normalizeRepoSlug(r.repo).toLowerCase() === slugLower
    ),
    subscriptions: (cfg.subscriptions || []).filter(
      (s) => normalizeRepoSlug(s.repo).toLowerCase() === slugLower
    ),
  };
}

export function opUpsertRepo(cfg, args, { db = null, configPath = '' } = {}) {
  const input = { ...(args || {}) };
  if (input.localPath !== undefined) {
    const trimmed = String(input.localPath).trim();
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
    input.localPath = trimmed;
  }
  const targetConfigPath = configPath || getConfigPath();
  const { saved, repo } = withConfigLockSync(
    () => {
      const currentCfg = fs.existsSync(targetConfigPath) ? loadConfig(targetConfigPath) : cfg;
      const { config: nextCfg, repo: nextRepo } = upsertRepo(currentCfg, input);
      const persisted = saveConfig(nextCfg, targetConfigPath);
      return { saved: persisted, repo: nextRepo };
    },
    { configPath: targetConfigPath }
  );
  if (db && repo?.localPath) {
    rememberRepoLocalPath(db, repo.repo, repo.localPath);
  }
  return {
    repo,
    totalRepos: saved.repos.length,
    config: saved,
  };
}

export function opRemoveRepo(db, cfg, { repo, configPath = '' }) {
  const targetConfigPath = configPath || getConfigPath();
  const { saved, removed, removedRepo, removedSubIds } = withConfigLockSync(
    () => {
      const currentCfg = fs.existsSync(targetConfigPath) ? loadConfig(targetConfigPath) : cfg;
      const res = removeRepo(currentCfg, repo);
      if (!res.removed) {
        return { saved: currentCfg, removed: false, removedRepo: '', removedSubIds: [] };
      }
      const oldSubIds = (currentCfg.subscriptions || [])
        .filter((s) => s.repo === res.removedRepo)
        .map((s) => s.id);
      const persisted = saveConfig(res.config, targetConfigPath);
      return {
        saved: persisted,
        removed: true,
        removedRepo: res.removedRepo,
        removedSubIds: oldSubIds,
      };
    },
    { configPath: targetConfigPath }
  );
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
  return {
    removed,
    repo: removedRepo || repo,
    config: saved,
  };
}

export async function opImportFactory(
  db,
  cfg,
  {
    localPath = '',
    repo = '',
    dryRun = false,
    syncMissingLabels = false,
    hostPaths = [],
    configPath = '',
    execFn,
  } = {}
) {
  let effectivePath = String(localPath || '').trim();
  const rawRepo = String(repo || '').trim();
  const slug = rawRepo ? normalizeRepoSlug(rawRepo) : '';
  if (rawRepo && !slug) {
    throw new Error(`Invalid repository slug: ${repo}`);
  }
  if (!effectivePath && slug) {
    const resolved = await resolveLocalPathForRepo(db, cfg, slug, { hostPaths });
    if (resolved?.localPath) effectivePath = resolved.localPath;
  } else if (!effectivePath && !slug) {
    const ws = await detectWorkspaceContext(db, { hostPaths });
    if (ws?.localPath) effectivePath = ws.localPath;
  }
  const targetConfigPath = configPath || getConfigPath();
  const runImport = (baseCfg) =>
    importFactoryConfig(baseCfg, {
      localPath: effectivePath,
      repo: slug || '',
      dryRun: Boolean(dryRun),
      configPath: targetConfigPath,
      execFn,
    });
  const res = dryRun
    ? await runImport(cfg)
    : await withConfigLock(
        async () => {
          const currentCfg = fs.existsSync(targetConfigPath) ? loadConfig(targetConfigPath) : cfg;
          return runImport(currentCfg);
        },
        { configPath: targetConfigPath }
      );
  if (!dryRun && res?.applied && res?.repo?.repo) {
    if (res?.repo?.localPath) {
      rememberRepoLocalPath(db, res.repo.repo, res.repo.localPath);
    }
    if (db && res?.configHash) {
      recordFactoryConfigSyncBaseline(db, res.repo.repo, {
        configHash: res.configHash,
        source: res.configSource || 'local',
      });
    }
    if (syncMissingLabels && Array.isArray(res.declaredLabels) && res.declaredLabels.length > 0) {
      try {
        res.labelSyncResult = await syncMissingRepoLabels(res.repo.repo, {
          labels: res.declaredLabels,
          dryRun: false,
          execFn,
        });
      } catch (err) {
        res.labelSyncWarning = String(err?.stderr || err?.message || err || '同步缺失标签失败').trim();
      }
    }
  }
  return res;
}

export async function opConnectRepo(
  db,
  cfg,
  { repo, localPath = '', sync = true, configPath = '', execFn } = {}
) {
  const targetConfigPath = configPath || getConfigPath();
  return withConfigLock(
    async () => {
      const currentCfg = fs.existsSync(targetConfigPath) ? loadConfig(targetConfigPath) : cfg;
      return connectRepoSmart(db, currentCfg, {
        repo,
        localPath: localPath || '',
        sync: sync !== false,
        configPath: targetConfigPath,
        execFn,
      });
    },
    { configPath: targetConfigPath, timeoutMs: 15_000 }
  );
}

export function opUpsertRole(cfg, args, { configPath = '' } = {}) {
  const parsed = roleSubscriptionInputSchema.parse(args || {});
  const targetConfigPath = configPath || getConfigPath();
  const { saved, subscription } = withConfigLockSync(
    () => {
      const currentCfg = fs.existsSync(targetConfigPath) ? loadConfig(targetConfigPath) : cfg;
      const existing = parsed.id
        ? (currentCfg.subscriptions || []).find((s) => s.id === String(parsed.id).trim())
        : null;
      if (!existing && (!parsed.repo || !parsed.unit)) {
        throw new Error('repo and unit are required when creating a new role subscription');
      }
      const roleInput = existing
        ? {
            ...parsed,
            repo: parsed.repo || existing.repo,
            unit: parsed.unit || existing.unit,
          }
        : parsed;
      const { config: nextCfg, subscription: nextSub } = upsertSubscription(
        currentCfg,
        roleInput,
        { mergeExisting: Boolean(existing) }
      );
      const persisted = saveConfig(nextCfg, targetConfigPath);
      return { saved: persisted, subscription: nextSub };
    },
    { configPath: targetConfigPath }
  );
  return { subscription, config: saved };
}

export function opRemoveRole(db, cfg, { subscriptionId, configPath = '' }) {
  const cleanId = String(subscriptionId || '').trim();
  if (!cleanId) {
    throw new Error('subscriptionId is required');
  }
  const targetConfigPath = configPath || getConfigPath();
  const { saved, removed } = withConfigLockSync(
    () => {
      const currentCfg = fs.existsSync(targetConfigPath) ? loadConfig(targetConfigPath) : cfg;
      const res = removeSubscription(currentCfg, cleanId);
      const persisted = res.removed ? saveConfig(res.config, targetConfigPath) : currentCfg;
      return { saved: persisted, removed: res.removed };
    },
    { configPath: targetConfigPath }
  );
  if (removed) {
    db.deleteSubscriptionData(cleanId);
  }
  return { removed, subscriptionId: cleanId, config: saved };
}

async function resolveAuthLoginWithFallback(db, { execFn } = {}) {
  let authLogin = db.getKv('gh_auth_cache', null)?.login || '';
  if (!authLogin) {
    const auth = await checkGhAuth(execFn ? { execFn } : undefined);
    if (auth?.ok && auth.login) {
      authLogin = auth.login;
      db.setKv('gh_auth_cache', { ...auth, checkedAt: Date.now() }, Date.now());
    }
  }
  return authLogin;
}

export async function opApplyPreset(
  db,
  cfg,
  { repo, preset, replaceExisting = false, hostPaths = [], configPath = '', execFn }
) {
  const slug = normalizeRepoSlug(repo);
  if (!slug) {
    throw new Error('Invalid repository slug (expected owner/name)');
  }
  const authLogin = await resolveAuthLoginWithFallback(db, { execFn });
  const { localPath } = await resolveLocalPathForRepo(db, cfg, slug, { hostPaths });
  const targetConfigPath = configPath || getConfigPath();
  const { res, prevSubIds } = await withConfigLock(
    () => {
      const currentCfg = fs.existsSync(targetConfigPath) ? loadConfig(targetConfigPath) : cfg;
      const oldSubIds = (currentCfg.subscriptions || [])
        .filter((s) => s.repo === slug)
        .map((s) => s.id);
      const applied = applyRepoPreset(currentCfg, {
        repo: slug,
        preset,
        localPath,
        authLogin,
        replaceExisting: Boolean(replaceExisting),
        configPath: targetConfigPath,
      });
      return { res: applied, prevSubIds: oldSubIds };
    },
    { configPath: targetConfigPath }
  );
  if (replaceExisting) {
    for (const oldSubId of prevSubIds) {
      db.deleteSubscriptionData(oldSubId);
    }
  }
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
    configPath = '',
    execFn,
  }
) {
  const slug = normalizeRepoSlug(repo);
  if (!slug) {
    throw new Error('Invalid repository slug (expected owner/name)');
  }
  const ws = await detectWorkspaceContext(db, { hostPaths });
  const { localPath: resolvedLocalPath, autoDetected } = await resolveLocalPathForRepo(
    db,
    cfg,
    slug,
    { explicitLocalPath: localPath || '', hostPaths }
  );
  const authLogin = await resolveAuthLoginWithFallback(db, { execFn });
  const targetConfigPath = configPath || getConfigPath();

  let res;
  let prevSubIds = [];
  if (dryRun) {
    res = await initFactoryRepository(cfg, {
      repo: slug,
      localPath: resolvedLocalPath,
      authLogin,
      syncLabels: syncLabels !== false,
      writeScaffold: writeScaffold !== false,
      overwrite: Boolean(overwrite),
      applySubscriptions: applySubscriptions !== false,
      replaceExisting: Boolean(replaceExisting),
      dryRun: true,
      configPath: targetConfigPath,
      execFn,
    });
  } else {
    const locked = await withConfigLock(
      async () => {
        const currentCfg = fs.existsSync(targetConfigPath) ? loadConfig(targetConfigPath) : cfg;
        const oldSubIds = (currentCfg.subscriptions || [])
          .filter((s) => s.repo === slug)
          .map((s) => s.id);
        const initRes = await initFactoryRepository(currentCfg, {
          repo: slug,
          localPath: resolvedLocalPath,
          authLogin,
          syncLabels: syncLabels !== false,
          writeScaffold: writeScaffold !== false,
          overwrite: Boolean(overwrite),
          applySubscriptions: applySubscriptions !== false,
          replaceExisting: Boolean(replaceExisting),
          dryRun: false,
          configPath: targetConfigPath,
          execFn,
        });
        return { initRes, oldSubIds };
      },
      { configPath: targetConfigPath, timeoutMs: 15_000 }
    );
    res = locked.initRes;
    prevSubIds = locked.oldSubIds;
  }
  res.autoDetected = autoDetected;

  if (!dryRun && replaceExisting) {
    for (const oldSubId of prevSubIds) {
      db.deleteSubscriptionData(oldSubId);
    }
  }
  if (!dryRun && res.localPath) {
    rememberRepoLocalPath(db, slug, res.localPath);
    const localCfgPath = path.join(path.resolve(res.localPath), 'factory', 'config.json');
    if (db && fs.existsSync(localCfgPath)) {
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
  }
  if (!dryRun && res.localPath && ws?.repo === res.repo) {
    await detectWorkspaceContext(db, { workspacePath: res.localPath, hostPaths });
  }
  return res;
}

export async function ensureSubscriptionLabelsSynced(
  repo,
  subscription,
  { execFn } = {}
) {
  const slug = normalizeRepoSlug(repo || subscription?.repo);
  if (!slug) {
    throw new Error('Invalid repository slug (expected owner/name)');
  }
  const labels = collectDesiredLabelsForRepo({
    subscriptions: subscription ? [subscription] : [],
  });
  if (labels.length === 0) {
    return {
      repo: slug,
      skipped: true,
      reason: 'no_labels',
      existingCount: 0,
      desiredCount: 0,
      skippedExisting: [],
      missingLabels: [],
      created: [],
      failed: [],
      syncedCount: 0,
      failedCount: 0,
      results: [],
    };
  }
  return syncMissingRepoLabels(slug, {
    labels,
    dryRun: false,
    ...(execFn ? { execFn } : {}),
  });
}

export async function opListRepoLabels(repo, { execFn } = {}) {
  const slug = normalizeRepoSlug(repo);
  if (!slug) {
    throw new Error('Invalid repository slug (expected owner/name)');
  }
  const labels = await listRepoLabels(slug, execFn ? { execFn } : undefined);
  return { repo: slug, labels };
}

export async function opSyncLabels(
  db,
  cfg,
  {
    repo,
    labels = [],
    includeStandard = false,
    dryRun = false,
    hostPaths = [],
    execFn,
  } = {}
) {
  const slug = normalizeRepoSlug(repo);
  if (!slug) {
    throw new Error('Invalid repository slug (expected owner/name)');
  }
  const currentCfg = cfg || loadConfig();
  const repoEntry = (currentCfg.repos || []).find((r) => r.repo === slug) || null;
  const subscriptions = (currentCfg.subscriptions || []).filter(
    (s) => s.repo === slug && s.enabled !== false
  );

  let factoryConfig = null;
  let localPath = String(repoEntry?.localPath || '').trim();
  if (!localPath && db) {
    const resolved = await resolveLocalPathForRepo(db, currentCfg, slug, { hostPaths }).catch(
      () => null
    );
    localPath = String(resolved?.localPath || '').trim();
  }
  const relFactoryPath = String(repoEntry?.factoryConfigPath || 'factory/config.json').trim() || 'factory/config.json';
  if (localPath) {
    const candidate = path.join(path.resolve(localPath), relFactoryPath);
    if (fs.existsSync(candidate)) {
      try {
        factoryConfig = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      } catch {
        // non-fatal
      }
    }
  }

  const desired = collectDesiredLabelsForRepo({
    subscriptions,
    factoryConfig,
    extraLabels: labels,
    includeStandard: Boolean(includeStandard),
  });

  return syncMissingRepoLabels(slug, {
    labels: desired,
    dryRun: Boolean(dryRun),
    ...(execFn ? { execFn } : {}),
  });
}

export function opFactoryLabelWorkflowTemplate({ factoryConfigPath = 'factory/config.json' } = {}) {
  const cleanPath = String(factoryConfigPath || 'factory/config.json').trim() || 'factory/config.json';
  return {
    path: '.github/workflows/factory-labels-sync.yml',
    factoryConfigPath: cleanPath,
    yaml: renderFactoryLabelsSyncWorkflowYaml({ factoryConfigPath: cleanPath }),
  };
}

export async function opBindConversation(
  db,
  cfg,
  {
    subscriptionId,
    memberId = '',
    conversationId = '',
    windowMode = '',
    model,
    fallbackModels,
    nonce = '',
    workspacePath = '',
    hostPaths = [],
    host = '',
    configPath = '',
  }
) {
  const mode = windowMode || '';
  const cleanHost = normalizeHostAdapter(host);
  const convId = mode === 'ephemeral' ? '' : normalizeConversationId(conversationId || '');
  if (mode !== 'ephemeral' && !convId) {
    throw new Error(
      `Could not detect conversationId from host environment (${listConversationEnvCandidates().join(' / ')}); pass --conversation explicitly or use --mode ephemeral.`
    );
  }
  const targetConfigPath = configPath || getConfigPath();
  const res = await withConfigLock(
    () => {
      const currentCfg = fs.existsSync(targetConfigPath) ? loadConfig(targetConfigPath) : cfg;
      const bound = bindConversation(currentCfg, {
        subscriptionId,
        memberId,
        conversationId: convId,
        windowMode: mode,
        model,
        fallbackModels,
      });
      saveConfig(bound.config, targetConfigPath);
      return bound;
    },
    { configPath: targetConfigPath }
  );
  const nowMs = Date.now();
  db.setKv(
    'last_bind_event',
    {
      subscriptionId: res.subscription.id,
      memberId: res.member?.memberId || '',
      conversationId: convId,
      windowMode: mode || res.member?.windowMode || res.subscription.routeMode,
      ...(cleanHost ? { host: cleanHost } : {}),
      boundAt: nowMs,
    },
    nowMs
  );
  if (mode !== 'ephemeral' && convId) {
    db.setKv(
      'identified_window',
      {
        conversationId: convId,
        ...(cleanHost ? { host: cleanHost } : {}),
        identifiedAt: nowMs,
      },
      nowMs
    );
    setConversationRepoBinding(db, convId, res.subscription.repo, { nowMs });

    const candidatePaths = Array.from(
      new Set(
        [workspacePath, ...(Array.isArray(hostPaths) ? hostPaths : [])]
          .map((p) => String(p || '').trim())
          .filter(Boolean)
      )
    );
    let detected = null;
    for (const p of candidatePaths) {
      const info = await detectWorkspaceRepo(p);
      if (info) {
        detected = info;
        rememberRepoLocalPath(db, info.repo, info.localPath);
        recordConversationWorkspace(db, convId, info, { nowMs });
        break;
      }
    }
    if (!detected) {
      detected = getConversationWorkspace(db, convId);
    }
    const cleanNonce = normalizeIdentifyNonce(nonce);
    if (cleanNonce) {
      recordIdentifyNonce(
        db,
        cleanNonce,
        {
          conversationId: convId,
          repo: res.subscription.repo,
          localPath: detected?.localPath || '',
          hasFactoryConfig: Boolean(detected?.hasFactoryConfig),
          factoryConfigPath: detected?.factoryConfigPath || '',
          ...(cleanHost ? { host: cleanHost } : {}),
        },
        { nowMs }
      );
    }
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
    ...(cleanHost ? { host: cleanHost } : {}),
    displaced: res.displaced || [],
  };
}

export async function opIdentifyWindow(
  db,
  { conversationId = '', nonce = '', workspacePath = '', hostPaths = [], host = '' } = {}
) {
  const cleanHost = normalizeHostAdapter(host);
  const convId = normalizeConversationId(conversationId || '');
  if (!convId) {
    throw new Error(
      `Could not detect conversationId from host environment (${listConversationEnvCandidates().join(' / ')}); pass --conversation explicitly.`
    );
  }
  const now = Date.now();
  const candidatePaths = Array.from(
    new Set(
      [workspacePath, ...(Array.isArray(hostPaths) ? hostPaths : [])]
        .map((p) => String(p || '').trim())
        .filter(Boolean)
    )
  );
  let info = null;
  for (const p of candidatePaths) {
    const detected = await detectWorkspaceRepo(p);
    if (detected) {
      info = detected;
      rememberRepoLocalPath(db, detected.repo, detected.localPath);
      recordConversationWorkspace(db, convId, detected, { nowMs: now });
      break;
    }
  }
  if (!info && candidatePaths.length > 0) {
    recordConversationWorkspace(
      db,
      convId,
      {
        localPath: candidatePaths[0],
        repo: '',
        hasFactoryConfig: false,
        factoryConfigPath: '',
      },
      { nowMs: now }
    );
  }
  const cleanNonce = normalizeIdentifyNonce(nonce);
  db.setKv(
    'identified_window',
    {
      conversationId: convId,
      identifiedAt: now,
      ...(cleanNonce ? { nonce: cleanNonce } : {}),
      ...(cleanHost ? { host: cleanHost } : {}),
    },
    now
  );
  const effectiveWs = info || getConversationWorkspace(db, convId);
  if (cleanNonce) {
    recordIdentifyNonce(
      db,
      cleanNonce,
      {
        conversationId: convId,
        repo: effectiveWs?.repo || '',
        localPath: effectiveWs?.localPath || candidatePaths[0] || '',
        hasFactoryConfig: Boolean(effectiveWs?.hasFactoryConfig),
        factoryConfigPath: effectiveWs?.factoryConfigPath || '',
        ...(cleanHost ? { host: cleanHost } : {}),
      },
      { nowMs: now }
    );
  }
  return {
    conversationId: convId,
    ...(cleanNonce ? { nonce: cleanNonce } : {}),
    ...(cleanHost ? { host: cleanHost } : {}),
    ...(effectiveWs?.repo ? { repo: effectiveWs.repo, localPath: effectiveWs.localPath } : {}),
  };
}

export function opListTasks(
  db,
  { repo = '', stage = '', priority = '', state = 'open', kind = '', query = '', limit = 100 } = {}
) {
  const rawRepo = String(repo || '').trim();
  const slug = rawRepo ? normalizeRepoSlug(rawRepo) : '';
  if (rawRepo && !slug) {
    throw new Error(`Invalid repository slug: ${repo}`);
  }
  const items = db.listRepoItems({
    repo: slug,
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
  const rawRepo = String(repo || '').trim();
  const slug = rawRepo ? normalizeRepoSlug(rawRepo) : '';
  if (rawRepo && !slug) {
    throw new Error(`Invalid repository slug: ${repo}`);
  }
  const cleanSub = String(subscriptionId || '').trim();
  const cleanMember = String(memberId || '').trim();
  const cleanSlot = String(slot || '').trim();
  const hasNumber = number !== undefined && number !== null && Number.isFinite(Number(number));
  if (!slug && !hasNumber && !cleanSub && !cleanMember && !cleanSlot) {
    throw new Error(
      'At least one filter (--repo, --number, --sub, --member, or --slot) is required to release slots'
    );
  }
  const released = db.releaseOccupancy({
    repo: slug,
    number,
    subscriptionId: cleanSub,
    memberId: cleanMember,
    slot: cleanSlot,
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
  const rawRepo = String(repo || '').trim();
  if (rawRepo) {
    const slug = normalizeRepoSlug(rawRepo);
    if (!slug) {
      throw new Error(`Invalid repository slug: ${repo}`);
    }
    const targetRepo = cfg.repos.find((r) => r.repo === slug);
    if (!targetRepo) throw new Error(`Repo not configured: ${slug}`);
    return syncRepo(db, targetRepo, { forceFull: Boolean(forceFull) });
  }
  if (evaluateOnly) {
    return runTickOnce(db, cfg, { skipSync: true });
  }
  return runTickOnce(db, cfg);
}

export function opUpdateConfig(cfg, args, { configPath = '' } = {}) {
  const targetConfigPath = configPath || getConfigPath();
  const saved = withConfigLockSync(
    () => {
      const currentCfg = fs.existsSync(targetConfigPath) ? loadConfig(targetConfigPath) : cfg;
      return saveConfig(
        {
          ...currentCfg,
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
        },
        targetConfigPath
      );
    },
    { configPath: targetConfigPath }
  );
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

export function opChannelList(db, cfg, { repo = '' } = {}) {
  const scopedSlug = resolveOptionalRepoSlug(repo);
  if (!scopedSlug) {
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

  const slugLower = scopedSlug.toLowerCase();
  const scopedSubs = (cfg.subscriptions || []).filter(
    (s) => normalizeRepoSlug(s.repo).toLowerCase() === slugLower
  );
  const scopedSubIds = new Set(scopedSubs.map((s) => s.id));
  const referencedAccountIds = new Set(
    scopedSubs
      .map((s) => String(s?.humanChannel?.accountId || '').trim())
      .filter(Boolean)
  );
  const controlBindings = scopedSubs
    .filter((s) => s.role === 'control')
    .map((s) => ({
      subscriptionId: s.id,
      repo: s.repo,
      unit: s.unit,
      humanChannel: s.humanChannel,
    }));
  const accounts = (cfg.channelAccounts || []).filter((a) =>
    referencedAccountIds.has(a.id)
  );
  const cursors = scopedSubIds.size
    ? db.listChannelCursors().filter((c) => scopedSubIds.has(c.subscription_id))
    : [];
  return {
    providers: listChannelProviders(),
    accounts,
    controlBindings,
    cursors,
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
