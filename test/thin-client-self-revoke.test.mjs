import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import test from 'node:test';
import { createControlClient } from '../src/client/control-client.mjs';
import { createControlClientMutations } from '../src/client/control-client-mutations.mjs';
import { createControlServer } from '../src/control/server.mjs';
import { pinnedHttpsRequest } from '../src/control/tls-pin.mjs';
import { detachActiveThinClient, resolveThinClientState } from '../src/server/thin-client-runtime.mjs';
import { handleThinClientSelfRevoke } from '../src/server/thin-client-self-revoke.mjs';
import { signEnvelope } from '../src/shared/cluster/envelope.mjs';
import { createSelfSignedTlsCert, loadOrCreateNodeIdentity } from '../src/shared/cluster/identity.mjs';
import { createPairingVoucher, encodePairingCode, signPairingProof } from '../src/shared/cluster/pairing.mjs';
import { loadConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import { getHostAdapter } from '../src/shared/hosts/index.mjs';
import { makeTmpDir, onCleanup, startMcpStdioClient } from './helpers/sidecar-cleanup.mjs';

const SCOPE_ALPHA = 'github.com|default|acme/alpha';
const SECRET_CONV_ID = '9999aaaa-8888-4777-8666-555544443333';
const SECRET_LOCAL_PATH = '/Users/secret-fixture/alpha-repo';
const SECRET_KEY_PATH = '/Users/alice/private/node.key';
const SECRET_URL = 'https://internal-secret.example.local:9443';
const SECRET_TOKEN = 'fixture-secret-token-never-echo';
const SELF_REVOKE_PATH = '/v1/peers/self-revoke';
const EXPECTED_SELF_REVOKE_KEYS = [
  'affectedBoundCount',
  'affectedRoles',
  'nodeId',
  'promotedRebindCount',
  'reconciledDispatchCount',
  'revokedAt',
  'saltEpoch',
  'status',
];
const BASE_SCOPE_MAPPINGS = [
  {
    clusterId: 'cluster-sr-e2e',
    remoteScopeKey: 'github.com|default|acme/alpha',
    localScopeKey: 'github.com|acc-b|acme/alpha',
  },
];

function parseToolPayload(rpcResponse) {
  assert.ok(rpcResponse && typeof rpcResponse === 'object', 'Expected RPC response');
  const result = rpcResponse.result ?? rpcResponse;
  const text = result?.content?.[0]?.text || '';
  let body = result?.structuredContent ?? null;
  if (!body && text) {
    try {
      body = JSON.parse(text);
    } catch (err) {
      assert.fail(`Expected JSON tool response text, got error: ${err?.message || err}`);
    }
  }
  return { raw: result, text, body };
}

function sendJsonRes(res, status, payload) {
  const buf = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': buf.length,
  });
  res.end(buf);
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function waitUntil(pred, timeoutMs = 5000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await pred();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return await pred();
}

async function reserveFreeUdpPort() {
  const probe = dgram.createSocket({ type: 'udp4', reuseAddr: false });
  await new Promise((resolve) => probe.bind(0, '0.0.0.0', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

function tryBindUdpExclusive(port) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: false });
    sock.once('error', (err) => {
      try {
        sock.close();
      } catch (closeErr) {
        assert.match(String(closeErr?.code || closeErr), /ERR_SOCKET_DGRAM_NOT_RUNNING|EBADF/);
      }
      resolve(err?.code || 'ERR');
    });
    sock.bind(port, '0.0.0.0', () => sock.close(() => resolve('OK')));
  });
}

function assertSanitizedChineseWarning(warning, { extraForbidden = [] } = {}) {
  assert.equal(typeof warning, 'string', 'warning must be a string');
  assert.ok(warning.trim().length > 0, 'warning must be non-empty');
  assert.match(warning, /[\u4e00-\u9fff]/, `warning must be Chinese: ${warning}`);
  for (const forbidden of [
    'https://',
    'http://',
    'BEGIN PRIVATE KEY',
    SECRET_LOCAL_PATH,
    SECRET_KEY_PATH,
    SECRET_URL,
    SECRET_TOKEN,
    SECRET_CONV_ID,
    ...extraForbidden,
  ]) {
    assert.equal(warning.includes(forbidden), false, `warning leaked forbidden text "${forbidden}": ${warning}`);
  }
}

async function createMockControlHttps(
  t,
  {
    clusterId = 'cluster-mock-sr',
    getEpoch = () => 1,
    onHealth = null,
    onState = null,
    onHeartbeat = null,
    onEvents = null,
    onSelfRevoke = null,
  } = {}
) {
  const dir = makeTmpDir(t, 'gtd-mock-sr-');
  const identity = loadOrCreateNodeIdentity(dir);
  const tlsCert = createSelfSignedTlsCert({
    privKeyPem: identity.privKeyPem,
    pubKeyPem: identity.pubKeyPem,
    nodeId: identity.nodeId,
  });
  const requests = [];
  const openStreams = new Set();

  const server = https.createServer(
    { key: identity.privKeyPem, cert: tlsCert.certPem, minVersion: 'TLSv1.2' },
    async (req, res) => {
      const parsed = new URL(req.url || '/', 'https://127.0.0.1');
      const pathname = parsed.pathname;
      const rawBody = await readRawBody(req);
      const entry = {
        method: req.method || 'GET',
        path: pathname,
        url: req.url || '/',
        headers: req.headers,
        rawBody: rawBody.toString('utf8'),
        ts: Date.now(),
      };
      requests.push(entry);

      if (req.method === 'GET' && pathname === '/v1/health') {
        if (onHealth) return await onHealth(req, res, entry);
        return sendJsonRes(res, 200, {
          ok: true,
          proto: 1,
          clusterId,
          centerNodeId: identity.nodeId,
          controlEpoch: getEpoch(),
          saltEpoch: 1,
          instanceBootId: 'boot-mock-sr',
        });
      }
      if (req.method === 'GET' && pathname === '/v1/state') {
        if (onState) return await onState(req, res, entry);
        return sendJsonRes(res, 200, {
          ok: true,
          clusterId,
          centerNodeId: identity.nodeId,
          centerHostId: 'codex',
          controlEpoch: getEpoch(),
          saltEpoch: 1,
          instanceBootId: 'boot-mock-sr',
          directoryHash: 'dir-mock-1',
          directory: {
            directoryHash: 'dir-mock-1',
            repos: [],
            configuredScopeKeys: [],
            githubAccounts: [],
            channelAccounts: [],
          },
          hostRuntimes: [],
        });
      }
      if (req.method === 'POST' && pathname === '/v1/clients/heartbeat') {
        if (onHeartbeat) return await onHeartbeat(req, res, entry);
        return sendJsonRes(res, 200, {
          ok: true,
          runtime: { nodeId: 'node:0000000000000001', hostId: 'codex', status: 'online' },
        });
      }
      if (req.method === 'GET' && pathname === '/v1/events') {
        if (onEvents) return await onEvents(req, res, entry, openStreams);
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.write(': connected\n\n');
        openStreams.add(res);
        res.on('close', () => openStreams.delete(res));
        return undefined;
      }
      if (req.method === 'POST' && pathname === '/v1/dispatches/claim') {
        return sendJsonRes(res, 200, { ok: true, dispatch: null });
      }
      if (req.method === 'POST' && pathname === SELF_REVOKE_PATH) {
        if (onSelfRevoke) return await onSelfRevoke(req, res, entry);
        return sendJsonRes(res, 200, {
          ok: true,
          status: 'revoked',
          nodeId: 'node:0000000000000001',
          revokedAt: Date.now(),
          saltEpoch: 2,
          reconciledDispatchCount: 0,
          promotedRebindCount: 0,
          affectedBoundCount: 0,
          affectedRoles: [],
        });
      }
      return sendJsonRes(res, 404, { ok: false, code: 'NOT_FOUND', error: `Unexpected route ${req.method} ${pathname}` });
    }
  );

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const url = `https://127.0.0.1:${port}`;
  onCleanup(t, async () => {
    for (const s of [...openStreams]) {
      try {
        s.destroy();
      } catch (err) {
        assert.match(String(err?.code || err), /ERR_STREAM_DESTROYED|ECONNRESET/);
      }
    }
    await new Promise((resolve) => server.close(() => resolve()));
  });

  return {
    identity,
    url,
    requests,
    openStreams,
    hits: (pathname, method = null) =>
      requests.filter((r) => r.path === pathname && (!method || r.method === method)),
    closeStreams: () => {
      for (const s of [...openStreams]) {
        s.destroy();
      }
      openStreams.clear();
    },
  };
}

async function createRealCenter(t, { clusterId = 'cluster-sr-e2e', repos = [], subscriptions = [] } = {}) {
  const dir = makeTmpDir(t, 'gtd-real-center-');
  const dbPath = path.join(dir, 'dispatch.db');
  const configPath = path.join(dir, 'config.json');
  const db = new DispatchDb(dbPath);
  onCleanup(t, () => db.close());
  const identity = loadOrCreateNodeIdentity(dir);
  db.initOrGetClusterState({ clusterId, centerNodeId: identity.nodeId, nowMs: Date.now() });
  saveConfig({ version: 1, dispatchEnabled: false, repos, subscriptions }, configPath);
  const srv = await createControlServer({
    db,
    identity,
    clusterId,
    host: '127.0.0.1',
    port: 0,
    configPath,
  });
  onCleanup(t, () => srv.close());
  return { dir, db, identity, clusterId, configPath, srv };
}

