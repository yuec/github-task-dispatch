import { isConversationRunStateBusy } from './agent-state.mjs';
import {
  DEFAULT_EPHEMERAL_SESSION_CLEANUP,
  normalizeConversationId,
  normalizeEphemeralSessionCleanup,
  normalizeRepoSlug,
} from './config.mjs';
import { normalizeLabels } from './factory-protocol.mjs';
import { resolveActiveHostAdapter } from './hosts/index.mjs';
import { collectProtectedSessionIds } from './operations/session.mjs';
import { isDeleteForbiddenForSession, resolveSpecialistCleanupPolicy } from './ephemeral-specialist-state.mjs';
import { parseScopeKey, resolveTargetScopeFilter } from './scope-key.mjs';
import { matchesLabelCompoundRule } from './rule-engine.mjs';

const EPHEMERAL_CLEANUP_LOG_KV = 'ephemeral_session_cleanups';
const EPHEMERAL_DELETE_CUTOFF_KV = 'ephemeral_session_delete_cutoff';
const MAX_EPHEMERAL_CLEANUP_LOG_ENTRIES = 2000;
const DEFAULT_EPHEMERAL_CLEANUP_BATCH = 20;

function trimEphemeralCleanupStore(store, maxEntries = MAX_EPHEMERAL_CLEANUP_LOG_ENTRIES) {
  const entries = Object.entries(store || {}).filter(([, val]) => val && typeof val === 'object');
  if (entries.length <= maxEntries) return Object.fromEntries(entries);
  entries.sort((a, b) => Number(b[1]?.cleanedAt || 0) - Number(a[1]?.cleanedAt || 0));
  return Object.fromEntries(entries.slice(0, maxEntries));
}

function isItemTerminalForSubscription(item, sub) {
  if (!item) return false;
  const labels = new Set(normalizeLabels(item.labels ?? item.labels_json));
  if (
    item.state !== 'open' ||
    Boolean(item.is_merged) ||
    item.stage === 'stage:done' ||
    labels.has('stage:done')
  ) {
    return true;
  }
  if (!sub || sub.enabled === false) {
    return true;
  }
  return !matchesLabelCompoundRule(item, sub.rules);
}

function computeEphemeralDeleteFinishedAtMs(db, entry, item) {
  const scopeKey = entry?.scopeKey || item?.scope_key || item?.scopeKey || '';
  const epochRow =
    entry?.subscriptionId && scopeKey && Number(entry?.number) > 0
      ? db.getLabelEpoch(entry.subscriptionId, scopeKey, entry.number, 'stage_rule')
      : null;
  const labelExitedAtMs =
    epochRow &&
    !Number(epochRow.is_active) &&
    Number(epochRow.last_transition_at || 0) >= Number(entry?.updatedAt || 0)
      ? Number(epochRow.last_transition_at)
      : 0;
  // Never let post-closure item.updated_at_ms refreshes (e.g. comments or label edits on a closed issue)
  // override a known stage-exit timestamp.
  if (labelExitedAtMs > 0) {
    return Math.max(Number(entry?.updatedAt || 0), labelExitedAtMs);
  }
  return Math.max(Number(entry?.updatedAt || 0), Number(item?.updated_at_ms || 0));
}

/**
 * Snapshot pre-cutoff historical terminal ephemeral sessions into `kv_store` when entering
 * `delete` mode so later `item.updated_at_ms` bumps on old issues cannot re-qualify them.
 */
