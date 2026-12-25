import { HOST_CAPABILITY_ENUMS } from '../hosts/registry.mjs';

export const HOST_ID_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
export const DEFAULT_HOST_RUNTIME_TTL_MS = 90_000;
export const MIN_HOST_RUNTIME_TTL_MS = 15_000;
export const MAX_HOST_RUNTIME_TTL_MS = 300_000;
export const HOST_RUNTIME_STATUSES = Object.freeze(['online', 'offline']);

function parseCapabilitiesJson(raw) {
  if (!raw || typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Clamp heartbeat TTL milliseconds into `[15_000, 300_000]`, defaulting to `90_000`.
 */
export function clampHostRuntimeTtlMs(rawTtl) {
  if (rawTtl === undefined || rawTtl === null || rawTtl === '') {
    return DEFAULT_HOST_RUNTIME_TTL_MS;
  }
  const num = Number(rawTtl);
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid host_runtime ttlMs "${String(rawTtl)}"`);
  }
  return Math.max(MIN_HOST_RUNTIME_TTL_MS, Math.min(MAX_HOST_RUNTIME_TTL_MS, Math.floor(num)));
}

/**
 * Validate a host capability map strictly against `HOST_CAPABILITY_ENUMS`.
 */
export function validateHostCapabilities(rawCaps) {
  if (!rawCaps || typeof rawCaps !== 'object' || Array.isArray(rawCaps)) {
    throw new Error('capabilities must be a non-null plain object');
  }
  for (const key of Object.keys(rawCaps)) {
    if (!Object.prototype.hasOwnProperty.call(HOST_CAPABILITY_ENUMS, key)) {
      throw new Error(`Unknown capability key "${key}"`);
    }
  }
  const normalized = {};
  for (const [capKey, allowedValues] of Object.entries(HOST_CAPABILITY_ENUMS)) {
    const val = rawCaps[capKey];
    if (typeof val !== 'string' || !allowedValues.includes(val)) {
      throw new Error(
        `Invalid capability "${capKey}=${String(val)}": must be one of ${allowedValues.join(', ')}`
      );
    }
    normalized[capKey] = val;
  }
  return normalized;
}

/**
 * Strictly determine whether a `host_runtimes` row is currently online.
 * Equality (`last_heartbeat_at + ttl_ms === nowMs`) is treated as offline.
 */
export function isHostRuntimeOnline(row, nowMs = Date.now()) {
  if (!row || typeof row !== 'object') return false;
  const status = row.status;
  const runtimeAvailable =
    row.runtime_available !== undefined ? row.runtime_available : row.runtimeAvailable;
  const lastHeartbeatAt = Number(
    row.last_heartbeat_at !== undefined ? row.last_heartbeat_at : row.lastHeartbeatAt
  );
  const ttlMs = Number(row.ttl_ms !== undefined ? row.ttl_ms : row.ttlMs);
  return (
    status === 'online' &&
    Boolean(runtimeAvailable) &&
    Number.isFinite(lastHeartbeatAt) &&
    Number.isFinite(ttlMs) &&
    lastHeartbeatAt + ttlMs > Number(nowMs)
  );
}

export function formatHostRuntimeRow(row, nowMs = Date.now()) {
  if (!row) return null;
  return {
    nodeId: row.node_id,
    hostId: row.host_id,
    displayName: row.display_name || '',
    dispatchTransport: row.dispatch_transport,
    uiSurface: row.ui_surface,
    sidecarControl: row.sidecar_control,
    pid: Number(row.pid || 0),
    runtimeAvailable: Boolean(row.runtime_available),
    capabilities: parseCapabilitiesJson(row.capabilities_json),
    lastHeartbeatAt: Number(row.last_heartbeat_at),
    ttlMs: Number(row.ttl_ms),
    status: row.status,
    online: isHostRuntimeOnline(row, nowMs),
  };
}

function resolveConsistentCapabilityField(entry, camelKey, snakeKey, capValue) {
  if (entry[camelKey] !== undefined && entry[camelKey] !== capValue) {
    throw new Error(
      `Conflicting ${camelKey}="${String(entry[camelKey])}" vs capabilities.${camelKey}="${capValue}"`
    );
  }
  if (entry[snakeKey] !== undefined && entry[snakeKey] !== capValue) {
    throw new Error(
      `Conflicting ${snakeKey}="${String(entry[snakeKey])}" vs capabilities.${camelKey}="${capValue}"`
    );
  }
  return capValue;
}

/**
 * Validate and normalize a `host_runtimes` entry before persistence.
 */
export function validateAndNormalizeHostRuntime(entry = {}, nowMs = Date.now()) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error('host_runtime entry must be a plain object');
  }
  const hasCamelNodeId = entry.nodeId !== undefined;
  const hasSnakeNodeId = entry.node_id !== undefined;
  const camelNodeId = hasCamelNodeId ? String(entry.nodeId ?? '').trim() : '';
  const snakeNodeId = hasSnakeNodeId ? String(entry.node_id ?? '').trim() : '';
  if (hasCamelNodeId && hasSnakeNodeId && camelNodeId !== snakeNodeId) {
    throw new Error('Conflicting nodeId and node_id');
  }
  const nodeId = hasCamelNodeId ? camelNodeId : snakeNodeId;
  if (!nodeId) {
    throw new Error('nodeId is required for host_runtime');
  }

  if (entry.hostId !== undefined && entry.host_id !== undefined && entry.hostId !== entry.host_id) {
    throw new Error('Conflicting hostId and host_id');
  }
  const hostId = entry.hostId !== undefined ? entry.hostId : entry.host_id;
  if (typeof hostId !== 'string' || !HOST_ID_RE.test(hostId)) {
    throw new Error(`Invalid hostId "${String(hostId ?? '')}": must match ${HOST_ID_RE}`);
  }

  const capabilities = validateHostCapabilities(entry.capabilities);
  const dispatchTransport = resolveConsistentCapabilityField(
    entry,
    'dispatchTransport',
    'dispatch_transport',
    capabilities.dispatchTransport
  );
  const uiSurface = resolveConsistentCapabilityField(
    entry,
    'uiSurface',
    'ui_surface',
    capabilities.uiSurface
  );
  const sidecarControl = resolveConsistentCapabilityField(
    entry,
    'sidecarControl',
    'sidecar_control',
    capabilities.sidecarControl
  );

  const rawPid = entry.pid;
  let pid = 0;
  if (rawPid !== undefined && rawPid !== null) {
    const numPid = Number(rawPid);
    if (!Number.isInteger(numPid) || numPid < 0) {
      throw new Error(`Invalid pid "${String(rawPid)}"`);
    }
    pid = numPid;
  }

  const rawAvail =
    entry.runtimeAvailable !== undefined ? entry.runtimeAvailable : entry.runtime_available;
  let runtimeAvailable = 0;
  if (rawAvail !== undefined && rawAvail !== null) {
    if (typeof rawAvail !== 'boolean' && rawAvail !== 0 && rawAvail !== 1) {
      throw new Error(`Invalid runtimeAvailable "${String(rawAvail)}"`);
    }
    runtimeAvailable = rawAvail ? 1 : 0;
  }

  const status = entry.status === undefined ? 'online' : entry.status;
  if (typeof status !== 'string' || !HOST_RUNTIME_STATUSES.includes(status)) {
    throw new Error(
      `Invalid host_runtime status "${String(status)}": must be one of ${HOST_RUNTIME_STATUSES.join(', ')}`
    );
  }

  const ttlMs = clampHostRuntimeTtlMs(entry.ttlMs ?? entry.ttl_ms);
  const rawHbAt = entry.lastHeartbeatAt ?? entry.last_heartbeat_at;
  const lastHeartbeatAt =
    rawHbAt !== undefined && rawHbAt !== null ? Number(rawHbAt) : Number(nowMs);
  if (!Number.isFinite(lastHeartbeatAt) || lastHeartbeatAt < 0) {
    throw new Error(`Invalid lastHeartbeatAt "${String(rawHbAt)}"`);
  }

  return {
    node_id: nodeId,
    host_id: hostId,
    display_name: String(entry.displayName ?? entry.display_name ?? '').trim(),
    dispatch_transport: dispatchTransport,
    ui_surface: uiSurface,
    sidecar_control: sidecarControl,
    pid,
    runtime_available: runtimeAvailable,
    capabilities_json: JSON.stringify(capabilities),
    last_heartbeat_at: Math.floor(lastHeartbeatAt),
    ttl_ms: ttlMs,
    status,
  };
}

/**
 * Validate and upsert a host runtime heartbeat row keyed by `(node_id, host_id)`.
 */
export function upsertHostRuntime(conn, entry = {}, nowMs = Date.now()) {
  const row = validateAndNormalizeHostRuntime(entry, nowMs);
  conn
    .prepare(
      `INSERT INTO host_runtimes (
         node_id, host_id, display_name, dispatch_transport, ui_surface, sidecar_control,
         pid, runtime_available, capabilities_json, last_heartbeat_at, ttl_ms, status
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(node_id, host_id) DO UPDATE SET
         display_name = excluded.display_name,
         dispatch_transport = excluded.dispatch_transport,
         ui_surface = excluded.ui_surface,
         sidecar_control = excluded.sidecar_control,
         pid = excluded.pid,
         runtime_available = excluded.runtime_available,
         capabilities_json = excluded.capabilities_json,
         last_heartbeat_at = excluded.last_heartbeat_at,
         ttl_ms = excluded.ttl_ms,
         status = excluded.status`
    )
    .run(
      row.node_id,
      row.host_id,
      row.display_name,
      row.dispatch_transport,
      row.ui_surface,
      row.sidecar_control,
      row.pid,
      row.runtime_available,
      row.capabilities_json,
      row.last_heartbeat_at,
      row.ttl_ms,
      row.status
    );
  return getHostRuntime(conn, row.node_id, row.host_id, { nowMs });
}

/**
 * Fetch a single host runtime row by `(nodeId, hostId)`.
 */
export function getHostRuntime(conn, nodeId, hostId, { nowMs = Date.now() } = {}) {
  const cleanNodeId = String(nodeId || '').trim();
  const cleanHostId = String(hostId || '').trim();
  if (!cleanNodeId || !cleanHostId) return null;
  const row = conn
    .prepare('SELECT * FROM host_runtimes WHERE node_id = ? AND host_id = ?')
    .get(cleanNodeId, cleanHostId);
  return formatHostRuntimeRow(row, nowMs);
}

/**
 * List global host runtime registrations, optionally filtered by `nodeId`, `hostId`, or `onlineOnly`.
 */
export function listHostRuntimes(
  conn,
  { nodeId = '', hostId = '', onlineOnly = false, nowMs = Date.now() } = {}
) {
  const where = [];
  const params = [];
  const cleanNodeId = String(nodeId || '').trim();
  const cleanHostId = String(hostId || '').trim();
  if (cleanNodeId) {
    where.push('node_id = ?');
    params.push(cleanNodeId);
  }
  if (cleanHostId) {
    where.push('host_id = ?');
    params.push(cleanHostId);
  }
  const sql = `SELECT * FROM host_runtimes ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY last_heartbeat_at DESC, node_id ASC, host_id ASC`;
  const rows = conn.prepare(sql).all(...params).map((r) => formatHostRuntimeRow(r, nowMs));
  return onlineOnly ? rows.filter((r) => r.online) : rows;
}