async function pairClientToCenter(center, clientIdentity, displayName = 'Thin Client') {
  const voucher = createPairingVoucher(center.db.conn, {
    clusterId: center.clusterId,
    centerNodeId: center.identity.nodeId,
    pubKeyFp: center.identity.pubKeyFp,
    ttlMs: 60_000,
  });
  const tsMs = Date.now();
  const nonce = crypto.randomBytes(16).toString('hex');
  const signature = signPairingProof({
    voucherId: voucher.voucherId,
    centerNodeId: center.identity.nodeId,
    nodeId: clientIdentity.nodeId,
    pubKeyFp: clientIdentity.pubKeyFp,
    tsMs,
    nonce,
    privKeyPem: clientIdentity.privKeyPem,
  });
  const res = await pinnedHttpsRequest({
    url: center.srv.url,
    expectedPubKeyFp: center.identity.pubKeyFp,
    method: 'POST',
    path: '/v1/pair/accept',
    body: {
      voucherId: voucher.voucherId,
      pairingToken: voucher.pairingToken,
      nodeId: clientIdentity.nodeId,
      pubKeyPem: clientIdentity.pubKeyPem,
      displayName,
      locality: 'local',
      tsMs,
      nonce,
      signature,
    },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body?.ok, true);
  return { voucher, res };
}

function makeFreshPairingCode(center) {
  const voucher = createPairingVoucher(center.db.conn, {
    clusterId: center.clusterId,
    centerNodeId: center.identity.nodeId,
    pubKeyFp: center.identity.pubKeyFp,
    ttlMs: 60_000,
  });
  return encodePairingCode({
    url: center.srv.url,
    voucherId: voucher.voucherId,
    pairingToken: voucher.pairingToken,
    pubKeyFp: center.identity.pubKeyFp,
    displayName: 'Center B',
  });
}

function writeThinClientConfig(
  dataDir,
  {
    manualUrl,
    expectedPubKeyFp,
    discoveryMode = 'manual',
    registryUrl = 'https://registry.example.test',
    remoteDispatchEnabled = false,
    scopeMappings = BASE_SCOPE_MAPPINGS,
    dispatchEnabled = false,
    repos = [],
    subscriptions = [],
  } = {}
) {
  saveConfig(
    {
      version: 1,
      dispatchEnabled,
      repos,
      subscriptions,
      controlClient: {
        discoveryMode,
        manualUrl,
        expectedPubKeyFp,
        registryUrl,
        remoteDispatchEnabled,
        scopeMappings,
      },
    },
    path.join(dataDir, 'config.json')
  );
}

test('selfRevokePeer unit: sends empty {} body without nodeId, skips commitMutationState, honors timeoutMs, and preserves NODE_NOT_PAIRED cause', async (t) => {
  const peerDir = makeTmpDir(t, 'gtd-sr-peer-');
  const peer = loadOrCreateNodeIdentity(peerDir);
  let holdMs = 0;
  const mock = await createMockControlHttps(t, {
    onSelfRevoke: async (_req, res, entry) => {
      if (holdMs > 0) {
        await new Promise((r) => setTimeout(r, holdMs));
        if (res.writableEnded || res.destroyed) return;
      }
      return sendJsonRes(res, 200, {
        ok: true,
        status: 'revoked',
        nodeId: peer.nodeId,
        revokedAt: 1700000000000,
        saltEpoch: 2,
        reconciledDispatchCount: 1,
        promotedRebindCount: 0,
        affectedBoundCount: 0,
        affectedRoles: [],
        echoedBody: entry.rawBody,
      });
    },
  });

  let commitCalls = 0;
  const mutations = createControlClientMutations({
    identity: peer,
    cleanCenterNodeId: mock.identity.nodeId,
    cleanExpectedFp: mock.identity.pubKeyFp,
    writeTimeoutMs: 5000,
    getEnvelopeEpoch: () => 1,
    getControlEpoch: () => 1,
    requireControlTarget: () => mock.url,
    isStopped: () => false,
    getConnectionState: () => 'online',
    getLifecycleEpoch: () => 1,
    resolveHostId: () => 'codex',
    commitMutationState: () => {
      commitCalls += 1;
    },
    syncHealthFn: async () => ({ controlEpoch: 1 }),
  });

  assert.equal(typeof mutations.selfRevokePeer, 'function', 'createControlClientMutations must export selfRevokePeer');
  const res = await mutations.selfRevokePeer({ timeoutMs: 3000 });
  assert.equal(res.ok, true);
  assert.equal(commitCalls, 0, 'selfRevokePeer must never call commitMutationState');

  const hits = mock.hits(SELF_REVOKE_PATH, 'POST');
  assert.equal(hits.length, 1);
  assert.deepEqual(JSON.parse(hits[0].rawBody), {}, 'POST /v1/peers/self-revoke body must be empty {} without nodeId or hostId');

  // Honors caller timeoutMs
  holdMs = 450;
  await assert.rejects(
    () => mutations.selfRevokePeer({ timeoutMs: 120 }),
    (err) => err?.code === 'CONTROL_OFFLINE'
  );
  holdMs = 0;

  // Missing identity wraps NODE_NOT_PAIRED inside err.cause.code
  const unpairedMutations = createControlClientMutations({
    identity: null,
    cleanCenterNodeId: mock.identity.nodeId,
    cleanExpectedFp: mock.identity.pubKeyFp,
    getEnvelopeEpoch: () => 1,
    getControlEpoch: () => 1,
    requireControlTarget: () => mock.url,
    isStopped: () => false,
    getConnectionState: () => 'online',
    getLifecycleEpoch: () => 1,
    resolveHostId: () => 'codex',
    commitMutationState: () => {},
    syncHealthFn: async () => ({ controlEpoch: 1 }),
  });
  await assert.rejects(
    () => unpairedMutations.selfRevokePeer({ timeoutMs: 1000 }),
    (err) => err?.code === 'CONTROL_OFFLINE' && err?.cause?.code === 'NODE_NOT_PAIRED'
  );
});

test('selfRevokePeer unit: retries STALE_CONTROL_EPOCH at most once with lifecycle guards and never retries guard/revoked codes', async (t) => {
  const peerDir = makeTmpDir(t, 'gtd-sr-retry-');
  const peer = loadOrCreateNodeIdentity(peerDir);
  let mode = 'stale-once';
  let epoch = 1;
  let postCount = 0;
  const mock = await createMockControlHttps(t, {
    getEpoch: () => epoch,
    onSelfRevoke: (_req, res) => {
      postCount += 1;
      if (mode === 'stale-once' && postCount === 1) {
        return sendJsonRes(res, 409, { ok: false, code: 'STALE_CONTROL_EPOCH', error: 'epoch mismatch' });
      }
      if (mode === 'stale-always') {
        return sendJsonRes(res, 409, { ok: false, code: 'STALE_CONTROL_EPOCH', error: 'still stale' });
      }
      if (mode === 'fenced') {
        return sendJsonRes(res, 409, { ok: false, code: 'CONTROL_FENCED', error: 'fenced' });
      }
      if (mode === 'split') {
        return sendJsonRes(res, 409, { ok: false, code: 'SPLIT_BRAIN_CONFLICT', error: 'split brain' });
      }
      if (mode === 'revoked') {
        return sendJsonRes(res, 403, { ok: false, code: 'PEER_REVOKED', error: 'already revoked' });
      }
      return sendJsonRes(res, 200, {
        ok: true,
        status: 'revoked',
        nodeId: peer.nodeId,
        revokedAt: Date.now(),
        saltEpoch: 2,
        reconciledDispatchCount: 0,
        promotedRebindCount: 0,
        affectedBoundCount: 0,
        affectedRoles: [],
      });
    },
  });

  let stopped = false;
  let connState = 'online';
  let lifecycleEpoch = 1;
  let syncCalls = 0;
  let onSyncHook = null;

  const mutations = createControlClientMutations({
    identity: peer,
    cleanCenterNodeId: mock.identity.nodeId,
    cleanExpectedFp: mock.identity.pubKeyFp,
    getEnvelopeEpoch: () => epoch,
    getControlEpoch: () => epoch,
    requireControlTarget: () => mock.url,
    isStopped: () => stopped,
    getConnectionState: () => connState,
    getLifecycleEpoch: () => lifecycleEpoch,
    resolveHostId: () => 'codex',
    commitMutationState: () => {},
    syncHealthFn: async () => {
      syncCalls += 1;
      epoch = 4;
      if (onSyncHook) onSyncHook();
      return { controlEpoch: epoch };
    },
  });

  assert.equal(typeof mutations.selfRevokePeer, 'function', 'createControlClientMutations must export selfRevokePeer');

  // Succeeds on single retry after STALE_CONTROL_EPOCH
  const okRes = await mutations.selfRevokePeer({ timeoutMs: 2000 });
  assert.equal(okRes.ok, true);
  assert.equal(postCount, 2);
  assert.equal(syncCalls, 1);

  // Persistent STALE_CONTROL_EPOCH caps at exactly 1 retry (2 total POSTs)
  mode = 'stale-always';
  postCount = 0;
  syncCalls = 0;
  await assert.rejects(() => mutations.selfRevokePeer({ timeoutMs: 2000 }), (err) => err?.code === 'STALE_CONTROL_EPOCH');
  assert.equal(postCount, 2);
  assert.equal(syncCalls, 1);

  // Lifecycle guards abort retry if state changes during syncHealthFn
  for (const [label, mutate] of [
    ['stopped', () => { stopped = true; }],
    ['offline', () => { connState = 'control_offline'; }],
    ['lifecycleEpoch', () => { lifecycleEpoch += 1; }],
  ]) {
    stopped = false;
    connState = 'online';
    lifecycleEpoch = 1;
    mode = 'stale-always';
    postCount = 0;
    syncCalls = 0;
    onSyncHook = mutate;
    await assert.rejects(
      () => mutations.selfRevokePeer({ timeoutMs: 2000 }),
      (err) => err?.code === 'STALE_CONTROL_EPOCH' || err?.code === 'CONTROL_OFFLINE',
      `expected failure when ${label} changes during STALE_CONTROL_EPOCH refresh`
    );
    assert.equal(postCount, 1, `must not retry after ${label} changed during refresh`);
  }
  onSyncHook = null;
  stopped = false;
  connState = 'online';
  lifecycleEpoch = 1;

  // Non-retryable guard/revoked codes perform 0 retries and 0 health refreshes
  for (const [nextMode, expectedCode] of [
    ['fenced', 'CONTROL_FENCED'],
    ['split', 'SPLIT_BRAIN_CONFLICT'],
    ['revoked', 'PEER_REVOKED'],
  ]) {
    mode = nextMode;
    postCount = 0;
    syncCalls = 0;
    await assert.rejects(
      () => mutations.selfRevokePeer({ timeoutMs: 2000 }),
      (err) => err?.code === expectedCode
    );
    assert.equal(postCount, 1, `${expectedCode} must trigger 0 retries`);
    assert.equal(syncCalls, 0, `${expectedCode} must not call syncHealthFn`);
  }
});

test('control-client: real STALE_CONTROL_EPOCH recovery via verifyHealthAndEpoch and zero accidental self-revoke on disconnect/stop', async (t) => {
  const center = await createRealCenter(t);
  const peerDir = makeTmpDir(t, 'gtd-sr-cc-peer-');
  const peer = loadOrCreateNodeIdentity(peerDir);
  await pairClientToCenter(center, peer, 'Peer Epoch Test');

  const client = createControlClient({
    identity: peer,
    centerNodeId: center.identity.nodeId,
    expectedPubKeyFp: center.identity.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: center.srv.url, expectedPubKeyFp: center.identity.pubKeyFp },
    hostAdapter: getHostAdapter('codex'),
    eventMode: 'poll',
    pollTimeoutMs: 60_000,
    heartbeatIntervalMs: 60_000,
  });
  onCleanup(t, () => client.stop());
  const st = await client.start();
  assert.equal(st.connectionState, 'online');
  assert.equal(typeof client.selfRevokePeer, 'function', 'createControlClient must expose selfRevokePeer');

  // Bump Center epoch while client stays online with stale epoch 1
  center.db.conn.prepare('UPDATE cluster_state SET control_epoch = 5 WHERE id = 1').run();
  const revRes = await client.selfRevokePeer({ timeoutMs: 5000 });
  assert.equal(revRes.ok, true);
  assert.equal(revRes.status, 'revoked');
  assert.equal(revRes.saltEpoch, 2);

  const peerRow = center.db.conn.prepare('SELECT revoked_at FROM trusted_peers WHERE node_id = ?').get(peer.nodeId);
  assert.ok(peerRow?.revoked_at > 0, 'peer must be revoked on Center after epoch-recovered selfRevokePeer');

  // Zero accidental self-revoke on SSE disconnect, heartbeat failure, reconnect failure, stop(), and detachActiveThinClient()
  const peer2Dir = makeTmpDir(t, 'gtd-sr-zero-');
  const peer2 = loadOrCreateNodeIdentity(peer2Dir);
  let failHeartbeats = false;
  const mock = await createMockControlHttps(t, {
    onHeartbeat: (_req, res) => {
      if (failHeartbeats) return sendJsonRes(res, 500, { ok: false, error: 'hb failed' });
      return sendJsonRes(res, 200, { ok: true, runtime: { nodeId: peer2.nodeId, hostId: 'codex', status: 'online' } });
    },
  });
  const c2 = createControlClient({
    identity: peer2,
    centerNodeId: mock.identity.nodeId,
    expectedPubKeyFp: mock.identity.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: mock.url, expectedPubKeyFp: mock.identity.pubKeyFp },
    hostAdapter: getHostAdapter('codex'),
    eventMode: 'sse',
    heartbeatIntervalMs: 60,
  });
  onCleanup(t, () => c2.stop());
  await c2.start();
  mock.closeStreams();
  await waitUntil(() => c2.getState().connectionState === 'control_offline', 2000);
  failHeartbeats = true;
  await waitUntil(() => c2.getState().connectionState === 'online', 3000);
  await waitUntil(() => mock.hits('/v1/clients/heartbeat', 'POST').length >= 2, 2000);
  c2.stop();

  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  const runtimeDir = makeTmpDir(t, 'gtd-sr-detach-');
  loadOrCreateNodeIdentity(runtimeDir);
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = runtimeDir;
  onCleanup(t, async () => {
    await detachActiveThinClient();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
  });
  failHeartbeats = false;
  const rtCfg = {
    version: 1,
    dispatchEnabled: false,
    repos: [],
    subscriptions: [],
    controlClient: {
      discoveryMode: 'manual',
      manualUrl: mock.url,
      expectedPubKeyFp: mock.identity.pubKeyFp,
      remoteDispatchEnabled: false,
      scopeMappings: [],
    },
  };
  saveConfig(rtCfg, path.join(runtimeDir, 'config.json'));
  await resolveThinClientState(rtCfg, { hostAdapter: getHostAdapter('codex') });
  await detachActiveThinClient();
  assert.equal(mock.hits(SELF_REVOKE_PATH, 'POST').length, 0, 'disconnect/heartbeat/stop/detach must trigger 0 self-revoke calls');
});

test('MCP stdio: 5-tool gate, standalone idempotent ui_control_self_revoke, online E2E revoke -> old key rejected -> re-pair, and SIGTERM zero-revoke', async (t) => {
  // 1. Standalone mode: 5-tool gate + idempotent no-op without touching trusted_peers
  const standaloneDir = makeTmpDir(t, 'gtd-sr-standalone-');
  const standaloneDb = new DispatchDb(path.join(standaloneDir, 'dispatch.db'));
  const standaloneCenter = loadOrCreateNodeIdentity(standaloneDir);
  const existingPeer = loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-sr-existing-'));
  standaloneDb.initOrGetClusterState({ clusterId: 'cluster-local', centerNodeId: standaloneCenter.nodeId });
  standaloneDb.conn
    .prepare(
      `INSERT INTO trusted_peers (node_id, pub_key_pem, pub_key_fp, display_name, cluster_id, locality, paired_at, revoked_at)
       VALUES (?, ?, ?, 'Keep Me', 'cluster-local', 'local', ?, NULL)`
    )
    .run(existingPeer.nodeId, existingPeer.pubKeyPem, existingPeer.pubKeyFp, Date.now());
  standaloneDb.close();
  saveConfig({ version: 1, dispatchEnabled: false, repos: [], subscriptions: [] }, path.join(standaloneDir, 'config.json'));

  const standaloneMcp = startMcpStdioClient(t, {
    dataDir: standaloneDir,
    hostId: 'codex',
    extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
  });
  await standaloneMcp.init();
  const toolsRes = await standaloneMcp.rpc('tools/list', {});
  const tools = toolsRes?.result?.tools || [];
  assert.equal(tools.length, 5, 'Strictly 5 MCP tools must remain registered');
  for (const tool of tools) {
    assert.ok(tool.name.length <= 30, `MCP tool "${tool.name}" exceeds 30 chars`);
  }
  const localRevoke = parseToolPayload(
    await standaloneMcp.rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } })
  );
  assert.equal(localRevoke.body?.ok, true);
  assert.equal(localRevoke.body?.alreadyLocal, true);
  assert.equal(localRevoke.body?.centerRevoked, false);
  assert.equal(localRevoke.body?.alreadyRevoked, false);
  assert.ok(localRevoke.body?.state);
  const checkDb = new DispatchDb(path.join(standaloneDir, 'dispatch.db'));
  onCleanup(t, () => checkDb.close());
  assert.equal(checkDb.listTrustedPeers().length, 1, 'standalone ui_control_self_revoke must not touch trusted_peers');
  await standaloneMcp.close();

  // 2. Online Thin Client full E2E loop against real Control Center
  const clientDir = makeTmpDir(t, 'gtd-sr-online-');
  const clientIdentity = loadOrCreateNodeIdentity(clientDir);
  const center = await createRealCenter(t, {
    clusterId: 'cluster-sr-e2e',
    repos: [{ scopeKey: SCOPE_ALPHA, gitHost: 'github.com', accountId: 'default', repo: 'acme/alpha', localPath: SECRET_LOCAL_PATH }],
    subscriptions: [
      {
        id: 'sub-sr-worker',
        scopeKey: SCOPE_ALPHA,
        repo: 'acme/alpha',
        unit: 'Worker-A',
        role: 'worker',
        routeMode: 'per-role',
        nodeId: clientIdentity.nodeId,
        hostId: 'codex',
        conversationId: SECRET_CONV_ID,
      },
    ],
  });
  const saltBefore = center.db.getClusterState().clusterSalt;
  await pairClientToCenter(center, clientIdentity, 'Online Self-Revoke Client');
  writeThinClientConfig(clientDir, {
    manualUrl: center.srv.url,
    expectedPubKeyFp: center.identity.pubKeyFp,
    discoveryMode: 'manual',
    registryUrl: 'https://registry.example.test',
    remoteDispatchEnabled: false,
    scopeMappings: BASE_SCOPE_MAPPINGS,
  });

  const mcp = startMcpStdioClient(t, {
    dataDir: clientDir,
    hostId: 'codex',
    extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
  });
  await mcp.init();
  const onlineState = await waitUntil(async () => {
    const res = parseToolPayload(await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
    return res.body?.connectionState === 'online' ? res.body : null;
  }, 5000);
  assert.equal(onlineState?.connectionState, 'online');

  const revokeRes = parseToolPayload(
    await mcp.rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } })
  );
  assert.equal(revokeRes.body?.ok, true);
  assert.equal(revokeRes.body?.centerRevoked, true);
  assert.equal(revokeRes.body?.alreadyRevoked, false);
  assert.notEqual(revokeRes.body?.state?.controlMode, 'thin-client');

  assert.deepEqual(
    Object.keys(revokeRes.body?.selfRevoke || {}).sort(),
    EXPECTED_SELF_REVOKE_KEYS,
    'selfRevoke payload must strictly match allowlist'
  );
  assert.equal(revokeRes.body.selfRevoke.status, 'revoked');
  assert.equal(revokeRes.body.selfRevoke.nodeId, clientIdentity.nodeId);
  assert.equal(revokeRes.body.selfRevoke.saltEpoch, 2);
  assert.equal(revokeRes.body.selfRevoke.affectedBoundCount, 1);

  const serialized = JSON.stringify(revokeRes.body);
  for (const secret of [SECRET_CONV_ID, saltBefore, SECRET_LOCAL_PATH, clientIdentity.privKeyPem]) {
    assert.equal(serialized.includes(secret), false, 'self-revoke response leaked sensitive field');
  }

  const savedAfter = loadConfig(path.join(clientDir, 'config.json'));
  assert.equal(savedAfter.controlClient.manualUrl, '');
  assert.equal(savedAfter.controlClient.expectedPubKeyFp, '');
  assert.equal(savedAfter.controlClient.discoveryMode, 'manual');
  assert.equal(savedAfter.controlClient.registryUrl, 'https://registry.example.test');
  assert.equal(savedAfter.controlClient.remoteDispatchEnabled, false);
  assert.deepEqual(savedAfter.controlClient.scopeMappings, BASE_SCOPE_MAPPINGS);

  const clusterAfter = center.db.getClusterState();
  assert.equal(clusterAfter.saltEpoch, 2);
  assert.notEqual(clusterAfter.clusterSalt, saltBefore);

  // Old private key is immediately rejected with 403 PEER_REVOKED
  const rejected = await pinnedHttpsRequest({
    url: center.srv.url,
    expectedPubKeyFp: center.identity.pubKeyFp,
    method: 'GET',
    path: '/v1/state',
    envelope: signEnvelope({
      method: 'GET',
      path: '/v1/state',
      rawBody: Buffer.alloc(0),
      senderNodeId: clientIdentity.nodeId,
      targetNodeId: center.identity.nodeId,
      centerNodeId: center.identity.nodeId,
      controlEpoch: 1,
      privKeyPem: clientIdentity.privKeyPem,
    }),
  });
  assert.equal(rejected.status, 403);
  assert.equal(rejected.body?.code, 'PEER_REVOKED');

  // Re-pair with a fresh voucher restores access; subsequent SIGTERM must NOT self-revoke
  const freshCode = makeFreshPairingCode(center);
  const repaired = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_control_pair_accept', params: { pairingCode: freshCode } },
    })
  );
  assert.equal(repaired.body?.ok, true);
  const restoredState = await pinnedHttpsRequest({
    url: center.srv.url,
    expectedPubKeyFp: center.identity.pubKeyFp,
    method: 'GET',
    path: '/v1/state',
    envelope: signEnvelope({
      method: 'GET',
      path: '/v1/state',
      rawBody: Buffer.alloc(0),
      senderNodeId: clientIdentity.nodeId,
      targetNodeId: center.identity.nodeId,
      centerNodeId: center.identity.nodeId,
      controlEpoch: 1,
      privKeyPem: clientIdentity.privKeyPem,
    }),
  });
  assert.equal(restoredState.status, 200);
  assert.equal(restoredState.body?.ok, true);

  await mcp.close();
  const rowAfterTerm = center.db.conn
    .prepare('SELECT revoked_at FROM trusted_peers WHERE node_id = ?')
    .get(clientIdentity.nodeId);
  assert.equal(rowAfterTerm?.revoked_at ?? null, null, 'MCP SIGTERM must never trigger self-revoke');
});

