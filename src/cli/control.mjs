import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pinnedHttpsRequest } from '../control/tls-pin.mjs';
import { parseExplicitMaxKnownEpoch } from '../shared/cluster/epoch-guard.mjs';
import { createSelfSignedTlsCert, deriveNodeId, loadOrCreateNodeIdentity } from '../shared/cluster/identity.mjs';
import {
  createPairingVoucher,
  decodePairingCode,
  encodePairingCode,
  signPairingProof,
} from '../shared/cluster/pairing.mjs';
import { DispatchDb } from '../shared/db.mjs';
import {
  claimControlEpoch,
  getClusterState,
  initOrGetClusterState,
  listTrustedPeers,
  revokePeerAndRotateSalt,
} from '../shared/db/cluster-state.mjs';
import {
  isProcessAlive,
  readSidecarLockMetadata,
  stopManagedSidecar,
  waitForManagedSidecarStopped,
} from '../shared/hosts/sidecar-launcher.mjs';
import { getPendingRebindsMap, promoteReadyPendingRebinds } from '../shared/operations/pending-rebinds.mjs';
import { getDataDir } from '../shared/paths.mjs';
import {
  collectLanCandidateUrls,
  isWildcardHost,
  parseExplicitControlHost,
  parseExplicitControlPort,
} from '../sidecar/control-host.mjs';
import { getNumFlag, getStrFlag } from './commands.mjs';
import { SCOPE_MAP_ALLOWED_FLAGS, SCOPE_MAP_HANDLERS } from './control-scope-map.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CONTROL_DAEMON_SCRIPT = path.resolve(__dirname, '../control/daemon.mjs');

function resolveControlDataDir(flags, env, { ensureDir = false } = {}) {
  const raw = getStrFlag(flags, 'data-dir');
  if (flags['data-dir'] !== undefined && (!raw || !raw.trim())) {
    throw new Error('Invalid --data-dir: path is required');
  }
  const resolved = raw ? path.resolve(raw.trim()) : getDataDir({ env });
  if (ensureDir && !fs.existsSync(resolved)) {
    fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  }
  return resolved;
}

function openControlDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return new DispatchDb(path.join(dataDir, 'dispatch.db'));
}

function ensureClusterState(db, identity) {
  const existing = getClusterState(db.conn);
  if (existing) {
    return existing;
  }
  return initOrGetClusterState(db.conn, {
    clusterId: `cluster:${crypto.randomUUID()}`,
    centerNodeId: identity.nodeId,
  });
}

function buildAlreadyRunningError(holder) {
  const err = new Error(
    `CONTROL_ALREADY_RUNNING: active process pid=${holder?.pid ?? 'unknown'} mode=${holder?.mode || 'unknown'}`
  );
  err.code = 'CONTROL_ALREADY_RUNNING';
  return err;
}

function readControlRuntimeForPid(dataDir, childPid) {
  const dbPath = path.join(dataDir, 'dispatch.db');
  if (!fs.existsSync(dbPath)) return null;
  const db = new DispatchDb(dbPath);
  try {
    const runtime = db.getKv('control_runtime', null);
    if (runtime && Number(runtime.pid) === Number(childPid)) {
      return runtime;
    }
    return null;
  } finally {
    db.close();
  }
}

