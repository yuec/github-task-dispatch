import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { MAX_SCOPES_CHECK_ITEMS } from '../../control/scopes-check.mjs';
import { pinnedHttpsRequest } from '../../control/tls-pin.mjs';
import { normalizeExpectedPubKeyFp, normalizeHttpsEndpointUrl } from '../../shared/cluster/discovery-config.mjs';
import { signEnvelope } from '../../shared/cluster/envelope.mjs';
import { createSelfSignedTlsCert, deriveNodeId, loadOrCreateNodeIdentity } from '../../shared/cluster/identity.mjs';
import { createPairingVoucher, decodePairingCode, encodePairingCode, isWildcardHost, signPairingProof } from '../../shared/cluster/pairing.mjs';
import { collectBoundRolesForNode } from '../../shared/cluster/peer-revoke.mjs';
import { NODE_ID_RE } from '../../shared/cluster/target-binding.mjs';
import { applyGlobalConfigPatch, loadConfig, saveConfig, withConfigLock } from '../../shared/config.mjs';
import { getSharedDb } from '../../shared/db.mjs';
import { isProcessAlive, readSidecarLockMetadata, stopManagedSidecarWithWait, waitForManagedSidecarStopped } from '../../shared/hosts/sidecar-launcher.mjs';
import { canonicalizePath, inspectManagedSidecarProcess } from '../../shared/hosts/sidecar-process-inspect.mjs';
import { getSidecarHealth } from '../../shared/operations.mjs';
import { getPendingRebindsMap, promoteReadyPendingRebinds } from '../../shared/operations/pending-rebinds.mjs';
import { getConfigPath, getDataDir } from '../../shared/paths.mjs';
import { parseScopeKey, resolveScopeComponents } from '../../shared/scope-key.mjs';
import { collectLanCandidateUrls, parseExplicitControlHost, parseExplicitControlPort, resolveDefaultControlDisplayName } from '../../sidecar/control-host.mjs';
import { isThinClientConfig } from '../client-state.mjs';
import { APP_ONLY_META, jsonToolResponse } from '../mcp-utils.mjs';

const TOGGLE_WAIT_BUDGET_MS = 10_000;
const TOGGLE_POLL_INTERVAL_MS = 35;
const FORBIDDEN_DISPLAY_NAME_RE = /[\x00-\x1f\x7f\u00b7]/;

const unwrapHost = (h) => { const s = String(h || '').trim(); return s.startsWith('[') && s.endsWith(']') ? s.slice(1, -1) : s; };

function isLoopbackHost(host) {
  const bare = unwrapHost(host).split('%')[0].toLowerCase();
  if (!bare) return false;
  return bare === 'localhost' || bare === '::1' || (net.isIPv4(bare) && bare.startsWith('127.')) || (bare.startsWith('::ffff:127.') && net.isIPv6(bare));
}

