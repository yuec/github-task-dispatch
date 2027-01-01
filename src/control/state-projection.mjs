import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildAgentStatesForRepo } from '../shared/agent-state.mjs';
import { normalizeRepoApprovalFields, projectRepoApprovalStatesMap } from '../shared/approval-mode.mjs';
import { computeSlackScopeGap, listChannelProviders, normalizeQuickReplies, projectScopedSlackUserAuth, readCachedAvatarDataUrl, resolveTaskThreadAnchor } from '../shared/channels/index.mjs';
import { GLOBAL_CONFIG_LIMITS, ROLES, normalizeConversationId, normalizeGithubAccountConfig, normalizeHumanChannelConfig, normalizeRepoGithubProject, normalizeSubscriptionRules, resolveEphemeralSessionCleanup } from '../shared/config.mjs';
import { attachDependencyStateToTasks, evaluateRepoDagFromDb, resolveStrictPriorityBarrier } from '../shared/dag.mjs';
import { listChannelInboxItems } from '../shared/db/channel-inbox.mjs';
import { listChannelCursors, listChannelMessages, listPendingQuickReplyThreads } from '../shared/db/channels.mjs';
import { getClusterState } from '../shared/db/cluster-state.mjs';
import { getKv } from '../shared/db/coordination.mjs';
import { getRepoItem, getRepoSyncState, listIssueDependencies, listRepoItems } from '../shared/db/layer1-repos.mjs';
import { listActiveOccupancy, listDispatchLogs, listLabelEpochsForItem, listQueuedBusyDispatches } from '../shared/db/layer2-subscriptions.mjs';
import { getLatestExplicitDecisionAtForThread, getLatestHumanReplyAtForThread, getTaskChannelThread, listTaskChannelThreads } from '../shared/db/task-threads.mjs';
import { projectSanitizedPendingRebinds } from '../shared/operations/pending-rebinds.mjs';
import { normalizeCenterHostId, resolveEffectiveBoundHostId, resolveSubscriptionBoundHostId } from '../shared/cluster/target-binding.mjs';
import { collectControlPathPrefixes } from '../shared/dispatch-routing.mjs';
import { redactSensitiveText } from '../shared/github-projects-helpers.mjs';
import { matchesLabelCompoundRule } from '../shared/rule-engine.mjs';
import { parseScopeKey, resolveScopeComponents } from '../shared/scope-key.mjs';
import { resolveCenterOwnedConvScopes, selectCenterLocalConversations } from './session-liveness.mjs';
import { isEphemeralSpecialist, projectSpecialistConfig } from '../shared/ephemeral-specialist.mjs';
import { projectEphemeralSpecialists } from '../shared/ephemeral-specialist-state.mjs';