async function waitForDaemonReady({ dataDir, lockPath, childPid, getExitedState, timeoutMs = 10_000 }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const exited = getExitedState();
    const lockMeta = readSidecarLockMetadata(lockPath);
    if (lockMeta?.pid && lockMeta.pid !== childPid && isProcessAlive(lockMeta.pid)) {
      throw buildAlreadyRunningError(lockMeta);
    }
    if (exited) {
      let runtime = null;
      try {
        runtime = readControlRuntimeForPid(dataDir, childPid);
      } catch (readErr) {
        runtime = null;
        if (readErr?.message) console.error(`[control] failed reading control_runtime on exit: ${readErr.message}`);
      }
      if (runtime?.lastError) {
        throw new Error(`Control daemon failed to start: ${runtime.lastError}`);
      }
      throw new Error(
        `Control daemon exited before becoming ready (code=${exited.code ?? 'null'}, signal=${exited.signal ?? 'null'})`
      );
    }
    if (lockMeta?.pid === childPid && fs.existsSync(path.join(dataDir, 'dispatch.db'))) {
      const runtime = readControlRuntimeForPid(dataDir, childPid);
      if (runtime && runtime.listening !== false && runtime.url) {
        return runtime;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`Timed out waiting for control daemon (pid=${childPid}) to become ready`);
}

async function handleControlInit({ flags, env }) {
  const dataDir = resolveControlDataDir(flags, env, { ensureDir: true });
  const identity = loadOrCreateNodeIdentity(dataDir);
  createSelfSignedTlsCert({
    privKeyPem: identity.privKeyPem,
    pubKeyPem: identity.pubKeyPem,
    nodeId: identity.nodeId,
  });
  const db = openControlDb(dataDir);
  try {
    const clusterState = ensureClusterState(db, identity);
    return {
      ok: true,
      exitCode: 0,
      data: {
        nodeId: identity.nodeId,
        pubKeyFp: identity.pubKeyFp,
        clusterId: clusterState.clusterId,
        controlEpoch: clusterState.controlEpoch,
      },
      text: '',
    };
  } finally {
    db.close();
  }
}

async function handleControlClaim({ flags, env }) {
  const hasExplicitMax = Object.prototype.hasOwnProperty.call(flags, 'max-known-epoch');
  const explicitMaxKnownEpoch = hasExplicitMax
    ? parseExplicitMaxKnownEpoch(flags['max-known-epoch'])
    : undefined;
  const rawReason = getStrFlag(flags, 'reason');
  const reason = rawReason !== undefined ? String(rawReason).trim() : '';
  const dataDir = resolveControlDataDir(flags, env, { ensureDir: false });
  const dbPath = path.join(dataDir, 'dispatch.db');
  if (!fs.existsSync(dbPath)) {
    throw new Error(`Control database not found at ${dbPath}; run "dispatch control init" first`);
  }
  const identity = loadOrCreateNodeIdentity(dataDir);
  const db = openControlDb(dataDir);
  try {
    const existing = getClusterState(db.conn);
    if (!existing) {
      throw new Error('cluster_state is not initialized; run "dispatch control init" first');
    }
    const claimed = claimControlEpoch(db.conn, {
      centerNodeId: identity.nodeId,
      explicitMaxKnownEpoch,
      reason,
      nowMs: Date.now(),
    });
    return {
      ok: true,
      exitCode: 0,
      data: {
        ok: true,
        ...claimed,
        ...(reason ? { reason } : {}),
      },
      text: '',
    };
  } finally {
    db.close();
  }
}

async function handlePairCreate({ flags, env, _listInterfacesFn }) {
  const dataDir = resolveControlDataDir(flags, env, { ensureDir: true });
  const identity = loadOrCreateNodeIdentity(dataDir);
  const ttlMs = getNumFlag(flags, 'ttl-ms');
  const maxAttempts = getNumFlag(flags, 'max-attempts');
  const hasExplicitUrl = Object.prototype.hasOwnProperty.call(flags, 'url');
  const explicitUrl = getStrFlag(flags, 'url');
  if (hasExplicitUrl && (!explicitUrl || !explicitUrl.trim())) {
    throw new Error('--url requires a non-empty https:// URL');
  }

  const db = openControlDb(dataDir);
  try {
    const clusterState = ensureClusterState(db, identity);
    const runtime = db.getKv('control_runtime', null);
    const runtimeUrl = runtime && runtime.listening !== false ? String(runtime.url || '').trim() : '';

    let effectiveUrl = '';
    let candidateUrls;
    if (hasExplicitUrl) {
      effectiveUrl = explicitUrl.trim();
      encodePairingCode({
        url: effectiveUrl,
        voucherId: '00000000-0000-0000-0000-000000000000',
        pairingToken: '0'.repeat(64),
        pubKeyFp: identity.pubKeyFp,
      });
    } else if (runtimeUrl) {
      const parsedUrl = new URL(runtimeUrl);
      if (isWildcardHost(parsedUrl.hostname)) {
        const port = Number(runtime?.port || parsedUrl.port || 443);
        candidateUrls = collectLanCandidateUrls(
          port,
          _listInterfacesFn ? { listInterfacesFn: _listInterfacesFn } : undefined
        );
        if (candidateUrls.length === 0) {
          const err = new Error(
            'NO_LAN_CANDIDATE_URL: Control server is listening on a wildcard address and no non-internal IPv4 candidate URL was found; pass --url <https://...> explicitly'
          );
          err.code = 'NO_LAN_CANDIDATE_URL';
          throw err;
        }
        effectiveUrl = candidateUrls[0];
      } else {
        effectiveUrl = runtimeUrl;
      }
    }

    const voucher = createPairingVoucher(db.conn, {
      clusterId: clusterState.clusterId,
      centerNodeId: identity.nodeId,
      pubKeyFp: identity.pubKeyFp,
      ...(ttlMs !== undefined ? { ttlMs } : {}),
      ...(maxAttempts !== undefined ? { maxAttempts } : {}),
    });
    const pairingCode = effectiveUrl
      ? encodePairingCode({
          url: effectiveUrl,
          voucherId: voucher.voucherId,
          pairingToken: voucher.pairingToken,
          pubKeyFp: identity.pubKeyFp,
          ...(runtime?.displayName ? { displayName: runtime.displayName } : {}),
        })
      : '';
    return {
      ok: true,
      exitCode: 0,
      data: {
        voucherId: voucher.voucherId,
        url: effectiveUrl,
        pubKeyFp: identity.pubKeyFp,
        pairingToken: voucher.pairingToken,
        expiresAt: voucher.expiresAt,
        ...(pairingCode ? { pairingCode } : {}),
        ...(candidateUrls ? { candidateUrls } : {}),
      },
      text: '',
    };
  } finally {
    db.close();
  }
}

const EXPLICIT_PAIR_ACCEPT_FLAGS = [
  'url',
  'voucher-id',
  'voucher',
  'token',
  'pairing-token',
  'pub-key-fp',
  'fingerprint',
];

async function handlePairAccept({ flags, env }) {
  const hasCodeFlag = Object.prototype.hasOwnProperty.call(flags, 'code');
  const displayName = String(getStrFlag(flags, 'display-name', 'name') || '').trim();

  let url;
  let voucherId;
  let pairingToken;
  let centerPubKeyFp;

  if (hasCodeFlag) {
    const conflicting = EXPLICIT_PAIR_ACCEPT_FLAGS.filter((flag) =>
      Object.prototype.hasOwnProperty.call(flags, flag)
    );
    if (conflicting.length > 0) {
      throw new Error(
        `--code cannot be combined with explicit pairing flags (${conflicting.map((f) => `--${f}`).join(', ')})`
      );
    }
    const rawCode = typeof flags.code === 'string' ? flags.code.trim() : '';
    if (!rawCode) {
      throw new Error('--code requires a non-empty pairing code');
    }
    const decoded = decodePairingCode(rawCode);
    url = decoded.url;
    voucherId = decoded.voucherId;
    pairingToken = decoded.pairingToken;
    centerPubKeyFp = decoded.pubKeyFp;
  } else {
    url = String(getStrFlag(flags, 'url') || '').trim();
    voucherId = String(getStrFlag(flags, 'voucher-id', 'voucher') || '').trim();
    pairingToken = String(getStrFlag(flags, 'token', 'pairing-token') || '').trim();
    centerPubKeyFp = String(getStrFlag(flags, 'pub-key-fp', 'fingerprint') || '').trim().toLowerCase();

    if (!url) throw new Error('--url is required');
    if (!voucherId) throw new Error('--voucher-id is required');
    if (!pairingToken) throw new Error('--token is required');
    if (!centerPubKeyFp) throw new Error('--pub-key-fp is required');
  }

  const centerNodeId = deriveNodeId(centerPubKeyFp);
  const dataDir = resolveControlDataDir(flags, env, { ensureDir: true });
  const identity = loadOrCreateNodeIdentity(dataDir);
  const tsMs = Date.now();
  const nonce = crypto.randomBytes(16).toString('hex');
  const signature = signPairingProof({
    voucherId,
    centerNodeId,
    nodeId: identity.nodeId,
    pubKeyFp: identity.pubKeyFp,
    tsMs,
    nonce,
    privKeyPem: identity.privKeyPem,
  });

  const res = await pinnedHttpsRequest({
    url,
    expectedPubKeyFp: centerPubKeyFp,
    method: 'POST',
    path: '/v1/pair/accept',
    body: {
      voucherId,
      pairingToken,
      nodeId: identity.nodeId,
      pubKeyPem: identity.pubKeyPem,
      displayName,
      tsMs,
      nonce,
      signature,
    },
  });

  if (res.status < 200 || res.status >= 300 || !res.body?.ok) {
    throw new Error(res.body?.error || `Pairing rejected (HTTP ${res.status})`);
  }

  return {
    ok: true,
    exitCode: 0,
    data: {
      ok: true,
      nodeId: identity.nodeId,
      centerNodeId,
      clusterId: res.body.clusterId,
      controlEpoch: res.body.controlEpoch,
      saltEpoch: res.body.saltEpoch,
      peer: res.body.peer,
    },
    text: '',
  };
}

async function handlePeersList({ flags, env }) {
  const dataDir = resolveControlDataDir(flags, env, { ensureDir: true });
  const db = openControlDb(dataDir);
  try {
    const peers = listTrustedPeers(db.conn, { includeRevoked: Boolean(flags['include-revoked']) });
    return { ok: true, exitCode: 0, data: { count: peers.length, peers }, text: '' };
  } finally {
    db.close();
  }
}

async function handlePeersRevoke({ flags, extraPos, env, configPath = '' }) {
  const nodeId = String(getStrFlag(flags, 'node-id', 'node') || extraPos[0] || '').trim();
  if (!nodeId) {
    throw new Error('--node-id <nodeId> is required');
  }
  const dataDir = resolveControlDataDir(flags, env, { ensureDir: true });
  const db = openControlDb(dataDir);
  try {
    const res = revokePeerAndRotateSalt(db.conn, nodeId);
    if (res.status === 'not_found') {
      throw new Error(`Trusted peer not found: ${nodeId}`);
    }
    let promotedRebindCount = 0;
    const resolvedConfigPath = configPath
      ? path.resolve(configPath)
      : path.join(dataDir, 'config.json');
    if (
      res.status === 'revoked' &&
      fs.existsSync(resolvedConfigPath) &&
      Object.keys(getPendingRebindsMap(db)).length > 0
    ) {
      const centerNodeId = String(getClusterState(db.conn)?.centerNodeId || '').trim();
      const promoRes = await promoteReadyPendingRebinds({
        db,
        configPath: resolvedConfigPath,
        centerNodeId,
        livenessProbe: 'api',
        livenessAvailable: false,
        nowMs: res.revokedAt || Date.now(),
        dataDir,
      });
      promotedRebindCount = Array.isArray(promoRes?.promoted) ? promoRes.promoted.length : 0;
    }
    return {
      ok: true,
      exitCode: 0,
      data: {
        ok: true,
        status: res.status,
        nodeId,
        ...(res.revokedAt !== undefined ? { revokedAt: res.revokedAt } : {}),
        ...(res.saltEpoch !== undefined ? { saltEpoch: res.saltEpoch } : {}),
        ...(res.reconciledDispatchCount !== undefined ? { reconciledDispatchCount: res.reconciledDispatchCount } : {}),
        ...(promotedRebindCount > 0 ? { promotedRebindCount } : {}),
      },
      text: '',
    };
  } finally {
    db.close();
  }
}

async function handleDaemonStart({ flags, env, configPath, _spawnFn = spawn, _readyTimeoutMs = 10_000 }) {
  const host = flags.host !== undefined ? parseExplicitControlHost(flags.host, '--host') : undefined;
  const port = flags.port !== undefined ? parseExplicitControlPort(flags.port, '--port') : undefined;
  if (flags.config !== undefined && (typeof flags.config !== 'string' || !flags.config.trim())) {
    throw new Error('Invalid --config: path is required');
  }
  const dataDir = resolveControlDataDir(flags, env, { ensureDir: true });
  const lockPath = path.join(dataDir, 'sidecar.lock');
  const existing = readSidecarLockMetadata(lockPath);
  if (existing?.pid && isProcessAlive(existing.pid)) {
    throw buildAlreadyRunningError(existing);
  }

  const resolvedConfigPath = configPath
    ? path.resolve(configPath)
    : flags.config !== undefined
      ? path.resolve(flags.config.trim())
      : path.join(dataDir, 'config.json');

  const childArgs = [CONTROL_DAEMON_SCRIPT, '--data-dir', dataDir, '--config', resolvedConfigPath];
  if (host !== undefined) childArgs.push('--host', host);
  if (port !== undefined) childArgs.push('--port', String(port));

  const childEnv = { ...env, GITHUB_TASK_DISPATCH_DATA_DIR: dataDir };
  delete childEnv.PLUGIN_DATA;

  const child = _spawnFn(process.execPath, childArgs, {
    detached: true,
    stdio: 'ignore',
    env: childEnv,
  });

  let exitedState = null;
  const onExit = (code, signal) => {
    exitedState = { code, signal };
  };
  child.once('exit', onExit);

  try {
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', resolve);
    });
    const runtime = await waitForDaemonReady({
      dataDir,
      lockPath,
      childPid: child.pid,
      getExitedState: () => exitedState,
      timeoutMs: _readyTimeoutMs,
    });
    child.unref();
    return {
      ok: true,
      exitCode: 0,
      data: { started: true, ...runtime },
      text: '',
    };
  } catch (err) {
    if (child.pid && exitedState === null) {
      try {
        process.kill(child.pid, 'SIGTERM');
      } catch (killErr) {
        if (killErr?.code !== 'ESRCH') {
          console.error(`[control] failed terminating daemon pid=${child.pid}: ${killErr?.message || killErr}`);
        }
      }
    }
    if (child.pid && typeof child.unref === 'function') {
      child.unref();
    }
    throw err;
  } finally {
    child.removeListener('exit', onExit);
  }
}