function validateControlHostValue(rawHost) {
  const host = parseExplicitControlHost(rawHost, 'host');
  if (/[/?#@\\]/.test(host) || host.includes('://')) throw new Error('Invalid host: forbidden URL or path characters');
  const unwrapped = unwrapHost(host);
  const [base, zone, ...extra] = unwrapped.split('%');
  const validZone = !unwrapped.includes('%') || (extra.length === 0 && /^[a-zA-Z0-9._-]+$/.test(zone || ''));
  if (host.startsWith('[') || host.endsWith(']')) {
    if (!host.startsWith('[') || !host.endsWith(']') || !net.isIPv6(base) || !validZone) throw new Error('Invalid host: malformed IPv6');
    return unwrapped;
  }
  if (unwrapped.includes('%')) {
    if (!net.isIPv6(base) || !validZone) throw new Error('Invalid host: invalid IPv6 zone');
    return unwrapped;
  }
  if (net.isIP(unwrapped) !== 0) return unwrapped;
  if (/^\d+(?:\.\d+)*$/.test(unwrapped) || !/^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(unwrapped)) throw new Error('Invalid host: invalid IP or hostname');
  return unwrapped;
}

function validateControlDisplayName(rawName) {
  if (rawName === undefined) return undefined;
  if (typeof rawName !== 'string') throw new Error('Invalid displayName: expected string');
  if (rawName.length > 128) throw new Error('Invalid displayName: exceeds 128 characters');
  if (FORBIDDEN_DISPLAY_NAME_RE.test(rawName)) throw new Error('Invalid displayName: forbidden characters');
  return rawName.trim();
}

function normalizeEndpointUrlStrict(rawUrl, fieldName = 'url') {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) throw new Error(`Invalid ${fieldName}: non-empty https:// URL is required`);
  const normalized = normalizeHttpsEndpointUrl(rawUrl, fieldName);
  const parsed = new URL(normalized);
  if (parsed.pathname !== '' && parsed.pathname !== '/') throw new Error(`Invalid ${fieldName}: non-root path is forbidden`);
  if (isWildcardHost(parsed.hostname)) throw new Error(`Invalid ${fieldName}: wildcard host is forbidden`);
  return normalized;
}

function projectControlRuntime(rt) {
  if (!rt || typeof rt !== 'object' || Array.isArray(rt)) return null;
  return {
    listening: Boolean(rt.listening), url: String(rt.url || ''), host: String(rt.host || ''), port: Number(rt.port ?? 0),
    pid: rt.pid != null ? Number(rt.pid) : null, mode: String(rt.mode || ''), nodeId: String(rt.nodeId || ''),
    instanceBootId: String(rt.instanceBootId || ''), pubKeyFp: String(rt.pubKeyFp || ''),
    displayName: String(rt.displayName || ''), lastError: String(rt.lastError || ''),
    ...(rt.startedAt != null ? { startedAt: Number(rt.startedAt) } : {}),
    ...(rt.updatedAt != null ? { updatedAt: Number(rt.updatedAt) } : {}),
  };
}

const hostsMatch = (actual, expected) =>
  (expected === 'localhost' && isLoopbackHost(actual)) || unwrapHost(actual).toLowerCase() === unwrapHost(expected).toLowerCase();

const runtimeMatchesRequest = (rt, { targetHost, targetPort, targetDisplayName }) =>
  Boolean(rt?.listening === true && hostsMatch(rt.host, targetHost) && String(rt.displayName || '') === targetDisplayName &&
    Number.isInteger(Number(rt.port)) && Number(rt.port) > 0 && (targetPort === 0 || Number(rt.port) === targetPort));

const hasStandaloneConflict = (rt, targetHost, targetPort) =>
  !hostsMatch(rt.host, targetHost) || (targetPort > 0 && Number(rt.port) !== targetPort);

function sanitizeSecretText(message, secrets = []) {
  let out = String(message || 'Operation failed');
  for (const s of secrets) { const val = String(s || '').trim(); if (val) out = out.replaceAll(val, '[REDACTED]'); }
  return out;
}

function collectEnabledLocalScopeKeys(cfg) {
  const cfgPath = path.join(getDataDir(), 'config.json');
  const rawRepos = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8'))?.repos : cfg?.repos;
  const scopeKeys = [];
  const seen = new Set();
  for (const repo of Array.isArray(rawRepos) ? rawRepos : Array.isArray(cfg?.repos) ? cfg.repos : []) {
    if (!repo || typeof repo !== 'object' || repo.enabled === false) continue;
    let sk = '';
    try { sk = String(repo.scopeKey || resolveScopeComponents(repo)?.scopeKey || '').trim(); } catch { sk = ''; }
    const parsed = sk ? parseScopeKey(sk) : null;
    if (!parsed) throw new Error(`Invalid local enabled repository config for "${String(repo.repo || repo.id || 'unknown')}"`);
    if (!seen.has(parsed.scopeKey)) { seen.add(parsed.scopeKey); scopeKeys.push(parsed.scopeKey); }
  }
  return scopeKeys;
}

async function runChunkedScopesCheck({ url, centerPubKeyFp, centerNodeId, identity, controlEpoch, scopeKeys }) {
  const chunks = scopeKeys.length === 0 ? [[]] : [];
  for (let i = 0; i < scopeKeys.length; i += MAX_SCOPES_CHECK_ITEMS) chunks.push(scopeKeys.slice(i, i + MAX_SCOPES_CHECK_ITEMS));
  const missingScopeKeys = [];
  const seenMissing = new Set();
  for (const chunk of chunks) {
    const rawBody = Buffer.from(JSON.stringify({ scopeKeys: chunk }), 'utf8');
    const envelope = signEnvelope({
      method: 'POST', path: '/v1/scopes/check', rawBody, senderNodeId: identity.nodeId,
      targetNodeId: centerNodeId, centerNodeId, controlEpoch, privKeyPem: identity.privKeyPem,
    });
    const res = await pinnedHttpsRequest({ url, expectedPubKeyFp: centerPubKeyFp, method: 'POST', path: '/v1/scopes/check', body: rawBody, envelope });
    if (res.status < 200 || res.status >= 300 || !res.body?.ok) {
      return { ok: false, code: String(res.body?.code || `SCOPES_CHECK_HTTP_${res.status || 0}`), error: String(res.body?.error || `Scopes check failed (HTTP ${res.status})`) };
    }
    for (const key of Array.isArray(res.body.missingScopeKeys) ? res.body.missingScopeKeys : []) {
      const clean = String(key || '').trim();
      if (clean && !seenMissing.has(clean)) { seenMissing.add(clean); missingScopeKeys.push(clean); }
    }
  }
  return { ok: true, missingScopeKeys };
}

function inspectVerifiedHostManagedInstance(dataDir) {
  const resolvedDataDir = path.resolve(dataDir);
  const canonicalTarget = canonicalizePath(resolvedDataDir);
  const lockMeta = readSidecarLockMetadata(path.join(resolvedDataDir, 'sidecar.lock'));
  const pid = Number(lockMeta?.pid);
  if (!lockMeta || !Number.isInteger(pid) || pid <= 0 || pid === process.pid) return null;
  if (lockMeta.mode === 'standalone-control') return null;
  if (typeof lockMeta.dataDir !== 'string' || !lockMeta.dataDir.trim()) return null;
  if (canonicalizePath(lockMeta.dataDir) !== canonicalTarget) return null;
  const startedAt = Number(lockMeta.startedAt);
  if (!Number.isFinite(startedAt) || startedAt <= 0) return null;
  if (!isProcessAlive(pid)) return null;
  const proc = inspectManagedSidecarProcess(pid, { dataDir: resolvedDataDir });
  if (!proc?.verified) return null;
  if (Number.isFinite(proc.startedAtMs) && proc.startedAtMs > 0) {
    if (proc.startedAtMs > startedAt + 2000 || startedAt - proc.startedAtMs > 15_000) return null;
  }
  return { pid, startedAt, dataDir: resolvedDataDir };
}

function isReplacedLiveLock(lockMeta, expected) {
  if (!lockMeta?.pid || !isProcessAlive(lockMeta.pid)) return false;
  return (
    lockMeta.mode === 'standalone-control' ||
    Number(lockMeta.pid) !== expected.pid ||
    Number(lockMeta.startedAt) !== expected.startedAt
  );
}

export function registerControlActions(registerUiAction, { hostAdapter, startManagedSidecar, stateRuntime, detachThinClient, ensureStandaloneLifecycleActive, listInterfacesFn }) {
  registerUiAction(
    'ui_control_server_toggle',
    { title: 'UI Toggle Control Server', description: 'Enable or disable the local proto: 1 Control HTTPS server.', inputSchema: { enabled: z.boolean(), scope: z.enum(['local', 'lan']).optional(), host: z.string().optional(), port: z.union([z.number(), z.string()]).optional(), displayName: z.string().optional() }, _meta: APP_ONLY_META },
    async (args, extra) => {
      const explicitHost = args.host !== undefined ? validateControlHostValue(args.host) : undefined;
      const explicitPort = args.port !== undefined ? parseExplicitControlPort(args.port, 'port') : undefined;
      const explicitDisplayName = validateControlDisplayName(args.displayName);
      if (args.scope && explicitHost !== undefined) {
        if (args.scope === 'local' && (isWildcardHost(explicitHost) || !isLoopbackHost(explicitHost))) throw new Error('Conflicting scope "local" with non-loopback host');
        if (args.scope === 'lan' && isLoopbackHost(explicitHost)) throw new Error('Conflicting scope "lan" with loopback host');
      }

      const db = getSharedDb();
      const dataDir = getDataDir();
      const toggleStartedAt = Date.now();
      const deadline = toggleStartedAt + TOGGLE_WAIT_BUDGET_MS;
      const defaultName = resolveDefaultControlDisplayName(hostAdapter);
      let wasThinClient = false;
      let prevCfg = null;
      let targetHost = '127.0.0.1';
      let targetPort = 0;
      let targetDisplayName = defaultName;

      const saved = await withConfigLock(async () => {
        const cfg = loadConfig();
        prevCfg = cfg;
        wasThinClient = Boolean(args.enabled && isThinClientConfig(cfg));
        if (args.enabled) {
          targetHost = explicitHost ?? (args.scope === 'lan' ? '0.0.0.0' : '127.0.0.1');
          targetPort = explicitPort ?? 0;
          const prevName = typeof cfg.controlServer?.displayName === 'string' ? cfg.controlServer.displayName.trim() : '';
          targetDisplayName = (explicitDisplayName !== undefined ? explicitDisplayName : prevName) || defaultName;
          const identity = loadOrCreateNodeIdentity(dataDir);
          createSelfSignedTlsCert({ privKeyPem: identity.privKeyPem, pubKeyPem: identity.pubKeyPem, nodeId: identity.nodeId });
          if (!db.getClusterState()) db.initOrGetClusterState({ clusterId: `cluster:${crypto.randomUUID()}`, centerNodeId: identity.nodeId });
        }
        const patch = {
          controlServer: args.enabled
            ? { enabled: true, host: targetHost, port: targetPort, displayName: targetDisplayName }
            : { enabled: false, ...(explicitHost !== undefined ? { host: explicitHost } : {}), ...(explicitPort !== undefined ? { port: explicitPort } : {}), ...(explicitDisplayName !== undefined ? { displayName: explicitDisplayName } : {}) },
          ...(wasThinClient
            ? {
                controlClient: {
                  discoveryMode: cfg.controlClient?.discoveryMode || 'lan',
                  manualUrl: '',
                  expectedPubKeyFp: '',
                  registryUrl: cfg.controlClient?.registryUrl || '',
                  remoteDispatchEnabled: cfg.controlClient?.remoteDispatchEnabled !== false,
                  scopeMappings: Array.isArray(cfg.controlClient?.scopeMappings)
                    ? cfg.controlClient.scopeMappings
                    : [],
                },
              }
            : {}),
        };
        return saveConfig(applyGlobalConfigPatch(cfg, patch, { nowMs: toggleStartedAt }));
      });

      if (wasThinClient) {
        await detachThinClient?.();
        ensureStandaloneLifecycleActive?.();
      }
      const reply = async (payload) => jsonToolResponse({ ...payload, configSaved: true, state: await stateRuntime.buildStateForCall(db, saved, extra) });

      const lockMeta = readSidecarLockMetadata(path.join(dataDir, 'sidecar.lock'));
      const lockAlive = Boolean(lockMeta?.pid && isProcessAlive(lockMeta.pid));
      const sidecarAlive = lockAlive || Boolean(getSidecarHealth(db, { cfg: saved })?.running);
      const isStandalone = lockAlive && lockMeta?.mode === 'standalone-control';

      if (isStandalone && !args.enabled) {
        return reply({ ok: false, code: 'STANDALONE_CONTROL_ACTIVE', hint: 'Standalone control daemon is active; stop it via "dispatch control daemon stop".' });
      }
      if (!args.enabled) {
        if (!sidecarAlive) {
          if (db.getKv('control_runtime', null) !== null) db.conn.prepare('DELETE FROM kv_store WHERE key = ?').run('control_runtime');
          return reply({ ok: true, controlRuntime: null });
        }
        while (Date.now() < deadline) {
          if (db.getKv('control_runtime', null) === null) return reply({ ok: true, controlRuntime: null });
          await delay(Math.min(TOGGLE_POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())));
        }
        return reply({ ok: false, code: 'CONTROL_STOP_TIMEOUT', error: 'Timed out waiting for Control server to stop.', controlRuntime: projectControlRuntime(db.getKv('control_runtime', null)) });
      }

      const existingRt = db.getKv('control_runtime', null);
      if (isStandalone && existingRt && Number(existingRt.pid) === Number(lockMeta.pid) && hasStandaloneConflict(existingRt, targetHost, targetPort)) {
        return reply({ ok: false, code: 'STANDALONE_CONTROL_ACTIVE', hint: 'Standalone control daemon is active with different host/port overrides.' });
      }
      const prevCtrl = prevCfg?.controlServer || {};
      const prevEffectiveName = String(prevCtrl.displayName || '').trim() || defaultName;
      if (
        sidecarAlive && prevCtrl.enabled === true && hostsMatch(prevCtrl.host, targetHost) && Number(prevCtrl.port ?? 0) === targetPort &&
        prevEffectiveName === targetDisplayName && existingRt && (!lockAlive || Number(existingRt.pid) === Number(lockMeta.pid)) &&
        runtimeMatchesRequest(existingRt, { targetHost, targetPort, targetDisplayName })
      ) {
        return reply({ ok: true, controlRuntime: projectControlRuntime(existingRt), wasThinClient, clearedStaleControlClient: wasThinClient });
      }

      if (!sidecarAlive) {
        const isPanelManaged = hostAdapter?.capabilities?.sidecarHost === 'managed-child' && hostAdapter?.capabilities?.sidecarControl === 'panel-managed';
        if (!isPanelManaged || typeof startManagedSidecar !== 'function') {
          return reply({ ok: false, code: 'SIDECAR_NOT_RUNNING', hint: 'Host Sidecar is not running; start or reload the host Sidecar and retry.' });
        }
        const ac = new AbortController();
        try {
          await Promise.race([
            startManagedSidecar(db, true),
            delay(Math.max(1, deadline - Date.now()), undefined, { signal: ac.signal }).then(() => { throw new Error('Timed out starting panel-managed Sidecar'); }),
          ]);
        } catch (startErr) {
          return reply({ ok: false, code: 'SIDECAR_NOT_RUNNING', error: String(startErr?.message || startErr), hint: 'Failed to start panel-managed Sidecar; inspect Sidecar health and retry.' });
        } finally { ac.abort(); }
      }

      while (Date.now() < deadline) {
        const rt = db.getKv('control_runtime', null);
        if (rt && Number(rt.updatedAt) >= toggleStartedAt) {
          if (isStandalone && Number(rt.pid) === Number(lockMeta.pid) && hasStandaloneConflict(rt, targetHost, targetPort)) {
            return reply({ ok: false, code: 'STANDALONE_CONTROL_ACTIVE', hint: 'Standalone control daemon is active with different host/port overrides.' });
          }
          if (rt.listening === false && String(rt.lastError || '').trim()) {
            return reply({ ok: false, code: 'CONTROL_START_FAILED', error: String(rt.lastError).trim(), controlRuntime: projectControlRuntime(rt) });
          }
          if (runtimeMatchesRequest(rt, { targetHost, targetPort, targetDisplayName })) {
            return reply({ ok: true, controlRuntime: projectControlRuntime(rt), wasThinClient, clearedStaleControlClient: wasThinClient });
          }
        }
        await delay(Math.min(TOGGLE_POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())));
      }
      const finalRt = db.getKv('control_runtime', null);
      return reply({ ok: false, code: 'CONTROL_START_FAILED', error: String(finalRt?.lastError || 'Timed out waiting for Control server runtime readiness'), controlRuntime: projectControlRuntime(finalRt) });
    }
  );

  registerUiAction(
    'ui_control_pair_create',
    { title: 'UI Create Pairing Voucher', description: 'Create a single-use pairing voucher and gtd-pair://v1 pairing code.', inputSchema: { ttlMs: z.number().int().positive().max(86_400_000).optional(), url: z.string().optional() }, _meta: APP_ONLY_META },
    async (args) => {
      const db = getSharedDb();
      const runtime = db.getKv('control_runtime', null);
      const runtimeUrl = runtime?.listening === true ? String(runtime.url || '').trim() : '';
      if (!runtimeUrl) return jsonToolResponse({ ok: false, code: 'CONTROL_NOT_LISTENING', error: 'Control server is not currently listening.', candidateUrls: [] });

      const parsedRuntimeUrl = new URL(runtimeUrl);
      const wildcard = isWildcardHost(parsedRuntimeUrl.hostname);
      const candidateUrls = wildcard
        ? collectLanCandidateUrls(Number(runtime.port || parsedRuntimeUrl.port || 443), typeof listInterfacesFn === 'function' ? { listInterfacesFn } : undefined)
        : [];
      let effectiveUrl = runtimeUrl;
      if (args.url !== undefined) effectiveUrl = normalizeEndpointUrlStrict(args.url, 'url');
      else if (wildcard) {
        if (candidateUrls.length === 0) {
          return jsonToolResponse({ ok: false, code: 'NO_LAN_CANDIDATE_URL', error: 'Control server is listening on a wildcard address and no LAN IPv4 candidate URL was found.', candidateUrls: [] });
        }
        effectiveUrl = candidateUrls[0];
      }

      const identity = loadOrCreateNodeIdentity(getDataDir());
      const clusterState = db.getClusterState() || db.initOrGetClusterState({ clusterId: `cluster:${crypto.randomUUID()}`, centerNodeId: identity.nodeId });
      const displayName = String(runtime.displayName || '').trim() || resolveDefaultControlDisplayName(hostAdapter);
      const voucher = createPairingVoucher(db.conn, {
        clusterId: clusterState.clusterId, centerNodeId: identity.nodeId, pubKeyFp: identity.pubKeyFp,
        ...(args.ttlMs !== undefined ? { ttlMs: args.ttlMs } : {}),
      });
      const pairingCode = encodePairingCode({
        url: effectiveUrl, voucherId: voucher.voucherId, pairingToken: voucher.pairingToken,
        pubKeyFp: identity.pubKeyFp, ...(displayName ? { displayName } : {}),
      });
      return jsonToolResponse({
        ok: true, voucherId: voucher.voucherId, url: effectiveUrl, candidateUrls,
        pubKeyFp: identity.pubKeyFp, pairingToken: voucher.pairingToken, pairingCode, expiresAt: voucher.expiresAt, displayName,
      });
    }
  );

  registerUiAction(
    'ui_control_pair_accept',
    {
      title: 'UI Accept Pairing Code',
      description: 'Pair this host with a Control Center and verify repository scope overlap.',
      inputSchema: {
        pairingCode: z.string().optional(), url: z.string().optional(), voucherId: z.string().optional(), token: z.string().optional(),
        pubKeyFp: z.string().optional(), displayName: z.string().optional(), confirmMissingRepos: z.boolean().optional(),
        resumeAfterPair: z.boolean().optional(), controlEpoch: z.number().int().positive().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const confirmMissing = Boolean(args.confirmMissingRepos);
      const resumeAfterPair = Boolean(args.resumeAfterPair);
      const skipPairAccept = confirmMissing || resumeAfterPair;
      const explicitKeys = ['url', 'voucherId', 'token', 'pubKeyFp'].filter((k) => args[k] !== undefined);
      const secretList = [args.pairingCode, args.token];
      if (args.pairingCode !== undefined && explicitKeys.length > 0) {
        throw new Error(`pairingCode cannot be combined with explicit parameters (${explicitKeys.join(', ')})`);
      }
      if (resumeAfterPair) {
        const forbiddenResumeKeys = ['pairingCode', 'token', 'voucherId'].filter((k) => args[k] !== undefined);
        if (forbiddenResumeKeys.length > 0) {
          throw new Error(`resumeAfterPair cannot be combined with ${forbiddenResumeKeys.join(', ')}`);
        }
      }

      const clientDisplayName = validateControlDisplayName(args.displayName) || resolveDefaultControlDisplayName(hostAdapter);
      let url = ''; let voucherId = ''; let pairingToken = ''; let centerPubKeyFp = ''; let centerDisplayName = '';
      if (args.pairingCode !== undefined) {
        ({ url, voucherId, pairingToken, pubKeyFp: centerPubKeyFp, displayName: centerDisplayName } = decodePairingCode(String(args.pairingCode || '').trim()));
        secretList.push(pairingToken);
      } else {
        url = normalizeEndpointUrlStrict(args.url, 'url');
        centerPubKeyFp = normalizeExpectedPubKeyFp(args.pubKeyFp, 'pubKeyFp');
        if (!centerPubKeyFp) throw new Error('pubKeyFp is required');
        if (!skipPairAccept) {
          voucherId = String(args.voucherId || '').trim();
          pairingToken = String(args.token || '').trim();
          if (!voucherId) throw new Error('voucherId is required');
          if (!pairingToken) throw new Error('token is required');
        }
      }

      const localScopeKeys = collectEnabledLocalScopeKeys(loadConfig());
      const dataDir = getDataDir();
      const centerNodeId = deriveNodeId(centerPubKeyFp);
      const failOut = (code, err, extraFields = {}) =>
        jsonToolResponse({ ok: false, code: String(code), error: sanitizeSecretText(err, secretList), ...extraFields });

      let controlEpoch = Number(args.controlEpoch || 1);
      let clusterId = '';
      if (resumeAfterPair && !confirmMissing && !fs.existsSync(path.join(dataDir, 'identity', 'node.key'))) {
        return failOut('NODE_NOT_PAIRED', 'Local node identity is missing; pair again with a new pairing code.', {
          pairingAccepted: false, centerNodeId, controlEpoch, centerDisplayName, url, pubKeyFp: centerPubKeyFp,
        });
      }
      const identity = loadOrCreateNodeIdentity(dataDir);
      if (!skipPairAccept) {
        const tsMs = Date.now();
        const nonce = crypto.randomBytes(16).toString('hex');
        const signature = signPairingProof({ voucherId, centerNodeId, nodeId: identity.nodeId, pubKeyFp: identity.pubKeyFp, tsMs, nonce, privKeyPem: identity.privKeyPem });
        let pairRes;
        try {
          pairRes = await pinnedHttpsRequest({
            url, expectedPubKeyFp: centerPubKeyFp, method: 'POST', path: '/v1/pair/accept',
            body: { voucherId, pairingToken, nodeId: identity.nodeId, pubKeyPem: identity.pubKeyPem, displayName: clientDisplayName, tsMs, nonce, signature },
          });
        } catch (err) {
          return failOut(err?.code || 'PAIRING_FAILED', err?.message || err, { pairingAccepted: false });
        }
        if (pairRes.status < 200 || pairRes.status >= 300 || !pairRes.body?.ok) {
          return failOut(pairRes.body?.code || 'PAIRING_FAILED', pairRes.body?.error || `Pairing rejected (HTTP ${pairRes.status})`, { pairingAccepted: false });
        }
        controlEpoch = Number(pairRes.body.controlEpoch || 1);
        clusterId = String(pairRes.body.clusterId || '').trim();
      }

      let scopeCheckRes;
      try {
        scopeCheckRes = await runChunkedScopesCheck({ url, centerPubKeyFp, centerNodeId, identity, controlEpoch, scopeKeys: localScopeKeys });
      } catch (err) {
        return failOut(err?.code || 'SCOPES_CHECK_FAILED', err?.message || err, { pairingAccepted: !confirmMissing, centerNodeId, controlEpoch, centerDisplayName, url, pubKeyFp: centerPubKeyFp });
      }
      if (!scopeCheckRes.ok) {
        const rawCode = String(scopeCheckRes.code || 'SCOPES_CHECK_FAILED');
        const isUnpaired = rawCode === 'PEER_REVOKED' || rawCode === 'NODE_NOT_PAIRED' || rawCode === 'UNTRUSTED_PEER';
        const outCode = rawCode === 'UNTRUSTED_PEER' ? 'NODE_NOT_PAIRED' : rawCode;
        return failOut(outCode, scopeCheckRes.error, {
          pairingAccepted: !confirmMissing && !isUnpaired,
          centerNodeId, controlEpoch, centerDisplayName, url, pubKeyFp: centerPubKeyFp,
        });
      }
      if (!confirmMissing && scopeCheckRes.missingScopeKeys.length > 0) {
        return jsonToolResponse({
          ok: false, code: 'MISSING_REPOS_ON_CENTER', missingScopeKeys: scopeCheckRes.missingScopeKeys,
          missingCount: scopeCheckRes.missingScopeKeys.length, pairingAccepted: true, centerNodeId, controlEpoch, centerDisplayName, url, pubKeyFp: centerPubKeyFp,
        });
      }

      let localDispatchDisabled = false;
      let prePairInstance = null;
      const saved = await withConfigLock(async () => {
        const latest = loadConfig();
        prePairInstance = inspectVerifiedHostManagedInstance(dataDir);
        localDispatchDisabled = latest.dispatchEnabled === true;
        const patch = {
          dispatchEnabled: false,
          controlClient: {
            discoveryMode: latest.controlClient?.discoveryMode || 'lan',
            manualUrl: url,
            expectedPubKeyFp: centerPubKeyFp,
            registryUrl: latest.controlClient?.registryUrl || '',
            remoteDispatchEnabled: latest.controlClient?.remoteDispatchEnabled !== false,
            scopeMappings: Array.isArray(latest.controlClient?.scopeMappings)
              ? latest.controlClient.scopeMappings
              : [],
          },
          ...(latest.controlServer?.enabled === true ? { controlServer: { ...latest.controlServer, enabled: false } } : {}),
        };
        return saveConfig(applyGlobalConfigPatch(latest, patch, { nowMs: Date.now() }));
      });

      await detachThinClient?.();
      let stopRes = null;
      try {
        stopRes = await stopManagedSidecarWithWait({ dataDir, skipModes: ['standalone-control'] });
      } catch (err) {
        console.warn('[control] failed stopping local host-managed Sidecar after pairing:', err?.message || err);
        stopRes = { attempted: true, stopped: false, reason: String(err?.code || 'stop_failed') };
      }
      if (prePairInstance && !stopRes?.stopped && stopRes?.reason !== 'mode_skipped') {
        const curLock = readSidecarLockMetadata(path.join(dataDir, 'sidecar.lock'));
        if (!isReplacedLiveLock(curLock, prePairInstance)) {
          const exited = await waitForManagedSidecarStopped({ dataDir, pid: prePairInstance.pid, timeoutMs: 300 });
          const postLock = readSidecarLockMetadata(path.join(dataDir, 'sidecar.lock'));
          if (exited && !isReplacedLiveLock(postLock, prePairInstance)) {
            stopRes = {
              attempted: Boolean(stopRes?.attempted),
              stopped: true,
              reason: 'already_exited',
              pid: prePairInstance.pid,
            };
          }
        }
      }
      const localSidecarStop = {
        attempted: Boolean(stopRes?.attempted),
        stopped: Boolean(stopRes?.stopped),
        reason: String(stopRes?.reason || 'unknown'),
        ...(stopRes?.pid ? { pid: stopRes.pid } : {}),
      };
      const lockMeta = readSidecarLockMetadata(path.join(dataDir, 'sidecar.lock'));
      const standaloneControlActive = Boolean(lockMeta?.mode === 'standalone-control' && isProcessAlive(lockMeta.pid));
      const state = await stateRuntime.buildStateForCall(null, saved, extra, {
        clientState: {
          connectionState: 'online',
          readonlySnapshot: false,
          centerNodeId,
          controlEpoch,
          ...(clusterId ? { clusterId } : {}),
          lastSyncedAt: Date.now(),
        },
      });
      return jsonToolResponse({
        ok: true, pairingAccepted: !confirmMissing, confirmedMissingRepos: confirmMissing,
        nodeId: identity.nodeId, centerNodeId, controlEpoch, centerDisplayName, url, pubKeyFp: centerPubKeyFp,
        missingScopeKeys: scopeCheckRes.missingScopeKeys, missingCount: scopeCheckRes.missingScopeKeys.length,
        localDispatchDisabled,
        localSidecarStop,
        ...(standaloneControlActive ? { standaloneControlActive: true, hint: 'Standalone control daemon is still running; stop it with "dispatch control daemon stop" if needed.' } : {}),
        state,
      });
    }
  );

  registerUiAction(
    'ui_control_peers_list',
    { title: 'UI List Trusted Peers', description: 'List paired peer nodes without exposing public key PEMs.', inputSchema: { includeRevoked: z.boolean().optional() }, _meta: APP_ONLY_META },
    async (args) => {
      const db = getSharedDb();
      const peers = db.listTrustedPeers({ includeRevoked: Boolean(args.includeRevoked) }).map((p) => ({
        nodeId: p.nodeId, pubKeyFp: p.pubKeyFp, displayName: p.displayName || '',
        locality: p.locality, pairedAt: p.pairedAt, revokedAt: p.revokedAt,
      }));
      return jsonToolResponse({ ok: true, count: peers.length, peers });
    }
  );

  registerUiAction(
    'ui_control_peers_revoke',
    { title: 'UI Revoke Trusted Peer', description: 'Revoke a paired peer node and rotate cluster salt.', inputSchema: { nodeId: z.string().trim().min(1) }, _meta: APP_ONLY_META },
    async (args, extra) => {
      const nodeId = String(args.nodeId || '').trim();
      if (!NODE_ID_RE.test(nodeId)) throw new Error('Invalid nodeId: expected node:<16 hex chars>');
      const db = getSharedDb();
      const dataDir = getDataDir();
      const keyPath = path.join(dataDir, 'identity', 'node.key');
      const localNodeId = fs.existsSync(keyPath) ? loadOrCreateNodeIdentity(dataDir).nodeId : String(db.getClusterState()?.centerNodeId || '').trim();
      if (localNodeId && nodeId === localNodeId) throw new Error('Self-revocation is forbidden');
      const res = db.revokePeerAndRotateSalt(nodeId);
      if (res.status === 'not_found') throw new Error(`Trusted peer not found: ${nodeId}`);
      let promotedRebindCount = 0;
      if (res.status === 'revoked' && Object.keys(getPendingRebindsMap(db)).length > 0) {
        let livenessProbe = hostAdapter?.capabilities?.livenessProbe === 'api' ? 'api' : 'none';
        let livenessAvailable = true;
        let localConversations = [];
        if (livenessProbe === 'api' && typeof stateRuntime?.resolveHostSessionsSnapshot === 'function') {
          try {
            const snap = await stateRuntime.resolveHostSessionsSnapshot(db, { forceRefresh: true });
            livenessAvailable = snap?.available === true;
            localConversations = Array.isArray(snap?.sessions) ? snap.sessions : [];
          } catch (err) {
            console.error('[control] resolveHostSessionsSnapshot failed after peer revoke:', err?.message || err);
            livenessAvailable = false;
          }
        } else if (livenessProbe === 'api') {
          livenessAvailable = false;
        }
        const promoRes = await promoteReadyPendingRebinds({
          db,
          configPath: getConfigPath(),
          centerNodeId: localNodeId,
          centerHostId: hostAdapter?.id || '',
          livenessProbe,
          livenessAvailable,
          localConversations,
          nowMs: res.revokedAt || Date.now(),
          dataDir,
        });
        promotedRebindCount = Array.isArray(promoRes?.promoted) ? promoRes.promoted.length : 0;
      }
      const latestCfg = loadConfig();
      const affectedRoles = collectBoundRolesForNode(latestCfg, nodeId);
      return jsonToolResponse({
        ok: true, status: res.status, nodeId,
        ...(res.revokedAt !== undefined ? { revokedAt: res.revokedAt } : {}),
        ...(res.saltEpoch !== undefined ? { saltEpoch: res.saltEpoch } : {}),
        ...(res.reconciledDispatchCount !== undefined ? { reconciledDispatchCount: res.reconciledDispatchCount } : {}),
        ...(promotedRebindCount > 0 ? { promotedRebindCount } : {}),
        affectedBoundCount: affectedRoles.length,
        affectedRoles,
        state: await stateRuntime.buildStateForCall(db, latestCfg, extra),
      });
    }
  );

  registerUiAction(
    'ui_control_claim_epoch',
    {
      title: 'UI Claim Control Epoch',
      description: 'Promote this local/fenced Control instance to active center at maxKnownEpoch + 1.',
      inputSchema: { maxKnownEpoch: z.number().int().nonnegative().optional(), reason: z.string().max(256).optional() },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const cfg = loadConfig();
      if (isThinClientConfig(cfg)) {
        return jsonToolResponse({
          ok: false, code: 'CONTROL_WRITE_PENDING', errorCode: 'CONTROL_WRITE_PENDING',
          error: 'Thin Client cannot claim Control epoch; run recovery on the Control node.',
        });
      }
      const db = getSharedDb();
      if (!db.getClusterState()) {
        return jsonToolResponse({
          ok: false, code: 'CLUSTER_UNINITIALIZED', errorCode: 'CLUSTER_UNINITIALIZED',
          error: 'cluster_state is not initialized on this Control node.',
        });
      }
      const identity = loadOrCreateNodeIdentity(getDataDir());
      const claimed = db.claimControlEpoch({
        centerNodeId: identity.nodeId,
        ...(args.maxKnownEpoch !== undefined ? { explicitMaxKnownEpoch: args.maxKnownEpoch } : {}),
        reason: String(args.reason || '').trim(),
        nowMs: Date.now(),
      });
      return jsonToolResponse({
        ok: true,
        clusterId: claimed.clusterId,
        centerNodeId: claimed.centerNodeId,
        clusterRole: claimed.clusterRole,
        controlEpoch: claimed.controlEpoch,
        maxKnownEpoch: claimed.maxKnownEpoch,
        fencedReason: claimed.fencedReason,
        fencedAt: claimed.fencedAt,
        state: await stateRuntime.buildStateForCall(db, cfg, extra),
      });
    }
  );

  registerUiAction(
    'ui_control_self_revoke',
    {
      title: 'UI Self-Revoke Thin Client',
      description: 'Disconnect Thin Client from Control Center and clear local pairing config.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async (_args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      return jsonToolResponse({
        ok: true,
        alreadyLocal: true,
        centerRevoked: false,
        alreadyRevoked: false,
        state: await stateRuntime.buildStateForCall(db, cfg, extra),
      });
    }
  );
}