test('MCP stdio: online 403 PEER_REVOKED race and offline PEER_REVOKED return alreadyRevoked=true; SALT_EPOCH_MISMATCH/FORBIDDEN stay false', async (t) => {
  // Online 403 PEER_REVOKED race
  const onlineDir = makeTmpDir(t, 'gtd-sr-race403-');
  loadOrCreateNodeIdentity(onlineDir);
  const raceMock = await createMockControlHttps(t, {
    onSelfRevoke: (_req, res) =>
      sendJsonRes(res, 403, { ok: false, code: 'PEER_REVOKED', error: 'already revoked' }),
  });
  writeThinClientConfig(onlineDir, { manualUrl: raceMock.url, expectedPubKeyFp: raceMock.identity.pubKeyFp });
  const raceMcp = startMcpStdioClient(t, {
    dataDir: onlineDir,
    hostId: 'codex',
    extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
  });
  await raceMcp.init();
  await waitUntil(async () => {
    const res = parseToolPayload(await raceMcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
    return res.body?.connectionState === 'online' ? res.body : null;
  }, 5000);
  const raceRes = parseToolPayload(
    await raceMcp.rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } })
  );
  assert.equal(raceRes.body?.ok, true);
  assert.equal(raceRes.body?.centerRevoked, true);
  assert.equal(raceRes.body?.alreadyRevoked, true);
  assert.equal(loadConfig(path.join(onlineDir, 'config.json')).controlClient.manualUrl, '');
  assert.equal(raceMock.hits(SELF_REVOKE_PATH, 'POST').length, 1);
  await raceMcp.close();

  // Offline PEER_REVOKED via real Center revocation closing SSE
  const offlineRevDir = makeTmpDir(t, 'gtd-sr-offrev-');
  const offlineRevId = loadOrCreateNodeIdentity(offlineRevDir);
  const realCenter = await createRealCenter(t, { clusterId: 'cluster-sr-offrev' });
  await pairClientToCenter(realCenter, offlineRevId, 'Offline Revoked Client');
  writeThinClientConfig(offlineRevDir, { manualUrl: realCenter.srv.url, expectedPubKeyFp: realCenter.identity.pubKeyFp });
  const offRevMcp = startMcpStdioClient(t, {
    dataDir: offlineRevDir,
    hostId: 'codex',
    extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
  });
  await offRevMcp.init();
  await waitUntil(async () => {
    const res = parseToolPayload(await offRevMcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
    return res.body?.connectionState === 'online' ? res.body : null;
  }, 5000);
  realCenter.db.revokePeerAndRotateSalt(offlineRevId.nodeId);
  realCenter.srv.events.closePeer(offlineRevId.nodeId, 'PEER_REVOKED');
  const offState = await waitUntil(async () => {
    const res = parseToolPayload(await offRevMcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
    return res.body?.connectionState === 'control_offline' && res.body?.offlineReason === 'PEER_REVOKED'
      ? res.body
      : null;
  }, 5000);
  assert.equal(offState?.offlineReason, 'PEER_REVOKED');
  const offRevRes = parseToolPayload(
    await offRevMcp.rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } })
  );
  assert.equal(offRevRes.body?.ok, true);
  assert.equal(offRevRes.body?.centerRevoked, true);
  assert.equal(offRevRes.body?.alreadyRevoked, true);
  assert.equal(loadConfig(path.join(offlineRevDir, 'config.json')).controlClient.expectedPubKeyFp, '');
  await offRevMcp.close();

  // Offline SALT_EPOCH_MISMATCH and generic FORBIDDEN must NEVER masquerade as alreadyRevoked
  for (const reason of ['SALT_EPOCH_MISMATCH', 'FORBIDDEN']) {
    const d = makeTmpDir(t, `gtd-sr-off-${reason}-`);
    loadOrCreateNodeIdentity(d);
    const mock = await createMockControlHttps(t, {
      onEvents: (_req, res) => sendJsonRes(res, 403, { ok: false, code: reason, error: `${reason} ${SECRET_KEY_PATH}` }),
    });
    writeThinClientConfig(d, { manualUrl: mock.url, expectedPubKeyFp: mock.identity.pubKeyFp });
    const mcp = startMcpStdioClient(t, {
      dataDir: d,
      hostId: 'codex',
      extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
    });
    await mcp.init();
    const st = await waitUntil(async () => {
      const res = parseToolPayload(await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
      return res.body?.connectionState === 'control_offline' && res.body?.offlineReason === reason
        ? res.body
        : null;
    }, 5000);
    assert.equal(st?.offlineReason, reason, `expected offlineReason=${reason}`);
    const out = parseToolPayload(
      await mcp.rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } })
    );
    assert.equal(out.body?.ok, true);
    assert.equal(out.body?.centerRevoked, false, `${reason} must not report centerRevoked=true`);
    assert.equal(out.body?.alreadyRevoked, false, `${reason} must not report alreadyRevoked=true`);
    assertSanitizedChineseWarning(out.body?.warning);
    assert.equal(loadConfig(path.join(d, 'config.json')).controlClient.manualUrl, '');
    await mcp.close();
  }
});

test('MCP stdio: online failure honest degradation (CONTROL_FENCED, SPLIT_BRAIN_CONFLICT, 500, timeout) with zero retries and distinct sanitized warnings', async (t) => {
  const warningsByCode = {};
  for (const scenario of [
    {
      name: 'CONTROL_FENCED',
      status: 409,
      body: { ok: false, code: 'CONTROL_FENCED', error: `fenced ${SECRET_URL} ${SECRET_KEY_PATH} ${SECRET_TOKEN}` },
      expectedCode: 'CONTROL_FENCED',
    },
    {
      name: 'SPLIT_BRAIN_CONFLICT',
      status: 409,
      body: { ok: false, code: 'SPLIT_BRAIN_CONFLICT', error: `split ${SECRET_URL} ${SECRET_KEY_PATH} ${SECRET_TOKEN}` },
      expectedCode: 'SPLIT_BRAIN_CONFLICT',
    },
    {
      name: 'HTTP_500',
      status: 500,
      body: { ok: false, error: `boom ${SECRET_URL} ${SECRET_KEY_PATH}` },
      expectedCode: 'SELF_REVOKE_FAILED',
    },
    {
      name: 'TIMEOUT',
      hangMs: 5600,
      expectedCode: 'CONTROL_OFFLINE',
    },
  ]) {
    const dir = makeTmpDir(t, `gtd-sr-err-${scenario.name}-`);
    loadOrCreateNodeIdentity(dir);
    const mock = await createMockControlHttps(t, {
      onSelfRevoke: async (_req, res) => {
        if (scenario.hangMs) {
          await new Promise((r) => setTimeout(r, scenario.hangMs));
          if (res.writableEnded || res.destroyed) return undefined;
          return sendJsonRes(res, 200, { ok: true, status: 'revoked' });
        }
        return sendJsonRes(res, scenario.status, scenario.body);
      },
    });
    writeThinClientConfig(dir, { manualUrl: mock.url, expectedPubKeyFp: mock.identity.pubKeyFp });
    const mcp = startMcpStdioClient(t, {
      dataDir: dir,
      hostId: 'codex',
      extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
    });
    await mcp.init();
    await waitUntil(async () => {
      const res = parseToolPayload(await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
      return res.body?.connectionState === 'online' ? res.body : null;
    }, 5000);
    const res = parseToolPayload(
      await mcp.rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } }, 12_000)
    );
    assert.equal(res.body?.ok, true, `${scenario.name} must still disconnect locally`);
    assert.equal(res.body?.centerRevoked, false, `${scenario.name} must not fake centerRevoked=true`);
    assert.equal(res.body?.alreadyRevoked, false);
    assert.equal(res.body?.revokeErrorCode, scenario.expectedCode);
    assertSanitizedChineseWarning(res.body?.warning, { extraForbidden: [mock.url] });
    assert.equal(mock.hits(SELF_REVOKE_PATH, 'POST').length, 1, `${scenario.name} must perform 0 retries`);
    assert.equal(loadConfig(path.join(dir, 'config.json')).controlClient.manualUrl, '');
    warningsByCode[scenario.name] = res.body.warning;
    await mcp.close();
  }

  assert.notEqual(
    warningsByCode.CONTROL_FENCED,
    warningsByCode.TIMEOUT,
    'fenced warning must be distinct from network offline/timeout warning'
  );
  assert.match(warningsByCode.CONTROL_FENCED, /护栏|只读|隔离|受限|fenced/i);
  assert.match(warningsByCode.SPLIT_BRAIN_CONFLICT, /护栏|只读|分脑|脑裂|冲突|隔离|split/i);
});