async function handleDaemonStatus({ flags, env }) {
  const dataDir = resolveControlDataDir(flags, env, { ensureDir: false });
  const lockPath = path.join(dataDir, 'sidecar.lock');
  const holder = readSidecarLockMetadata(lockPath);
  const running = Boolean(holder?.pid && isProcessAlive(holder.pid));
  let runtime = null;
  const dbPath = path.join(dataDir, 'dispatch.db');
  if (running && fs.existsSync(dbPath)) {
    const db = new DispatchDb(dbPath);
    try {
      const stored = db.getKv('control_runtime', null);
      if (stored && Number(stored.pid) === Number(holder.pid)) {
        runtime = stored;
      }
    } finally {
      db.close();
    }
  }
  const listening = Boolean(running && runtime && runtime.listening !== false && runtime.url);
  return {
    ok: true,
    exitCode: 0,
    data: {
      running,
      listening,
      mode: running ? holder.mode || runtime?.mode || 'host-managed' : null,
      pid: running ? holder.pid : null,
      url: listening ? runtime.url : null,
      host: runtime?.host || null,
      port: runtime?.port ?? null,
      pubKeyFp: runtime?.pubKeyFp || null,
      instanceBootId: runtime?.instanceBootId || null,
      displayName: runtime?.displayName || null,
      lastError: runtime?.lastError || '',
      startedAt: runtime?.startedAt ?? (running ? holder?.startedAt ?? null : null),
      dataDir,
    },
    text: '',
  };
}

