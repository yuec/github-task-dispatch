import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOST_ID_RE, resolveTargetScope } from './cluster/target-binding.mjs';
import { loadConfig, normalizeConversationId } from './config.mjs';
import { isTrustedPeerRevoked } from './db/cluster-state.mjs';
import { MAX_HOST_RUNTIME_TTL_MS } from './db/host-runtimes.mjs';
import { redactSensitiveText } from './github-projects-helpers.mjs';
import { getDefaultHostRegistry } from './hosts/index.mjs';
import { parseScopeKey } from './scope-key.mjs';

const MAX_HEARTBEAT_ACTIVE_PANES = 50;

export function checkBodyNodeId(payload, senderNodeId) {
  for (const raw of [payload?.nodeId, payload?.node_id]) {
    if (raw !== undefined && (typeof raw !== 'string' || raw.trim() !== senderNodeId)) {
      return { status: 403, body: { ok: false, code: 'NODE_ID_MISMATCH', error: 'Body nodeId does not match authenticated senderNodeId' } };
    }
  }
  return null;
}

export function parseHeartbeatActivePanes(rawPanes) {
  if (rawPanes === undefined) return { panes: [] };
  if (!Array.isArray(rawPanes)) return { error: { code: 'INVALID_HEARTBEAT', message: 'activePanes must be an array' } };
  if (rawPanes.length > MAX_HEARTBEAT_ACTIVE_PANES) {
    return { error: { code: 'INVALID_HEARTBEAT', message: `activePanes exceeds limit of ${MAX_HEARTBEAT_ACTIVE_PANES}` } };
  }
  const panes = [];
  for (const item of rawPanes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { error: { code: 'INVALID_HEARTBEAT', message: 'Each activePanes entry must be an object' } };
    }
    const parsedScope = parseScopeKey(item.scopeKey);
    if (!parsedScope) return { error: { code: 'INVALID_SCOPE_KEY', message: 'Invalid scopeKey in activePanes' } };
    const paneId = typeof item.paneId === 'string' ? item.paneId.trim() : '';
    if (!paneId) return { error: { code: 'INVALID_HEARTBEAT', message: 'paneId is required in activePanes' } };
    let ttlMs;
    if (item.ttlMs !== undefined) {
      if (typeof item.ttlMs !== 'number' || !Number.isFinite(item.ttlMs) || item.ttlMs <= 0) {
        return { error: { code: 'INVALID_HEARTBEAT', message: 'Invalid ttlMs in activePanes' } };
      }
      ttlMs = Math.max(1000, Math.min(MAX_HOST_RUNTIME_TTL_MS, Math.floor(item.ttlMs)));
    }
    panes.push({
      scopeKey: parsedScope.scopeKey,
      paneId,
      conversationId: typeof item.conversationId === 'string' ? item.conversationId.trim() : '',
      ttlMs,
    });
  }
  return { panes };
}

export function isValidControlHostId(hostId) {
  return typeof hostId === 'string' && HOST_ID_RE.test(hostId.trim());
}

export function formatSanitizedClaimedDispatch(
  row,
  conn,
  configPath = '',
  { includeTargetConversationId = false, targetConversationId = undefined } = {}
) {
  if (!row) return null;
  const extraPrefixes = collectControlPathPrefixes(conn, configPath);
  const resolvedTargetConvId =
    targetConversationId !== undefined
      ? String(targetConversationId || '')
      : String(row.target_conversation_id || '');
  return {
    eventKey: String(row.event_key || ''),
    deliveryId: String(row.delivery_id || ''),
    subscriptionId: String(row.subscription_id || ''),
    scopeKey: String(row.scope_key || ''),
    repo: String(row.repo || ''),
    number: Number(row.number || 0),
    unit: String(row.unit || ''),
    slot: String(row.slot || 'default'),
    routeMode: String(row.route_mode || ''),
    modelRequested: String(row.model_requested || 'inherit'),
    targetNodeId: String(row.target_node_id || ''),
    targetHostId: String(row.target_host_id || ''),
    claimedNodeId: String(row.claimed_node_id || ''),
    claimedHostId: String(row.claimed_host_id || ''),
    ...(includeTargetConversationId
      ? {
          targetConversationId: resolvedTargetConvId,
          retryCount: Number(row.retry_count || 0),
        }
      : {}),
    prompt: sanitizeControlDispatchText(row.prompt_preview || '', { extraPrefixes }),
    createdAt: Number(row.created_at || 0),
  };
}