test('MCP stdio: cold-start pre-interception spawns nothing; boot promise > 2000ms detaches zombie instance', async (t) => {
  // 1. Cold-start pre-interception (standalone boot -> switch config on disk -> self-revoke immediately)
  const coldDir = makeTmpDir(t, 'gtd-sr-cold-');
  const coldLanPort = await reserveFreeUdpPort();
  const coldMock = await createMockControlHttps(t);
  saveConfig({ version: 1, dispatchEnabled: false, repos: [], subscriptions: [] }, path.join(coldDir, 'config.json'));
  const coldMcp = startMcpStdioClient(t, {
    dataDir: coldDir,
    hostId: 'codex',
    extraEnv: {
      GITHUB_TASK_DISPATCH_LAN_PORT: String(coldLanPort),
      GTD_DISABLE_REMOTE_DISPATCH: '1',
    },
  });
  await coldMcp.init();
  writeThinClientConfig(coldDir, {
    manualUrl: coldMock.url,
    expectedPubKeyFp: coldMock.identity.pubKeyFp,
    discoveryMode: 'lan',
  });
  const coldRes = parseToolPayload(
    await coldMcp.rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } })
  );
  assert.equal(coldRes.body?.ok, true);
  assert.equal(coldRes.body?.centerRevoked, false);
  assert.equal(coldRes.body?.alreadyRevoked, false);
  assertSanitizedChineseWarning(coldRes.body?.warning, { extraForbidden: [coldMock.url] });
  assert.equal(await tryBindUdpExclusive(coldLanPort), 'OK', 'cold-start self-revoke must never bind LAN discovery UDP port');
  assert.equal(coldMock.requests.length, 0, 'cold-start self-revoke must trigger 0 health/state/heartbeat/self-revoke requests');
  assert.equal(loadConfig(path.join(coldDir, 'config.json')).controlClient.manualUrl, '');
  assert.equal(loadConfig(path.join(coldDir, 'config.json')).controlClient.discoveryMode, 'lan');
  await coldMcp.close();

  // 2. Boot-time activeThinClientStartPromise exceeding 2000ms still detaches and aborts zombie instance
  const bootDir = makeTmpDir(t, 'gtd-sr-bootwait-');
  loadOrCreateNodeIdentity(bootDir);
  const bootLanPort = await reserveFreeUdpPort();
  const bootMock = await createMockControlHttps(t, {
    onHealth: async (_req, res) => {
      await new Promise((r) => setTimeout(r, 1200));
      if (res.writableEnded || res.destroyed) return undefined;
      return sendJsonRes(res, 200, {
        ok: true,
        proto: 1,
        clusterId: 'cluster-boot-slow',
        centerNodeId: bootMock.identity.nodeId,
        controlEpoch: 1,
        saltEpoch: 1,
        instanceBootId: 'boot-slow-1',
      });
    },
    onState: async (_req, res) => {
      await new Promise((r) => setTimeout(r, 1300));
      if (res.writableEnded || res.destroyed) return undefined;
      return sendJsonRes(res, 200, {
        ok: true,
        clusterId: 'cluster-boot-slow',
        centerNodeId: bootMock.identity.nodeId,
        centerHostId: 'codex',
        controlEpoch: 1,
        saltEpoch: 1,
        instanceBootId: 'boot-slow-1',
        directoryHash: 'dir-slow-1',
        directory: { directoryHash: 'dir-slow-1', repos: [], configuredScopeKeys: [], githubAccounts: [], channelAccounts: [] },
        hostRuntimes: [],
      });
    },
  });
  writeThinClientConfig(bootDir, {
    manualUrl: bootMock.url,
    expectedPubKeyFp: bootMock.identity.pubKeyFp,
    discoveryMode: 'lan',
  });
  const bootMcp = startMcpStdioClient(t, {
    dataDir: bootDir,
    hostId: 'codex',
    extraEnv: {
      GITHUB_TASK_DISPATCH_LAN_PORT: String(bootLanPort),
      GTD_DISABLE_REMOTE_DISPATCH: '1',
    },
  });
  await bootMcp.init();
  const bootRevRes = parseToolPayload(
    await bootMcp.rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } }, 8000)
  );
  assert.equal(bootRevRes.body?.ok, true);
  assert.equal(bootRevRes.body?.centerRevoked, false);
  assert.equal(loadConfig(path.join(bootDir, 'config.json')).controlClient.manualUrl, '');

  // Wait past the delayed /v1/health + /v1/state (~2500ms total) and verify zombie client was aborted
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(bootMock.hits('/v1/clients/heartbeat', 'POST').length, 0, 'aborted zombie client must never send heartbeat');
  assert.equal(bootMock.hits('/v1/events', 'GET').length, 0, 'aborted zombie client must never open SSE');
  assert.equal(await tryBindUdpExclusive(bootLanPort), 'OK', 'LAN discovery UDP port must be released after boot-timeout detach');
  const postBootState = parseToolPayload(await bootMcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
  assert.notEqual(postBootState.body?.controlMode, 'thin-client');
  await bootMcp.close();
});

test('MCP stdio: concurrent ui_control_pair_accept during in-flight self-revoke returns PAIRING_CHANGED_CONCURRENTLY without wiping or killing Center B', async (t) => {
  const dir = makeTmpDir(t, 'gtd-sr-concurrent-');
  const clientId = loadOrCreateNodeIdentity(dir);
  let releaseRevoke = null;
  const revokeArrived = new Promise((resolve) => {
    releaseRevoke = resolve;
  });
  let finishRevoke = null;
  const revokeGate = new Promise((resolve) => {
    finishRevoke = resolve;
  });
  onCleanup(t, () => finishRevoke());

  const centerA = await createMockControlHttps(t, {
    clusterId: 'cluster-center-a',
    onSelfRevoke: async (_req, res) => {
      releaseRevoke();
      await revokeGate;
      if (res.writableEnded || res.destroyed) return undefined;
      return sendJsonRes(res, 200, {
        ok: true,
        status: 'revoked',
        nodeId: clientId.nodeId,
        revokedAt: Date.now(),
        saltEpoch: 2,
        reconciledDispatchCount: 0,
        promotedRebindCount: 0,
        affectedBoundCount: 0,
        affectedRoles: [],
      });
    },
  });
  const centerB = await createRealCenter(t, { clusterId: 'cluster-center-b' });
  const codeB = makeFreshPairingCode(centerB);

  writeThinClientConfig(dir, {
    manualUrl: centerA.url,
    expectedPubKeyFp: centerA.identity.pubKeyFp,
    discoveryMode: 'manual',
    remoteDispatchEnabled: false,
  });

  const mcp = startMcpStdioClient(t, {
    dataDir: dir,
    hostId: 'codex',
    extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
  });
  await mcp.init();
  const stateA = await waitUntil(async () => {
    const res = parseToolPayload(await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
    return res.body?.connectionState === 'online' ? res.body : null;
  }, 5000);
  assert.equal(stateA?.centerNodeId, centerA.identity.nodeId);

  const revokePromise = mcp
    .rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } }, 10_000)
    .then(parseToolPayload);
  const arrived = await Promise.race([
    revokeArrived.then(() => 'arrived'),
    revokePromise.then((res) => ({ early: res })),
  ]);
  assert.equal(
    arrived,
    'arrived',
    `expected ui_control_self_revoke to send POST /v1/peers/self-revoke, got early response: ${JSON.stringify(arrived)}`
  );

  const pairB = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_control_pair_accept', params: { pairingCode: codeB } },
    })
  );
  assert.equal(pairB.body?.ok, true);
  assert.equal(pairB.body?.centerNodeId, centerB.identity.nodeId);

  finishRevoke();
  const revOut = await revokePromise;
  assert.equal(revOut.body?.ok, false, `Expected conflict, got: ${JSON.stringify(revOut.body)}`);
  assert.equal(revOut.body?.code, 'PAIRING_CHANGED_CONCURRENTLY');
  assert.equal(revOut.body?.centerRevoked, true);
  assert.equal(revOut.body?.alreadyRevoked, false);

  const savedAfter = loadConfig(path.join(dir, 'config.json'));
  assert.equal(savedAfter.controlClient.manualUrl, centerB.srv.url, 'must preserve Center B manualUrl');
  assert.equal(savedAfter.controlClient.expectedPubKeyFp, centerB.identity.pubKeyFp, 'must preserve Center B pubKeyFp');

  const stateB = await waitUntil(async () => {
    const res = parseToolPayload(await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
    return res.body?.connectionState === 'online' && res.body?.centerNodeId === centerB.identity.nodeId
      ? res.body
      : null;
  }, 5000);
  assert.equal(stateB?.centerNodeId, centerB.identity.nodeId, 'Center B client must stay alive and online');
  await mcp.close();
});

test('MCP stdio regression(#360): cross-window re-pair during slow boot + refresh never revokes Center B or clears B config', async (t) => {
  const dir = makeTmpDir(t, 'gtd-sr-xwin-boot-');
  const clientIdentity = loadOrCreateNodeIdentity(dir);
  let delayHealth = false;
  let markHealthArrived = null;
  const healthArrived = new Promise((resolve) => {
    markHealthArrived = resolve;
  });
  const centerA = await createMockControlHttps(t, {
    clusterId: 'cluster-xwin-a',
    onHealth: async (_req, res) => {
      if (delayHealth) {
        markHealthArrived();
        await new Promise((r) => setTimeout(r, 950));
      }
      if (res.writableEnded || res.destroyed) return undefined;
      return sendJsonRes(res, 200, {
        ok: true,
        proto: 1,
        clusterId: 'cluster-xwin-a',
        centerNodeId: centerA.identity.nodeId,
        controlEpoch: 1,
        saltEpoch: 1,
        instanceBootId: 'boot-xwin-a',
      });
    },
  });
  const centerB = await createRealCenter(t, { clusterId: 'cluster-xwin-b' });
  const codeB = makeFreshPairingCode(centerB);

  writeThinClientConfig(dir, {
    manualUrl: centerA.url,
    expectedPubKeyFp: centerA.identity.pubKeyFp,
    discoveryMode: 'manual',
    remoteDispatchEnabled: false,
  });

  const mcp2 = startMcpStdioClient(t, {
    dataDir: dir,
    hostId: 'codex',
    extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
  });
  await mcp2.init();
  await waitUntil(async () => {
    const res = parseToolPayload(await mcp2.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
    return res.body?.connectionState === 'online' ? res.body : null;
  }, 5000);

  delayHealth = true;
  const mcp1 = startMcpStdioClient(t, {
    dataDir: dir,
    hostId: 'codex',
    extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
  });
  await mcp1.init();
  await healthArrived;

  const revokePromise = mcp1
    .rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } }, 10_000)
    .then(parseToolPayload);

  await new Promise((r) => setTimeout(r, 80));
  const pairB = parseToolPayload(
    await mcp2.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_control_pair_accept', params: { pairingCode: codeB } },
    })
  );
  assert.equal(pairB.body?.ok, true);
  assert.equal(pairB.body?.centerNodeId, centerB.identity.nodeId);

  // Trigger mcp1 refresh to B while mcp1's self-revoke was waiting on A's slow boot
  await mcp1.rpc('tools/call', { name: 'ui_get_state', arguments: {} });

  const revOut = await revokePromise;
  assert.equal(revOut.body?.ok, false, `Expected conflict, got: ${JSON.stringify(revOut.body)}`);
  assert.equal(revOut.body?.code, 'PAIRING_CHANGED_CONCURRENTLY');
  assert.equal(revOut.body?.centerRevoked, false);
  assert.equal(revOut.body?.alreadyRevoked, false);
  assert.equal(centerA.hits(SELF_REVOKE_PATH, 'POST').length, 0, 'Center A must receive 0 self-revoke requests');

  const peerB = centerB.db.conn
    .prepare('SELECT revoked_at FROM trusted_peers WHERE node_id = ?')
    .get(clientIdentity.nodeId);
  assert.equal(peerB?.revoked_at ?? null, null, 'Center B must NOT be revoked');

  const savedAfter = loadConfig(path.join(dir, 'config.json'));
  assert.equal(savedAfter.controlClient.manualUrl, centerB.srv.url);
  assert.equal(savedAfter.controlClient.expectedPubKeyFp, centerB.identity.pubKeyFp);

  const stateB1 = await waitUntil(async () => {
    const res = parseToolPayload(await mcp1.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
    return res.body?.connectionState === 'online' && res.body?.centerNodeId === centerB.identity.nodeId
      ? res.body
      : null;
  }, 5000);
  assert.equal(stateB1?.centerNodeId, centerB.identity.nodeId, 'Center B must remain online in window 1');
  await mcp1.close();
  await mcp2.close();
});

test('MCP stdio regression(#360): cross-window re-pair during slow boot without refresh still blocks pre-POST revoke and keeps worker B intact', async (t) => {
  const dir = makeTmpDir(t, 'gtd-sr-xwin-prepost-');
  const clientIdentity = loadOrCreateNodeIdentity(dir);
  let delayHealth = false;
  let markHealthArrived = null;
  const healthArrived = new Promise((resolve) => {
    markHealthArrived = resolve;
  });
  const centerA = await createMockControlHttps(t, {
    clusterId: 'cluster-prepost-a',
    onHealth: async (_req, res) => {
      if (delayHealth) {
        markHealthArrived();
        await new Promise((r) => setTimeout(r, 450));
      }
      if (res.writableEnded || res.destroyed) return undefined;
      return sendJsonRes(res, 200, {
        ok: true,
        proto: 1,
        clusterId: 'cluster-prepost-a',
        centerNodeId: centerA.identity.nodeId,
        controlEpoch: 1,
        saltEpoch: 1,
        instanceBootId: 'boot-prepost-a',
      });
    },
  });
  const centerB = await createRealCenter(t, { clusterId: 'cluster-prepost-b' });
  const codeB = makeFreshPairingCode(centerB);

  writeThinClientConfig(dir, {
    manualUrl: centerA.url,
    expectedPubKeyFp: centerA.identity.pubKeyFp,
    discoveryMode: 'manual',
    remoteDispatchEnabled: true,
  });

  const mcp2 = startMcpStdioClient(t, {
    dataDir: dir,
    hostId: 'codex',
  });
  await mcp2.init();
  await waitUntil(async () => {
    const res = parseToolPayload(await mcp2.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
    return res.body?.connectionState === 'online' ? res.body : null;
  }, 5000);

  delayHealth = true;
  const mcp1 = startMcpStdioClient(t, {
    dataDir: dir,
    hostId: 'codex',
  });
  await mcp1.init();
  await healthArrived;

  const revokePromise = mcp1
    .rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } }, 10_000)
    .then(parseToolPayload);

  await new Promise((r) => setTimeout(r, 50));
  const pairB = parseToolPayload(
    await mcp2.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_control_pair_accept', params: { pairingCode: codeB } },
    })
  );
  assert.equal(pairB.body?.ok, true);

  // Do NOT call ui_get_state on mcp1; bootA finishes at 450ms and pre-POST check must catch disk B!
  const revOut = await revokePromise;
  assert.equal(revOut.body?.ok, false, `Expected pre-POST conflict, got: ${JSON.stringify(revOut.body)}`);
  assert.equal(revOut.body?.code, 'PAIRING_CHANGED_CONCURRENTLY');
  assert.equal(revOut.body?.centerRevoked, false);
  assert.equal(revOut.body?.alreadyRevoked, false);
  assert.equal(centerA.hits(SELF_REVOKE_PATH, 'POST').length, 0, 'Center A must receive 0 self-revoke requests');

  const peerB = centerB.db.conn
    .prepare('SELECT revoked_at FROM trusted_peers WHERE node_id = ?')
    .get(clientIdentity.nodeId);
  assert.equal(peerB?.revoked_at ?? null, null, 'Center B must NOT be revoked');

  const savedAfter = loadConfig(path.join(dir, 'config.json'));
  assert.equal(savedAfter.controlClient.manualUrl, centerB.srv.url);
  assert.equal(savedAfter.controlClient.expectedPubKeyFp, centerB.identity.pubKeyFp);

  const stateB2 = await waitUntil(async () => {
    const res = parseToolPayload(await mcp2.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
    return res.body?.connectionState === 'online' && res.body?.centerNodeId === centerB.identity.nodeId
      ? res.body
      : null;
  }, 5000);
  assert.equal(stateB2?.centerNodeId, centerB.identity.nodeId);
  const runtimeRow = centerB.db.conn
    .prepare('SELECT status, dispatch_transport FROM host_runtimes WHERE node_id = ?')
    .get(clientIdentity.nodeId);
  assert.equal(runtimeRow?.status, 'online', 'Center B host runtime/worker session must be online');
  assert.equal(runtimeRow?.dispatch_transport, 'cli-session');

  await mcp1.close();
  await mcp2.close();
});