async function handleDaemonStop({ flags, env }) {
  const dataDir = resolveControlDataDir(flags, env, { ensureDir: false });
  const lockPath = path.join(dataDir, 'sidecar.lock');
  const holder = readSidecarLockMetadata(lockPath);
  if (!holder?.pid || !isProcessAlive(holder.pid)) {
    return {
      ok: true,
      exitCode: 0,
      data: { stopped: false, running: false, reason: holder ? 'not_alive' : 'not_running', dataDir },
      text: '',
    };
  }
  const stopRes = stopManagedSidecar({
    dataDir,
    expectedStartedAt: holder.startedAt,
    signal: 'SIGTERM',
  });
  if (!stopRes.stopped) {
    return { ok: true, exitCode: 0, data: { ...stopRes, running: false }, text: '' };
  }
  const exited = await waitForManagedSidecarStopped({
    dataDir,
    pid: stopRes.pid ?? holder.pid,
    timeoutMs: 10_000,
    intervalMs: 30,
  });
  if (!exited) {
    throw new Error(`Timed out waiting for control daemon (pid=${holder.pid}) to stop`);
  }
  return {
    ok: true,
    exitCode: 0,
    data: { stopped: true, running: false, pid: holder.pid, mode: holder.mode || '', dataDir },
    text: '',
  };
}