export function syncEphemeralDeleteBaseline(
  db,
  cfg,
  {
    nowMs = Date.now(),
    cutoffMs = 0,
    includeCutoffEquality = false,
    persist = true,
    ignoreStored = false,
  } = {}
) {
  let mode;
  try {
    mode = normalizeEphemeralSessionCleanup(cfg?.ephemeralSessionCleanup, {
      fallback: DEFAULT_EPHEMERAL_SESSION_CLEANUP,
    });
  } catch {
    mode = DEFAULT_EPHEMERAL_SESSION_CLEANUP;
  }

  if (mode !== 'delete') {
    if (persist && db.getKv(EPHEMERAL_DELETE_CUTOFF_KV, null)) {
      db.setKv(EPHEMERAL_DELETE_CUTOFF_KV, null, nowMs);
    }
    return { cutoffMs: 0, baselineIds: [] };
  }

  const configuredUpdatedAt = Number(cutoffMs || cfg?.ephemeralSessionCleanupUpdatedAt || 0);
  const stored = db.getKv(EPHEMERAL_DELETE_CUTOFF_KV, null);
  let deleteCutoffMs = 0;
  if (Number.isFinite(configuredUpdatedAt) && configuredUpdatedAt > 0) {
    deleteCutoffMs = Math.floor(configuredUpdatedAt);
  } else {
    const storedTs = Number(stored?.cutoffMs || 0);
    deleteCutoffMs =
      Number.isFinite(storedTs) && storedTs > 0 ? Math.floor(storedTs) : Math.floor(nowMs);
  }

  if (
    !ignoreStored &&
    stored &&
    Number(stored.cutoffMs || 0) === deleteCutoffMs &&
    Array.isArray(stored.baselineIds)
  ) {
    return {
      cutoffMs: deleteCutoffMs,
      baselineIds: stored.baselineIds.map((id) => normalizeConversationId(id)).filter(Boolean),
    };
  }

  const subById = new Map((cfg?.subscriptions || []).filter(Boolean).map((s) => [s.id, s]));
  const rawSessions =
    typeof db.listEphemeralDispatchSessions === 'function'
      ? db.listEphemeralDispatchSessions({ limit: 2000 })
      : [];
  const baselineIds = [];
  const seen = new Set();
  for (const entry of rawSessions) {
    const sessionId = normalizeConversationId(entry?.conversationId || '');
    if (!sessionId || seen.has(sessionId)) continue;
    const entryScope = entry.scopeKey || entry.repo;
    const item = entryScope && entry.number > 0 ? db.getRepoItem(entryScope, entry.number) : null;
    const sub = entry.subscriptionId ? subById.get(entry.subscriptionId) || null : null;
    if (!isItemTerminalForSubscription(item, sub)) continue;
    const finishedAtMs = computeEphemeralDeleteFinishedAtMs(db, entry, item);
    const isHistorical = includeCutoffEquality
      ? finishedAtMs <= deleteCutoffMs
      : finishedAtMs < deleteCutoffMs;
    if (isHistorical) {
      seen.add(sessionId);
      baselineIds.push(sessionId);
      if (baselineIds.length >= MAX_EPHEMERAL_CLEANUP_LOG_ENTRIES) break;
    }
  }

  if (persist) {
    db.setKv(
      EPHEMERAL_DELETE_CUTOFF_KV,
      { cutoffMs: deleteCutoffMs, updatedAt: nowMs, baselineIds },
      nowMs
    );
  }
  return { cutoffMs: deleteCutoffMs, baselineIds };
}

/**
 * Safely archive or delete finished ephemeral sessions at the end of a Sidecar tick or on demand.
 */