test('MCP stdio regression(#360): cross-window stale window disconnect after other window re-paired B keeps A/B unrevoked and B config intact', async (t) => {
  const dir = makeTmpDir(t, 'gtd-sr-xwin-stale-');
  const clientIdentity = loadOrCreateNodeIdentity(dir);
  const centerA = await createRealCenter(t, { clusterId: 'cluster-stale-a' });
  const centerB = await createRealCenter(t, { clusterId: 'cluster-stale-b' });
  await pairClientToCenter(centerA, clientIdentity, 'Shared Thin Client');
  const codeB = makeFreshPairingCode(centerB);

  writeThinClientConfig(dir, {
    manualUrl: centerA.srv.url,
    expectedPubKeyFp: centerA.identity.pubKeyFp,
    discoveryMode: 'manual',
    remoteDispatchEnabled: false,
  });

  const mcp1 = startMcpStdioClient(t, {
    dataDir: dir,
    hostId: 'codex',
    extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
  });
  const mcp2 = startMcpStdioClient(t, {
    dataDir: dir,
    hostId: 'codex',
    extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
  });
  await mcp1.init();
  await mcp2.init();

  for (const [label, client] of [
    ['mcp1', mcp1],
    ['mcp2', mcp2],
  ]) {
    const st = await waitUntil(async () => {
      const res = parseToolPayload(await client.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
      return res.body?.connectionState === 'online' && res.body?.centerNodeId === centerA.identity.nodeId
        ? res.body
        : null;
    }, 5000);
    assert.equal(st?.centerNodeId, centerA.identity.nodeId, `${label} must connect to Center A`);
  }

  // Window 2 switches shared node to Center B
  const pairB = parseToolPayload(
    await mcp2.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_control_pair_accept', params: { pairingCode: codeB } },
    })
  );
  assert.equal(pairB.body?.ok, true);
  assert.equal(pairB.body?.centerNodeId, centerB.identity.nodeId);

  // Window 1 has NOT refreshed yet and calls disconnect
  const revOut = parseToolPayload(
    await mcp1.rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } })
  );
  assert.equal(revOut.body?.ok, false);
  assert.equal(revOut.body?.code, 'PAIRING_CHANGED_CONCURRENTLY');
  assert.equal(revOut.body?.centerRevoked, false);
  assert.equal(revOut.body?.alreadyRevoked, false);
  assert.notEqual(
    revOut.body?.state?.connectionState,
    'online',
    'conflict reply must not follow/start a new Center B connection inside self-revoke'
  );

  const peerA = centerA.db.conn
    .prepare('SELECT revoked_at FROM trusted_peers WHERE node_id = ?')
    .get(clientIdentity.nodeId);
  const peerB = centerB.db.conn
    .prepare('SELECT revoked_at FROM trusted_peers WHERE node_id = ?')
    .get(clientIdentity.nodeId);
  assert.equal(peerA?.revoked_at ?? null, null, 'Center A must NOT be revoked when disk already moved to B');
  assert.equal(peerB?.revoked_at ?? null, null, 'Center B must NOT be revoked');

  const savedAfter = loadConfig(path.join(dir, 'config.json'));
  assert.equal(savedAfter.controlClient.manualUrl, centerB.srv.url, 'Center B manualUrl must stay intact on disk');
  assert.equal(savedAfter.controlClient.expectedPubKeyFp, centerB.identity.pubKeyFp, 'Center B pubKeyFp must stay intact');

  const stateB2 = await waitUntil(async () => {
    const res = parseToolPayload(await mcp2.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
    return res.body?.connectionState === 'online' && res.body?.centerNodeId === centerB.identity.nodeId
      ? res.body
      : null;
  }, 5000);
  assert.equal(stateB2?.centerNodeId, centerB.identity.nodeId, 'Center B must stay online in window 2');

  await mcp1.close();
  await mcp2.close();
});

test('MCP stdio regression(#360): ui_channel_action rejects ui_control_self_revoke with 0 POST and unchanged config', async (t) => {
  // 1. Online Thin Client rejects ui_channel_action(ui_control_self_revoke)
  const clientDir = makeTmpDir(t, 'gtd-sr-chan-reject-');
  const clientIdentity = loadOrCreateNodeIdentity(clientDir);
  const center = await createRealCenter(t, { clusterId: 'cluster-chan-reject' });
  await pairClientToCenter(center, clientIdentity, 'Channel Reject Client');
  writeThinClientConfig(clientDir, {
    manualUrl: center.srv.url,
    expectedPubKeyFp: center.identity.pubKeyFp,
    discoveryMode: 'manual',
    remoteDispatchEnabled: false,
  });

  const mcp = startMcpStdioClient(t, {
    dataDir: clientDir,
    hostId: 'codex',
    extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
  });
  await mcp.init();
  await waitUntil(async () => {
    const res = parseToolPayload(await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
    return res.body?.connectionState === 'online' ? res.body : null;
  }, 5000);

  const chanRes = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_channel_action',
      arguments: { action: 'ui_control_self_revoke', params: {} },
    })
  );
  assert.equal(chanRes.body?.ok, false, 'ui_channel_action must reject ui_control_self_revoke');
  assert.equal(chanRes.body?.code, 'CONTROL_WRITE_PENDING');

  const peerRow = center.db.conn
    .prepare('SELECT revoked_at FROM trusted_peers WHERE node_id = ?')
    .get(clientIdentity.nodeId);
  assert.equal(peerRow?.revoked_at ?? null, null, 'Center peer must NOT be revoked via ui_channel_action');

  const cfgAfter = loadConfig(path.join(clientDir, 'config.json'));
  assert.equal(cfgAfter.controlClient.manualUrl, center.srv.url);
  assert.equal(cfgAfter.controlClient.expectedPubKeyFp, center.identity.pubKeyFp);
  await mcp.close();

  // 2. Standalone mode also rejects ui_channel_action(ui_control_self_revoke)
  const standaloneDir = makeTmpDir(t, 'gtd-sr-chan-local-');
  saveConfig({ version: 1, dispatchEnabled: false, repos: [], subscriptions: [] }, path.join(standaloneDir, 'config.json'));
  const localMcp = startMcpStdioClient(t, {
    dataDir: standaloneDir,
    hostId: 'codex',
    extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
  });
  await localMcp.init();
  const localChanRpc = await localMcp.rpc('tools/call', {
    name: 'ui_channel_action',
    arguments: { action: 'ui_control_self_revoke', params: {} },
  });
  assert.ok(
    localChanRpc?.error || localChanRpc?.result?.isError,
    'standalone ui_channel_action(ui_control_self_revoke) must be rejected'
  );
  await localMcp.close();
});

test('MCP stdio regression(#360): strict 200+boolean ok, 403-only PEER_REVOKED, and allowlisted revokeErrorCode', async (t) => {
  // Unit check: selfRevokePeer rejects ok:"false" (200) and never retries 500 STALE_CONTROL_EPOCH
  const peerDir = makeTmpDir(t, 'gtd-sr-strict-unit-');
  const peer = loadOrCreateNodeIdentity(peerDir);
  let unitMode = 'str-false';
  let unitPosts = 0;
  let unitSyncs = 0;
  const unitMock = await createMockControlHttps(t, {
    onSelfRevoke: (_req, res) => {
      unitPosts += 1;
      if (unitMode === 'str-false') {
        return sendJsonRes(res, 200, { ok: 'false', code: 'PEER_REVOKED' });
      }
      return sendJsonRes(res, 500, { ok: false, code: 'STALE_CONTROL_EPOCH', error: 'bad 500' });
    },
  });
  const unitMutations = createControlClientMutations({
    identity: peer,
    cleanCenterNodeId: unitMock.identity.nodeId,
    cleanExpectedFp: unitMock.identity.pubKeyFp,
    getEnvelopeEpoch: () => 1,
    getControlEpoch: () => 1,
    requireControlTarget: () => unitMock.url,
    isStopped: () => false,
    getConnectionState: () => 'online',
    getLifecycleEpoch: () => 1,
    resolveHostId: () => 'codex',
    commitMutationState: () => {},
    syncHealthFn: async () => {
      unitSyncs += 1;
      return { controlEpoch: 2 };
    },
  });
  await assert.rejects(
    () => unitMutations.selfRevokePeer({ timeoutMs: 2000 }),
    (err) => err?.status === 200 && err?.code === 'PEER_REVOKED'
  );
  unitMode = '500-stale';
  unitPosts = 0;
  unitSyncs = 0;
  await assert.rejects(
    () => unitMutations.selfRevokePeer({ timeoutMs: 2000 }),
    (err) => err?.status === 500 && err?.code === 'STALE_CONTROL_EPOCH'
  );
  assert.equal(unitPosts, 1, 'HTTP 500 with STALE_CONTROL_EPOCH must not retry');
  assert.equal(unitSyncs, 0);

  // Stdio E2E checks for malformed/spoofed responses
  for (const scenario of [
    {
      name: '500_PEER_REVOKED',
      status: 500,
      body: { ok: false, code: 'PEER_REVOKED', error: `spoofed ${SECRET_TOKEN}` },
      expectedCode: 'SELF_REVOKE_FAILED',
    },
    {
      name: '200_STRING_FALSE',
      status: 200,
      body: { ok: 'false', status: 'revoked', code: 'PEER_REVOKED' },
      expectedCode: 'SELF_REVOKE_FAILED',
    },
    {
      name: '200_STRING_FALSE_NO_CODE',
      status: 200,
      body: { ok: 'false', status: 'revoked' },
      expectedCode: 'SELF_REVOKE_FAILED',
    },
    {
      name: '500_PATH_LIKE_CODE',
      status: 500,
      body: { ok: false, code: '/Users/secret/path/leak', error: 'leak' },
      expectedCode: 'SELF_REVOKE_FAILED',
    },
  ]) {
    const dir = makeTmpDir(t, `gtd-sr-mal-${scenario.name}-`);
    loadOrCreateNodeIdentity(dir);
    const mock = await createMockControlHttps(t, {
      onSelfRevoke: (_req, res) => sendJsonRes(res, scenario.status, scenario.body),
    });
    writeThinClientConfig(dir, { manualUrl: mock.url, expectedPubKeyFp: mock.identity.pubKeyFp });
    const mcp = startMcpStdioClient(t, {
      dataDir: dir,
      hostId: 'codex',
      extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
    });
    await mcp.init();
    await waitUntil(async () => {
      const res = parseToolPayload(await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
      return res.body?.connectionState === 'online' ? res.body : null;
    }, 5000);

    const out = parseToolPayload(
      await mcp.rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } })
    );
    assert.equal(out.body?.ok, true, `${scenario.name} must still disconnect locally`);
    assert.equal(out.body?.centerRevoked, false, `${scenario.name} must NOT report centerRevoked=true`);
    assert.equal(out.body?.alreadyRevoked, false, `${scenario.name} must NOT report alreadyRevoked=true`);
    assert.equal(out.body?.revokeErrorCode, scenario.expectedCode, `${scenario.name} revokeErrorCode mismatch`);
    assertSanitizedChineseWarning(out.body?.warning, {
      extraForbidden: [mock.url, '/Users/secret/path/leak', '/USERS/SECRET/PATH/LEAK'],
    });
    assert.equal(
      JSON.stringify(out.body).includes('/USERS/SECRET/PATH/LEAK'),
      false,
      'arbitrary code must not be echoed in response'
    );
    assert.equal(loadConfig(path.join(dir, 'config.json')).controlClient.manualUrl, '');
    await mcp.close();
  }
});

test('MCP stdio regression(#360): ui_save_config changing registryUrl during in-flight self-revoke still detaches restarted client (0 SSE, 0 heartbeats)', async (t) => {
  const dir = makeTmpDir(t, 'gtd-sr-regurl-');
  loadOrCreateNodeIdentity(dir);
  let releaseRevoke = null;
  const revokeArrived = new Promise((resolve) => {
    releaseRevoke = resolve;
  });
  let finishRevoke = null;
  const revokeGate = new Promise((resolve) => {
    finishRevoke = resolve;
  });
  onCleanup(t, () => finishRevoke());

  const mock = await createMockControlHttps(t, {
    clusterId: 'cluster-regurl',
    onSelfRevoke: async (_req, res) => {
      releaseRevoke();
      await revokeGate;
      if (res.writableEnded || res.destroyed) return undefined;
      return sendJsonRes(res, 500, { ok: false, error: 'boom 500' });
    },
  });

  writeThinClientConfig(dir, {
    manualUrl: mock.url,
    expectedPubKeyFp: mock.identity.pubKeyFp,
    discoveryMode: 'manual',
    registryUrl: 'https://registry-1.example.test',
    remoteDispatchEnabled: false,
  });

  const mcp = startMcpStdioClient(t, {
    dataDir: dir,
    hostId: 'codex',
    extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
  });
  await mcp.init();
  await waitUntil(async () => {
    const res = parseToolPayload(await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
    return res.body?.connectionState === 'online' ? res.body : null;
  }, 5000);
  await waitUntil(
    () => mock.openStreams.size === 1 && mock.hits('/v1/clients/heartbeat', 'POST').length >= 1,
    3000
  );

  const revokePromise = mcp
    .rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } }, 10_000)
    .then(parseToolPayload);
  await revokeArrived;

  const saveOut = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_save_config',
        params: {
          controlClient: {
            discoveryMode: 'manual',
            manualUrl: mock.url,
            expectedPubKeyFp: mock.identity.pubKeyFp,
            registryUrl: 'https://registry-2.example.test',
            remoteDispatchEnabled: false,
          },
        },
      },
    })
  );
  assert.equal(saveOut.body?.ok, true);

  await waitUntil(
    () => mock.hits('/v1/events', 'GET').length >= 2 && mock.openStreams.size === 1,
    5000
  );

  finishRevoke();
  const revOut = await revokePromise;
  assert.equal(revOut.body?.ok, true, `Expected local disconnect, got: ${JSON.stringify(revOut.body)}`);
  assert.equal(revOut.body?.centerRevoked, false);
  assert.equal(revOut.body?.revokeErrorCode, 'SELF_REVOKE_FAILED');

  const savedAfter = loadConfig(path.join(dir, 'config.json'));
  assert.equal(savedAfter.controlClient.manualUrl, '');
  assert.equal(savedAfter.controlClient.expectedPubKeyFp, '');
  assert.equal(savedAfter.controlClient.registryUrl, 'https://registry-2.example.test');

  const closedSse = await waitUntil(() => mock.openStreams.size === 0, 2000);
  assert.equal(closedSse, true, 'restarted Thin Client SSE stream must be closed after local self-revoke cleanup');
  const sseBeforeWait = mock.hits('/v1/events', 'GET').length;
  const hbBeforeWait = mock.hits('/v1/clients/heartbeat', 'POST').length;
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(mock.openStreams.size, 0, 'no SSE stream may remain open after disconnect');
  assert.equal(mock.hits('/v1/events', 'GET').length, sseBeforeWait, 'no new SSE requests after disconnect');
  assert.equal(mock.hits('/v1/clients/heartbeat', 'POST').length, hbBeforeWait, 'no new heartbeats after disconnect');
  await mcp.close();
});