const CONTROL_HANDLERS = {
  'control init': handleControlInit,
  'control claim': handleControlClaim,
  'control pair create': handlePairCreate,
  'control pair accept': handlePairAccept,
  'control peers list': handlePeersList,
  'control peers revoke': handlePeersRevoke,
  'control daemon start': handleDaemonStart,
  'control daemon status': handleDaemonStatus,
  'control daemon stop': handleDaemonStop,
  ...SCOPE_MAP_HANDLERS,
};

const CONTROL_ALLOWED_FLAGS = {
  'control init': new Set(['data-dir', 'help']),
  'control claim': new Set(['data-dir', 'max-known-epoch', 'reason', 'help']),
  'control pair create': new Set(['data-dir', 'ttl-ms', 'max-attempts', 'url', 'help']),
  'control pair accept': new Set([
    'data-dir',
    'code',
    'url',
    'voucher-id',
    'voucher',
    'token',
    'pairing-token',
    'pub-key-fp',
    'fingerprint',
    'display-name',
    'name',
    'help',
  ]),
  'control peers list': new Set(['data-dir', 'include-revoked', 'help']),
  'control peers revoke': new Set(['data-dir', 'node-id', 'node', 'help']),
  'control daemon start': new Set(['data-dir', 'host', 'port', 'config', 'help']),
  'control daemon status': new Set(['data-dir', 'help']),
  'control daemon stop': new Set(['data-dir', 'help']),
  ...SCOPE_MAP_ALLOWED_FLAGS,
};

