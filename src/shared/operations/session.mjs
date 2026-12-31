import fs from 'node:fs';
import { drainChannelInbox } from '../channels/index.mjs';
import {
  loadConfig,
  normalizeConfig,
  normalizeConversationId,
  normalizeRepoSlug,
  saveConfig,
  upsertRepo,
  withConfigLock,
} from '../config.mjs';
import { emitHandshakeSignal } from '../handshake-events.mjs';
import { getHostAdapter, getHostAdapters, resolveActiveHostAdapter } from '../hosts/index.mjs';
import { getConfigPath } from '../paths.mjs';
import { parseScopeKey, resolveScopeComponents } from '../scope-key.mjs';
import { detectWorkspaceRepo, rememberRepoLocalPath } from '../workspace.mjs';

import {
  getBindEventRecord,
  getIdentifyNonceResult,
  normalizeHostAdapter,
  normalizeIdentifyNonce,
  recordBindEvent,
  recordIdentifyNonce,
  trimKvMapByUpdatedAt,
  writeConversationRepoBinding,
} from './handshake-store.mjs';
import { collectActiveSpecialistSessionIds, isDeleteForbiddenForSession, resolveSpecialistCleanupPolicy } from '../ephemeral-specialist-state.mjs';
import { executeBindWithPendingRebind } from './pending-rebinds.mjs';

export {
  getBindEventRecord,
  getIdentifyNonceResult,
  normalizeHostAdapter,
  normalizeIdentifyNonce,
  recordBindEvent,
  recordIdentifyNonce,
};