test('MCP stdio regression(#360): HTTP 409 without structured code or with blank code degrades with 1 POST and 0 health refreshes', async (t) => {
  // 1. Unit checks for missing/blank code on HTTP 409
  const peerDir = makeTmpDir(t, 'gtd-sr-409-unit-');
  const peer = loadOrCreateNodeIdentity(peerDir);
  let unitBody = { ok: false, error: 'conflict' };
  let unitPosts = 0;
  let unitSyncs = 0;
  const unitMock = await createMockControlHttps(t, {
    onSelfRevoke: (_req, res) => {
      unitPosts += 1;
      return sendJsonRes(res, 409, unitBody);
    },
  });
  const unitMutations = createControlClientMutations({
    identity: peer,
    cleanCenterNodeId: unitMock.identity.nodeId,
    cleanExpectedFp: unitMock.identity.pubKeyFp,
    getEnvelopeEpoch: () => 1,
    getControlEpoch: () => 1,
    requireControlTarget: () => unitMock.url,
    isStopped: () => false,
    getConnectionState: () => 'online',
    getLifecycleEpoch: () => 1,
    resolveHostId: () => 'codex',
    commitMutationState: () => {},
    syncHealthFn: async () => {
      unitSyncs += 1;
      return { controlEpoch: 2 };
    },
  });
  for (const body of [
    { ok: false, error: 'conflict' },
    { ok: false, code: '   ', error: 'conflict' },
  ]) {
    unitBody = body;
    unitPosts = 0;
    unitSyncs = 0;
    await assert.rejects(
      () => unitMutations.selfRevokePeer({ timeoutMs: 2000 }),
      (err) => err?.status === 409 && err?.code === 'SELF_REVOKE_FAILED'
    );
    assert.equal(unitPosts, 1, 'HTTP 409 without explicit STALE_CONTROL_EPOCH must send 1 POST');
    assert.equal(unitSyncs, 0, 'HTTP 409 without explicit STALE_CONTROL_EPOCH must trigger 0 health refreshes');
  }

  // 2. Stdio E2E check against HTTPS fixture returning 409 { ok: false, error: "conflict" }
  const dir = makeTmpDir(t, 'gtd-sr-409-e2e-');
  loadOrCreateNodeIdentity(dir);
  const mock = await createMockControlHttps(t, {
    onSelfRevoke: (_req, res) => sendJsonRes(res, 409, { ok: false, error: 'conflict' }),
  });
  writeThinClientConfig(dir, { manualUrl: mock.url, expectedPubKeyFp: mock.identity.pubKeyFp });
  const mcp = startMcpStdioClient(t, {
    dataDir: dir,
    hostId: 'codex',
    extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
  });
  await mcp.init();
  await waitUntil(async () => {
    const res = parseToolPayload(await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
    return res.body?.connectionState === 'online' ? res.body : null;
  }, 5000);

  const healthHitsBefore = mock.hits('/v1/health', 'GET').length;
  const out = parseToolPayload(
    await mcp.rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } })
  );
  assert.equal(out.body?.ok, true);
  assert.equal(out.body?.centerRevoked, false);
  assert.equal(out.body?.alreadyRevoked, false);
  assert.equal(out.body?.revokeErrorCode, 'SELF_REVOKE_FAILED');
  assertSanitizedChineseWarning(out.body?.warning, { extraForbidden: [mock.url] });
  assert.equal(mock.hits(SELF_REVOKE_PATH, 'POST').length, 1, '409 without code must send exactly 1 POST');
  assert.equal(mock.hits('/v1/health', 'GET').length, healthHitsBefore, '409 without code must trigger 0 health refreshes');
  assert.equal(loadConfig(path.join(dir, 'config.json')).controlClient.manualUrl, '');
  await mcp.close();
});

test('MCP stdio regression(#360): cross-window re-pair to B while health refresh hangs after 409 STALE_CONTROL_EPOCH aborts retry (1 POST to A, B unrevoked)', async (t) => {
  const dir = makeTmpDir(t, 'gtd-sr-refresh-repair-');
  const clientIdentity = loadOrCreateNodeIdentity(dir);
  let hangNextHealth = false;
  let markHealthArrived = null;
  const healthArrived = new Promise((resolve) => {
    markHealthArrived = resolve;
  });
  let releaseHealth = null;
  const healthGate = new Promise((resolve) => {
    releaseHealth = resolve;
  });
  onCleanup(t, () => releaseHealth());

  let epoch = 1;
  const centerA = await createMockControlHttps(t, {
    clusterId: 'cluster-refresh-a',
    getEpoch: () => epoch,
    onHealth: async (_req, res) => {
      if (hangNextHealth) {
        hangNextHealth = false;
        markHealthArrived();
        await healthGate;
        epoch = 2;
      }
      if (res.writableEnded || res.destroyed) return undefined;
      return sendJsonRes(res, 200, {
        ok: true,
        proto: 1,
        clusterId: 'cluster-refresh-a',
        centerNodeId: centerA.identity.nodeId,
        controlEpoch: epoch,
        saltEpoch: 1,
        instanceBootId: 'boot-refresh-a',
      });
    },
    onSelfRevoke: (_req, res) => {
      hangNextHealth = true;
      return sendJsonRes(res, 409, { ok: false, code: 'STALE_CONTROL_EPOCH', error: 'epoch stale' });
    },
  });
  const centerB = await createRealCenter(t, { clusterId: 'cluster-refresh-b' });
  const codeB = makeFreshPairingCode(centerB);

  writeThinClientConfig(dir, {
    manualUrl: centerA.url,
    expectedPubKeyFp: centerA.identity.pubKeyFp,
    discoveryMode: 'manual',
    remoteDispatchEnabled: false,
  });

  const mcp1 = startMcpStdioClient(t, {
    dataDir: dir,
    hostId: 'codex',
    extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
  });
  const mcp2 = startMcpStdioClient(t, {
    dataDir: dir,
    hostId: 'codex',
    extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
  });
  await mcp1.init();
  await mcp2.init();

  await waitUntil(async () => {
    const res = parseToolPayload(await mcp1.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
    return res.body?.connectionState === 'online' ? res.body : null;
  }, 5000);

  const revokePromise = mcp1
    .rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } }, 10_000)
    .then(parseToolPayload);
  await healthArrived;

  // Window 2 re-pairs disk to Center B while Window 1 is suspended on Center A /v1/health
  const pairB = parseToolPayload(
    await mcp2.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_control_pair_accept', params: { pairingCode: codeB } },
    })
  );
  assert.equal(pairB.body?.ok, true);
  assert.equal(pairB.body?.centerNodeId, centerB.identity.nodeId);
  const diskWhileHung = loadConfig(path.join(dir, 'config.json'));
  assert.equal(diskWhileHung.controlClient.manualUrl, centerB.srv.url);
  assert.equal(diskWhileHung.controlClient.expectedPubKeyFp, centerB.identity.pubKeyFp);

  // Release Center A /v1/health; Window 1 must abort retry and report PAIRING_CHANGED_CONCURRENTLY
  releaseHealth();
  const revOut = await revokePromise;
  assert.equal(revOut.body?.ok, false, `Expected PAIRING_CHANGED_CONCURRENTLY, got: ${JSON.stringify(revOut.body)}`);
  assert.equal(revOut.body?.code, 'PAIRING_CHANGED_CONCURRENTLY');
  assert.equal(revOut.body?.centerRevoked, false);
  assert.equal(revOut.body?.alreadyRevoked, false);
  assert.equal(
    centerA.hits(SELF_REVOKE_PATH, 'POST').length,
    1,
    'Center A must receive total 1 self-revoke POST (0 retry POST after re-pair to B)'
  );

  const peerB = centerB.db.conn
    .prepare('SELECT revoked_at FROM trusted_peers WHERE node_id = ?')
    .get(clientIdentity.nodeId);
  assert.equal(peerB?.revoked_at ?? null, null, 'Center B must NOT be revoked');

  const savedAfter = loadConfig(path.join(dir, 'config.json'));
  assert.equal(savedAfter.controlClient.manualUrl, centerB.srv.url);
  assert.equal(savedAfter.controlClient.expectedPubKeyFp, centerB.identity.pubKeyFp);

  const stateB2 = await waitUntil(async () => {
    const res = parseToolPayload(await mcp2.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
    return res.body?.connectionState === 'online' && res.body?.centerNodeId === centerB.identity.nodeId
      ? res.body
      : null;
  }, 5000);
  assert.equal(stateB2?.centerNodeId, centerB.identity.nodeId, 'Center B must remain online in window 2');

  await mcp1.close();
  await mcp2.close();
});

test('MCP stdio regression(#360): re-pair during 409 STALE_CONTROL_EPOCH health refresh restores online remote worker (claims subsequent dispatch_queued, skips restore if offline)', async (t) => {
  // 1. Online original instance: worker is restored and claims subsequent dispatch_queued SSE event
  {
    const dir = makeTmpDir(t, 'gtd-sr-refresh-worker-');
    const clientIdentity = loadOrCreateNodeIdentity(dir);
    let hangNextHealth = false;
    let markHealthArrived = null;
    const healthArrived = new Promise((resolve) => {
      markHealthArrived = resolve;
    });
    let releaseHealth = null;
    const healthGate = new Promise((resolve) => {
      releaseHealth = resolve;
    });
    onCleanup(t, () => releaseHealth());

    let epoch = 1;
    const centerA = await createMockControlHttps(t, {
      clusterId: 'cluster-refresh-wrk-a',
      getEpoch: () => epoch,
      onHealth: async (_req, res) => {
        if (hangNextHealth) {
          hangNextHealth = false;
          markHealthArrived();
          await healthGate;
          epoch = 2;
        }
        if (res.writableEnded || res.destroyed) return undefined;
        return sendJsonRes(res, 200, {
          ok: true,
          proto: 1,
          clusterId: 'cluster-refresh-wrk-a',
          centerNodeId: centerA.identity.nodeId,
          controlEpoch: epoch,
          saltEpoch: 1,
          instanceBootId: 'boot-refresh-wrk-a',
        });
      },
      onSelfRevoke: (_req, res) => {
        hangNextHealth = true;
        return sendJsonRes(res, 409, { ok: false, code: 'STALE_CONTROL_EPOCH', error: 'epoch stale' });
      },
    });
    const centerB = await createRealCenter(t, { clusterId: 'cluster-refresh-wrk-b' });
    const codeB = makeFreshPairingCode(centerB);

    writeThinClientConfig(dir, {
      manualUrl: centerA.url,
      expectedPubKeyFp: centerA.identity.pubKeyFp,
      discoveryMode: 'manual',
      remoteDispatchEnabled: true,
    });

    const mcp1 = startMcpStdioClient(t, {
      dataDir: dir,
      hostId: 'codex',
      extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '0' },
    });
    await mcp1.init();

    await waitUntil(async () => {
      const res = parseToolPayload(await mcp1.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
      return res.body?.connectionState === 'online' ? res.body : null;
    }, 5000);
    await waitUntil(() => centerA.openStreams.size === 1, 3000);

    const pushDispatchQueued = (seq) => {
      const streams = [...centerA.openStreams];
      assert.ok(streams.length >= 1, 'Center A must keep an open SSE stream on Window 1');
      const payload = `id: ${seq}\nevent: dispatch_queued\ndata: ${JSON.stringify({
        seq,
        targetNodeId: clientIdentity.nodeId,
        targetHostId: 'codex',
        routeMode: 'per-role',
        scopeKey: SCOPE_ALPHA,
      })}\n\n`;
      for (const stream of streams) {
        if (!stream.writableEnded && !stream.destroyed) {
          stream.write(payload);
        }
      }
    };

    pushDispatchQueued(1);
    const firstClaimSeen = await waitUntil(
      () => centerA.hits('/v1/dispatches/claim', 'POST').length >= 1,
      3000
    );
    assert.equal(firstClaimSeen, true, 'initial dispatch_queued must trigger 1st claim');
    const claimsBeforeRevoke = centerA.hits('/v1/dispatches/claim', 'POST').length;

    const mcp2 = startMcpStdioClient(t, {
      dataDir: dir,
      hostId: 'codex',
      extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
    });
    await mcp2.init();
    await waitUntil(async () => {
      const res = parseToolPayload(await mcp2.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
      return res.body?.connectionState === 'online' ? res.body : null;
    }, 5000);

    const revokePromise = mcp1
      .rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } }, 10_000)
      .then(parseToolPayload);
    await healthArrived;

    const pairB = parseToolPayload(
      await mcp2.rpc('tools/call', {
        name: 'ui_action',
        arguments: { action: 'ui_control_pair_accept', params: { pairingCode: codeB } },
      })
    );
    assert.equal(pairB.body?.ok, true);
    assert.equal(pairB.body?.centerNodeId, centerB.identity.nodeId);

    releaseHealth();
    const revOut = await revokePromise;
    assert.equal(revOut.body?.ok, false, `Expected PAIRING_CHANGED_CONCURRENTLY, got: ${JSON.stringify(revOut.body)}`);
    assert.equal(revOut.body?.code, 'PAIRING_CHANGED_CONCURRENTLY');
    assert.equal(centerA.hits(SELF_REVOKE_PATH, 'POST').length, 1, 'Center A must receive exactly 1 self-revoke POST');

    // Original Window 1 client is still online on Center A; its restored worker must claim the next SSE dispatch_queued
    pushDispatchQueued(2);
    const restoredClaimSeen = await waitUntil(
      () => centerA.hits('/v1/dispatches/claim', 'POST').length >= claimsBeforeRevoke + 1,
      3000
    );
    assert.equal(
      restoredClaimSeen,
      true,
      'restored worker on still-online Window 1 client must claim subsequent dispatch_queued'
    );

    const peerB = centerB.db.conn
      .prepare('SELECT revoked_at FROM trusted_peers WHERE node_id = ?')
      .get(clientIdentity.nodeId);
    assert.equal(peerB?.revoked_at ?? null, null, 'Center B must NOT be revoked');
    const savedAfter = loadConfig(path.join(dir, 'config.json'));
    assert.equal(savedAfter.controlClient.manualUrl, centerB.srv.url);
    assert.equal(savedAfter.controlClient.expectedPubKeyFp, centerB.identity.pubKeyFp);

    await mcp1.close();
    await mcp2.close();
  }

  // 2. Offline original instance: if Center A goes offline before health completes, worker must NOT be restored
  {
    const dir = makeTmpDir(t, 'gtd-sr-refresh-offline-wrk-');
    const clientIdentity = loadOrCreateNodeIdentity(dir);
    let hangNextHealth = false;
    let failHealthOffline = false;
    let markHealthArrived = null;
    const healthArrived = new Promise((resolve) => {
      markHealthArrived = resolve;
    });
    let releaseHealth = null;
    const healthGate = new Promise((resolve) => {
      releaseHealth = resolve;
    });
    onCleanup(t, () => releaseHealth());

    const centerA = await createMockControlHttps(t, {
      clusterId: 'cluster-refresh-off-a',
      onHealth: async (_req, res) => {
        if (hangNextHealth) {
          hangNextHealth = false;
          markHealthArrived();
          await healthGate;
        }
        if (res.writableEnded || res.destroyed) return undefined;
        if (failHealthOffline) {
          return sendJsonRes(res, 503, { ok: false, code: 'CONTROL_OFFLINE', error: 'offline' });
        }
        return sendJsonRes(res, 200, {
          ok: true,
          proto: 1,
          clusterId: 'cluster-refresh-off-a',
          centerNodeId: centerA.identity.nodeId,
          controlEpoch: 1,
          saltEpoch: 1,
          instanceBootId: 'boot-refresh-off-a',
        });
      },
      onHeartbeat: (_req, res) => {
        if (failHealthOffline) {
          return sendJsonRes(res, 503, { ok: false, code: 'CONTROL_OFFLINE', error: 'offline' });
        }
        return sendJsonRes(res, 200, {
          ok: true,
          runtime: { nodeId: clientIdentity.nodeId, hostId: 'codex', status: 'online' },
        });
      },
      onSelfRevoke: (_req, res) => {
        hangNextHealth = true;
        return sendJsonRes(res, 409, { ok: false, code: 'STALE_CONTROL_EPOCH', error: 'epoch stale' });
      },
    });
    const centerB = await createRealCenter(t, { clusterId: 'cluster-refresh-off-b' });
    const codeB = makeFreshPairingCode(centerB);

    writeThinClientConfig(dir, {
      manualUrl: centerA.url,
      expectedPubKeyFp: centerA.identity.pubKeyFp,
      discoveryMode: 'manual',
      remoteDispatchEnabled: true,
    });

    const mcp1 = startMcpStdioClient(t, {
      dataDir: dir,
      hostId: 'codex',
      extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '0' },
    });
    const mcp2 = startMcpStdioClient(t, {
      dataDir: dir,
      hostId: 'codex',
      extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
    });
    await mcp1.init();
    await mcp2.init();

    await waitUntil(async () => {
      const res = parseToolPayload(await mcp1.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
      return res.body?.connectionState === 'online' ? res.body : null;
    }, 5000);
    await waitUntil(async () => {
      const res = parseToolPayload(await mcp2.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
      return res.body?.connectionState === 'online' ? res.body : null;
    }, 5000);
    await waitUntil(() => centerA.openStreams.size >= 1, 3000);

    const revokePromise = mcp1
      .rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } }, 10_000)
      .then(parseToolPayload);
    await healthArrived;

    const pairB = parseToolPayload(
      await mcp2.rpc('tools/call', {
        name: 'ui_action',
        arguments: { action: 'ui_control_pair_accept', params: { pairingCode: codeB } },
      })
    );
    assert.equal(pairB.body?.ok, true);

    // Drop Center A streams and make health/heartbeat fail so Window 1 client transitions offline before revoke completes
    failHealthOffline = true;
    centerA.closeStreams();
    await waitUntil(async () => {
      const res = parseToolPayload(await mcp1.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
      return res.body?.connectionState !== 'online' ? res.body : null;
    }, 4000).catch(() => null);
    releaseHealth();

    const revOut = await revokePromise;
    assert.equal(revOut.body?.ok, false);
    assert.equal(revOut.body?.code, 'PAIRING_CHANGED_CONCURRENTLY');
    assert.equal(centerA.hits(SELF_REVOKE_PATH, 'POST').length, 1);

    const claimsAtEnd = centerA.hits('/v1/dispatches/claim', 'POST').length;
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(
      centerA.hits('/v1/dispatches/claim', 'POST').length,
      claimsAtEnd,
      'offline original instance must NOT restore worker or issue claims'
    );
    const peerB = centerB.db.conn
      .prepare('SELECT revoked_at FROM trusted_peers WHERE node_id = ?')
      .get(clientIdentity.nodeId);
    assert.equal(peerB?.revoked_at ?? null, null, 'Center B must remain unrevoked');

    await mcp1.close();
    await mcp2.close();
  }
});