const CONTROL_MAX_POSITIONALS = {
  'control peers revoke': 1,
};

/**
 * Execute `dispatch control <init|pair|peers|daemon|scope-map>` CLI subcommands using an isolated `dataDir`.
 */
export async function runControlCliCommand(
  commandKey,
  { flags = {}, extraPos = [], env = process.env, configPath = '', _spawnFn, _readyTimeoutMs, _listInterfacesFn } = {}
) {
  const handler = CONTROL_HANDLERS[commandKey];
  if (!handler) {
    throw new Error(`Unknown control command "${commandKey}"`);
  }
  const allowedFlags = CONTROL_ALLOWED_FLAGS[commandKey];
  for (const key of Object.keys(flags || {})) {
    if (!allowedFlags?.has(key)) {
      throw new Error(`Unknown option "--${key}" for ${commandKey}`);
    }
  }
  const maxPos = CONTROL_MAX_POSITIONALS[commandKey] ?? 0;
  if (Array.isArray(extraPos) && extraPos.length > maxPos) {
    throw new Error(`Unexpected positional arguments for ${commandKey}: ${extraPos.slice(maxPos).join(' ')}`);
  }
  const isScopeMap = commandKey.startsWith('control scope-map ');
  const dataDir = isScopeMap ? resolveControlDataDir(flags, env, { ensureDir: false }) : '';
  return handler({
    flags,
    extraPos,
    env,
    configPath,
    ...(isScopeMap ? { dataDir } : {}),
    ...(_spawnFn ? { _spawnFn } : {}),
    ...(_readyTimeoutMs !== undefined ? { _readyTimeoutMs } : {}),
    ...(_listInterfacesFn ? { _listInterfacesFn } : {}),
  });
}