const MAX_CONVERSATION_CACHE_ENTRIES = 200;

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
  const hasExplicitHostId = Boolean(String(source.GTD_HOST_ID || '').trim());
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
  const activeHostPinned = Boolean(activeHost && hasExplicitHostId);
  if (!activeHostPinned) {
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
  }
  const fallbackHost =
    normalizeHostAdapter(source.GTD_HOST || '') || (activeHostPinned ? activeHost.id : '') || 'mcp';
  const fallbackCandidates = [
    ...(!activeHostPinned ? [['CLAUDE_CODE_SESSION_ID', 'claude-code']] : []),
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
  { scopeKey = '', gitHost = '', githubAccountId = '', nowMs = Date.now() } = {}
) {
  const target =
    repo && typeof repo === 'object'
      ? repo
      : {
          ...(scopeKey ? { scopeKey } : {}),
          ...(gitHost ? { gitHost } : {}),
          ...(githubAccountId ? { githubAccountId } : {}),
          repo,
        };
  return writeConversationRepoBinding(db, conversationId, target, { nowMs });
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
  const raw = String(repo || '').trim();
  const isScope = raw.includes('|');
  const slug = isScope ? '' : normalizeRepoSlug(raw);
  if (!db || (!isScope && !slug)) return 0;
  const slugLower = slug.toLowerCase();
  try {
    const prev = db.getKv('conversation_repo_bindings', {});
    if (!prev || typeof prev !== 'object') return 0;
    const next = {};
    let removed = 0;
    for (const [convId, entry] of Object.entries(prev)) {
      const entrySlug = normalizeRepoSlug(entry?.repo || '');
      const match = isScope
        ? entry?.scopeKey === raw
        : Boolean(entrySlug && entrySlug.toLowerCase() === slugLower);
      if (match) {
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

export function resolveConversationScopeKey(db, cfg, conversationId, { workspaceContext = null } = {}) {
  const convId = normalizeConversationId(conversationId);
  if (!convId) return '';
  const repos = Array.isArray(cfg?.repos) ? cfg.repos : [];
  if (repos.length === 0) return '';
  const byScopeKey = new Map();
  const byRepoLower = new Map();
  for (const r of repos) {
    if (!r?.repo) continue;
    const sk = r.scopeKey || resolveScopeComponents(r)?.scopeKey || '';
    if (!sk) continue;
    byScopeKey.set(sk, r);
    const slugLower = String(r.repo).toLowerCase();
    const list = byRepoLower.get(slugLower) || [];
    list.push({ ...r, scopeKey: sk });
    byRepoLower.set(slugLower, list);
  }
  const bindings =
    db && typeof db.getKv === 'function' ? db.getKv('conversation_repo_bindings', {}) : null;
  const bound = bindings && typeof bindings === 'object' ? bindings[convId] : null;
  if (bound && typeof bound === 'object') {
    if (bound.scopeKey && byScopeKey.has(bound.scopeKey)) return bound.scopeKey;
    const boundSlug = normalizeRepoSlug(bound.repo || '');
    if (boundSlug) {
      const matches = byRepoLower.get(boundSlug.toLowerCase()) || [];
      if (matches.length === 1) return matches[0].scopeKey;
    }
  }

  const wsLocal = String(workspaceContext?.localPath || '').trim();
  const wsScopeKey = String(workspaceContext?.scopeKey || '').trim();
  const wsSlug = normalizeRepoSlug(workspaceContext?.repo || '');
  const subScopes = [];
  for (const sub of cfg?.subscriptions || []) {
    if (!sub?.repo) continue;
    const subSk = sub.scopeKey || resolveScopeComponents(sub, { allowSubscriptionOverride: true })?.scopeKey || '';
    const canonicalSk =
      subSk && byScopeKey.has(subSk)
        ? subSk
        : (() => {
            const m = byRepoLower.get(String(sub.repo).toLowerCase()) || [];
            return m.length === 1 ? m[0].scopeKey : '';
          })();
    if (!canonicalSk) continue;
    const matchedDirect = sub.conversationId === convId;
    const matchedPool =
      sub.routeMode === 'pool' &&
      Array.isArray(sub.poolMembers) &&
      sub.poolMembers.some((m) => m?.conversationId === convId);
    if ((matchedDirect || matchedPool) && !subScopes.includes(canonicalSk)) {
      subScopes.push(canonicalSk);
    }
  }
  if (subScopes.length > 0) {
    if (wsScopeKey && subScopes.includes(wsScopeKey)) return wsScopeKey;
    if (wsLocal) {
      const byPath = subScopes.find((sk) => String(byScopeKey.get(sk)?.localPath || '').trim() === wsLocal);
      if (byPath) return byPath;
    }
    if (wsSlug) {
      const bySlug = subScopes.find(
        (sk) => String(byScopeKey.get(sk)?.repo || '').toLowerCase() === wsSlug.toLowerCase()
      );
      if (bySlug) return bySlug;
    }
    return subScopes[0];
  }
  if (wsScopeKey && byScopeKey.has(wsScopeKey)) return wsScopeKey;
  if (wsLocal) {
    const pathMatches = repos.filter((r) => String(r?.localPath || '').trim() === wsLocal);
    if (pathMatches.length === 1) {
      return pathMatches[0].scopeKey || resolveScopeComponents(pathMatches[0])?.scopeKey || '';
    }
  }
  if (wsSlug) {
    const slugMatches = byRepoLower.get(wsSlug.toLowerCase()) || [];
    if (slugMatches.length === 1) return slugMatches[0].scopeKey;
  }
  return '';
}

export function resolveConversationRepo(db, cfg, conversationId, { workspaceContext = null } = {}) {
  const sk = resolveConversationScopeKey(db, cfg, conversationId, { workspaceContext });
  if (!sk) return '';
  const match = (cfg?.repos || []).find((r) => (r.scopeKey || resolveScopeComponents(r)?.scopeKey) === sk);
  return match?.repo || parseScopeKey(sk)?.repo || '';
}

function resolveProjectHostAdapter(hostAdapter = null, host = '', env = process.env) {
  if (hostAdapter) return hostAdapter;
  const cleanHost = normalizeHostAdapter(host);
  if (cleanHost) {
    const byId = getHostAdapter(cleanHost);
    if (byId) return byId;
  }
  try {
    return resolveActiveHostAdapter(env);
  } catch {
    return null;
  }
}

export async function resolveHostProjectId({
  hostAdapter = null,
  host = '',
  conversationId = '',
  env = process.env,
  fetchFn,
  execFn,
} = {}) {
  const adapter = resolveProjectHostAdapter(hostAdapter, host, env);
  if (!adapter) return '';
  const convId = normalizeConversationId(conversationId);

  if (
    convId &&
    adapter.capabilities?.livenessProbe === 'api' &&
    typeof adapter.listSessions === 'function'
  ) {
    try {
      const res = await adapter.listSessions({
        pageSize: 100,
        timeoutMs: 1500,
        env,
        ...(fetchFn ? { fetchFn } : {}),
        ...(execFn ? { execFn } : {}),
      });
      if (res?.available && Array.isArray(res.sessions)) {
        const matched = res.sessions.find((s) => s?.id === convId);
        if (matched) {
          return String(matched.projectId || '').trim();
        }
      }
    } catch {
      // ignore and fall back to env detection
    }
  }

  if (typeof adapter.detectProjectId === 'function') {
    const envConvId = normalizeConversationId(adapter.detectSessionId?.(env) || '');
    if (!convId || (envConvId && envConvId === convId)) {
      const fromEnv = String(adapter.detectProjectId(env) || '').trim();
      if (fromEnv) return fromEnv;
    }
  }

  return '';
}

export async function persistRepoHostProjectId(
  repoSlug,
  projectId,
  { configPath = '', onlyIfEmpty = false } = {}
) {
  const rawKey = typeof repoSlug === 'object' && repoSlug ? String(repoSlug.scopeKey || repoSlug.repo || '') : String(repoSlug || '');
  const parsedScope = parseScopeKey(rawKey.trim());
  const slug = parsedScope ? parsedScope.repo : normalizeRepoSlug(rawKey);
  const cleanProjectId = String(projectId || '').trim();
  if (!slug || !cleanProjectId) return false;
  const targetConfigPath = configPath || getConfigPath();
  if (!fs.existsSync(targetConfigPath)) return false;

  return withConfigLock(
    () => {
      const currentCfg = loadConfig(targetConfigPath);
      const matches = (currentCfg.repos || []).filter((r) =>
        parsedScope ? r.scopeKey === parsedScope.scopeKey : r.repo.toLowerCase() === slug.toLowerCase()
      );
      if (matches.length !== 1) {
        return false;
      }
      const existingRepo = matches[0];
      if (!existingRepo || existingRepo.hostProjectId === cleanProjectId) {
        return false;
      }
      if (onlyIfEmpty && String(existingRepo.hostProjectId || '').trim()) {
        return false;
      }
      const { config: nextCfg } = upsertRepo(currentCfg, {
        ...(existingRepo.scopeKey ? { scopeKey: existingRepo.scopeKey } : {}),
        repo: existingRepo.repo,
        hostProjectId: cleanProjectId,
      });
      saveConfig(nextCfg, targetConfigPath);
      return true;
    },
    { configPath: targetConfigPath }
  );
}

export async function opBindConversation(
  db,
  cfg,
  {
    subscriptionId,
    memberId = '',
    conversationId = '',
    projectId = '',
    windowMode = '',
    model,
    fallbackModels,
    nonce = '',
    workspacePath = '',
    hostPaths = [],
    host = '',
    nodeId,
    hostId,
    skipFsProbe = false,
    hostAdapter = null,
    env = process.env,
    configPath = '',
    livenessProbe = undefined,
    livenessAvailable = true,
    localConversations = [],
    reason = '',
  }
) {
  const mode = windowMode || '';
  const isClearingMode = mode === 'ephemeral' || mode === 'unbind';
  const cleanHost = normalizeHostAdapter(host);
  const centerAdapter = hostAdapter || resolveProjectHostAdapter(null, '', env);
  const resolvedCenterHostId = String(centerAdapter?.id || '').trim();
  const targetAdapter = cleanHost
    ? (hostAdapter && hostAdapter.id === cleanHost ? hostAdapter : getHostAdapter(cleanHost))
    : centerAdapter;
  const resolvedHostId = targetAdapter?.id || cleanHost || '';
  const convId = isClearingMode ? '' : normalizeConversationId(conversationId || '');
  if (!isClearingMode && !convId) {
    throw new Error(
      `Could not detect conversationId from host environment (${listConversationEnvCandidates().join(' / ')}); pass --conversation explicitly or use --mode ephemeral.`
    );
  }
  const explicitProjectId = String(projectId || '').trim();
  const detectedProjectId =
    !isClearingMode && convId && !skipFsProbe
      ? explicitProjectId ||
        (await resolveHostProjectId({ hostAdapter: targetAdapter, host: cleanHost, conversationId: convId, env }))
      : '';
  const targetConfigPath = configPath || getConfigPath();
  const centerNodeId = String(db?.getClusterState?.()?.centerNodeId || '').trim();
  const readCfg = fs.existsSync(targetConfigPath) ? loadConfig(targetConfigPath) : normalizeConfig(cfg || {});
  const curSub = (readCfg.subscriptions || []).find((s) => s.id === String(subscriptionId || '').trim());
  const cleanMemberArg = String(memberId || '').trim();
  const curMem =
    cleanMemberArg && curSub?.poolMembers
      ? curSub.poolMembers.find(
          (m) => m.memberId === cleanMemberArg || m.unit?.toLowerCase() === cleanMemberArg.toLowerCase()
        )
      : null;
  const curHostId = String(curMem?.hostId || curSub?.hostId || '').trim();
  const curOwner = String(curMem?.nodeId || curSub?.nodeId || '').trim();
  const isCurrentCenterOwned = !curOwner || (Boolean(centerNodeId) && curOwner === centerNodeId);
  const curConvId = normalizeConversationId(curMem?.conversationId || curSub?.conversationId || '');
  const curIsEphemeral = curMem ? curMem.windowMode === 'ephemeral' : curSub?.routeMode === 'ephemeral';
  const effectiveCurrentHostId = curHostId || (isCurrentCenterOwned ? resolvedCenterHostId : '');
  const livenessAdapter = effectiveCurrentHostId
    ? (hostAdapter && hostAdapter.id === effectiveCurrentHostId
        ? hostAdapter
        : getHostAdapter(effectiveCurrentHostId))
    : null;

  const hasExplicitNodeArg = nodeId !== undefined;
  const cleanNodeArg = hasExplicitNodeArg ? String(nodeId || '').trim() : '';
  const isLocalNodeArg = hasExplicitNodeArg
    ? !cleanNodeArg || (Boolean(centerNodeId) && cleanNodeArg === centerNodeId)
    : true;
  const effectiveNodeId = hasExplicitNodeArg
    ? nodeId
    : !isClearingMode
      ? centerNodeId || ''
      : undefined;

  let effectiveHostId = hostId;
  if (effectiveHostId === undefined || effectiveHostId === '') {
    if (!isClearingMode && isLocalNodeArg) {
      effectiveHostId = resolvedHostId || '';
    } else if (mode === 'ephemeral' && isLocalNodeArg && isCurrentCenterOwned && resolvedHostId) {
      effectiveHostId = resolvedHostId;
    }
  }

  let resolvedProbe = livenessProbe;
  let resolvedAvailable = livenessAvailable;
  let resolvedConvs = localConversations;
  if (resolvedProbe === undefined) {
    if (
      isCurrentCenterOwned &&
      !curIsEphemeral &&
      curConvId &&
      livenessAdapter?.capabilities?.livenessProbe === 'api' &&
      typeof livenessAdapter?.listSessions === 'function'
    ) {
      resolvedProbe = 'api';
      try {
        const snap = await livenessAdapter.listSessions({ pageSize: 50, timeoutMs: 800, env });
        resolvedAvailable = snap?.available === true;
        resolvedConvs = Array.isArray(snap?.sessions) ? snap.sessions : [];
      } catch {
        resolvedAvailable = false;
        resolvedConvs = [];
      }
    } else {
      resolvedProbe = 'none';
    }
  }

  const cleanNonce = normalizeIdentifyNonce(nonce);
  const res = await executeBindWithPendingRebind({
    db,
    cfg,
    configPath: targetConfigPath,
    subscriptionId,
    memberId,
    conversationId: convId,
    windowMode: mode,
    model,
    fallbackModels,
    hostProjectId: !isClearingMode && !skipFsProbe ? detectedProjectId : '',
    ...(effectiveNodeId !== undefined ? { nodeId: effectiveNodeId } : {}),
    ...(effectiveHostId !== undefined ? { hostId: effectiveHostId } : {}),
    host: cleanHost,
    centerNodeId,
    centerHostId: resolvedCenterHostId,
    requestedByNodeId: String(effectiveNodeId || centerNodeId || '').trim(),
    requestedByHostId: String(effectiveHostId || resolvedHostId || cleanHost || '').trim(),
    nonce: cleanNonce,
    allowNonce: Boolean(cleanNonce),
    omitWorkspaceFields: skipFsProbe,
    livenessProbe: resolvedProbe,
    livenessAvailable: resolvedAvailable,
    localConversations: resolvedConvs,
    reason,
  });

  if (res.pending) {
    return {
      pending: true,
      noop: false,
      pendingRebind: res.pendingRebind,
      subscriptionId: res.subscription.id,
      memberId: res.member?.memberId || null,
      unit: res.member?.unit || res.subscription.unit,
      windowMode: res.effectiveWindowMode,
      conversationId: '',
      ...(cleanHost ? { host: cleanHost } : {}),
      displaced: [],
    };
  }

  const nowMs = res.nowMs || Date.now();
  if (!res.noop && !isClearingMode && convId) {
    if (detectedProjectId && !skipFsProbe) {
      await persistRepoHostProjectId(res.subscription.scopeKey || res.subscription.repo, detectedProjectId, {
        configPath: targetConfigPath,
      });
    }
    if (!skipFsProbe) {
      db.setKv(
        'identified_window',
        { conversationId: convId, ...(cleanHost ? { host: cleanHost } : {}), identifiedAt: nowMs },
        nowMs
      );
    }
    let detected = null;
    if (!skipFsProbe) {
      const candidatePaths = Array.from(
        new Set(
          [workspacePath, ...(Array.isArray(hostPaths) ? hostPaths : [])]
            .map((p) => String(p || '').trim())
            .filter(Boolean)
        )
      );
      for (const p of candidatePaths) {
        const info = await detectWorkspaceRepo(p);
        if (info) {
          detected = info;
          rememberRepoLocalPath(db, info, info.localPath);
          recordConversationWorkspace(db, convId, info, { nowMs });
          break;
        }
      }
      if (!detected) detected = getConversationWorkspace(db, convId);
    }
    if (cleanNonce && !skipFsProbe) {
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
        { nowMs, ...(nodeId ? { ownerNodeId: String(nodeId).trim() } : {}), omitWorkspaceFields: false }
      );
    }
  }

  if (
    !res.noop &&
    res.config.dispatchEnabled === true &&
    res.subscription.role === 'control' &&
    (mode === 'ephemeral' || Boolean(convId))
  ) {
    await drainChannelInbox(db, res.config, { subscriptionId: res.subscription.id }).catch(() => {});
  }

  return {
    pending: false,
    noop: Boolean(res.noop),
    pendingRebind: null,
    subscriptionId: res.subscription.id,
    memberId: res.member?.memberId || null,
    unit: res.member?.unit || res.subscription.unit,
    windowMode: res.effectiveWindowMode,
    conversationId: convId,
    ...(cleanHost ? { host: cleanHost } : {}),
    ...(detectedProjectId ? { hostProjectId: detectedProjectId } : {}),
    displaced: res.displaced || [],
  };
}

export async function opIdentifyWindow(
  db,
  {
    conversationId = '',
    projectId = '',
    nonce = '',
    workspacePath = '',
    hostPaths = [],
    host = '',
    nodeId = '',
    hostId = '',
    skipFsProbe = false,
    hostAdapter = null,
    env = process.env,
    configPath = '',
  } = {}
) {
  const cleanHost = normalizeHostAdapter(host);
  const convId = normalizeConversationId(conversationId || '');
  if (!convId) {
    throw new Error(
      `Could not detect conversationId from host environment (${listConversationEnvCandidates().join(' / ')}); pass --conversation explicitly.`
    );
  }
  const now = Date.now();
  const candidatePaths = skipFsProbe
    ? []
    : Array.from(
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
      rememberRepoLocalPath(db, detected, detected.localPath);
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
  if (!skipFsProbe) {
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
  }
  const effectiveWs = skipFsProbe ? null : info || getConversationWorkspace(db, convId);
  if (cleanNonce) {
    recordIdentifyNonce(
      db,
      cleanNonce,
      {
        conversationId: convId,
        ...(skipFsProbe
          ? {
              ...(hostId ? { hostId: String(hostId).trim() } : {}),
              ...(nodeId ? { nodeId: String(nodeId).trim() } : {}),
            }
          : {
              repo: effectiveWs?.repo || '',
              localPath: effectiveWs?.localPath || candidatePaths[0] || '',
              hasFactoryConfig: Boolean(effectiveWs?.hasFactoryConfig),
              factoryConfigPath: effectiveWs?.factoryConfigPath || '',
            }),
        ...(cleanHost ? { host: cleanHost } : {}),
      },
      {
        nowMs: now,
        ...(nodeId ? { ownerNodeId: String(nodeId).trim() } : {}),
        omitWorkspaceFields: skipFsProbe,
      }
    );
  }
  const explicitProjectId = String(projectId || '').trim();
  const targetConfigPath = configPath || getConfigPath();
  let detectedProjectId = '';
  if (!skipFsProbe && fs.existsSync(targetConfigPath)) {
    const currentCfg = loadConfig(targetConfigPath);
    const targetScopeKey = resolveConversationScopeKey(db, currentCfg, convId, {
      workspaceContext: effectiveWs,
    });
    const targetRepo = targetScopeKey
      ? parseScopeKey(targetScopeKey)?.repo || ''
      : resolveConversationRepo(db, currentCfg, convId, {
          workspaceContext: effectiveWs,
        });
    if (targetScopeKey || targetRepo) {
      detectedProjectId =
        explicitProjectId ||
        (await resolveHostProjectId({
          hostAdapter,
          host: cleanHost,
          conversationId: convId,
          env,
        }));
      if (detectedProjectId) {
        await persistRepoHostProjectId(targetScopeKey || targetRepo, detectedProjectId, {
          configPath: targetConfigPath,
        });
      }
    }
  }
  emitHandshakeSignal({
    db,
    kind: 'identify',
    action: 'identify',
    conversationId: convId,
    nonce: cleanNonce,
  });
  return {
    conversationId: convId,
    ...(cleanNonce ? { nonce: cleanNonce } : {}),
    ...(cleanHost ? { host: cleanHost } : {}),
    ...(!skipFsProbe && effectiveWs?.repo ? { repo: effectiveWs.repo, localPath: effectiveWs.localPath } : {}),
    ...(detectedProjectId ? { hostProjectId: detectedProjectId } : {}),
  };
}

export const SESSION_CLEANUP_MODES = ['archive', 'delete'];

export function collectProtectedSessionIds(db, cfg, { nowMs = Date.now() } = {}) {
  const protectedIds = new Set();
  for (const sub of cfg?.subscriptions || []) {
    const subConv = String(sub?.conversationId || '').trim();
    if (subConv) protectedIds.add(subConv);
    for (const member of sub?.poolMembers || []) {
      const memConv = String(member?.conversationId || '').trim();
      if (memConv) protectedIds.add(memConv);
    }
  }
  for (const occ of db.listActiveOccupancy({ nowMs })) {
    const occConv = String(occ?.conversation_id || '').trim();
    if (occConv) protectedIds.add(occConv);
  }
  for (const pane of db.listLiveActivePanes({ nowMs })) {
    const ownerConv = String(pane?.conversation_id || pane?.conversationId || '').trim();
    if (ownerConv) {
      protectedIds.add(ownerConv);
    }
  }
  for (const id of collectActiveSpecialistSessionIds(db, cfg, nowMs)) protectedIds.add(id);
  return protectedIds;
}

export async function opCleanupSessions(
  db,
  cfg,
  {
    repo = '',
    mode = 'archive',
    dryRun = false,
    host = '',
    hostAdapter = null,
    env = process.env,
    fetchFn,
    execFn,
    timeoutMs = 10_000,
    nowMs = Date.now(),
  } = {}
) {
  const rawRepo = String(repo || '').trim();
  let scopedSlug = '';
  if (rawRepo) {
    scopedSlug = normalizeRepoSlug(rawRepo);
    if (!scopedSlug) {
      throw new Error(`Invalid repository slug: ${rawRepo}`);
    }
  }

  const cleanMode = String(mode ?? 'archive').trim().toLowerCase();
  if (!SESSION_CLEANUP_MODES.includes(cleanMode)) {
    throw new Error(
      `Invalid cleanup mode "${mode}" (must be one of: ${SESSION_CLEANUP_MODES.join(', ')})`
    );
  }

  let adapter = hostAdapter;
  if (!adapter) {
    const cleanHost = normalizeHostAdapter(host);
    if (host && !cleanHost) {
      throw new Error(`Unknown or unsupported host adapter "${host}"`);
    }
    if (cleanHost) {
      adapter = getHostAdapter(cleanHost);
      if (!adapter) {
        throw new Error(`Unknown or unsupported host adapter "${host}"`);
      }
    } else {
      adapter = resolveActiveHostAdapter(env);
    }
  }

  const capability = adapter.capabilities?.sessionCleanup || 'none';
  const protectedIds = collectProtectedSessionIds(db, cfg, { nowMs });
  const matchedRepos = scopedSlug
    ? (cfg?.repos || []).filter((r) => r.repo.toLowerCase() === scopedSlug.toLowerCase())
    : [];
  const scopedScopeKey = matchedRepos.length === 1 ? matchedRepos[0].scopeKey : '';
  const allRawSessions = db.listEphemeralDispatchSessions({
    ...(scopedScopeKey ? { scopeKey: scopedScopeKey } : {}),
  });
  const rawSessions =
    scopedSlug && !scopedScopeKey
      ? allRawSessions.filter((s) => String(s?.repo || '').toLowerCase() === scopedSlug.toLowerCase())
      : allRawSessions;

  const candidates = [];
  let excludedCount = 0;
  for (const entry of rawSessions) {
    if (protectedIds.has(entry.conversationId) || resolveSpecialistCleanupPolicy(db, cfg, entry) === 'keep') {
      excludedCount += 1;
      continue;
    }
    candidates.push(entry);
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      mode: cleanMode,
      repo: scopedSlug,
      host: adapter.id,
      capability,
      candidateCount: candidates.length,
      excludedCount,
      candidates,
      results: [],
    };
  }

  const results = [];
  let cleanedCount = 0;
  let notFoundCount = 0;
  let busyCount = 0;
  let unsupportedCount = 0;
  let errorCount = 0;

  for (const candidate of candidates) {
    const itemMode = cleanMode === 'delete' && isDeleteForbiddenForSession(db, cfg, candidate) ? 'archive' : cleanMode;
    let outcome;
    if (itemMode === 'archive') {
      if (typeof adapter.archiveSession === 'function') {
        outcome = await adapter.archiveSession({
          sessionId: candidate.conversationId,
          env,
          ...(fetchFn ? { fetchFn } : {}),
          ...(execFn ? { execFn } : {}),
          timeoutMs,
        });
      } else {
        outcome = {
          ok: false,
          status: 'unsupported',
          error: `Host "${adapter.id}" does not support session archiving`,
        };
      }
    } else if (
      capability === 'archive-only' ||
      typeof adapter.deleteSession !== 'function'
    ) {
      if (capability === 'none' && typeof adapter.deleteSession === 'function') {
        outcome = await adapter.deleteSession({
          sessionId: candidate.conversationId,
          env,
          ...(fetchFn ? { fetchFn } : {}),
          ...(execFn ? { execFn } : {}),
          timeoutMs,
        });
      } else {
        outcome = {
          ok: false,
          status: 'unsupported',
          error: `Host "${adapter.id}" does not support session deletion`,
        };
      }
    } else {
      outcome = await adapter.deleteSession({
        sessionId: candidate.conversationId,
        env,
        ...(fetchFn ? { fetchFn } : {}),
        ...(execFn ? { execFn } : {}),
        timeoutMs,
      });
    }

    const status = String(outcome?.status || (outcome?.ok ? (itemMode === 'delete' ? 'deleted' : 'archived') : 'error'));
    if (status === 'archived' || status === 'deleted') cleanedCount += 1;
    else if (status === 'not_found') notFoundCount += 1;
    else if (status === 'busy') busyCount += 1;
    else if (status === 'unsupported') unsupportedCount += 1;
    else errorCount += 1;

    results.push({
      conversationId: candidate.conversationId,
      repo: candidate.repo,
      subscriptionId: candidate.subscriptionId,
      unit: candidate.unit,
      slot: candidate.slot,
      number: candidate.number,
      ok: Boolean(outcome?.ok),
      status,
      ...(outcome?.error ? { error: outcome.error } : {}),
    });
  }

  return {
    ok: errorCount === 0 && unsupportedCount === 0,
    dryRun: false,
    mode: cleanMode,
    repo: scopedSlug,
    host: adapter.id,
    capability,
    candidateCount: candidates.length,
    excludedCount,
    cleanedCount,
    notFoundCount,
    busyCount,
    unsupportedCount,
    errorCount,
    candidates,
    results,
  };
}
