import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pinnedHttpsRequest } from '../control/tls-pin.mjs';
import { createSelfSignedTlsCert, deriveNodeId, loadOrCreateNodeIdentity } from '../shared/cluster/identity.mjs';
import { createPairingVoucher, signPairingProof } from '../shared/cluster/pairing.mjs';
import { DispatchDb } from '../shared/db.mjs';
import { getClusterState, initOrGetClusterState, listTrustedPeers, revokePeerAndRotateSalt } from '../shared/db/cluster-state.mjs';
import {
  isProcessAlive,
  readSidecarLockMetadata,
  stopManagedSidecar,
  waitForManagedSidecarStopped,
} from '../shared/hosts/sidecar-launcher.mjs';
import { getDataDir } from '../shared/paths.mjs';
import { parseExplicitControlHost, parseExplicitControlPort } from '../sidecar/control-host.mjs';
import { getNumFlag, getStrFlag } from './commands.mjs';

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

async function waitForDaemonReady({ dataDir, lockPath, childPid, getExitedState, timeoutMs = 10_000 }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const exited = getExitedState();
    const lockMeta = readSidecarLockMetadata(lockPath);
    if (lockMeta?.pid && lockMeta.pid !== childPid && isProcessAlive(lockMeta.pid)) {
      throw buildAlreadyRunningError(lockMeta);
    }
    if (exited) {
      throw new Error(
        `Control daemon exited before becoming ready (code=${exited.code ?? 'null'}, signal=${exited.signal ?? 'null'})`
      );
    }
    if (lockMeta?.pid === childPid && fs.existsSync(path.join(dataDir, 'dispatch.db'))) {
      const db = new DispatchDb(path.join(dataDir, 'dispatch.db'));
      try {
        const runtime = db.getKv('control_runtime', null);
        if (runtime && Number(runtime.pid) === Number(childPid) && runtime.url) {
          return runtime;
        }
      } finally {
        db.close();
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

async function handlePairCreate({ flags, env }) {
  const dataDir = resolveControlDataDir(flags, env, { ensureDir: true });
  const identity = loadOrCreateNodeIdentity(dataDir);
  const ttlMs = getNumFlag(flags, 'ttl-ms');
  const maxAttempts = getNumFlag(flags, 'max-attempts');
  const explicitUrl = getStrFlag(flags, 'url');
  const db = openControlDb(dataDir);
  try {
    const clusterState = ensureClusterState(db, identity);
    const runtime = db.getKv('control_runtime', null);
    const url = explicitUrl ? explicitUrl.trim() : String(runtime?.url || '');
    const voucher = createPairingVoucher(db.conn, {
      clusterId: clusterState.clusterId,
      centerNodeId: identity.nodeId,
      pubKeyFp: identity.pubKeyFp,
      ...(ttlMs !== undefined ? { ttlMs } : {}),
      ...(maxAttempts !== undefined ? { maxAttempts } : {}),
    });
    return {
      ok: true,
      exitCode: 0,
      data: {
        voucherId: voucher.voucherId,
        url,
        pubKeyFp: identity.pubKeyFp,
        pairingToken: voucher.pairingToken,
        expiresAt: voucher.expiresAt,
      },
      text: '',
    };
  } finally {
    db.close();
  }
}

async function handlePairAccept({ flags, env }) {
  const url = String(getStrFlag(flags, 'url') || '').trim();
  const voucherId = String(getStrFlag(flags, 'voucher-id', 'voucher') || '').trim();
  const pairingToken = String(getStrFlag(flags, 'token', 'pairing-token') || '').trim();
  const centerPubKeyFp = String(getStrFlag(flags, 'pub-key-fp', 'fingerprint') || '').trim().toLowerCase();
  const displayName = String(getStrFlag(flags, 'display-name', 'name') || '').trim();

  if (!url) throw new Error('--url is required');
  if (!voucherId) throw new Error('--voucher-id is required');
  if (!pairingToken) throw new Error('--token is required');
  if (!centerPubKeyFp) throw new Error('--pub-key-fp is required');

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

async function handlePeersRevoke({ flags, extraPos, env }) {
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
    return {
      ok: true,
      exitCode: 0,
      data: {
        ok: true,
        status: res.status,
        nodeId,
        ...(res.revokedAt !== undefined ? { revokedAt: res.revokedAt } : {}),
        ...(res.saltEpoch !== undefined ? { saltEpoch: res.saltEpoch } : {}),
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
  return {
    ok: true,
    exitCode: 0,
    data: {
      running,
      mode: running ? holder.mode || runtime?.mode || 'host-managed' : null,
      pid: running ? holder.pid : null,
      url: runtime?.url || null,
      host: runtime?.host || null,
      port: runtime?.port ?? null,
      pubKeyFp: runtime?.pubKeyFp || null,
      instanceBootId: runtime?.instanceBootId || null,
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
  'control pair create': handlePairCreate,
  'control pair accept': handlePairAccept,
  'control peers list': handlePeersList,
  'control peers revoke': handlePeersRevoke,
  'control daemon start': handleDaemonStart,
  'control daemon status': handleDaemonStatus,
  'control daemon stop': handleDaemonStop,
};

const CONTROL_ALLOWED_FLAGS = {
  'control init': new Set(['data-dir', 'help']),
  'control pair create': new Set(['data-dir', 'ttl-ms', 'max-attempts', 'url', 'help']),
  'control pair accept': new Set([
    'data-dir',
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
};

const CONTROL_MAX_POSITIONALS = {
  'control peers revoke': 1,
};

/**
 * Execute `dispatch control <init|pair|peers|daemon>` CLI subcommands using an isolated `dataDir`.
 */
export async function runControlCliCommand(
  commandKey,
  { flags = {}, extraPos = [], env = process.env, configPath = '', _spawnFn, _readyTimeoutMs } = {}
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
  return handler({
    flags,
    extraPos,
    env,
    configPath,
    ...(_spawnFn ? { _spawnFn } : {}),
    ...(_readyTimeoutMs !== undefined ? { _readyTimeoutMs } : {}),
  });
}