test('MCP stdio regression(#360): remote HTTP 500 or 200 carrying PAIRING_CHANGED_CONCURRENTLY degrades honestly and disconnects locally', async (t) => {
  for (const scenario of [
    {
      name: '500_PAIRING_CHANGED_CONCURRENTLY',
      status: 500,
      body: { ok: false, code: 'PAIRING_CHANGED_CONCURRENTLY', error: `spoofed ${SECRET_URL}` },
    },
    {
      name: '200_PAIRING_CHANGED_CONCURRENTLY',
      status: 200,
      body: { ok: false, code: 'PAIRING_CHANGED_CONCURRENTLY', status: 'revoked' },
    },
  ]) {
    const dir = makeTmpDir(t, `gtd-sr-spoof-pcc-${scenario.name}-`);
    const clientIdentity = loadOrCreateNodeIdentity(dir);
    const mock = await createMockControlHttps(t, {
      onSelfRevoke: (_req, res) => sendJsonRes(res, scenario.status, scenario.body),
    });
    writeThinClientConfig(dir, {
      manualUrl: mock.url,
      expectedPubKeyFp: mock.identity.pubKeyFp,
      discoveryMode: 'manual',
      remoteDispatchEnabled: true,
    });

    const mcp = startMcpStdioClient(t, {
      dataDir: dir,
      hostId: 'codex',
      extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '0' },
    });
    await mcp.init();
    await waitUntil(async () => {
      const res = parseToolPayload(await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
      return res.body?.connectionState === 'online' ? res.body : null;
    }, 5000);
    await waitUntil(() => mock.openStreams.size === 1, 3000);

    const stream = [...mock.openStreams][0];
    stream.write(
      `id: 1\nevent: dispatch_queued\ndata: ${JSON.stringify({
        seq: 1,
        targetNodeId: clientIdentity.nodeId,
        targetHostId: 'codex',
        routeMode: 'per-role',
        scopeKey: SCOPE_ALPHA,
      })}\n\n`
    );
    const initialClaim = await waitUntil(() => mock.hits('/v1/dispatches/claim', 'POST').length >= 1, 3000);
    assert.equal(initialClaim, true, `${scenario.name}: initial dispatch_queued must trigger claim`);

    const out = parseToolPayload(
      await mcp.rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } })
    );
    assert.equal(out.body?.ok, true, `${scenario.name} must disconnect locally instead of treating remote code as local conflict`);
    assert.equal(out.body?.centerRevoked, false);
    assert.equal(out.body?.alreadyRevoked, false);
    assert.equal(out.body?.revokeErrorCode, 'SELF_REVOKE_FAILED');
    assert.notEqual(out.body?.code, 'PAIRING_CHANGED_CONCURRENTLY');
    assertSanitizedChineseWarning(out.body?.warning, { extraForbidden: [mock.url, SECRET_URL] });

    const saved = loadConfig(path.join(dir, 'config.json'));
    assert.equal(saved.controlClient.manualUrl, '');
    assert.equal(saved.controlClient.expectedPubKeyFp, '');

    const sseClosed = await waitUntil(() => mock.openStreams.size === 0, 2000);
    assert.equal(sseClosed, true, `${scenario.name} must close SSE stream after local disconnect`);
    const claimsAfter = mock.hits('/v1/dispatches/claim', 'POST').length;
    const hbAfter = mock.hits('/v1/clients/heartbeat', 'POST').length;
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(mock.hits('/v1/dispatches/claim', 'POST').length, claimsAfter, 'worker must stay stopped');
    assert.equal(mock.hits('/v1/clients/heartbeat', 'POST').length, hbAfter, 'heartbeats must stay stopped');

    await mcp.close();
  }
});

test('MCP stdio regression(#369) AC-1: online self-revoke closes legacy dispatchEnabled=true, reports localDispatchDisabled=true, and preserves local config & dispatch.db', async (t) => {
  const clientDir = makeTmpDir(t, 'gtd-sr369-ac1-');
  const clientIdentity = loadOrCreateNodeIdentity(clientDir);
  const sentinelPeer = loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-sr369-sentinel-'));
  const localDbPath = path.join(clientDir, 'dispatch.db');
  const localDb = new DispatchDb(localDbPath);
  localDb.initOrGetClusterState({ clusterId: 'cluster-local-sentinel', centerNodeId: clientIdentity.nodeId });
  localDb.conn
    .prepare(
      `INSERT INTO trusted_peers (node_id, pub_key_pem, pub_key_fp, display_name, cluster_id, locality, paired_at, revoked_at)
       VALUES (?, ?, ?, 'Local Sentinel Peer', 'cluster-local-sentinel', 'local', ?, NULL)`
    )
    .run(sentinelPeer.nodeId, sentinelPeer.pubKeyPem, sentinelPeer.pubKeyFp, Date.now());
  localDb.close();

  const center = await createRealCenter(t, { clusterId: 'cluster-sr-e2e' });
  await pairClientToCenter(center, clientIdentity, 'Legacy Dispatch Client');

  const localRepos = [
    {
      scopeKey: SCOPE_ALPHA,
      gitHost: 'github.com',
      accountId: 'default',
      repo: 'acme/alpha',
      localPath: SECRET_LOCAL_PATH,
    },
  ];
  const localSubs = [
    {
      id: 'sub-sr369-keep',
      scopeKey: SCOPE_ALPHA,
      repo: 'acme/alpha',
      unit: 'Worker-Local',
      role: 'worker',
      routeMode: 'ephemeral',
    },
  ];
  writeThinClientConfig(clientDir, {
    manualUrl: center.srv.url,
    expectedPubKeyFp: center.identity.pubKeyFp,
    discoveryMode: 'manual',
    registryUrl: 'https://registry.example.test',
    remoteDispatchEnabled: false,
    scopeMappings: BASE_SCOPE_MAPPINGS,
    dispatchEnabled: true,
    repos: localRepos,
    subscriptions: localSubs,
  });

  const mcp = startMcpStdioClient(t, {
    dataDir: clientDir,
    hostId: 'codex',
    extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
  });
  await mcp.init();
  await waitUntil(async () => {
    const res = parseToolPayload(await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
    return res.body?.connectionState === 'online' ? res.body : null;
  }, 5000);

  const revRes = parseToolPayload(
    await mcp.rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } })
  );
  assert.equal(revRes.body?.ok, true);
  assert.equal(revRes.body?.centerRevoked, true);
  assert.equal(revRes.body?.alreadyRevoked, false);
  assert.equal(revRes.body?.localDispatchDisabled, true, 'must return strict localDispatchDisabled=true when closing legacy dispatchEnabled');
  assert.equal(revRes.body?.state?.config?.dispatchEnabled, false, 'returned state must reflect dispatchEnabled=false');

  const savedAfter = loadConfig(path.join(clientDir, 'config.json'));
  assert.equal(savedAfter.dispatchEnabled, false, 'persisted config.json must clear legacy dispatchEnabled to false');
  assert.equal(savedAfter.controlClient.manualUrl, '');
  assert.equal(savedAfter.controlClient.expectedPubKeyFp, '');
  assert.equal(savedAfter.controlClient.discoveryMode, 'manual');
  assert.equal(savedAfter.controlClient.registryUrl, 'https://registry.example.test');
  assert.equal(savedAfter.controlClient.remoteDispatchEnabled, false);
  assert.deepEqual(savedAfter.controlClient.scopeMappings, BASE_SCOPE_MAPPINGS);
  assert.equal(savedAfter.subscriptions.length, 1, 'local subscriptions must be preserved');
  assert.equal(savedAfter.subscriptions[0].id, 'sub-sr369-keep');

  assert.equal(fs.existsSync(localDbPath), true, 'local dispatch.db must be preserved');
  const checkDb = new DispatchDb(localDbPath);
  onCleanup(t, () => checkDb.close());
  const peers = checkDb.listTrustedPeers();
  assert.equal(peers.length, 1, 'local dispatch.db rows must be preserved');
  assert.equal(peers[0].nodeId, sentinelPeer.nodeId);

  await mcp.close();
});