const MAX_SCOPE_TASKS = 250;
const MAX_DISPATCH_LOGS = 40;
const MAX_TASK_CHANNEL_THREADS = 200;
const MAX_INBOX_ITEMS = 50;
const SECRET_KEY_RE =
  /["']?(?:api_?key|private_?key|csrf|credential|auth_?key|botToken|appToken|clientSecret|userToken|refreshToken|clusterSalt|privKeyPem|pubKeyPem|pairingToken)["']?\s*[:=]\s*["']?[^\s"',;}\]]+["']?/gi;
const DOWNLOAD_URL_KEY_RE =
  /["']?(?:download_?url|url_private(?:_download)?|private_?url|permalink_public)["']?\s*[:=]\s*["']?(?:https?:\/\/)?[^\s"',;>}\]]*["']?/gi;

const isPlainObject = (val) => Boolean(val && typeof val === 'object' && !Array.isArray(val));
const escapeRegExp = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const positiveIntOrDefault = (val, fallback) => {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

function isProcessAliveSafe(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return null;
  try { process.kill(n, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
}

function resolveSubscriptionScope(sub) {
  if (!isPlainObject(sub)) return '';
  if (typeof sub.scopeKey === 'string' && sub.scopeKey.trim()) return parseScopeKey(sub.scopeKey.trim())?.scopeKey || '';
  try { return resolveScopeComponents(sub, { allowSubscriptionOverride: true })?.scopeKey || ''; } catch { return ''; }
}
function resolveSubscriptionGithubAccountId(sub) {
  try { return resolveScopeComponents(sub, { allowSubscriptionOverride: true })?.githubAccountId ?? ''; }
  catch { return String(sub?.githubAccountId || '').trim(); }
}

/**
 * Read and strictly validate Control `config.json`.
 * Missing path or `ENOENT` returns `null`; corrupt JSON or non-object root fails closed with `500 CONFIG_READ_ERROR`.
 */
export function readControlConfig(configPath) {
  const cleanPath = String(configPath || '').trim();
  if (!cleanPath) return null;
  const fail = (msg) => Object.assign(new Error(msg), { code: 'CONFIG_READ_ERROR', status: 500 });
  let rawText = null;
  try { rawText = fs.readFileSync(cleanPath, 'utf8'); } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw fail('Failed to read config file');
  }
  let rawCfg;
  try { rawCfg = JSON.parse(rawText); } catch { throw fail('Failed to parse config file'); }
  if (!isPlainObject(rawCfg)) throw fail('Invalid config JSON root: expected object');
  return rawCfg;
}

export function collectProjectionPathPrefixes(conn, configPath = '', rawCfg = null) {
  const prefixes = [...collectControlPathPrefixes(conn, configPath)];
  for (const r of Array.isArray(rawCfg?.repos) ? rawCfg.repos : []) {
    if (!isPlainObject(r)) continue;
    const lp = String(r.localPath || '').trim();
    if (lp) prefixes.push(lp, path.dirname(path.resolve(lp)));
    const fcp = String(r.factoryConfigPath || '').trim();
    if (fcp && path.isAbsolute(fcp)) prefixes.push(fcp);
  }
  return Array.from(new Set(prefixes.map((p) => String(p || '').trim()).filter((p) => p.length >= 3)));
}

/**
 * Redact tokens, `api_key=`, `downloadUrl`, Slack private URLs, and absolute local paths.
 */
export function sanitizeProjectionText(rawText = '', { extraPrefixes = [], slackReplacement = '[REDACTED_URL]' } = {}) {
  let out = redactSensitiveText(String(rawText ?? ''))
    .replace(SECRET_KEY_RE, '[REDACTED_TOKEN]')
    .replace(DOWNLOAD_URL_KEY_RE, '[REDACTED_URL]')
    .replace(/https?:\/\/(?:files|downloads)\.slack\.com\/[^\s"',;>|)\]]*/gi, slackReplacement)
    .replace(/https?:\/\/(?:files|downloads)\.[^\s"',;>|)\]]+/gi, '[REDACTED_URL]');
  const prefixes = new Set([os.homedir(), os.tmpdir(), ...extraPrefixes].map((p) => String(p || '').trim()).filter((p) => p.length >= 3));
  for (const p of [...prefixes]) {
    if (!fs.existsSync(p)) continue;
    try { prefixes.add(fs.realpathSync(p)); } catch { prefixes.add(path.resolve(p)); }
  }
  for (const prefix of [...prefixes].sort((a, b) => b.length - a.length)) {
    out = out.replace(new RegExp(escapeRegExp(prefix), 'g'), '[REDACTED_PATH]');
  }
  return out
    .replace(/(^|[\s"'=(])((?:\/(?:Users|home|private|var|tmp|opt|etc|mnt|srv|root|Volumes|Library|Applications|usr|workspace|workspaces|app|data)\/[^\s"':;,)>]+)|(?:[A-Za-z]:\\[^\s"':;,)>]+))/g, '$1[REDACTED_PATH]')
    .replace(/\bdownloadUrl\b/gi, '[REDACTED_URL]');
}

/**
 * Replicate channel text sanitization without importing `src/server/channel-runtime.mjs`.
 */
export function safeChannelText(text = '', extraPrefixes = []) {
  return sanitizeProjectionText(text, { extraPrefixes, slackReplacement: '[附件]' });
}

function createConnDbFacade(conn) {
  return {
    conn, getKv: (k, fb = null) => getKv(conn, k, fb), listRepoItems: (o = {}) => listRepoItems(conn, o),
    getRepoItem: (sk, n) => getRepoItem(conn, sk, n), listIssueDependencies: (o = {}) => listIssueDependencies(conn, o),
    getRepoSyncState: (sk) => getRepoSyncState(conn, sk), listActiveOccupancy: (o = {}) => listActiveOccupancy(conn, o),
    listDispatchLogs: (o = {}) => listDispatchLogs(conn, o), listQueuedBusyDispatches: (s, l, sk) => listQueuedBusyDispatches(conn, s, l, sk),
    listLabelEpochsForItem: (sk, n, o = {}) => listLabelEpochsForItem(conn, sk, n, o), listChannelMessages: (o = {}) => listChannelMessages(conn, o),
    getLatestExplicitDecisionAtForThread: (o = {}) => getLatestExplicitDecisionAtForThread(conn, o),
    getLatestHumanReplyAtForThread: (o = {}) => getLatestHumanReplyAtForThread(conn, o),
    getTaskChannelThread: (o = {}) => getTaskChannelThread(conn, o), listTaskChannelThreads: (o = {}) => listTaskChannelThreads(conn, o),
  };
}

function buildSanitizedRepoEntry(r, extraPrefixes = []) {
  if (!isPlainObject(r)) return null;
  let scope = null;
  try { scope = resolveScopeComponents(r); } catch { return null; }
  if (!scope) return null;
  const gp = normalizeRepoGithubProject(r.githubProject);
  return {
    id: String(r.id || `repo:${scope.scopeKey}`).trim(), scopeKey: scope.scopeKey,
    gitHost: scope.gitHost, accountId: scope.accountId, repo: scope.repo,
    alias: sanitizeProjectionText(String(r.alias || scope.repo.split('/')[1] || scope.repo).trim(), { extraPrefixes }),
    enabled: r.enabled !== false, allowSelfWakeMarkers: r.allowSelfWakeMarkers !== false,
    ...(typeof r.strictPriorityBarrier === 'boolean' ? { strictPriorityBarrier: r.strictPriorityBarrier } : {}), ...normalizeRepoApprovalFields(r),
    githubAccountId: scope.githubAccountId, hostProjectId: String(r.hostProjectId || '').trim(),
    githubProject: { ...gp, title: sanitizeProjectionText(gp.title, { extraPrefixes }) },
  };
}

function buildSanitizedChannelAccountEntry(raw, extraPrefixes = []) {
  if (!isPlainObject(raw)) return null;
  const provider = String(raw.provider || '').trim().toLowerCase();
  const id = String(raw.id || '').trim();
  if (!provider || !id) return null;
  const clean = (v) => sanitizeProjectionText(String(v || '').trim(), { extraPrefixes });
  const scopes = Array.isArray(raw.scopes) ? Array.from(new Set(raw.scopes.map((s) => String(s || '').trim()).filter(Boolean))) : [];
  return {
    id, provider, label: clean(raw.label || raw.workspaceName || raw.accountName || provider),
    appId: String(raw.appId || '').trim(), workspaceId: String(raw.workspaceId || '').trim(),
    workspaceName: clean(raw.workspaceName), accountId: String(raw.accountId || '').trim(),
    botId: String(raw.botId || '').trim(), accountName: clean(raw.accountName),
    installerUserId: String(raw.installerUserId || '').trim(), scopes,
    tokenMask: redactSensitiveText(String(raw.tokenMask || '').trim()),
    transportMode: String(raw.transportMode || 'polling').trim().toLowerCase() === 'socket' ? 'socket' : 'polling',
    hasAppToken: Boolean(raw.hasAppToken), appTokenMask: redactSensitiveText(String(raw.appTokenMask || '').trim()),
    createdAt: Number(raw.createdAt || 0), updatedAt: Number(raw.updatedAt || 0),
  };
}

function buildSanitizedGithubAccountEntry(raw, extraPrefixes = []) {
  if (!isPlainObject(raw)) return null;
  const norm = normalizeGithubAccountConfig({ ...raw, createdAt: Number(raw.createdAt || 0) || 1, updatedAt: Number(raw.updatedAt || 0) || 1 });
  if (!norm) return null;
  return {
    id: norm.id, label: sanitizeProjectionText(norm.label, { extraPrefixes }), login: norm.login,
    host: norm.host, source: norm.source, createdAt: Number(raw.createdAt || 0), updatedAt: Number(raw.updatedAt || 0),
  };
}

function buildSanitizedSidecar(conn, rawCfg, extraPrefixes = [], nowMs = Date.now()) {
  const hb = getKv(conn, 'sidecar_heartbeat', null);
  if (!isPlainObject(hb)) return { running: false, status: 'not_started', lastTickAt: 0, lastError: '', updatedAt: 0, stale: false };
  const pollSec = Number(rawCfg?.pollIntervalSec ?? GLOBAL_CONFIG_LIMITS.pollIntervalSec.default);
  const ttlMs = Math.max(90_000, (Number.isFinite(pollSec) && pollSec > 0 ? pollSec : 60) * 2000);
  const stale = (hb.pid ? isProcessAliveSafe(hb.pid) === false : false) || nowMs - Number(hb.updatedAt || 0) > ttlMs;
  return {
    running: !stale && hb.status !== 'stopped', status: String(hb.status || 'ok'),
    lastTickAt: Number(hb.lastTickAt || 0), lastError: sanitizeProjectionText(hb.lastError || '', { extraPrefixes }),
    updatedAt: Number(hb.updatedAt || 0), stale,
  };
}

function sanitizeGhAuthEntry(entry, extraPrefixes = []) {
  if (!isPlainObject(entry)) return { ok: false, login: '', error: '' };
  return {
    ok: Boolean(entry.ok), login: String(entry.login || ''), ...(entry.name ? { name: String(entry.name) } : {}),
    error: sanitizeProjectionText(entry.error || '', { extraPrefixes }), ...(entry.code ? { code: String(entry.code) } : {}),
    ...(entry.accountId ? { accountId: String(entry.accountId) } : {}), ...(entry.checkedAt !== undefined ? { checkedAt: Number(entry.checkedAt || 0) } : {}),
  };
}

function readCachedAvatarSafe(avatarUrl, configPath = '', conn = null) {
  const cleanUrl = String(avatarUrl || '').trim();
  if (!cleanUrl) return '';
  const candidates = new Set(['']);
  if (configPath) candidates.add(path.dirname(path.resolve(configPath)));
  if (conn && typeof conn.prepare === 'function') {
    let rows = [];
    try { rows = conn.prepare('PRAGMA database_list').all() || []; }
    catch (err) { console.warn('[state-projection] failed to inspect PRAGMA database_list:', err?.message || err); }
    for (const row of rows) { if (row?.file) candidates.add(path.dirname(row.file)); }
  }
  for (const dataDir of candidates) {
    const dataUrl = readCachedAvatarDataUrl(cleanUrl, dataDir ? { dataDir } : undefined);
    if (dataUrl) return dataUrl;
  }
  return '';
}

/**
 * Build the sanitized global authoritative directory projection for `GET /v1/state`.
 * When `scopeKey` is specified, filters top-level directory collections strictly to that scope
 * while keeping `directoryHash` derived from the full normalized directory.
 */
export function buildSanitizedDirectoryProjection(connOrDb, configPath = '', { scopeKey = '', nowMs = Date.now(), rawCfg: providedCfg, senderNodeId = '', centerNodeId = '' } = {}) {
  const conn = connOrDb?.conn || connOrDb;
  const rawCfg = providedCfg !== undefined ? providedCfg : readControlConfig(configPath);
  const extraPrefixes = collectProjectionPathPrefixes(conn, configPath, rawCfg);
  const cleanScopeKey = scopeKey ? parseScopeKey(scopeKey)?.scopeKey || String(scopeKey).trim() : '';

  const allRepos = [];
  const seenScopes = new Set();
  for (const rawRepo of Array.isArray(rawCfg?.repos) ? rawCfg.repos : []) {
    const norm = buildSanitizedRepoEntry(rawRepo, extraPrefixes);
    if (norm && !seenScopes.has(norm.scopeKey)) { seenScopes.add(norm.scopeKey); allRepos.push(norm); }
  }
  const allChannelAccounts = [];
  const seenChanIds = new Set();
  const allChannelAccountAvatars = {};
  const allChannelScopeGaps = {};
  for (const rawAcct of Array.isArray(rawCfg?.channelAccounts) ? rawCfg.channelAccounts : []) {
    const norm = buildSanitizedChannelAccountEntry(rawAcct, extraPrefixes);
    if (!norm || seenChanIds.has(norm.id)) continue;
    seenChanIds.add(norm.id);
    allChannelAccounts.push(norm);
    const dataUrl = readCachedAvatarSafe(rawAcct?.avatarUrl, configPath, conn);
    if (dataUrl) allChannelAccountAvatars[norm.id] = dataUrl;
    const gap = norm.provider === 'slack' ? computeSlackScopeGap(norm.scopes) : null;
    if (gap) allChannelScopeGaps[norm.id] = gap;
  }
  const allGithubAccounts = [];
  const seenGhIds = new Set();
  for (const rawGh of Array.isArray(rawCfg?.githubAccounts) ? rawCfg.githubAccounts : []) {
    const norm = buildSanitizedGithubAccountEntry(rawGh, extraPrefixes);
    if (norm && !seenGhIds.has(norm.id)) { seenGhIds.add(norm.id); allGithubAccounts.push(norm); }
  }

  const dispatchEnabled = Boolean(rawCfg?.dispatchEnabled);
  const pollIntervalSec = positiveIntOrDefault(rawCfg?.pollIntervalSec, GLOBAL_CONFIG_LIMITS.pollIntervalSec.default);
  const channelPollIntervalSec = positiveIntOrDefault(rawCfg?.channelPollIntervalSec, GLOBAL_CONFIG_LIMITS.channelPollIntervalSec.default);
  const ephemeralSessionCleanup = resolveEphemeralSessionCleanup(rawCfg?.ephemeralSessionCleanup);
  const directoryHash = crypto.createHash('sha256').update(JSON.stringify({
    configuredScopeKeys: allRepos.map((r) => r.scopeKey).sort(),
    repos: [...allRepos].sort((a, b) => a.scopeKey.localeCompare(b.scopeKey)),
    dispatchEnabled, pollIntervalSec, channelPollIntervalSec, ephemeralSessionCleanup,
    channelAccounts: [...allChannelAccounts].sort((a, b) => a.id.localeCompare(b.id)),
    githubAccounts: [...allGithubAccounts].sort((a, b) => a.id.localeCompare(b.id)),
  })).digest('hex');

  let repos = allRepos;
  let configuredScopeKeys = allRepos.map((r) => r.scopeKey);
  let channelAccounts = allChannelAccounts;
  let channelAccountAvatars = allChannelAccountAvatars;
  let channelScopeGaps = allChannelScopeGaps;
  let githubAccounts = allGithubAccounts;
  let allowedGithubAuthIds = new Set(['default', ...allGithubAccounts.map((g) => g.id)]);

  if (cleanScopeKey) {
    repos = allRepos.filter((r) => r.scopeKey === cleanScopeKey);
    configuredScopeKeys = repos.map((r) => r.scopeKey);
    const scopedSubs = (Array.isArray(rawCfg?.subscriptions) ? rawCfg.subscriptions : []).filter((s) => resolveSubscriptionScope(s) === cleanScopeKey);
    const scopedChanIds = new Set(scopedSubs.map((s) => String(s?.humanChannel?.accountId || '').trim()).filter(Boolean));
    const scopedGhIds = new Set(repos.flatMap((r) => [r.accountId, r.githubAccountId]).filter(Boolean));
    for (const s of scopedSubs) {
      if (s?.githubAccountId) scopedGhIds.add(String(s.githubAccountId).trim());
      for (const m of Array.isArray(s?.poolMembers) ? s.poolMembers : []) {
        if (m?.githubAccountId) scopedGhIds.add(String(m.githubAccountId).trim());
      }
    }
    channelAccounts = allChannelAccounts.filter((a) => scopedChanIds.has(a.id));
    channelAccountAvatars = Object.fromEntries(Object.entries(allChannelAccountAvatars).filter(([id]) => scopedChanIds.has(id)));
    channelScopeGaps = Object.fromEntries(Object.entries(allChannelScopeGaps).filter(([id]) => scopedChanIds.has(id)));
    githubAccounts = allGithubAccounts.filter((g) => scopedGhIds.has(g.id));
    allowedGithubAuthIds = scopedGhIds;
  }

  const rawAuthMap = getKv(conn, 'gh_auth_cache_by_account', {}) || {};
  const auth = allowedGithubAuthIds.has('default') && isPlainObject(rawAuthMap)
    ? sanitizeGhAuthEntry(rawAuthMap.default, extraPrefixes)
    : sanitizeGhAuthEntry(null, extraPrefixes);
  const githubAccountsAuth = isPlainObject(rawAuthMap)
    ? Object.fromEntries(Object.entries(rawAuthMap).filter(([k, v]) => allowedGithubAuthIds.has(k) && isPlainObject(v)).map(([k, v]) => [k, sanitizeGhAuthEntry(v, extraPrefixes)]))
    : {};
  const pairedRow = conn.prepare('SELECT COUNT(*) AS cnt FROM trusted_peers WHERE revoked_at IS NULL').get();
  const channelUserAuth = projectScopedSlackUserAuth(configPath, channelAccounts, cleanScopeKey);
  const effectiveCenterNodeId = String(centerNodeId || getClusterState(conn)?.centerNodeId || '').trim();
  const pendingRebinds = projectSanitizedPendingRebinds(conn, {
    scopeKey: cleanScopeKey, allowedScopeKeys: cleanScopeKey ? null : new Set(allRepos.map((r) => r.scopeKey)),
    senderNodeId, centerNodeId: effectiveCenterNodeId, sanitizeReasonFn: (text) => sanitizeProjectionText(text, { extraPrefixes }),
  });

  return {
    directoryHash, configuredScopeKeys, repos, dispatchEnabled, pollIntervalSec, channelPollIntervalSec, ephemeralSessionCleanup,
    channelProviders: listChannelProviders(), channelAccounts, channelAccountAvatars, channelScopeGaps,
    ...(channelUserAuth ? { channelUserAuth } : {}),
    githubAccounts, sidecar: buildSanitizedSidecar(conn, rawCfg, extraPrefixes, nowMs),
    auth, githubAccountsAuth, pairedPeersCount: Number(pairedRow?.cnt || 0), pendingRebinds,
  };
}

function attachDecisionStateToTasks(db, scopedSubs, tasks = []) {
  if (!Array.isArray(tasks) || tasks.length === 0) return [];
  const subMap = new Map(scopedSubs.map((s) => [s.id, s]));
  const subIds = scopedSubs.map((s) => s.id).filter(Boolean);
  const channelSubs = scopedSubs.filter(
    (s) => s?.humanChannel?.enabled !== false && s?.humanChannel?.provider && s?.humanChannel?.channelId
  );
  return tasks.map((task) => {
    const labels = Array.isArray(task.labels) ? task.labels : [];
    const inHumanGate = task.state === 'open' && !task.is_merged && (task.stage === 'stage:human-gate' || labels.includes('stage:human-gate'));
    const inBlocked = task.state === 'open' && !task.is_merged && (task.stage === 'stage:blocked' || labels.includes('stage:blocked'));
    if (!inHumanGate && !inBlocked) return task;
    let anchoredThread = null;
    for (const sub of channelSubs) {
      const anchor = resolveTaskThreadAnchor(db, {
        item: task, scopeKey: task.scope_key || sub.scopeKey || '', repo: task.repo, number: task.number,
        subscriptionId: sub.id, provider: sub.humanChannel.provider, channelId: sub.humanChannel.channelId,
      });
      if (anchor?.thread_id && anchor.channel_id === sub.humanChannel.channelId && (!anchoredThread || (sub.role === 'control' && anchoredThread._role !== 'control'))) {
        anchoredThread = { ...anchor, _role: sub.role };
      }
    }
    const resolveEntered = (stageLabel) => {
      const escKey = `escalation:${stageLabel}`;
      const rows = subIds.length ? db.listLabelEpochsForItem(task.scope_key, task.number, { subscriptionIds: subIds, ruleKeys: [escKey, 'stage_rule'] }) : [];
      const escRows = rows.filter((r) => r.rule_key === escKey);
      const activeEsc = escRows.find((r) => r.is_active);
      let epochAt = activeEsc ? Number(activeEsc.last_transition_at || 0) : 0;
      let lastEscExitAt = 0;
      if (!activeEsc) {
        for (const r of escRows) {
          if (!r.is_active && Number(r.epoch || 0) > 0) lastEscExitAt = Math.max(lastEscExitAt, Number(r.last_transition_at || 0));
        }
        const stageRow = rows.find((r) => {
          if (r.rule_key !== 'stage_rule' || !r.is_active) return false;
          const ts = Number(r.last_transition_at || 0);
          if (ts <= 0 || (lastEscExitAt > 0 && ts <= lastEscExitAt)) return false;
          const s = subMap.get(r.subscription_id);
          return s?.enabled !== false && matchesLabelCompoundRule({ ...task, state: 'open', labels: labels.includes(stageLabel) ? labels : [...labels, stageLabel] }, s?.rules || {});
        });
        if (stageRow) epochAt = Number(stageRow.last_transition_at || 0);
      }
      const minRoundTs = !activeEsc && lastEscExitAt > 0 ? lastEscExitAt : 0;
      const rawBaseline = anchoredThread && !anchoredThread.inherited && Number(anchoredThread.number) === Number(task.number) ? Number(anchoredThread.decision_baseline_at || 0) : 0;
      const threadAt = rawBaseline > Math.max(epochAt, minRoundTs) ? rawBaseline : 0;
      const channelAt = anchoredThread?.thread_id
        ? Number(db.getLatestExplicitDecisionAtForThread({ subscriptionId: anchoredThread.subscription_id, provider: anchoredThread.provider, channelId: anchoredThread.channel_id, threadId: anchoredThread.thread_id, targetIssueNumber: task.number, afterMs: minRoundTs, allowQuickRepliesAfterMs: epochAt > 0 ? epochAt : 0, stage: stageLabel }) || 0)
        : 0;
      return Math.max(epochAt, threadAt, channelAt);
    };
    const lastHumanReplyAt = anchoredThread?.thread_id
      ? Number(db.getLatestHumanReplyAtForThread({ subscriptionId: anchoredThread.subscription_id, provider: anchoredThread.provider, channelId: anchoredThread.channel_id, threadId: anchoredThread.thread_id, targetIssueNumber: task.number }) || 0)
      : 0;
    return { ...task, ...(inHumanGate ? { humanGateEnteredAt: resolveEntered('stage:human-gate') } : {}), ...(inBlocked ? { blockedEnteredAt: resolveEntered('stage:blocked') } : {}), lastHumanReplyAt };
  });
}

function buildSanitizedSubscriptions(rawCfg, cleanScopeKey, parsedScope, effectiveCenterNodeId, effectiveCenterHostId, extraPrefixes) {
  const rawSubs = [];
  const subOwnerById = new Map();
  const memberOwnerByKey = new Map();
  const memberOwnerBySubConv = new Map();
  const memberOwnerBySubUnit = new Map();
  for (const sub of Array.isArray(rawCfg?.subscriptions) ? rawCfg.subscriptions : []) {
    if (resolveSubscriptionScope(sub) !== cleanScopeKey) continue;
    const subId = String(sub.id || '');
    const subNodeId = String(sub.nodeId || '').trim();
    const subHostId = String(sub.hostId || '').trim();
    const routeMode = String(sub.routeMode || 'per-role').trim();
    const roleRaw = String(sub.role || 'custom').trim().toLowerCase();
    const role = ROLES.includes(roleRaw) ? roleRaw : 'custom';
    const poolMembers = (Array.isArray(sub.poolMembers) ? sub.poolMembers : []).map((m, idx) => {
      const unit = String(m?.unit || m?.id || `Worker-${idx + 1}`).trim();
      const memberId = String(m?.memberId || unit.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')).trim();
      const convId = normalizeConversationId(m?.conversationId);
      const windowBound = Boolean(convId);
      const mNodeId = String(m?.nodeId || '').trim();
      const mHostId = String(m?.hostId || '').trim();
      const boundNodeId = windowBound ? (mNodeId || subNodeId || effectiveCenterNodeId) : '';
      const boundHostId = resolveEffectiveBoundHostId({ windowBound, boundNodeId, subNodeId, subHostId, memberNodeId: mNodeId, memberHostId: mHostId, centerNodeId: effectiveCenterNodeId, centerHostId: effectiveCenterHostId });
      const ownerNode = boundNodeId || mNodeId || subNodeId || effectiveCenterNodeId;
      memberOwnerByKey.set(`${subId}:${memberId}`, ownerNode);
      if (convId) memberOwnerBySubConv.set(`${subId}:${convId}`, ownerNode);
      if (unit) memberOwnerBySubUnit.set(`${subId}:${unit.toLowerCase()}`, ownerNode);
      return {
        memberId, displayName: sanitizeProjectionText(String(m?.displayName || unit), { extraPrefixes }), unit,
        windowMode: m?.windowMode === 'ephemeral' ? 'ephemeral' : 'bound', conversationId: convId, windowBound, boundNodeId,
        boundHostId, nodeId: mNodeId, hostId: mHostId, model: String(m?.model || 'inherit').trim() || 'inherit',
        fallbackModels: Array.isArray(m?.fallbackModels) ? m.fallbackModels.map(String) : [], modelFamily: String(m?.modelFamily || '').trim(),
        capabilities: Array.isArray(m?.capabilities) ? m.capabilities.map(String) : [],
        maxConcurrent: Math.max(1, Math.min(10, Number(m?.maxConcurrent) || 1)), enabled: m?.enabled !== false,
        githubAccountId: String(m?.githubAccountId || '').trim(), _ownerNode: ownerNode,
      };
    });
    const subConvId = normalizeConversationId(sub.conversationId);
    const windowBound = routeMode === 'pool' ? poolMembers.some((m) => m.windowBound) : Boolean(subConvId);
    const boundNodeId = windowBound ? (subNodeId || effectiveCenterNodeId) : '';
    const boundHostId = resolveSubscriptionBoundHostId({ routeMode, windowBound, boundNodeId, subNodeId, subHostId, poolMembers, centerNodeId: effectiveCenterNodeId, centerHostId: effectiveCenterHostId });
    const ownerNode = boundNodeId || subNodeId || effectiveCenterNodeId;
    subOwnerById.set(subId, ownerNode);
    const hc = isPlainObject(sub.humanChannel)
      ? (() => {
          const norm = normalizeHumanChannelConfig(sub.humanChannel);
          return { ...norm, channelName: sanitizeProjectionText(norm.channelName, { extraPrefixes }), triggerKeywords: norm.triggerKeywords.map((k) => sanitizeProjectionText(k, { extraPrefixes })) };
        })()
      : null;
    rawSubs.push({
      id: subId, scopeKey: cleanScopeKey, gitHost: parsedScope.gitHost, accountId: parsedScope.accountId, repo: String(sub.repo || parsedScope.repo),
      name: sanitizeProjectionText(String(sub.name || sub.unit || ''), { extraPrefixes }),
      description: sanitizeProjectionText(String(sub.description || ''), { extraPrefixes }),
      unit: String(sub.unit || ''), role, enabled: sub.enabled !== false, routeMode,
      conversationId: subConvId, windowBound, boundNodeId, boundHostId, nodeId: subNodeId, hostId: subHostId,
      maxConcurrent: Math.max(1, Math.min(20, Number(sub.maxConcurrent) || 1)), model: String(sub.model || 'inherit').trim() || 'inherit',
      fallbackModels: Array.isArray(sub.fallbackModels) ? sub.fallbackModels.map(String) : [],
      cooldownSec: Math.max(0, Math.min(3600, Number(sub.cooldownSec ?? 20))), rules: normalizeSubscriptionRules(sub.rules),
      githubAccountId: resolveSubscriptionGithubAccountId(sub), poolMembers, ...(hc ? { humanChannel: hc } : {}), ...(isEphemeralSpecialist(sub) ? { lifecycle: 'ephemeral', specialist: projectSpecialistConfig(sub.specialist) } : {}), _ownerNode: ownerNode,
    });
  }
  const resolveOwner = (entry, subIdOverride = '', fallback = effectiveCenterNodeId) => {
    const sid = String(subIdOverride || entry?.subscription_id || '').trim();
    const explicit = String(entry?.claimed_node_id || entry?.target_node_id || '').trim();
    if (explicit) return explicit;
    const mid = String(entry?.member_id || entry?.memberId || '').trim();
    if (sid && mid && memberOwnerByKey.has(`${sid}:${mid}`)) return memberOwnerByKey.get(`${sid}:${mid}`);
    const cid = String(entry?.target_conversation_id || entry?.conversation_id || entry?.conversationId || '').trim();
    if (sid && cid && memberOwnerBySubConv.has(`${sid}:${cid}`)) return memberOwnerBySubConv.get(`${sid}:${cid}`);
    const ul = String(entry?.unit || '').trim().toLowerCase();
    if (sid && ul && memberOwnerBySubUnit.has(`${sid}:${ul}`)) return memberOwnerBySubUnit.get(`${sid}:${ul}`);
    return String((sid && subOwnerById.get(sid)) || fallback || '').trim();
  };
  return { rawSubs, subOwnerById, memberOwnerByKey, resolveOwner };
}

function sanitizeLeaseMap(rawLeases, extraPrefixes) {
  if (!isPlainObject(rawLeases)) return {};
  const out = {};
  for (const [slot, rec] of Object.entries(rawLeases)) {
    if (!isPlainObject(rec)) continue;
    out[slot] = {
      ...(rec.issue !== undefined ? { issue: Number(rec.issue) } : {}), ...(rec.slot !== undefined ? { slot: String(rec.slot) } : {}),
      ...(rec.unit !== undefined ? { unit: String(rec.unit) } : {}), ...(rec.machine !== undefined ? { machine: sanitizeProjectionText(rec.machine, { extraPrefixes }) } : {}),
      ...(rec.model !== undefined ? { model: String(rec.model) } : {}), ...(rec.nonce !== undefined ? { nonce: String(rec.nonce) } : {}),
      ...(rec.acquiredAt !== undefined ? { acquiredAt: String(rec.acquiredAt) } : {}), ...(rec.expiresAt !== undefined ? { expiresAt: String(rec.expiresAt) } : {}),
      ...(rec.status !== undefined ? { status: String(rec.status) } : {}),
    };
  }
  return out;
}

function sanitizeBlockedByOpen(list, extraPrefixes) {
  return (Array.isArray(list) ? list : []).map((b) => ({
    repo: String(b?.repo || ''), number: Number(b?.number || 0),
    title: sanitizeProjectionText(b?.title || '', { extraPrefixes }),
    state: String(b?.state || 'open'), stage: String(b?.stage || ''), htmlUrl: String(b?.htmlUrl || ''),
  }));
}

function sanitizeTaskEntry(t, cleanScopeKey, parsedScope, extraPrefixes) {
  const clean = (v) => sanitizeProjectionText(v || '', { extraPrefixes });
  return {
    scope_key: String(t.scope_key || cleanScopeKey), git_host: String(t.git_host || parsedScope.gitHost || ''),
    account_id: String(t.account_id || parsedScope.accountId || ''), repo: String(t.repo || parsedScope.repo || ''),
    number: Number(t.number), kind: t.kind === 'pr' ? 'pr' : 'issue', title: clean(t.title), body: '',
    state: String(t.state || 'open'), is_draft: Boolean(t.is_draft), is_merged: Boolean(t.is_merged),
    author_login: String(t.author_login || ''), html_url: String(t.html_url || ''),
    labels: Array.isArray(t.labels) ? t.labels.map(String) : [],
    assignees: Array.isArray(t.assignees) ? t.assignees.map(String) : [],
    reviewers: Array.isArray(t.reviewers) ? t.reviewers.map(String) : [],
    stage: String(t.stage || ''), priority: String(t.priority || ''),
    priority_rank: Number.isFinite(Number(t.priority_rank)) ? Number(t.priority_rank) : 99,
    track: String(t.track || ''), is_best_of_2: Boolean(t.is_best_of_2),
    has_winner: Boolean(t.has_winner), has_human_override: Boolean(t.has_human_override),
    active_leases: sanitizeLeaseMap(t.active_leases, extraPrefixes), dependencyState: String(t.dependencyState || 'ready'),
    blockedByOpen: sanitizeBlockedByOpen(t.blockedByOpen, extraPrefixes),
    ...(Array.isArray(t.cyclePeers) && t.cyclePeers.length ? { cyclePeers: t.cyclePeers.map(Number) } : {}),
    ...(t.humanGateEnteredAt !== undefined ? { humanGateEnteredAt: Number(t.humanGateEnteredAt || 0) } : {}),
    ...(t.blockedEnteredAt !== undefined ? { blockedEnteredAt: Number(t.blockedEnteredAt || 0) } : {}),
    ...(t.lastHumanReplyAt !== undefined ? { lastHumanReplyAt: Number(t.lastHumanReplyAt || 0) } : {}),
    updated_at_iso: String(t.updated_at_iso || ''), updated_at_ms: Number(t.updated_at_ms || 0),
  };
}

function buildChannelPreview(conn, scopedSubs, scopeKey, repoSlug, extraPrefixes = []) {
  const ready = scopedSubs.filter((s) => s.humanChannel?.enabled && s.humanChannel.provider && s.humanChannel.accountId && s.humanChannel.channelId);
  const sub = ready.find((s) => s.role === 'control') || ready[0];
  if (!sub) return null;
  const { provider, accountId, channelId } = sub.humanChannel;
  const [row] = listChannelMessages(conn, { subscriptionId: sub.id, provider, channelId, limit: 1 });
  if (!row) return null;
  const snippet = (val) => safeChannelText(val, extraPrefixes).replace(/https?:\/\/\S+/gi, '[链接]').replace(/\s+/g, ' ').trim();
  const attachments = Array.isArray(row.attachments) ? row.attachments : [];
  return {
    repo: sub.repo || repoSlug, scopeKey, subscriptionId: sub.id, accountId, channelId,
    sender: snippet(row.sender_name).slice(0, 36),
    text: snippet(row.text).slice(0, 100) || (attachments.length ? '[附件]' : ''),
    isReply: Boolean(row.thread_id && row.thread_id !== row.message_id),
    createdAtMs: Number(row.created_at_ms || 0),
  };
}

function buildChannelStateForScope(conn, rawSubs, cleanScopeKey, parsedScope, extraPrefixes) {
  const subIds = new Set(rawSubs.map((s) => s.id));
  const rawCursors = subIds.size ? listChannelCursors(conn).filter((c) => subIds.has(c.subscription_id) && (!c.scope_key || c.scope_key === cleanScopeKey)) : [];
  const channelCursors = rawCursors.map((c) => ({
    subscription_id: String(c.subscription_id || ''), scope_key: String(c.scope_key || cleanScopeKey), provider: String(c.provider || ''),
    channel_id: String(c.channel_id || ''), last_poll_at: Number(c.last_poll_at || 0),
    last_error: sanitizeProjectionText(c.last_error || '', { extraPrefixes }), updated_at: Number(c.updated_at || 0),
  }));
  const rawRuntimeMap = getKv(conn, 'channel_runtime_status', {}) || {};
  const boundAccountIds = new Set(rawSubs.map((s) => String(s.humanChannel?.accountId || '').trim()).filter(Boolean));
  const channelRuntimeStatus = {};
  if (isPlainObject(rawRuntimeMap)) {
    for (const [accountId, entry] of Object.entries(rawRuntimeMap)) {
      if (!boundAccountIds.has(accountId) || !isPlainObject(entry)) continue;
      channelRuntimeStatus[accountId] = {
        accountId: String(entry.accountId || accountId), provider: String(entry.provider || ''),
        transportMode: entry.transportMode === 'socket' ? 'socket' : 'polling', status: String(entry.status || ''),
        lastError: sanitizeProjectionText(entry.lastError || '', { extraPrefixes }), connectedAt: Number(entry.connectedAt || 0),
        lastPollAt: Number(entry.lastPollAt || 0), lastEventAt: Number(entry.lastEventAt || 0),
        nextRetryAt: Number(entry.nextRetryAt || 0), retryCount: Number(entry.retryCount || 0),
        subscriptionIds: Array.isArray(entry.subscriptionIds) ? entry.subscriptionIds.filter((id) => subIds.has(id)) : [],
        updatedAt: Number(entry.updatedAt || 0),
      };
    }
  }
  const taskChannelThreads = subIds.size
    ? listTaskChannelThreads(conn, { scopeKey: cleanScopeKey, limit: MAX_TASK_CHANNEL_THREADS })
        .filter((t) => subIds.has(t.subscription_id) && (!t.scope_key || t.scope_key === cleanScopeKey)).slice(0, MAX_TASK_CHANNEL_THREADS)
        .map((t) => ({
          scope_key: String(t.scope_key || cleanScopeKey), repo: String(t.repo || parsedScope.repo || ''), number: Number(t.number || 0),
          subscription_id: String(t.subscription_id || ''), provider: String(t.provider || ''), channel_id: String(t.channel_id || ''),
          thread_id: String(t.thread_id || ''), created_at: Number(t.created_at || 0), updated_at: Number(t.updated_at || 0),
        }))
    : [];
  const pendingQuickReplySpecs = rawSubs
    .filter((s) => s.enabled !== false && s.humanChannel?.enabled && s.humanChannel.provider && s.humanChannel.accountId && s.humanChannel.channelId)
    .map((s) => ({
      subscriptionId: s.id, provider: s.humanChannel.provider, channelId: s.humanChannel.channelId,
      channelName: s.humanChannel.channelName || s.humanChannel.channelId, repo: s.repo, scopeKey: cleanScopeKey,
    }));
  const pendingQuickReplyThreads = pendingQuickReplySpecs.length
    ? listPendingQuickReplyThreads(conn, { subscriptionSpecs: pendingQuickReplySpecs, perChannelLimit: 100, limit: 100 })
        .map((entry) => ({
          ...entry, channelName: sanitizeProjectionText(entry.channelName || '', { extraPrefixes }),
          ...(entry.title ? { title: sanitizeProjectionText(entry.title, { extraPrefixes }) } : {}),
          options: normalizeQuickReplies((entry.options || []).map((opt) => safeChannelText(opt, extraPrefixes))),
          textPreview: safeChannelText(entry.textPreview || '', extraPrefixes),
        })).filter((entry) => entry.options.length >= 2)
    : [];
  const rawInbox = subIds.size
    ? listChannelInboxItems(conn, {
        subscriptionIds: [...subIds], scopeKey: cleanScopeKey, limit: MAX_INBOX_ITEMS,
        statuses: ['pending', 'waiting_target', 'claimed', 'queued', 'started', 'unconfirmed', 'failed', 'blocked_hop_limit'],
      }).filter((i) => subIds.has(i.subscription_id) && (!i.scope_key || i.scope_key === cleanScopeKey)).slice(0, MAX_INBOX_ITEMS)
    : [];
  const channelInboxItems = rawInbox.map((i) => ({
    id: Number(i.id || 0), event_key: String(i.event_key || ''), subscription_id: String(i.subscription_id || ''),
    scope_key: String(i.scope_key || cleanScopeKey), provider: String(i.provider || ''), channel_id: String(i.channel_id || ''),
    message_id: String(i.message_id || ''), thread_id: String(i.thread_id || ''), sender_id: String(i.sender_id || ''),
    sender_name: sanitizeProjectionText(i.sender_name || '', { extraPrefixes }), text_preview: safeChannelText(i.text_preview || '', extraPrefixes),
    matched_reason: String(i.matched_reason || ''), status: String(i.status || ''), retry_count: Number(i.retry_count || 0),
    max_retries: Number(i.max_retries || 0), next_retry_at: Number(i.next_retry_at || 0), last_error: safeChannelText(i.last_error || '', extraPrefixes),
    ack_reacted: Boolean(i.ack_reacted), created_at: Number(i.created_at || 0), updated_at: Number(i.updated_at || 0),
  }));
  const channelInboxSummary = {
    pendingCount: channelInboxItems.filter((i) => ['pending', 'claimed', 'queued', 'started'].includes(i.status)).length,
    waitingTargetCount: channelInboxItems.filter((i) => i.status === 'waiting_target').length,
    failedCount: channelInboxItems.filter((i) => i.status === 'failed').length,
    blockedHopCount: channelInboxItems.filter((i) => i.status === 'blocked_hop_limit').length,
    items: channelInboxItems.slice(0, 20),
  };
  return { subIds, rawCursors, channelCursors, channelRuntimeStatus, taskChannelThreads, pendingQuickReplyThreads, channelInboxItems, channelInboxSummary };
}

function collectRemoteConversationIds(rawSubs, rawOccupancies, dispatchEntries, resolveOwner, isLocalNodeOwner) {
  const localIds = new Set();
  const allIds = new Set();
  const track = (convId, owner) => {
    const clean = String(convId || '').trim();
    if (!clean) return;
    allIds.add(clean);
    if (isLocalNodeOwner(owner)) localIds.add(clean);
  };
  for (const s of rawSubs) {
    track(s.conversationId, s._ownerNode);
    for (const m of s.poolMembers) track(m.conversationId, m._ownerNode);
  }
  for (const o of rawOccupancies) track(o.conversation_id, resolveOwner(o));
  for (const l of dispatchEntries) track(l.target_conversation_id, resolveOwner(l));
  return [...allIds].filter((id) => !localIds.has(id)).sort((a, b) => b.length - a.length);
}

function sanitizeIdentityMismatchEntry(v, cleanScopeKey, parsedScope, extraPrefixes) {
  if (!isPlainObject(v)) return null;
  const clean = (s) => sanitizeProjectionText(String(s || ''), { extraPrefixes });
  return {
    scopeKey: cleanScopeKey, gitHost: String(v.gitHost || parsedScope.gitHost || ''), repo: String(v.repo || parsedScope.repo || ''),
    number: Number(v.number || 0), kind: v.kind === 'pr' ? 'pr' : 'issue',
    actionType: String(v.actionType || ''), entityUid: String(v.entityUid || ''),
    ...(v.slot ? { slot: String(v.slot) } : {}), ...(v.unit ? { unit: clean(v.unit) } : {}),
    ...(v.role ? { role: String(v.role) } : {}), ...(v.subscriptionId ? { subscriptionId: String(v.subscriptionId) } : {}),
    accountId: String(v.accountId || ''), expectedLogin: String(v.expectedLogin || ''), actualLogin: String(v.actualLogin || ''),
    ...(Array.isArray(v.linkedIssueNumbers) ? { linkedIssueNumbers: v.linkedIssueNumbers.map(Number).filter(Number.isFinite) } : {}),
    dedupKey: String(v.dedupKey || ''), ...(v.message ? { message: clean(v.message) } : {}),
    ...(v.detectedAt !== undefined ? { detectedAt: Number(v.detectedAt || 0) } : {}),
    ...(v.blocked !== undefined ? { blocked: Boolean(v.blocked) } : {}),
  };
}

function sanitizeDispatchLogEntry(l, parsedScope, cleanScopeKey, ownerNode, isLocalNodeOwner, extraPrefixes, remoteConvIds = []) {
  const keepConv = isLocalNodeOwner(ownerNode);
  const rawConv = String(l.target_conversation_id || '');
  const scrub = (text) => {
    let s = sanitizeProjectionText(text, { extraPrefixes });
    for (const convId of remoteConvIds) s = s.split(convId).join('[REDACTED_CONV]');
    return !keepConv && rawConv ? s.split(rawConv).join('[REDACTED_CONV]') : s;
  };
  return {
    id: Number(l.id || 0), event_key: String(l.event_key || ''), subscription_id: String(l.subscription_id || ''),
    scope_key: String(l.scope_key || cleanScopeKey), git_host: String(l.git_host || parsedScope.gitHost || ''),
    account_id: String(l.account_id || parsedScope.accountId || ''), repo: String(l.repo || parsedScope.repo || ''),
    number: Number(l.number || 0), unit: String(l.unit || ''), slot: String(l.slot || 'default'), route_mode: String(l.route_mode || ''),
    target_conversation_id: keepConv ? rawConv : '', model_requested: String(l.model_requested || ''), model_used: String(l.model_used || ''),
    fallback_attempts: (Array.isArray(l.fallback_attempts) ? l.fallback_attempts : []).map((fa) => ({
      model: String(fa?.model || ''), ok: Boolean(fa?.ok), ...(fa?.error ? { error: scrub(fa.error) } : {}),
    })),
    rule_reason: String(l.rule_reason || ''), status: String(l.status || ''), detail: scrub(l.detail || ''),
    prompt_preview: scrub(l.prompt_preview || ''), retry_count: Number(l.retry_count || 0),
    target_node_id: String(l.target_node_id || ''), target_host_id: String(l.target_host_id || ''),
    claimed_node_id: String(l.claimed_node_id || ''), claimed_host_id: String(l.claimed_host_id || ''),
    created_at: Number(l.created_at || 0), updated_at: Number(l.updated_at || 0),
  };
}

/**
 * Project sanitized, authoritative `scope` state strictly for `scopeKey`.
 * Computes `control.bound`, `windowBound`, and `agentStates` BEFORE redacting
 * remote `conversationId` / `conversation_id` / `target_conversation_id` values.
 */
export function buildSanitizedScopeProjection(connOrDb, configPath, scopeKey, nowMs = Date.now(), opts = {}) {
  const conn = connOrDb?.conn || connOrDb;
  const dbFacade = opts.db || (connOrDb && typeof connOrDb.getKv === 'function' ? connOrDb : createConnDbFacade(conn));
  const cleanScopeKey = parseScopeKey(scopeKey)?.scopeKey || String(scopeKey || '').trim();
  const parsedScope = parseScopeKey(cleanScopeKey) || { scopeKey: cleanScopeKey, gitHost: '', accountId: '', repo: '' };
  const rawCfg = opts.rawCfg !== undefined ? opts.rawCfg : readControlConfig(configPath);
  const extraPrefixes = collectProjectionPathPrefixes(conn, configPath, rawCfg);
  const effectiveCenterNodeId = String(opts.centerNodeId || getClusterState(conn)?.centerNodeId || '').trim();
  const effectiveCenterHostId = normalizeCenterHostId(opts.centerHostId);
  const cleanSenderNodeId = String(opts.senderNodeId || '').trim();
  const isLocalNodeOwner = (ownerNodeId) => Boolean(cleanSenderNodeId) && String(ownerNodeId || effectiveCenterNodeId || '').trim() === cleanSenderNodeId;

  const scopedRawRepo = (Array.isArray(rawCfg?.repos) ? rawCfg.repos : []).find((r) => buildSanitizedRepoEntry(r, extraPrefixes)?.scopeKey === cleanScopeKey) || null;
  const { rawSubs, subOwnerById, memberOwnerByKey, resolveOwner } = buildSanitizedSubscriptions(rawCfg, cleanScopeKey, parsedScope, effectiveCenterNodeId, effectiveCenterHostId, extraPrefixes);

  const totalOpenRow = conn.prepare("SELECT COUNT(*) AS cnt FROM repo_items WHERE scope_key = ? AND state = 'open'").get(cleanScopeKey);
  const rawOpenTasks = listRepoItems(conn, { scopeKey: cleanScopeKey, state: 'open', limit: MAX_SCOPE_TASKS });
  const tasksTruncated = Number(totalOpenRow?.cnt || 0) > rawOpenTasks.length;
  const dag = evaluateRepoDagFromDb(dbFacade, cleanScopeKey, rawOpenTasks);
  const enrichedTasks = attachDecisionStateToTasks(dbFacade, rawSubs, attachDependencyStateToTasks(dbFacade, rawOpenTasks));
  const tasks = enrichedTasks.map((t) => sanitizeTaskEntry(t, cleanScopeKey, parsedScope, extraPrefixes));

  const stageSummary = {};
  for (const row of conn.prepare("SELECT stage, COUNT(*) AS cnt FROM repo_items WHERE scope_key = ? AND state = 'open' AND stage <> '' GROUP BY stage").all(cleanScopeKey)) {
    if (row?.stage) stageSummary[String(row.stage)] = Number(row.cnt || 0);
  }

  const rawOccupancies = listActiveOccupancy(conn, { scopeKey: cleanScopeKey, nowMs }).filter((o) => !o.scope_key || o.scope_key === cleanScopeKey);
  const rawSyncState = getRepoSyncState(conn, cleanScopeKey);
  const syncStates = {
    [cleanScopeKey]: {
      scope_key: String(rawSyncState.scope_key || cleanScopeKey), git_host: String(rawSyncState.git_host || parsedScope.gitHost || ''),
      account_id: String(rawSyncState.account_id || parsedScope.accountId || ''), repo: String(rawSyncState.repo || parsedScope.repo || ''),
      last_poll_at: Number(rawSyncState.last_poll_at || 0), last_error: sanitizeProjectionText(rawSyncState.last_error || '', { extraPrefixes }),
      last_error_transient: Number(rawSyncState.last_error_transient || 0), last_auth_login: String(rawSyncState.last_auth_login || ''),
      updated_at: Number(rawSyncState.updated_at || 0),
    },
  };

  const rawDispatchLogs = listDispatchLogs(conn, { scopeKey: cleanScopeKey, limit: MAX_DISPATCH_LOGS }).filter((l) => l.scope_key === cleanScopeKey).slice(0, MAX_DISPATCH_LOGS);
  const queuedBusyLogs = listQueuedBusyDispatches(conn, '', 200, cleanScopeKey).filter((l) => l.scope_key === cleanScopeKey);
  const ch = buildChannelStateForScope(conn, rawSubs, cleanScopeKey, parsedScope, extraPrefixes);
  const inboxItemsForAgents = ch.subIds.size
    ? listChannelInboxItems(conn, { subscriptionIds: [...ch.subIds], scopeKey: cleanScopeKey, statuses: ['pending', 'waiting_target', 'claimed', 'queued', 'started'], limit: 200 }).filter((i) => ch.subIds.has(i.subscription_id))
    : [];
  const sidecar = buildSanitizedSidecar(conn, rawCfg, extraPrefixes, nowMs);

  const livenessProbe = String(opts.livenessProbe || '').trim().toLowerCase() === 'api' ? 'api' : 'none';
  const rawLocalConvs = Array.isArray(opts.localConversations) ? opts.localConversations : [];
  const { allowedConvIds } = livenessProbe === 'api' && rawLocalConvs.length > 0
    ? resolveCenterOwnedConvScopes(rawCfg, { centerNodeId: effectiveCenterNodeId, centerHostId: effectiveCenterHostId, activeOccupancies: rawOccupancies, scopeKey: cleanScopeKey })
    : { allowedConvIds: new Set() };
  const localConversations = livenessProbe === 'api' ? selectCenterLocalConversations(rawLocalConvs, allowedConvIds) : [];

  const agentStateRes = buildAgentStatesForRepo({
    db: dbFacade, cfg: { ...(rawCfg || {}), repos: scopedRawRepo ? [scopedRawRepo] : [], subscriptions: rawSubs },
    scopeKey: cleanScopeKey, repo: parsedScope.repo, subscriptions: rawSubs, tasks: enrichedTasks,
    occupancies: rawOccupancies, dispatchLogs: rawDispatchLogs, queuedBusyLogs, channelInboxItems: inboxItemsForAgents,
    channelCursors: ch.rawCursors, channelRuntimeStatus: ch.channelRuntimeStatus, syncState: rawSyncState, sidecar,
    localConversations, livenessProbe, livenessObservations: getKv(conn, 'lease_liveness_observations', {}) || {}, nowMs,
  });

  const controlSub = rawSubs.find((s) => s.role === 'control' && s.enabled) || rawSubs.find((s) => s.role === 'control') || null;
  const control = controlSub
    ? {
        bound: Boolean(controlSub.windowBound), windowBound: Boolean(controlSub.windowBound),
        subscriptionId: controlSub.id, nodeId: controlSub.nodeId, hostId: controlSub.hostId,
        boundNodeId: controlSub.boundNodeId, boundHostId: controlSub.boundHostId,
        humanChannel: controlSub.humanChannel?.enabled ? controlSub.humanChannel : null,
      }
    : null;

  const subscriptions = rawSubs.map(({ _ownerNode, poolMembers, ...restSub }) => ({
    ...restSub, conversationId: isLocalNodeOwner(_ownerNode) ? restSub.conversationId : '',
    poolMembers: poolMembers.map(({ _ownerNode: mOwner, ...restMem }) => ({ ...restMem, conversationId: isLocalNodeOwner(mOwner) ? restMem.conversationId : '' })),
  }));
  const occByKey = new Map();
  const occupancies = rawOccupancies.map((o) => {
    const owner = resolveOwner(o);
    occByKey.set(`${o.subscription_id}:${o.number}:${o.slot || 'default'}:${o.member_id || ''}`, owner);
    return {
      scope_key: String(o.scope_key || cleanScopeKey), member_id: String(o.member_id || ''), subscription_id: String(o.subscription_id || ''),
      repo: String(o.repo || parsedScope.repo || ''), number: Number(o.number || 0), slot: String(o.slot || 'default'),
      conversation_id: isLocalNodeOwner(owner) ? String(o.conversation_id || '') : '', unit: String(o.unit || ''),
      target_node_id: String(o.target_node_id || ''), target_host_id: String(o.target_host_id || ''),
      acquired_at: Number(o.acquired_at || 0), expires_at: Number(o.expires_at || 0), status: String(o.status || 'busy'),
    };
  });
  const remoteConvIds = collectRemoteConversationIds(rawSubs, rawOccupancies, [...rawDispatchLogs, ...queuedBusyLogs], resolveOwner, isLocalNodeOwner);
  const dispatchLogs = rawDispatchLogs.map((l) => sanitizeDispatchLogEntry(l, parsedScope, cleanScopeKey, resolveOwner(l), isLocalNodeOwner, extraPrefixes, remoteConvIds));

  const sanitizeTaskLite = (t, extra = {}) => ({
    ...t, title: sanitizeProjectionText(t.title || '', { extraPrefixes }),
    blockedByOpen: sanitizeBlockedByOpen(t.blockedByOpen, extraPrefixes), ...extra,
  });
  const redactActiveTask = (t, subId, fallbackOwner) => {
    const owner = occByKey.get(`${subId}:${t.number}:${t.slot || 'default'}:${t.memberId || ''}`) || resolveOwner(t, subId, fallbackOwner);
    return sanitizeTaskLite(t, { conversationId: isLocalNodeOwner(owner) ? String(t.conversationId || '') : '' });
  };
  const sanitizedAgents = agentStateRes.agents.map((a) => {
    const aOwner = subOwnerById.get(a.subscriptionId) || String(a.boundNodeId || effectiveCenterNodeId);
    return {
      ...a, conversationId: isLocalNodeOwner(aOwner) ? String(a.conversationId || '') : '',
      memberStates: (a.memberStates || []).map((m) => {
        const mOwner = memberOwnerByKey.get(`${a.subscriptionId}:${m.memberId}`) || String(m.boundNodeId || aOwner);
        return { ...m, conversationId: isLocalNodeOwner(mOwner) ? String(m.conversationId || '') : '', activeTasks: (m.activeTasks || []).map((t) => redactActiveTask(t, a.subscriptionId, mOwner)) };
      }),
      activeTasks: (a.activeTasks || []).map((t) => redactActiveTask(t, a.subscriptionId, aOwner)),
      pendingTasks: (a.pendingTasks || []).map((pt) => sanitizeTaskLite(pt)),
    };
  });
  const depWarn = (getKv(conn, 'repo_dependency_warnings', {}) || {})[cleanScopeKey];
  const dependencySummary = {
    readyCount: dag.summary.readyCount, blockedCount: dag.summary.blockedCount, cycleCount: dag.summary.cycleCount, cycles: dag.summary.cycles,
    blockedTasks: (dag.summary.blockedTasks || []).map((t) => sanitizeTaskLite(t)),
    cycleTasks: (dag.summary.cycleTasks || []).map((t) => sanitizeTaskLite(t)),
    strictPriorityBarrier: resolveStrictPriorityBarrier(rawCfg || {}, scopedRawRepo),
    ...(depWarn?.warning ? { warning: sanitizeProjectionText(depWarn.warning, { extraPrefixes }) } : {}),
  };
  const rawRepoMismatches = (getKv(conn, 'github_identity_mismatches', {}) || {})[cleanScopeKey];
  const identityMismatches = isPlainObject(rawRepoMismatches)
    ? { [cleanScopeKey]: Object.fromEntries(Object.entries(rawRepoMismatches).map(([k, v]) => [k, sanitizeIdentityMismatchEntry(v, cleanScopeKey, parsedScope, extraPrefixes)]).filter(([, v]) => Boolean(v))) }
    : {};
  const sanitizeDriftSource = (raw) => { const s = String(raw || '').trim(); return !s ? '' : path.isAbsolute(s) || s.startsWith('/') || /^[A-Za-z]:[/\\]/.test(s) ? '[REDACTED_PATH]' : sanitizeProjectionText(s, { extraPrefixes }); };
  const rawDrift = (getKv(conn, 'factory_config_sync', {}) || {})[cleanScopeKey];
  const factoryConfigDrift = isPlainObject(rawDrift)
    ? { [cleanScopeKey]: { scopeKey: cleanScopeKey, gitHost: String(rawDrift.gitHost || parsedScope.gitHost || ''), accountId: String(rawDrift.accountId || parsedScope.accountId || ''), repo: String(rawDrift.repo || parsedScope.repo || ''), lastImportedHash: String(rawDrift.lastImportedHash || ''), latestHash: String(rawDrift.latestHash || ''), latestSource: sanitizeDriftSource(rawDrift.latestSource), hasUpdate: Boolean(rawDrift.hasUpdate), dismissedHash: String(rawDrift.dismissedHash || ''), lastImportedAt: Number(rawDrift.lastImportedAt || 0), lastCheckedAt: Number(rawDrift.lastCheckedAt || 0) } }
    : {};

  const pendingRebinds = projectSanitizedPendingRebinds(conn, { scopeKey: cleanScopeKey, senderNodeId: cleanSenderNodeId, centerNodeId: effectiveCenterNodeId, sanitizeReasonFn: (text) => sanitizeProjectionText(text, { extraPrefixes }) });
  return projectEphemeralSpecialists({
    scopeKey: cleanScopeKey, control, subscriptions, tasks, tasksTruncated, occupancies, stageSummary, syncStates,
    agentStates: { [cleanScopeKey]: sanitizedAgents }, syncSummary: { [cleanScopeKey]: agentStateRes.syncSummary },
    dependencySummary, identityMismatches, dispatchLogs, pendingRebinds,
    channelCursors: ch.channelCursors, channelRuntimeStatus: ch.channelRuntimeStatus,
    channelPreview: buildChannelPreview(conn, rawSubs, cleanScopeKey, parsedScope.repo, extraPrefixes),
    taskChannelThreads: ch.taskChannelThreads, pendingQuickReplyThreads: ch.pendingQuickReplyThreads,
    channelInboxItems: ch.channelInboxItems, channelInboxSummary: ch.channelInboxSummary, factoryConfigDrift,
    repoApprovalStates: projectRepoApprovalStatesMap({ ...(rawCfg || {}), repos: scopedRawRepo ? [buildSanitizedRepoEntry(scopedRawRepo, extraPrefixes)] : [], subscriptions: rawSubs }, cleanScopeKey),
  }, { db: dbFacade, cfg: rawCfg, scopeKey: cleanScopeKey, centerHostId: effectiveCenterHostId, extraPrefixes, nowMs });
}