export async function cleanupFinishedEphemeralSessions(
  db,
  cfg,
  {
    nowMs = Date.now(),
    hostAdapter = null,
    localConversations = undefined,
    env = process.env,
    fetchFn,
    execFn = null,
    timeoutMs = 5000,
    maxPerTick = DEFAULT_EPHEMERAL_CLEANUP_BATCH,
    repo = '',
    scopeKey = '',
    mode: explicitMode = undefined,
    dryRun = false,
  } = {}
) {
  const explicitScopeKey = resolveTargetScopeFilter({ repo, scopeKey });
  const scopedSlug = explicitScopeKey
    ? parseScopeKey(explicitScopeKey)?.repo || ''
    : repo
      ? normalizeRepoSlug(repo)
      : '';
  if (repo && !scopedSlug && !explicitScopeKey) {
    throw new Error(`Invalid repository slug: ${repo}`);
  }
  let scopedScopeKey = explicitScopeKey || '';
  if (!scopedScopeKey && scopedSlug) {
    const matched = (cfg?.repos || []).filter((r) => r.repo.toLowerCase() === scopedSlug.toLowerCase());
    if (matched.length === 1) scopedScopeKey = matched[0].scopeKey;
  }

  let mode;
  if (explicitMode !== undefined) {
    const cleanExplicit = String(explicitMode ?? '').trim().toLowerCase();
    if (cleanExplicit !== 'archive' && cleanExplicit !== 'delete') {
      throw new Error(
        `Invalid cleanup mode "${explicitMode}" (must be one of: archive, delete)`
      );
    }
    mode = cleanExplicit;
  } else {
    try {
      mode = normalizeEphemeralSessionCleanup(cfg?.ephemeralSessionCleanup, {
        fallback: DEFAULT_EPHEMERAL_SESSION_CLEANUP,
      });
    } catch {
      mode = DEFAULT_EPHEMERAL_SESSION_CLEANUP;
    }
  }

  const baseSummary = {
    ok: true,
    dryRun: Boolean(dryRun),
    skipped: false,
    reason: '',
    mode,
    repo: scopedSlug,
    host: '',
    capability: 'none',
    candidateCount: 0,
    excludedCount: 0,
    protectedCount: 0,
    activeTaskCount: 0,
    baselineProtectedCount: 0,
    alreadyCleanedCount: 0,
    downgradedCount: 0,
    skippedSpecialistCount: 0,
    candidates: [],
    processed: 0,
    cleanedCount: 0,
    notFoundCount: 0,
    busyCount: 0,
    unsupportedCount: 0,
    errorCount: 0,
    results: [],
  };

  if (!dryRun && explicitMode === undefined && mode !== 'delete' && db.getKv(EPHEMERAL_DELETE_CUTOFF_KV, null)) {
    db.setKv(EPHEMERAL_DELETE_CUTOFF_KV, null, nowMs);
  }

  if (mode === 'keep') {
    return { ...baseSummary, skipped: true, reason: 'keep_policy' };
  }

  let adapter = hostAdapter;
  if (!adapter) {
    try {
      adapter = resolveActiveHostAdapter(env);
    } catch {
      adapter = null;
    }
  }
  const capability = adapter?.capabilities?.sessionCleanup || 'none';
  baseSummary.host = adapter?.id || '';
  baseSummary.capability = capability;

  if (!adapter || capability === 'none') {
    return { ...baseSummary, ok: false, skipped: true, reason: 'unsupported_host', capability };
  }

  if (!hostAdapter && typeof adapter.isActiveInEnv === 'function' && !adapter.isActiveInEnv(env)) {
    return { ...baseSummary, ok: false, skipped: true, reason: 'host_inactive', capability };
  }

  if (mode === 'delete' && (capability !== 'archive-and-delete' || typeof adapter.deleteSession !== 'function')) {
    console.warn(
      `[session-cleanup] host "${adapter.id}" does not support deleteSession (capability=${capability}); skipping auto-delete`
    );
    return {
      ...baseSummary,
      ok: false,
      skipped: true,
      reason: 'unsupported_delete',
      capability,
      unsupportedCount: 1,
    };
  }

  if (mode === 'archive' && typeof adapter.archiveSession !== 'function') {
    console.warn(
      `[session-cleanup] host "${adapter.id}" does not support archiveSession (capability=${capability}); skipping auto-archive`
    );
    return {
      ...baseSummary,
      ok: false,
      skipped: true,
      reason: 'unsupported_archive',
      capability,
      unsupportedCount: 1,
    };
  }

  const isPolicyDelete = cfg?.ephemeralSessionCleanup === 'delete';
  let deleteCutoffMs = 0;
  let baselineSet = new Set();
  let baselineChanged = false;
  if (mode === 'delete') {
    const baselineCfg = isPolicyDelete
      ? cfg
      : {
          ...cfg,
          ephemeralSessionCleanup: 'delete',
          ephemeralSessionCleanupUpdatedAt: nowMs,
        };
    const baseline = syncEphemeralDeleteBaseline(db, baselineCfg, {
      nowMs,
      ...(isPolicyDelete ? {} : { cutoffMs: nowMs, includeCutoffEquality: true, ignoreStored: true }),
      persist: !dryRun && isPolicyDelete,
    });
    deleteCutoffMs = baseline.cutoffMs;
    baselineSet = new Set(baseline.baselineIds);
  }

  const rawSessions =
    typeof db.listEphemeralDispatchSessions === 'function'
      ? db.listEphemeralDispatchSessions({ ...(scopedScopeKey ? { scopeKey: scopedScopeKey } : {}), limit: 500 })
      : [];
  const filteredSessions =
    !scopedScopeKey && scopedSlug
      ? rawSessions.filter((s) => String(s?.repo || '').toLowerCase() === scopedSlug.toLowerCase())
      : rawSessions;
  if (filteredSessions.length === 0) {
    return { ...baseSummary, skipped: !dryRun, reason: 'no_candidates', capability };
  }

  const protectedIds = collectProtectedSessionIds(db, cfg, { nowMs });
  const subById = new Map((cfg?.subscriptions || []).filter(Boolean).map((s) => [s.id, s]));
  const convById = new Map();
  for (const conv of Array.isArray(localConversations) ? localConversations : []) {
    const id = normalizeConversationId(conv?.id || conv?.conversationId || '');
    if (id) convById.set(id, conv);
  }

  const prevCleanupStore = db.getKv(EPHEMERAL_CLEANUP_LOG_KV, {});
  const cleanupStore =
    prevCleanupStore && typeof prevCleanupStore === 'object' && !Array.isArray(prevCleanupStore)
      ? { ...prevCleanupStore }
      : {};
  let storeChanged = false;

  const candidates = [];
  let excludedCount = 0;
  let protectedCount = 0;
  let activeTaskCount = 0;
  let baselineProtectedCount = 0;
  let alreadyCleanedCount = 0;
  let downgradedCount = 0;
  let skippedSpecialistCount = 0;

  for (const entry of filteredSessions) {
    const sessionId = normalizeConversationId(entry?.conversationId || '');
    if (!sessionId) continue;

    const prevRecord = cleanupStore[sessionId];
    if (
      prevRecord &&
      (prevRecord.status === 'deleted' ||
        prevRecord.status === 'not_found' ||
        prevRecord.status === 'archived')
    ) {
      alreadyCleanedCount += 1;
      continue;
    }

    if (protectedIds.has(sessionId)) {
      excludedCount += 1;
      protectedCount += 1;
      continue;
    }

    const deleteForbidden = isDeleteForbiddenForSession(db, cfg, entry);
    const specialistPolicy = deleteForbidden ? resolveSpecialistCleanupPolicy(db, cfg, entry) : '';
    if (specialistPolicy === 'keep') {
      excludedCount += 1;
      protectedCount += 1;
      skippedSpecialistCount += 1;
      continue;
    }
    const effectiveMode = mode === 'delete' && deleteForbidden ? 'archive' : mode;
    const downgradedFromDelete = mode === 'delete' && deleteForbidden;
    if (downgradedFromDelete) {
      downgradedCount += 1;
    }

    const entryScope = entry.scopeKey || entry.repo;
    const item = entryScope && entry.number > 0 ? db.getRepoItem(entryScope, entry.number) : null;
    const sub = entry.subscriptionId ? subById.get(entry.subscriptionId) || null : null;
    if (!isItemTerminalForSubscription(item, sub)) {
      excludedCount += 1;
      activeTaskCount += 1;
      continue;
    }

    if (effectiveMode === 'delete') {
      if (baselineSet.has(sessionId)) {
        excludedCount += 1;
        baselineProtectedCount += 1;
        continue;
      }
      const finishedAtMs = computeEphemeralDeleteFinishedAtMs(db, entry, item);
      const isBeforeCutoff = isPolicyDelete
        ? finishedAtMs < deleteCutoffMs
        : finishedAtMs <= deleteCutoffMs;
      if (isBeforeCutoff) {
        baselineSet.add(sessionId);
        if (!dryRun && isPolicyDelete) baselineChanged = true;
        excludedCount += 1;
        baselineProtectedCount += 1;
        continue;
      }
    }

    candidates.push({
      conversationId: sessionId,
      repo: String(entry.repo || ''),
      subscriptionId: String(entry.subscriptionId || ''),
      unit: String(entry.unit || ''),
      slot: String(entry.slot || 'default'),
      number: Number(entry.number || 0),
      updatedAt: Number(entry.updatedAt || 0),
      effectiveMode,
      ...(downgradedFromDelete ? { downgradedFromDelete: true } : {}),
    });
  }

  if (dryRun) {
    return {
      ...baseSummary,
      ok: true,
      dryRun: true,
      skipped: false,
      reason: candidates.length === 0 ? 'no_candidates' : '',
      candidateCount: candidates.length,
      excludedCount,
      protectedCount,
      activeTaskCount,
      baselineProtectedCount,
      alreadyCleanedCount,
      downgradedCount,
      skippedSpecialistCount,
      candidates,
    };
  }

  if (candidates.length === 0) {
    if (baselineChanged && mode === 'delete' && deleteCutoffMs > 0) {
      const trimmedBaseline = Array.from(baselineSet).slice(-MAX_EPHEMERAL_CLEANUP_LOG_ENTRIES);
      db.setKv(
        EPHEMERAL_DELETE_CUTOFF_KV,
        { cutoffMs: deleteCutoffMs, updatedAt: nowMs, baselineIds: trimmedBaseline },
        nowMs
      );
    }
    return {
      ...baseSummary,
      skipped: true,
      reason: 'no_candidates',
      excludedCount,
      protectedCount,
      activeTaskCount,
      baselineProtectedCount,
      alreadyCleanedCount,
      downgradedCount,
      skippedSpecialistCount,
    };
  }

  const limit = Math.max(1, Math.min(200, Math.floor(Number(maxPerTick) || DEFAULT_EPHEMERAL_CLEANUP_BATCH)));
  const batch = candidates.slice(0, limit);
  const results = [];
  let processed = 0;
  let cleanedCount = 0;
  let notFoundCount = 0;
  let busyCount = 0;
  let unsupportedCount = 0;
  let errorCount = 0;

  for (const entry of batch) {
    const sessionId = entry.conversationId;
    const itemMode =
      entry.effectiveMode === 'delete' && !isDeleteForbiddenForSession(db, cfg, entry)
        ? 'delete'
        : 'archive';
    processed += 1;

    const snapConv = convById.get(sessionId);
    if (snapConv && isConversationRunStateBusy(snapConv.runState)) {
      busyCount += 1;
      results.push({ conversationId: sessionId, status: 'busy', ok: false, phase: 'snapshot' });
      continue;
    }

    if (typeof adapter.getSessionStatus !== 'function') {
      unsupportedCount += 1;
      console.warn(`[session-cleanup] host "${adapter.id}" missing getSessionStatus; skipping`);
      results.push({ conversationId: sessionId, status: 'unsupported', ok: false, phase: 'status' });
      break;
    }

    const statusRes = await adapter.getSessionStatus({
      sessionId,
      env,
      ...(fetchFn ? { fetchFn } : {}),
      ...(execFn ? { execFn } : {}),
      timeoutMs,
    });
    const probeStatus = String(statusRes?.status || (statusRes?.ok ? 'idle' : 'error'));
    if (probeStatus === 'busy') {
      busyCount += 1;
      results.push({ conversationId: sessionId, status: 'busy', ok: false, phase: 'status' });
      continue;
    }
    if (probeStatus === 'not_found') {
      notFoundCount += 1;
      cleanupStore[sessionId] = {
        status: 'not_found',
        mode: itemMode,
        repo: entry.repo,
        number: entry.number,
        cleanedAt: nowMs,
      };
      storeChanged = true;
      results.push({ conversationId: sessionId, status: 'not_found', ok: true, phase: 'status', mode: itemMode });
      continue;
    }
    if (probeStatus === 'archived' && itemMode === 'archive') {
      cleanedCount += 1;
      cleanupStore[sessionId] = {
        status: 'archived',
        mode: itemMode,
        repo: entry.repo,
        number: entry.number,
        cleanedAt: nowMs,
      };
      storeChanged = true;
      results.push({ conversationId: sessionId, status: 'archived', ok: true, phase: 'status', mode: itemMode });
      continue;
    }
    if (probeStatus === 'unsupported') {
      unsupportedCount += 1;
      console.warn(
        `[session-cleanup] host "${adapter.id}" getSessionStatus unsupported for ${sessionId}: ${statusRes?.error || 'unsupported'}`
      );
      results.push({
        conversationId: sessionId,
        status: 'unsupported',
        ok: false,
        phase: 'status',
        error: statusRes?.error || '',
      });
      break;
    }
    if (probeStatus === 'error' || !statusRes?.ok) {
      errorCount += 1;
      console.warn(
        `[session-cleanup] getSessionStatus failed for ${sessionId} (${adapter.id}): ${statusRes?.error || probeStatus}`
      );
      results.push({
        conversationId: sessionId,
        status: 'error',
        ok: false,
        phase: 'status',
        error: statusRes?.error || '',
      });
      continue;
    }

    const actionRes =
      itemMode === 'delete'
        ? await adapter.deleteSession({
            sessionId,
            env,
            ...(fetchFn ? { fetchFn } : {}),
            ...(execFn ? { execFn } : {}),
            timeoutMs,
          })
        : typeof adapter.archiveSession === 'function'
          ? await adapter.archiveSession({
              sessionId,
              env,
              ...(fetchFn ? { fetchFn } : {}),
              ...(execFn ? { execFn } : {}),
              timeoutMs,
            })
          : { ok: false, status: 'unsupported', error: 'archiveSession unsupported' };

    const actionStatus = String(
      actionRes?.status || (actionRes?.ok ? (itemMode === 'delete' ? 'deleted' : 'archived') : 'error')
    );
    if (actionStatus === 'archived' || actionStatus === 'deleted') {
      cleanedCount += 1;
      cleanupStore[sessionId] = {
        status: actionStatus,
        mode: itemMode,
        repo: entry.repo,
        number: entry.number,
        cleanedAt: nowMs,
      };
      storeChanged = true;
      results.push({
        conversationId: sessionId,
        status: actionStatus,
        ok: true,
        phase: itemMode,
        mode: itemMode,
        ...(entry.downgradedFromDelete ? { downgradedFrom: 'delete' } : {}),
      });
    } else if (actionStatus === 'not_found') {
      notFoundCount += 1;
      cleanupStore[sessionId] = {
        status: 'not_found',
        mode: itemMode,
        repo: entry.repo,
        number: entry.number,
        cleanedAt: nowMs,
      };
      storeChanged = true;
      results.push({ conversationId: sessionId, status: 'not_found', ok: true, phase: itemMode, mode: itemMode });
    } else if (actionStatus === 'busy') {
      busyCount += 1;
      results.push({ conversationId: sessionId, status: 'busy', ok: false, phase: itemMode, mode: itemMode });
    } else if (actionStatus === 'unsupported') {
      unsupportedCount += 1;
      console.warn(
        `[session-cleanup] host "${adapter.id}" ${itemMode} unsupported for ${sessionId}: ${actionRes?.error || 'unsupported'}`
      );
      results.push({
        conversationId: sessionId,
        status: 'unsupported',
        ok: false,
        phase: itemMode,
        mode: itemMode,
        error: actionRes?.error || '',
      });
      break;
    } else {
      errorCount += 1;
      console.warn(
        `[session-cleanup] ${itemMode} failed for ${sessionId} (${adapter.id}): ${actionRes?.error || actionStatus}`
      );
      results.push({
        conversationId: sessionId,
        status: 'error',
        ok: false,
        phase: itemMode,
        mode: itemMode,
        error: actionRes?.error || '',
      });
    }
  }

  if (storeChanged) {
    db.setKv(EPHEMERAL_CLEANUP_LOG_KV, trimEphemeralCleanupStore(cleanupStore), nowMs);
  }
  if (baselineChanged && mode === 'delete' && deleteCutoffMs > 0) {
    const trimmedBaseline = Array.from(baselineSet).slice(-MAX_EPHEMERAL_CLEANUP_LOG_ENTRIES);
    db.setKv(
      EPHEMERAL_DELETE_CUTOFF_KV,
      { cutoffMs: deleteCutoffMs, updatedAt: nowMs, baselineIds: trimmedBaseline },
      nowMs
    );
  }

  return {
    ...baseSummary,
    ok: errorCount === 0 && unsupportedCount === 0,
    skipped: false,
    reason: '',
    candidateCount: candidates.length,
    excludedCount,
    protectedCount,
    activeTaskCount,
    baselineProtectedCount,
    alreadyCleanedCount,
    downgradedCount,
    skippedSpecialistCount,
    candidates: batch,
    processed,
    cleanedCount,
    notFoundCount,
    busyCount,
    unsupportedCount,
    errorCount,
    results,
  };
}