function scopeMatchesCaller(scope, { senderNodeId, hostId, centerNodeId = '' }) {
  const scopeNode = String(scope?.nodeId || '').trim();
  const scopeHost = String(scope?.hostId || '').trim();
  if (centerNodeId && senderNodeId === centerNodeId) {
    return (!scopeNode || scopeNode === centerNodeId) && (!scopeHost || scopeHost === hostId);
  }
  return scopeNode === senderNodeId && scopeHost === hostId;
}

/**
 * Verify `per-role` / `pool` target conversation ownership against live `config.json`.
 * When `configPath` is omitted (synthetic tests), adopts `row.target_conversation_id`.
 */
export function resolveVerifiedWorkerConversationId(
  row,
  { configPath = '', senderNodeId = '', hostId = '', centerNodeId = '', loadConfigFn = loadConfig } = {}
) {
  const rowRouteMode = String(row?.route_mode || '').trim();
  const snapConvId = normalizeConversationId(row?.target_conversation_id);
  const cleanCfgPath = String(configPath || '').trim();
  if (!cleanCfgPath) {
    return { ok: true, conversationId: snapConvId };
  }
  let cfg;
  try {
    cfg = loadConfigFn(cleanCfgPath);
  } catch {
    return { ok: false, conversationId: '', reason: 'target_binding_changed_or_missing' };
  }
  const sub = (Array.isArray(cfg?.subscriptions) ? cfg.subscriptions : []).find(
    (s) => s?.id === row?.subscription_id
  );
  if (!sub || sub.enabled === false || String(sub.routeMode || 'per-role').trim() !== rowRouteMode) {
    return { ok: false, conversationId: '', reason: 'target_binding_changed_or_missing' };
  }

  const caller = { senderNodeId, hostId, centerNodeId };
  if (rowRouteMode === 'per-role') {
    if (!scopeMatchesCaller(resolveTargetScope(sub), caller)) {
      return { ok: false, conversationId: '', reason: 'target_binding_changed_or_missing' };
    }
    const liveConvId = normalizeConversationId(sub.conversationId);
    if (!liveConvId || (snapConvId && liveConvId !== snapConvId)) {
      return { ok: false, conversationId: '', reason: 'target_binding_changed_or_missing' };
    }
    return { ok: true, conversationId: liveConvId };
  }

  if (rowRouteMode === 'pool') {
    const enabledMembers = (Array.isArray(sub.poolMembers) ? sub.poolMembers : []).filter(
      (m) => m && m.enabled !== false
    );
    if (snapConvId) {
      const matched = enabledMembers.some(
        (m) =>
          normalizeConversationId(m.conversationId) === snapConvId &&
          scopeMatchesCaller(resolveTargetScope(sub, m), caller)
      );
      return matched
        ? { ok: true, conversationId: snapConvId }
        : { ok: false, conversationId: '', reason: 'target_binding_changed_or_missing' };
    }
    const rowUnitLower = String(row?.unit || '').trim().toLowerCase();
    if (!rowUnitLower) {
      return { ok: false, conversationId: '', reason: 'target_binding_changed_or_missing' };
    }
    const unitMatches = enabledMembers.filter(
      (m) =>
        String(m.unit || '').trim().toLowerCase() === rowUnitLower &&
        scopeMatchesCaller(resolveTargetScope(sub, m), caller)
    );
    if (unitMatches.length !== 1) {
      return { ok: false, conversationId: '', reason: 'target_binding_changed_or_missing' };
    }
    const memberConvId = normalizeConversationId(unitMatches[0].conversationId);
    return memberConvId
      ? { ok: true, conversationId: memberConvId }
      : { ok: false, conversationId: '', reason: 'target_binding_changed_or_missing' };
  }

  return { ok: true, conversationId: '' };
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Strip tokens, private download URLs, and Control-local absolute path prefixes
 * from dispatch payloads before sending them over the Control API.
 */
export function sanitizeControlDispatchText(rawText = '', { extraPrefixes = [] } = {}) {
  let out = redactSensitiveText(rawText)
    .replace(/((?:api_?key|private_?key|csrf|credential|auth_?key)\s*[:=]\s*)[^\s"',;]+/gi, '$1[REDACTED_TOKEN]')
    .replace(/((?:download_?url|url_private(?:_download)?|private_?url|permalink_public)\s*[:=]\s*["']?)https?:\/\/[^\s"',;>]+(["']?)/gi, '$1[REDACTED_URL]$2')
    .replace(/https?:\/\/(?:files|downloads)\.[^\s"',;>|]+/gi, '[REDACTED_URL]');

  const prefixes = new Set(
    [os.homedir(), os.tmpdir(), ...extraPrefixes]
      .map((p) => String(p || '').trim())
      .filter((p) => p.length >= 3)
  );
  for (const p of [...prefixes]) {
    if (!fs.existsSync(p)) continue;
    try {
      prefixes.add(fs.realpathSync(p));
    } catch {
      prefixes.add(path.resolve(p));
    }
  }
  const sortedPrefixes = [...prefixes].sort((a, b) => b.length - a.length);
  for (const prefix of sortedPrefixes) {
    out = out.replace(new RegExp(escapeRegExp(prefix), 'g'), '[REDACTED_PATH]');
  }
  return out.replace(
    /(^|[\s"'=(])(\/(?:Users|home|private\/var\/folders|var\/folders|tmp)\/[^\s"':;,)>]+)/g,
    '$1[REDACTED_PATH]'
  );
}

/**
 * Resolve runtime Control-local path prefixes (DB dir, config dir) for redaction.
 */
export function collectControlPathPrefixes(conn, configPath = '') {
  const prefixes = [];
  if (configPath) prefixes.push(path.dirname(path.resolve(configPath)));
  if (!conn || typeof conn.prepare !== 'function') return prefixes;
  try {
    const dbRows = conn.prepare('PRAGMA database_list').all() || [];
    for (const r of dbRows) {
      if (r?.file) prefixes.push(path.dirname(r.file));
    }
  } catch {
    return prefixes;
  }
  return prefixes;
}

function resolveLocalActiveAdapter(hostRegistry, env) {
  try {
    return hostRegistry.resolveActive(env);
  } catch {
    return null;
  }
}

function isAdapterSessionActiveWithoutHostHint(adapter, env) {
  if (!adapter || typeof adapter.isActiveInEnv !== 'function') return false;
  if (!adapter.isActiveInEnv(env)) return false;
  const sourceEnv = env && typeof env === 'object' ? env : {};
  if (!Object.prototype.hasOwnProperty.call(sourceEnv, 'GTD_HOST_ID')) return true;
  const envWithoutHostHint = { ...sourceEnv };
  delete envWithoutHostHint.GTD_HOST_ID;
  return Boolean(adapter.isActiveInEnv(envWithoutHostHint));
}

/**
 * Resolve Option-A dispatch route target (`direct` local CLI vs `pending_pane` sink).
 * Prevents cross-host credential smuggling while preserving legacy single-machine behavior
 * when `controlNodeId`, `targetNodeId`, and `targetHostId` are all empty.
 */
export function resolveDispatchRouteTarget({
  cfg: _cfg = null,
  subscription = null,
  target = null,
  controlNodeId = '',
  db = null,
  conn = null,
  env = process.env,
  hostRegistry = getDefaultHostRegistry(),
} = {}) {
  const routeMode = String(target?.routeMode || subscription?.routeMode || 'per-role').trim();
  const targetNodeId = String(target?.nodeId || subscription?.nodeId || '').trim();
  const targetHostId = String(target?.hostId || subscription?.hostId || '').trim();
  const cleanControlNodeId = String(controlNodeId || '').trim();
  const sqlConn = conn || db?.conn || null;

  if (routeMode === 'notify-only') {
    return {
      mode: 'notify-only',
      directLocal: false,
      effectiveRouteMode: 'notify-only',
      degradedReason: '',
      targetNodeId,
      targetHostId,
      targetAdapter: null,
      localActiveAdapter: null,
    };
  }

  const localActiveAdapter = resolveLocalActiveAdapter(hostRegistry, env);

  if (
    targetNodeId &&
    targetNodeId !== cleanControlNodeId &&
    isTrustedPeerRevoked(sqlConn, targetNodeId)
  ) {
    return {
      mode: 'revoked',
      directLocal: false,
      revoked: true,
      effectiveRouteMode: 'revoked',
      degradedReason: 'target_node_revoked',
      targetNodeId,
      targetHostId,
      targetAdapter: targetHostId ? hostRegistry.get(targetHostId) : localActiveAdapter,
      localActiveAdapter,
    };
  }

  if (routeMode === 'active-pane') {
    return {
      mode: 'pending_pane',
      directLocal: false,
      effectiveRouteMode: 'pending_pane',
      degradedReason: '',
      targetNodeId,
      targetHostId,
      targetAdapter: targetHostId ? hostRegistry.get(targetHostId) : localActiveAdapter,
      localActiveAdapter,
    };
  }

  const isLegacySingleHost = !cleanControlNodeId && !targetNodeId && !targetHostId;
  if (isLegacySingleHost) {
    if (!localActiveAdapter) {
      return {
        mode: 'pending_pane',
        directLocal: false,
        effectiveRouteMode: 'pending_pane',
        degradedReason: 'No active local HostAdapter resolved from environment',
        targetNodeId,
        targetHostId,
        targetAdapter: null,
        localActiveAdapter: null,
      };
    }
    if (localActiveAdapter.capabilities.dispatchTransport === 'pull-only') {
      return {
        mode: 'pending_pane',
        directLocal: false,
        effectiveRouteMode: 'pending_pane',
        degradedReason: `Host "${localActiveAdapter.id}" uses pull-only dispatchTransport`,
        targetNodeId,
        targetHostId,
        targetAdapter: localActiveAdapter,
        localActiveAdapter,
      };
    }
    return {
      mode: 'direct',
      directLocal: true,
      effectiveRouteMode: routeMode,
      degradedReason: '',
      targetNodeId,
      targetHostId,
      hostAdapter: localActiveAdapter,
      targetAdapter: localActiveAdapter,
      localActiveAdapter,
    };
  }

  const targetAdapter = targetHostId ? hostRegistry.get(targetHostId) : localActiveAdapter;
  const sameNode =
    !targetNodeId || (Boolean(cleanControlNodeId) && targetNodeId === cleanControlNodeId);

  let degradedReason = '';
  if (!sameNode) {
    degradedReason = `Target node "${targetNodeId}" is remote to control node "${cleanControlNodeId || 'local'}"`;
  } else if (!targetAdapter) {
    degradedReason = `Target host "${targetHostId || 'unknown'}" is not registered locally`;
  } else if (targetAdapter.capabilities.dispatchTransport === 'pull-only') {
    degradedReason = `Host "${targetAdapter.id}" uses pull-only dispatchTransport`;
  } else if (!localActiveAdapter || targetAdapter.id !== localActiveAdapter.id) {
    degradedReason = `Target host "${targetAdapter.id}" differs from active local host "${localActiveAdapter?.id || 'none'}"`;
  } else if (!isAdapterSessionActiveWithoutHostHint(targetAdapter, env)) {
    degradedReason = `Host "${targetAdapter.id}" does not have an active local session in env`;
  }

  if (degradedReason) {
    return {
      mode: 'pending_pane',
      directLocal: false,
      effectiveRouteMode: 'pending_pane',
      degradedReason,
      targetNodeId,
      targetHostId,
      targetAdapter,
      localActiveAdapter,
    };
  }

  return {
    mode: 'direct',
    directLocal: true,
    effectiveRouteMode: routeMode,
    degradedReason: '',
    targetNodeId,
    targetHostId,
    hostAdapter: targetAdapter,
    targetAdapter,
    localActiveAdapter,
  };
}

/**
 * Persist a terminal pre-send dispatch failure (revoked peer, scoped GitHub auth failure, etc.)
 * without entering `pending_pane`, acquiring occupancy, or triggering retries.
 */
export function failDispatchBeforeSend(
  db,
  effectiveEventKey,
  { code, detail, unit, slot, routeMode, targetNodeId = '', targetHostId = '', prompt, accountId = '', nowMs }
) {
  db.updateDispatchStatus(
    effectiveEventKey,
    'failed',
    {
      detail,
      unit,
      slot,
      routeMode,
      targetNodeId,
      targetHostId,
      promptPreview: prompt,
      retryCount: 0,
      nextRetryAt: 0,
    },
    nowMs
  );
  return {
    dispatched: false,
    status: 'failed',
    code,
    ...(accountId ? { accountId } : {}),
    reason: detail,
    detail,
    routeMode,
    ...(targetNodeId ? { targetNodeId } : {}),
    ...(targetHostId ? { targetHostId } : {}),
    unit,
    slot,
    eventKey: effectiveEventKey,
  };
}