test('MCP stdio regression(#369) AC-2: offline and degraded self-revoke paths close legacy dispatchEnabled=true and report localDispatchDisabled=true', async (t) => {
  // 1. Online 403 PEER_REVOKED race
  {
    const dir = makeTmpDir(t, 'gtd-sr369-ac2-403-');
    loadOrCreateNodeIdentity(dir);
    const mock = await createMockControlHttps(t, {
      onSelfRevoke: (_req, res) => sendJsonRes(res, 403, { ok: false, code: 'PEER_REVOKED', error: 'already revoked' }),
    });
    writeThinClientConfig(dir, {
      manualUrl: mock.url,
      expectedPubKeyFp: mock.identity.pubKeyFp,
      dispatchEnabled: true,
    });
    const mcp = startMcpStdioClient(t, {
      dataDir: dir,
      hostId: 'codex',
      extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
    });
    await mcp.init();
    await waitUntil(async () => {
      const res = parseToolPayload(await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
      return res.body?.connectionState === 'online' ? res.body : null;
    }, 5000);
    const out = parseToolPayload(
      await mcp.rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } })
    );
    assert.equal(out.body?.ok, true);
    assert.equal(out.body?.centerRevoked, true);
    assert.equal(out.body?.alreadyRevoked, true);
    assert.equal(out.body?.localDispatchDisabled, true);
    assert.equal(loadConfig(path.join(dir, 'config.json')).dispatchEnabled, false);
    assert.equal(loadConfig(path.join(dir, 'config.json')).controlClient.manualUrl, '');
    await mcp.close();
  }

  // 2. Offline PEER_REVOKED via real Center revocation closing SSE
  {
    const dir = makeTmpDir(t, 'gtd-sr369-ac2-offrev-');
    const clientId = loadOrCreateNodeIdentity(dir);
    const center = await createRealCenter(t, { clusterId: 'cluster-sr369-offrev' });
    await pairClientToCenter(center, clientId, 'Offline Revoked Legacy Client');
    writeThinClientConfig(dir, {
      manualUrl: center.srv.url,
      expectedPubKeyFp: center.identity.pubKeyFp,
      dispatchEnabled: true,
    });
    const mcp = startMcpStdioClient(t, {
      dataDir: dir,
      hostId: 'codex',
      extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
    });
    await mcp.init();
    await waitUntil(async () => {
      const res = parseToolPayload(await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
      return res.body?.connectionState === 'online' ? res.body : null;
    }, 5000);
    center.db.revokePeerAndRotateSalt(clientId.nodeId);
    center.srv.events.closePeer(clientId.nodeId, 'PEER_REVOKED');
    await waitUntil(async () => {
      const res = parseToolPayload(await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
      return res.body?.connectionState === 'control_offline' && res.body?.offlineReason === 'PEER_REVOKED'
        ? res.body
        : null;
    }, 5000);
    const out = parseToolPayload(
      await mcp.rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } })
    );
    assert.equal(out.body?.ok, true);
    assert.equal(out.body?.centerRevoked, true);
    assert.equal(out.body?.alreadyRevoked, true);
    assert.equal(out.body?.localDispatchDisabled, true);
    assert.equal(loadConfig(path.join(dir, 'config.json')).dispatchEnabled, false);
    assert.equal(loadConfig(path.join(dir, 'config.json')).controlClient.expectedPubKeyFp, '');
    await mcp.close();
  }

  // 3. Offline SALT_EPOCH_MISMATCH degrade
  {
    const dir = makeTmpDir(t, 'gtd-sr369-ac2-salt-');
    loadOrCreateNodeIdentity(dir);
    const mock = await createMockControlHttps(t, {
      onEvents: (_req, res) => sendJsonRes(res, 403, { ok: false, code: 'SALT_EPOCH_MISMATCH', error: 'salt mismatch' }),
    });
    writeThinClientConfig(dir, {
      manualUrl: mock.url,
      expectedPubKeyFp: mock.identity.pubKeyFp,
      dispatchEnabled: true,
    });
    const mcp = startMcpStdioClient(t, {
      dataDir: dir,
      hostId: 'codex',
      extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
    });
    await mcp.init();
    await waitUntil(async () => {
      const res = parseToolPayload(await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
      return res.body?.connectionState === 'control_offline' && res.body?.offlineReason === 'SALT_EPOCH_MISMATCH'
        ? res.body
        : null;
    }, 5000);
    const out = parseToolPayload(
      await mcp.rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } })
    );
    assert.equal(out.body?.ok, true);
    assert.equal(out.body?.centerRevoked, false);
    assert.equal(out.body?.alreadyRevoked, false);
    assert.equal(out.body?.revokeErrorCode, 'SALT_EPOCH_MISMATCH');
    assert.equal(out.body?.localDispatchDisabled, true);
    assert.equal(loadConfig(path.join(dir, 'config.json')).dispatchEnabled, false);
    assert.equal(loadConfig(path.join(dir, 'config.json')).controlClient.manualUrl, '');
    await mcp.close();
  }

  // 4. Online guard / server error degrades (CONTROL_FENCED, HTTP 500)
  for (const scenario of [
    {
      name: 'CONTROL_FENCED',
      status: 409,
      body: { ok: false, code: 'CONTROL_FENCED', error: 'fenced' },
      expectedCode: 'CONTROL_FENCED',
    },
    {
      name: 'HTTP_500',
      status: 500,
      body: { ok: false, error: 'boom' },
      expectedCode: 'SELF_REVOKE_FAILED',
    },
  ]) {
    const dir = makeTmpDir(t, `gtd-sr369-ac2-${scenario.name}-`);
    loadOrCreateNodeIdentity(dir);
    const mock = await createMockControlHttps(t, {
      onSelfRevoke: (_req, res) => sendJsonRes(res, scenario.status, scenario.body),
    });
    writeThinClientConfig(dir, {
      manualUrl: mock.url,
      expectedPubKeyFp: mock.identity.pubKeyFp,
      dispatchEnabled: true,
    });
    const mcp = startMcpStdioClient(t, {
      dataDir: dir,
      hostId: 'codex',
      extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
    });
    await mcp.init();
    await waitUntil(async () => {
      const res = parseToolPayload(await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
      return res.body?.connectionState === 'online' ? res.body : null;
    }, 5000);
    const out = parseToolPayload(
      await mcp.rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } })
    );
    assert.equal(out.body?.ok, true, `${scenario.name} must disconnect locally`);
    assert.equal(out.body?.centerRevoked, false);
    assert.equal(out.body?.alreadyRevoked, false);
    assert.equal(out.body?.revokeErrorCode, scenario.expectedCode);
    assert.equal(out.body?.localDispatchDisabled, true, `${scenario.name} must report localDispatchDisabled=true`);
    assert.equal(loadConfig(path.join(dir, 'config.json')).dispatchEnabled, false);
    assert.equal(loadConfig(path.join(dir, 'config.json')).controlClient.manualUrl, '');
    await mcp.close();
  }

  // 5. Cold-start offline (CONTROL_OFFLINE)
  {
    const dir = makeTmpDir(t, 'gtd-sr369-ac2-cold-');
    const mock = await createMockControlHttps(t);
    saveConfig({ version: 1, dispatchEnabled: false, repos: [], subscriptions: [] }, path.join(dir, 'config.json'));
    const mcp = startMcpStdioClient(t, {
      dataDir: dir,
      hostId: 'antigravity',
      extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
    });
    await mcp.init();
    writeThinClientConfig(dir, {
      manualUrl: mock.url,
      expectedPubKeyFp: mock.identity.pubKeyFp,
      discoveryMode: 'manual',
      dispatchEnabled: true,
    });
    const out = parseToolPayload(
      await mcp.rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } })
    );
    assert.equal(out.body?.ok, true);
    assert.equal(out.body?.centerRevoked, false);
    assert.equal(out.body?.alreadyRevoked, false);
    assert.equal(out.body?.revokeErrorCode, 'CONTROL_OFFLINE');
    assert.equal(out.body?.localDispatchDisabled, true);
    assert.equal(loadConfig(path.join(dir, 'config.json')).dispatchEnabled, false);
    assert.equal(loadConfig(path.join(dir, 'config.json')).controlClient.manualUrl, '');
    await mcp.close();
  }
});

test('MCP stdio regression(#369) AC-3: PAIRING_CHANGED_CONCURRENTLY and alreadyLocal (main + fallback) keep dispatchEnabled=true and omit localDispatchDisabled', async (t) => {
  // 1. Concurrent re-pair conflict (clearedLocal === false)
  {
    const dir = makeTmpDir(t, 'gtd-sr369-ac3-pcc-');
    const clientId = loadOrCreateNodeIdentity(dir);
    let releaseRevoke = null;
    const revokeArrived = new Promise((resolve) => {
      releaseRevoke = resolve;
    });
    let finishRevoke = null;
    const revokeGate = new Promise((resolve) => {
      finishRevoke = resolve;
    });
    onCleanup(t, () => finishRevoke());

    const centerA = await createMockControlHttps(t, {
      clusterId: 'cluster-sr369-a',
      onSelfRevoke: async (_req, res) => {
        releaseRevoke();
        await revokeGate;
        if (res.writableEnded || res.destroyed) return undefined;
        return sendJsonRes(res, 200, {
          ok: true,
          status: 'revoked',
          nodeId: clientId.nodeId,
          revokedAt: Date.now(),
          saltEpoch: 2,
          reconciledDispatchCount: 0,
          promotedRebindCount: 0,
          affectedBoundCount: 0,
          affectedRoles: [],
        });
      },
    });
    const centerB = await createRealCenter(t, { clusterId: 'cluster-sr369-b' });
    const codeB = makeFreshPairingCode(centerB);

    writeThinClientConfig(dir, {
      manualUrl: centerA.url,
      expectedPubKeyFp: centerA.identity.pubKeyFp,
      discoveryMode: 'manual',
      remoteDispatchEnabled: false,
      dispatchEnabled: true,
    });

    const mcp = startMcpStdioClient(t, {
      dataDir: dir,
      hostId: 'codex',
      extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
    });
    await mcp.init();
    await waitUntil(async () => {
      const res = parseToolPayload(await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
      return res.body?.connectionState === 'online' ? res.body : null;
    }, 5000);

    const revokePromise = mcp
      .rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } }, 10_000)
      .then(parseToolPayload);
    await revokeArrived;

    const pairB = parseToolPayload(
      await mcp.rpc('tools/call', {
        name: 'ui_action',
        arguments: { action: 'ui_control_pair_accept', params: { pairingCode: codeB } },
      })
    );
    assert.equal(pairB.body?.ok, true);
    assert.equal(pairB.body?.localDispatchDisabled, true);
    assert.equal(loadConfig(path.join(dir, 'config.json')).dispatchEnabled, false);
    // Simulate a concurrent config write leaving dispatchEnabled=true on centerB so PAIRING_CHANGED_CONCURRENTLY proves it does not overwrite it.
    saveConfig({ ...loadConfig(path.join(dir, 'config.json')), dispatchEnabled: true }, path.join(dir, 'config.json'));

    finishRevoke();
    const revOut = await revokePromise;
    assert.equal(revOut.body?.ok, false);
    assert.equal(revOut.body?.code, 'PAIRING_CHANGED_CONCURRENTLY');
    assert.equal(
      Object.prototype.hasOwnProperty.call(revOut.body || {}, 'localDispatchDisabled'),
      false,
      'PAIRING_CHANGED_CONCURRENTLY must omit localDispatchDisabled'
    );
    const savedAfter = loadConfig(path.join(dir, 'config.json'));
    assert.equal(savedAfter.dispatchEnabled, true, 'PAIRING_CHANGED_CONCURRENTLY must keep dispatchEnabled=true');
    assert.equal(savedAfter.controlClient.manualUrl, centerB.srv.url);
    await mcp.close();
  }

  // 2. Standalone main entry (src/server/actions/control.mjs:571-589)
  {
    const standaloneDir = makeTmpDir(t, 'gtd-sr369-ac3-main-');
    saveConfig({ version: 1, dispatchEnabled: true, repos: [], subscriptions: [] }, path.join(standaloneDir, 'config.json'));
    const mcp = startMcpStdioClient(t, {
      dataDir: standaloneDir,
      hostId: 'antigravity',
      extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
    });
    await mcp.init();
    const out = parseToolPayload(
      await mcp.rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } })
    );
    assert.equal(out.body?.ok, true);
    assert.equal(out.body?.alreadyLocal, true);
    assert.equal(out.body?.centerRevoked, false);
    assert.equal(out.body?.alreadyRevoked, false);
    assert.equal(
      Object.prototype.hasOwnProperty.call(out.body || {}, 'localDispatchDisabled'),
      false,
      'alreadyLocal main entry must omit localDispatchDisabled'
    );
    assert.equal(loadConfig(path.join(standaloneDir, 'config.json')).dispatchEnabled, true);
    await mcp.close();
  }

  // 3. Direct fallback branch (src/server/thin-client-self-revoke.mjs:196-206)
  {
    const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    const fallbackDir = makeTmpDir(t, 'gtd-sr369-ac3-fallback-');
    process.env.GITHUB_TASK_DISPATCH_DATA_DIR = fallbackDir;
    onCleanup(t, () => {
      closeSharedDb();
      if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
      else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    });
    const cfg = { version: 1, dispatchEnabled: true, repos: [], subscriptions: [] };
    saveConfig(cfg, path.join(fallbackDir, 'config.json'));
    const rpcRes = await handleThinClientSelfRevoke({
      args: {},
      extra: {},
      cfg,
      hostAdapter: getHostAdapter('codex'),
      stateRuntime: {
        buildStateForCall: async () => ({ controlMode: 'control', config: { dispatchEnabled: true } }),
      },
    });
    const out = parseToolPayload(rpcRes);
    assert.equal(out.body?.ok, true);
    assert.equal(out.body?.alreadyLocal, true);
    assert.equal(out.body?.centerRevoked, false);
    assert.equal(out.body?.alreadyRevoked, false);
    assert.equal(
      Object.prototype.hasOwnProperty.call(out.body || {}, 'localDispatchDisabled'),
      false,
      'alreadyLocal fallback branch must omit localDispatchDisabled'
    );
    assert.equal(loadConfig(path.join(fallbackDir, 'config.json')).dispatchEnabled, true);
  }
});

test('MCP stdio regression(#369) AC-4: Thin Client with dispatchEnabled=false returns strict localDispatchDisabled=false (online and degraded)', async (t) => {
  for (const scenario of [
    {
      name: 'online_revoked',
      onSelfRevoke: (_req, res) =>
        sendJsonRes(res, 200, {
          ok: true,
          status: 'revoked',
          nodeId: 'node:0000000000000001',
          revokedAt: Date.now(),
          saltEpoch: 2,
          reconciledDispatchCount: 0,
          promotedRebindCount: 0,
          affectedBoundCount: 0,
          affectedRoles: [],
        }),
      expectCenterRevoked: true,
    },
    {
      name: 'degraded_500',
      onSelfRevoke: (_req, res) => sendJsonRes(res, 500, { ok: false, error: 'boom' }),
      expectCenterRevoked: false,
    },
  ]) {
    const dir = makeTmpDir(t, `gtd-sr369-ac4-${scenario.name}-`);
    loadOrCreateNodeIdentity(dir);
    const mock = await createMockControlHttps(t, { onSelfRevoke: scenario.onSelfRevoke });
    writeThinClientConfig(dir, {
      manualUrl: mock.url,
      expectedPubKeyFp: mock.identity.pubKeyFp,
      dispatchEnabled: false,
    });
    const mcp = startMcpStdioClient(t, {
      dataDir: dir,
      hostId: 'codex',
      extraEnv: { GTD_DISABLE_REMOTE_DISPATCH: '1' },
    });
    await mcp.init();
    await waitUntil(async () => {
      const res = parseToolPayload(await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: {} }));
      return res.body?.connectionState === 'online' ? res.body : null;
    }, 5000);
    const out = parseToolPayload(
      await mcp.rpc('tools/call', { name: 'ui_action', arguments: { action: 'ui_control_self_revoke', params: {} } })
    );
    assert.equal(out.body?.ok, true);
    assert.equal(out.body?.centerRevoked, scenario.expectCenterRevoked);
    assert.equal(out.body?.localDispatchDisabled, false, `${scenario.name} must return strict localDispatchDisabled=false`);
    assert.equal(loadConfig(path.join(dir, 'config.json')).dispatchEnabled, false);
    assert.equal(loadConfig(path.join(dir, 'config.json')).controlClient.manualUrl, '');
    await mcp.close();
  }
});
