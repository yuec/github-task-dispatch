import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import tls from 'node:tls';
import { pathToFileURL } from 'node:url';
import { listChannelProviders } from '../src/shared/channels/index.mjs';
import { DispatchDb } from '../src/shared/db.mjs';

const WORKTREE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const CLUSTER_IDENTITY_URL = pathToFileURL(path.join(WORKTREE_ROOT, 'src/shared/cluster/identity.mjs')).href;
const CLUSTER_PAIRING_URL = pathToFileURL(path.join(WORKTREE_ROOT, 'src/shared/cluster/pairing.mjs')).href;
const CLUSTER_ENVELOPE_URL = pathToFileURL(path.join(WORKTREE_ROOT, 'src/shared/cluster/envelope.mjs')).href;
const CONTROL_SERVER_PATH = path.join(WORKTREE_ROOT, 'src/control/server.mjs');
const CONTROL_TLS_PIN_PATH = path.join(WORKTREE_ROOT, 'src/control/tls-pin.mjs');
const CONTROL_SERVER_URL = pathToFileURL(CONTROL_SERVER_PATH).href;
const CONTROL_TLS_PIN_URL = pathToFileURL(CONTROL_TLS_PIN_PATH).href;
const INSTALL_SCRIPT = path.join(WORKTREE_ROOT, 'scripts', 'install-local.mjs');

const CODEX_STUB = `#!/usr/bin/env node
const fs = require('node:fs');
const home = process.env.HOME;
const [group, op, id] = process.argv.slice(2);
const source = home + '/.github-task-dispatch/installs/codex';
const cache = home + '/codex-plugin-cache';
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
let result = {};
if (group === 'plugin' && op === 'add') {
  const market = read(home + '/.agents/plugins/marketplace.json');
  if (id !== 'github-task-dispatch@' + market.name) process.exit(2);
  fs.cpSync(source, cache, { recursive: true });
  result = { pluginId: id, installedPath: cache };
} else if (group === 'plugin' && op === 'remove') {
  fs.rmSync(cache, { recursive: true, force: true });
} else if (group === 'mcp' && op === 'list') {
  result = [];
  if (fs.existsSync(cache)) {
    const [name, transport] = Object.entries(read(cache + '/mcp.json').mcpServers)[0];
    transport.env.PLUGIN_ROOT = cache;
    transport.args[0] = transport.args[0].replace('$' + '{PLUGIN_ROOT}', cache);
    result.push({ name, enabled: true, transport });
  }
} else {
  process.exit(3);
}
console.log(JSON.stringify(result));
`;

function makeTmpDir(t, prefix = 'gtd-ctrl-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function loadClusterModules() {
  const [identityMod, pairingMod, envelopeMod, serverMod, tlsPinMod] = await Promise.all([
    import(CLUSTER_IDENTITY_URL),
    import(CLUSTER_PAIRING_URL),
    import(CLUSTER_ENVELOPE_URL),
    import(CONTROL_SERVER_URL),
    import(CONTROL_TLS_PIN_URL),
  ]);
  return { identityMod, pairingMod, envelopeMod, serverMod, tlsPinMod };
}

function seedCluster(t, identityMod, { clusterId = 'cluster-ctrl-01', nowMs = Date.now() } = {}) {
  const dbDir = makeTmpDir(t, 'gtd-ctrl-db-');
  const centerDir = makeTmpDir(t, 'gtd-ctrl-center-');
  const clientDir = makeTmpDir(t, 'gtd-ctrl-client-');
  const otherDir = makeTmpDir(t, 'gtd-ctrl-other-');
  const dbPath = path.join(dbDir, 'dispatch.db');
  const db = new DispatchDb(dbPath);
  t.after(() => {
    try {
      db.close();
    } catch (err) {
      assert.match(String(err?.message || err), /not open|closed/i);
    }
  });
  const center = identityMod.loadOrCreateNodeIdentity(centerDir);
  const client = identityMod.loadOrCreateNodeIdentity(clientDir);
  const other = identityMod.loadOrCreateNodeIdentity(otherDir);
  const clusterState = db.initOrGetClusterState({ clusterId, centerNodeId: center.nodeId, nowMs });
  return { db, dbPath, center, client, other, clusterId, clusterState };
}

function buildPairPayload(pairingMod, { voucher, center, node, tsMs = Date.now(), displayName = 'Thin Client', locality = 'local', overrides = {} }) {
  const nonce = overrides.nonce ?? crypto.randomBytes(16).toString('hex');
  const signature = pairingMod.signPairingProof({
    voucherId: voucher.voucherId,
    centerNodeId: center.nodeId,
    nodeId: node.nodeId,
    pubKeyFp: node.pubKeyFp,
    tsMs,
    nonce,
    privKeyPem: node.privKeyPem,
  });
  return {
    voucherId: voucher.voucherId,
    pairingToken: voucher.pairingToken,
    nodeId: node.nodeId,
    pubKeyPem: node.pubKeyPem,
    displayName,
    locality,
    tsMs,
    nonce,
    signature,
    ...overrides,
  };
}

function rawHttpsRequest({ host, port, method = 'GET', reqPath = '/', headers = {}, body = null, servername = undefined, chunked = false }) {
  return new Promise((resolve, reject) => {
    const reqOpts = {
      host,
      port,
      method,
      path: reqPath,
      headers,
      rejectUnauthorized: false,
      maxCachedSessions: 0,
    };
    if (servername !== undefined) reqOpts.servername = servername;
    const req = https.request(reqOpts, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        if (text) {
          try {
            json = JSON.parse(text);
          } catch (err) {
            json = { __rawText: text, __parseError: String(err?.message || err) };
          }
        }
        resolve({ status: res.statusCode, headers: res.headers, text, body: json });
      });
    });
    req.on('error', reject);
    if (body !== null) {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
      if (chunked) {
        const mid = Math.max(1, Math.floor(buf.length / 2));
        req.write(buf.subarray(0, mid));
        setImmediate(() => {
          if (!req.destroyed) req.end(buf.subarray(mid));
        });
        return;
      }
      req.end(buf);
      return;
    }
    req.end();
  });
}

function signForRequest(envelopeMod, { method, reqPath, rawBody = Buffer.alloc(0), sender, center, controlEpoch = 1, tsMs = Date.now(), nonce = crypto.randomBytes(16).toString('hex') }) {
  return envelopeMod.signEnvelope({
    method,
    path: reqPath,
    rawBody,
    senderNodeId: sender.nodeId,
    targetNodeId: center.nodeId,
    centerNodeId: center.nodeId,
    controlEpoch,
    privKeyPem: sender.privKeyPem,
    tsMs,
    nonce,
  });
}

function startRawTlsServer(t, { certPem, keyPem, onAppData, hang = false }) {
  return new Promise((resolve) => {
    const reusedFlags = [];
    const handshakenSockets = new Set();
    let handshakes = 0;
    const recordHandshake = (tlsSocket) => {
      if (tlsSocket && !handshakenSockets.has(tlsSocket)) {
        handshakenSockets.add(tlsSocket);
        handshakes += 1;
      }
    };
    const server = tls.createServer({ cert: certPem, key: keyPem }, (socket) => {
      recordHandshake(socket);
      reusedFlags.push(socket.isSessionReused());
      socket.on('data', (chunk) => {
        onAppData(chunk);
        if (!hang) {
          socket.end('HTTP/1.1 200 OK\r\nContent-Length: 11\r\nContent-Type: application/json\r\n\r\n{"ok":true}');
        }
      });
      socket.on('error', () => {
        return;
      });
    });
    // In TLS 1.3, when a client aborts immediately inside `secureConnect` before sending ClientFinished,
    // `secureConnection` may not fire on the server even though the TLS handshake & certificate exchange occurred.
    server.on('keylog', (line, tlsSocket) => {
      if (line.includes('SERVER_HANDSHAKE_TRAFFIC_SECRET')) {
        recordHandshake(tlsSocket);
      }
    });
    server.on('tlsClientError', () => {
      return;
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      t.after(() => new Promise((done) => server.close(() => done())));
      resolve({ server, port: addr.port, reusedFlags, getHandshakes: () => handshakes });
    });
  });
}

function createFakeEcTlsCert() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const derLen = (len) => {
    if (len < 0x80) return Buffer.from([len]);
    const hex = len.toString(16);
    const padded = hex.length % 2 ? `0${hex}` : hex;
    const lenBytes = Buffer.from(padded, 'hex');
    return Buffer.concat([Buffer.from([0x80 | lenBytes.length]), lenBytes]);
  };
  const tlv = (tag, content) => Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
  const seq = (...items) => tlv(0x30, Buffer.concat(items));
  const set = (...items) => tlv(0x31, Buffer.concat(items));
  const oid = (bytes) => tlv(0x06, Buffer.from(bytes));
  const ecAlg = seq(oid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02])); // ecdsa-with-SHA256
  const cn = set(seq(oid([0x55, 0x04, 0x03]), tlv(0x0c, Buffer.from('ec-rogue', 'utf8'))));
  const name = seq(cn);
  const validity = seq(
    tlv(0x17, Buffer.from('260101000000Z', 'ascii')),
    tlv(0x17, Buffer.from('280101000000Z', 'ascii'))
  );
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([0x02]))),
    tlv(0x02, Buffer.from([0x01, 0x02])),
    ecAlg,
    name,
    validity,
    name,
    spki
  );
  const sig = crypto.sign('sha256', tbs, privateKey);
  const certDer = seq(tbs, ecAlg, tlv(0x03, Buffer.concat([Buffer.from([0x00]), sig])));
  const b64 = certDer.toString('base64').match(/.{1,64}/g).join('\n');
  return { certPem: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`, keyPem };
}

async function startControl(t, serverMod, opts) {
  const srv = await serverMod.createControlServer(opts);
  t.after(() => srv.close());
  return srv;
}

test('control-server: health, pairing, signed state, cluster salt, and extensible routes complete full proto: 1 loop', async (t) => {
  const { identityMod, pairingMod, envelopeMod, serverMod, tlsPinMod } = await loadClusterModules();
  const { db, center, client, clusterId, clusterState } = seedCluster(t, identityMod);

  let seenRouteCtx = null;
  const routes = new Map([
    [
      'POST /v1/test/echo',
      async (ctx) => {
        seenRouteCtx = {
          senderNodeId: ctx.senderNodeId,
          rawText: ctx.rawBody.toString('utf8'),
          parsed: ctx.json,
        };
        return { status: 200, body: { ok: true, echoed: ctx.json, senderNodeId: ctx.senderNodeId } };
      },
    ],
  ]);

  const srv = await startControl(t, serverMod, { db, identity: center, clusterId, port: 0, routes });
  assert.equal(srv.host, '127.0.0.1');
  assert.equal(srv.url, `https://127.0.0.1:${srv.port}`);
  assert.equal(srv.pubKeyFp, center.pubKeyFp);
  assert.ok(typeof srv.instanceBootId === 'string' && srv.instanceBootId.length > 0);

  // 1. GET /v1/health strictly returns non-sensitive health + epoch fields
  const healthExplicit = await tlsPinMod.pinnedHttpsRequest({
    url: srv.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
    path: '/v1/health',
  });
  assert.equal(healthExplicit.status, 200);
  const health = await tlsPinMod.pinnedHttpsRequest({
    url: `${srv.url}/v1/health`,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
  });
  assert.equal(health.status, 200);
  assert.deepEqual(Object.keys(health.body).sort(), [
    'centerNodeId',
    'clusterRole',
    'controlEpoch',
    'fencedReason',
    'instanceBootId',
    'ok',
    'proto',
    'status',
  ]);
  assert.deepEqual(health.body, {
    ok: true,
    proto: 1,
    status: 'ok',
    instanceBootId: srv.instanceBootId,
    centerNodeId: center.nodeId,
    controlEpoch: 1,
    clusterRole: 'center',
    fencedReason: '',
  });

  // 2. Unpaired client cannot read /v1/state or /v1/cluster/salt
  const unauthState = await tlsPinMod.pinnedHttpsRequest({
    url: srv.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
    path: '/v1/state',
  });
  assert.ok(unauthState.status === 401 || unauthState.status === 403);

  // 3. POST /v1/pair/accept derives locality from remoteAddress (ignoring body locality: 'remote') and hides clusterSalt
  const voucher = pairingMod.createPairingVoucher(db.conn, {
    clusterId,
    centerNodeId: center.nodeId,
    pubKeyFp: center.pubKeyFp,
  });
  const pairBody = buildPairPayload(pairingMod, {
    voucher,
    center,
    node: client,
    displayName: 'display {"k":1,"k":2}',
    locality: 'remote',
  });
  const pairRes = await tlsPinMod.pinnedHttpsRequest({
    url: srv.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'POST',
    path: '/v1/pair/accept',
    body: pairBody,
  });
  assert.equal(pairRes.status, 200);
  assert.equal(pairRes.body.ok, true);
  assert.equal(pairRes.body.clusterId, clusterId);
  assert.equal(pairRes.body.controlEpoch, 1);
  assert.equal(pairRes.body.saltEpoch, 1);
  assert.equal('clusterSalt' in pairRes.body, false);
  assert.equal(pairRes.body.peer.nodeId, client.nodeId);
  assert.equal(pairRes.body.peer.pubKeyFp, client.pubKeyFp);
  assert.equal(pairRes.body.peer.locality, 'local');
  assert.equal(typeof pairRes.body.peer.pairedAt, 'number');
  assert.equal('clusterSalt' in pairRes.body.peer, false);

  // 4. Signed GET /v1/state returns sanitized authoritative directory state
  const stateEnv = signForRequest(envelopeMod, { method: 'GET', reqPath: '/v1/state', sender: client, center });
  const stateRes = await tlsPinMod.pinnedHttpsRequest({
    url: srv.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
    path: '/v1/state',
    envelope: stateEnv,
  });
  assert.equal(stateRes.status, 200);
  assert.equal(typeof stateRes.body.serverTimeMs, 'number');
  assert.match(String(stateRes.body.directoryHash || ''), /^[0-9a-f]{64}$/);
  assert.deepEqual(stateRes.body, {
    ok: true,
    proto: 1,
    clusterId: 'cluster-ctrl-01',
    centerNodeId: center.nodeId,
    centerHostId: '',
    controlEpoch: 1,
    saltEpoch: 1,
    clusterRole: 'center',
    maxKnownEpoch: 1,
    fencedReason: '',
    conflict: null,
    fencedAt: null,
    instanceBootId: srv.instanceBootId,
    controlOnline: true,
    serverTimeMs: stateRes.body.serverTimeMs,
    hostRuntimes: [],
    directoryHash: stateRes.body.directoryHash,
    configuredScopeKeys: [],
    repos: [],
    dispatchEnabled: false,
    pollIntervalSec: 30,
    channelPollIntervalSec: 3,
    ephemeralSessionCleanup: 'archive',
    channelProviders: listChannelProviders(),
    channelAccounts: [],
    channelAccountAvatars: {},
    channelScopeGaps: {},
    githubAccounts: [],
    sidecar: {
      running: false,
      status: 'not_started',
      lastTickAt: 0,
      lastError: '',
      updatedAt: 0,
      stale: false,
    },
    auth: { ok: false, login: '', error: '' },
    githubAccountsAuth: {},
    pairedPeersCount: 1,
    pendingRebinds: [],
    scope: null,
  });

  // 5. Signed GET /v1/cluster/salt returns clusterSalt
  const saltEnv = signForRequest(envelopeMod, { method: 'GET', reqPath: '/v1/cluster/salt', sender: client, center });
  const saltRes = await tlsPinMod.pinnedHttpsRequest({
    url: srv.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
    path: '/v1/cluster/salt',
    envelope: saltEnv,
  });
  assert.equal(saltRes.status, 200);
  assert.equal(saltRes.body.ok, true);
  assert.equal(saltRes.body.clusterId, clusterId);
  assert.equal(saltRes.body.saltEpoch, 1);
  assert.equal(saltRes.body.clusterSalt, clusterState.clusterSalt);

  // 6. Extensible route requires auth and verifies bodySha256 over exact rawBodyBytes (non-canonical whitespace)
  const extUnauth = await tlsPinMod.pinnedHttpsRequest({
    url: srv.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'POST',
    path: '/v1/test/echo',
    body: { a: 1 },
  });
  assert.ok(extUnauth.status === 401 || extUnauth.status === 403);

  const nonCanonicalRaw = Buffer.from('{\n  "z": 1,   "a": 2\n}', 'utf8');
  const extEnv = signForRequest(envelopeMod, {
    method: 'POST',
    reqPath: '/v1/test/echo?b=2&A=1',
    rawBody: nonCanonicalRaw,
    sender: client,
    center,
  });
  const extRes = await tlsPinMod.pinnedHttpsRequest({
    url: `${srv.url}/v1/test/echo?A=1&b=2`,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'POST',
    body: nonCanonicalRaw,
    envelope: extEnv,
  });
  assert.equal(extRes.status, 200);
  assert.equal(extRes.body.ok, true);
  assert.equal(extRes.body.senderNodeId, client.nodeId);
  assert.equal(seenRouteCtx?.rawText, nonCanonicalRaw.toString('utf8'));

  // Re-formatted equivalent JSON with same signature must fail bodySha256 check
  const reformattedRaw = Buffer.from('{"z":1,"a":2}', 'utf8');
  const extTampered = await tlsPinMod.pinnedHttpsRequest({
    url: srv.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'POST',
    path: '/v1/test/echo?A=1&b=2',
    body: reformattedRaw,
    envelope: extEnv,
  });
  assert.ok(extTampered.status === 401 || extTampered.status === 403);
  assert.equal(extTampered.body?.code, 'BODY_HASH_MISMATCH');
});

test('tls-pin: rejects plain http, sends 0 app bytes to rogue/non-ed25519 servers, disables session reuse, and uses async createConnection', async (t) => {
  const { identityMod, envelopeMod, tlsPinMod } = await loadClusterModules();
  const centerDir = makeTmpDir(t, 'gtd-pin-center-');
  const rogueDir = makeTmpDir(t, 'gtd-pin-rogue-');
  const center = identityMod.loadOrCreateNodeIdentity(centerDir);
  const rogue = identityMod.loadOrCreateNodeIdentity(rogueDir);
  const rogueCert = identityMod.createSelfSignedTlsCert({
    privKeyPem: rogue.privKeyPem,
    pubKeyPem: rogue.pubKeyPem,
    nodeId: rogue.nodeId,
  });
  const centerCert = identityMod.createSelfSignedTlsCert({
    privKeyPem: center.privKeyPem,
    pubKeyPem: center.pubKeyPem,
    nodeId: center.nodeId,
  });
  const ecCert = createFakeEcTlsCert();

  // 1. Plain http:// URL rejected immediately
  await assert.rejects(
    () =>
      tlsPinMod.pinnedHttpsRequest({
        url: 'http://127.0.0.1:44444',
        expectedPubKeyFp: center.pubKeyFp,
        method: 'GET',
        path: '/v1/health',
      }),
    /https/i
  );

  // 2. Async callback-style createConnection must NOT synchronously return a bare TLSSocket
  assert.equal(typeof tlsPinMod.createConnection, 'function');
  let validReceived = 0;
  const validSrv = await startRawTlsServer(t, {
    certPem: centerCert.certPem,
    keyPem: center.privKeyPem,
    onAppData: (chunk) => {
      validReceived += chunk.length;
    },
  });
  await new Promise((resolve, reject) => {
    const syncRet = tlsPinMod.createConnection(
      { host: '127.0.0.1', port: validSrv.port, expectedPubKeyFp: center.pubKeyFp },
      (err, socket) => {
        if (err) {
          reject(err);
          return;
        }
        assert.equal(socket.authorized || socket.getPeerX509Certificate() !== undefined, true);
        socket.end();
        resolve();
      }
    );
    assert.equal(syncRet, undefined, 'createConnection must be async callback style, not return bare TLSSocket');
  });

  // 3. Rogue Ed25519 server completes TLS handshake but receives strictly 0 bytes of HTTP/envelope payload
  let rogueBytes = 0;
  const rogueSrv = await startRawTlsServer(t, {
    certPem: rogueCert.certPem,
    keyPem: rogue.privKeyPem,
    onAppData: (chunk) => {
      rogueBytes += chunk.length;
    },
  });
  const rogueSecretBody = Buffer.from(JSON.stringify({ secret: 'must-never-leave-client' }), 'utf8');
  const rogueEnv = signForRequest(envelopeMod, {
    method: 'POST',
    reqPath: '/v1/test/secret',
    rawBody: rogueSecretBody,
    sender: rogue,
    center,
  });
  await assert.rejects(
    () =>
      tlsPinMod.pinnedHttpsRequest({
        url: `https://127.0.0.1:${rogueSrv.port}`,
        expectedPubKeyFp: center.pubKeyFp,
        method: 'POST',
        path: '/v1/test/secret',
        body: rogueSecretBody,
        envelope: rogueEnv,
      }),
    /pin|fingerprint|mismatch|pubKeyFp/i
  );
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(rogueSrv.getHandshakes(), 1, 'TLS handshake must reach rogue server so pin check is exercised');
  assert.equal(rogueBytes, 0, `rogue server received ${rogueBytes} bytes before TLS pin aborted`);

  // 4. Non-Ed25519 (EC P-256) server certificate completes TLS handshake and is rejected with 0 app bytes sent
  let ecBytes = 0;
  const ecSrv = await startRawTlsServer(t, {
    certPem: ecCert.certPem,
    keyPem: ecCert.keyPem,
    onAppData: (chunk) => {
      ecBytes += chunk.length;
    },
  });
  await assert.rejects(
    () =>
      tlsPinMod.pinnedHttpsRequest({
        url: `https://127.0.0.1:${ecSrv.port}`,
        expectedPubKeyFp: center.pubKeyFp,
        method: 'GET',
        path: '/v1/state',
      }),
    /ed25519|pin|fingerprint|key/i
  );
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(ecSrv.getHandshakes(), 1, 'TLS handshake must reach non-ed25519 server so cert key check is exercised');
  assert.equal(ecBytes, 0, `non-ed25519 server received ${ecBytes} bytes`);

  // 5. Two consecutive HTTPS requests with maxCachedSessions: 0 never reuse TLS session
  const r1 = await tlsPinMod.pinnedHttpsRequest({
    url: `https://127.0.0.1:${validSrv.port}`,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
    path: '/v1/health',
  });
  const r2 = await tlsPinMod.pinnedHttpsRequest({
    url: `https://127.0.0.1:${validSrv.port}`,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
    path: '/v1/health',
  });
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.ok(validReceived > 0);
  const clientFlags = validSrv.reusedFlags.slice(-2);
  assert.deepEqual(clientFlags, [false, false], 'maxCachedSessions: 0 must force full cert check each request');

  // 6. Client timeoutMs aborts hanging server (post-handshake HTTP stall & mid-TLS-handshake stall)
  const hangSrv = await startRawTlsServer(t, {
    certPem: centerCert.certPem,
    keyPem: center.privKeyPem,
    onAppData: () => {
      return;
    },
    hang: true,
  });
  await assert.rejects(
    () =>
      tlsPinMod.pinnedHttpsRequest({
        url: `https://127.0.0.1:${hangSrv.port}`,
        expectedPubKeyFp: center.pubKeyFp,
        method: 'GET',
        path: '/v1/health',
        timeoutMs: 120,
      }),
    /timeout|timed out|abort/i
  );

  // 7. TCP connected but TLS handshake stalled (never sends ServerHello) must reject near timeoutMs & close socket
  let tcpClosedResolve;
  const tcpClosedPromise = new Promise((resolve) => {
    tcpClosedResolve = resolve;
  });
  const tcpStallSockets = new Set();
  const tcpStallSrv = net.createServer((sock) => {
    tcpStallSockets.add(sock);
    sock.resume();
    sock.on('close', () => tcpClosedResolve(true));
    sock.on('error', () => {
      return;
    });
  });
  await new Promise((resolve) => tcpStallSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const sock of tcpStallSockets) sock.destroy();
    return new Promise((done) => tcpStallSrv.close(() => done()));
  });
  const tcpStallAddr = tcpStallSrv.address();
  const startedAt = Date.now();
  await assert.rejects(
    () =>
      tlsPinMod.pinnedHttpsRequest({
        url: `https://127.0.0.1:${tcpStallAddr.port}/v1/health`,
        expectedPubKeyFp: center.pubKeyFp,
        method: 'GET',
        timeoutMs: 120,
      }),
    /timed out after 120ms/i
  );
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 1000, `TLS handshake stall timeout took too long: ${elapsedMs}ms`);
  const peerClosed = await Promise.race([
    tcpClosedPromise,
    new Promise((resolve) => setTimeout(() => resolve(false), 500)),
  ]);
  assert.equal(peerClosed, true, 'stalled TLS handshake socket must be destroyed and closed on timeout');
});

test('control-server: transport guards reject plaintext HTTP, bad Host, Origin/cross-site, non-JSON, oversize stream, duplicate keys, and __proto__', async (t) => {
  const { identityMod, serverMod } = await loadClusterModules();
  const { db, center, clusterId } = seedCluster(t, identityMod);
  const srv = await startControl(t, serverMod, { db, identity: center, clusterId, port: 0, maxBodyBytes: 1024 });

  // 1. Plaintext HTTP request to HTTPS server port must fail
  await assert.rejects(
    () =>
      new Promise((resolve, reject) => {
        const req = http.get(`http://127.0.0.1:${srv.port}/v1/health`, (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        req.on('error', reject);
      })
  );

  // 2. Host whitelist: uppercase LOCALHOST allowed, evil host rejected before DB/auth
  const okHost = await rawHttpsRequest({
    host: '127.0.0.1',
    port: srv.port,
    reqPath: '/v1/health',
    headers: { Host: `LOCALHOST:${srv.port}` },
  });
  assert.equal(okHost.status, 200);

  const badHost = await rawHttpsRequest({
    host: '127.0.0.1',
    port: srv.port,
    reqPath: '/v1/health',
    headers: { Host: 'evil.example:1234' },
  });
  assert.equal(badHost.status, 403);
  assert.equal(badHost.body?.code, 'HOST_REJECTED');

  // 3. Any Origin header (including 'null') and Sec-Fetch-Site: cross-site rejected with 403 ORIGIN_REJECTED
  for (const headers of [
    { Origin: 'https://evil.example' },
    { Origin: 'null' },
    { 'Sec-Fetch-Site': 'cross-site' },
  ]) {
    const res = await rawHttpsRequest({
      host: '127.0.0.1',
      port: srv.port,
      method: 'POST',
      reqPath: '/v1/pair/accept',
      headers: { 'Content-Type': 'text/plain', ...headers },
      body: '{invalid',
    });
    assert.equal(res.status, 403, `expected 403 for ${JSON.stringify(headers)}`);
    assert.equal(res.body?.code, 'ORIGIN_REJECTED');
  }

  // 4. POST Content-Type must be application/json (415 otherwise)
  for (const headers of [{}, { 'Content-Type': 'text/plain' }, { 'Content-Type': 'application/x-www-form-urlencoded' }]) {
    const res = await rawHttpsRequest({
      host: '127.0.0.1',
      port: srv.port,
      method: 'POST',
      reqPath: '/v1/pair/accept',
      headers,
      body: '{}',
    });
    assert.equal(res.status, 415);
  }

  // 5. Streaming byte limit maxBodyBytes returns 413 (both Content-Length and chunked)
  const bigBuf = Buffer.from(JSON.stringify({ pad: 'x'.repeat(2048) }), 'utf8');
  const overLen = await rawHttpsRequest({
    host: '127.0.0.1',
    port: srv.port,
    method: 'POST',
    reqPath: '/v1/pair/accept',
    headers: { 'Content-Type': 'application/json' },
    body: bigBuf,
  });
  assert.equal(overLen.status, 413);

  const overChunked = await rawHttpsRequest({
    host: '127.0.0.1',
    port: srv.port,
    method: 'POST',
    reqPath: '/v1/pair/accept',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: bigBuf,
    chunked: true,
  });
  assert.equal(overChunked.status, 413);

  // Default maxBodyBytes is 64 KiB
  const defaultSrv = await startControl(t, serverMod, { db, identity: center, clusterId, port: 0 });
  const overDefault = await rawHttpsRequest({
    host: '127.0.0.1',
    port: defaultSrv.port,
    method: 'POST',
    reqPath: '/v1/pair/accept',
    headers: { 'Content-Type': 'application/json' },
    body: Buffer.from(JSON.stringify({ pad: 'y'.repeat(65 * 1024) }), 'utf8'),
    chunked: true,
  });
  assert.equal(overDefault.status, 413);

  // 6. Duplicate JSON keys & prototype pollution keys rejected before JSON.parse
  for (const raw of [
    '{"a":1,"a":2}',
    '{"outer":{"k":"1","k":"2"}}',
    '{"__proto__":{"polluted":true}}',
    '{"constructor":{"prototype":{"polluted":true}}}',
    '{"prototype":{"bad":true}}',
  ]) {
    const res = await rawHttpsRequest({
      host: '127.0.0.1',
      port: srv.port,
      method: 'POST',
      reqPath: '/v1/pair/accept',
      headers: { 'Content-Type': 'application/json' },
      body: raw,
    });
    assert.equal(res.status, 400, `expected 400 for ${raw}, got ${res.status}`);
  }
  assert.equal(({}).polluted, undefined);
});

test('control-server: envelope security rejects tampered path/method, wrong center/epoch, skewed ts, persisted nonce replay after restart, and revoked peer', async (t) => {
  const { identityMod, pairingMod, envelopeMod, serverMod, tlsPinMod } = await loadClusterModules();
  const { db, dbPath, center, client, clusterId } = seedCluster(t, identityMod);
  let srv = await startControl(t, serverMod, { db, identity: center, clusterId, port: 0 });

  const voucher = pairingMod.createPairingVoucher(db.conn, {
    clusterId,
    centerNodeId: center.nodeId,
    pubKeyFp: center.pubKeyFp,
  });
  const pairRes = await tlsPinMod.pinnedHttpsRequest({
    url: srv.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'POST',
    path: '/v1/pair/accept',
    body: buildPairPayload(pairingMod, { voucher, center, node: client }),
  });
  assert.equal(pairRes.status, 200);

  const sendState = (envelope) =>
    tlsPinMod.pinnedHttpsRequest({
      url: srv.url,
      expectedPubKeyFp: center.pubKeyFp,
      method: 'GET',
      path: '/v1/state',
      envelope,
    });

  // Tampered path (cross-endpoint replay)
  const pathEnv = signForRequest(envelopeMod, { method: 'GET', reqPath: '/v1/cluster/salt', sender: client, center });
  assert.equal((await sendState(pathEnv)).body?.code, 'BAD_SIGNATURE');

  // Tampered method
  const methodEnv = signForRequest(envelopeMod, { method: 'POST', reqPath: '/v1/state', sender: client, center });
  assert.equal((await sendState(methodEnv)).body?.code, 'BAD_SIGNATURE');

  // Wrong centerNodeId
  const wrongCenterEnv = envelopeMod.signEnvelope({
    method: 'GET',
    path: '/v1/state',
    rawBody: Buffer.alloc(0),
    senderNodeId: client.nodeId,
    targetNodeId: center.nodeId,
    centerNodeId: 'node:ffffffffffffffff',
    controlEpoch: 1,
    privKeyPem: client.privKeyPem,
    tsMs: Date.now(),
    nonce: crypto.randomBytes(16).toString('hex'),
  });
  assert.equal((await sendState(wrongCenterEnv)).body?.code, 'WRONG_CENTER_NODE');

  // Stale controlEpoch
  const staleEpochEnv = signForRequest(envelopeMod, { method: 'GET', reqPath: '/v1/state', sender: client, center, controlEpoch: 99 });
  assert.equal((await sendState(staleEpochEnv)).body?.code, 'STALE_CONTROL_EPOCH');

  // tsMs out of 60s window
  const skewedEnv = signForRequest(envelopeMod, {
    method: 'GET',
    reqPath: '/v1/state',
    sender: client,
    center,
    tsMs: Date.now() - 65_000,
  });
  assert.equal((await sendState(skewedEnv)).body?.code, 'TS_OUT_OF_WINDOW');

  // Valid envelope accepted; after closing DB + server and reopening, same nonce is rejected (NONCE_REPLAY)
  const replayEnv = signForRequest(envelopeMod, { method: 'GET', reqPath: '/v1/state', sender: client, center });
  const firstOk = await sendState(replayEnv);
  assert.equal(firstOk.status, 200);

  await srv.close();
  db.close();

  const reopenedDb = new DispatchDb(dbPath);
  t.after(() => reopenedDb.close());
  srv = await serverMod.createControlServer({ db: reopenedDb, identity: center, clusterId, port: 0 });
  t.after(() => srv.close());

  const replayRes = await tlsPinMod.pinnedHttpsRequest({
    url: srv.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
    path: '/v1/state',
    envelope: replayEnv,
  });
  assert.ok(replayRes.status === 401 || replayRes.status === 403 || replayRes.status === 409);
  assert.equal(replayRes.body?.code, 'NONCE_REPLAY');

  // Revoke peer -> both /v1/state and /v1/cluster/salt return 403 PEER_REVOKED
  reopenedDb.revokePeerAndRotateSalt(client.nodeId);
  for (const endpoint of ['/v1/state', '/v1/cluster/salt']) {
    const freshEnv = signForRequest(envelopeMod, { method: 'GET', reqPath: endpoint, sender: client, center });
    const revRes = await tlsPinMod.pinnedHttpsRequest({
      url: srv.url,
      expectedPubKeyFp: center.pubKeyFp,
      method: 'GET',
      path: endpoint,
      envelope: freshEnv,
    });
    assert.equal(revRes.status, 403, `expected 403 for revoked peer on ${endpoint}`);
    assert.equal(revRes.body?.code, 'PEER_REVOKED');
  }
});

test('control-server: IPv6 ::1 and ::ffff:127.0.0.1 Host whitelist, locality derivation, and concurrent dual pair/accept', async (t) => {
  const { identityMod, pairingMod, serverMod, tlsPinMod } = await loadClusterModules();
  const { db, center, client, other, clusterId } = seedCluster(t, identityMod);

  // 1. IPv6 ::1 literal binding and bracket-aware Host check
  const v6Srv = await startControl(t, serverMod, { db, identity: center, clusterId, host: '::1', port: 0 });
  const v6Health = await tlsPinMod.pinnedHttpsRequest({
    url: `https://[::1]:${v6Srv.port}`,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
    path: '/v1/health',
  });
  assert.equal(v6Health.status, 200);

  const unbracketedHost = await rawHttpsRequest({
    host: '::1',
    port: v6Srv.port,
    reqPath: '/v1/health',
    headers: { Host: `::1:${v6Srv.port}` },
  });
  assert.equal(unbracketedHost.status, 403);
  assert.equal(unbracketedHost.body?.code, 'HOST_REJECTED');

  const wrongV6Host = await rawHttpsRequest({
    host: '::1',
    port: v6Srv.port,
    reqPath: '/v1/health',
    headers: { Host: `[::2]:${v6Srv.port}` },
  });
  assert.equal(wrongV6Host.status, 403);
  assert.equal(wrongV6Host.body?.code, 'HOST_REJECTED');

  // 2. Dual-stack :: server accessed via 127.0.0.1 (remoteAddress ::ffff:127.0.0.1) derives locality: 'local'
  // and accepts bracketed IPv4-mapped loopback Host header [::ffff:127.0.0.1]:<port>
  const dualSrv = await startControl(t, serverMod, { db, identity: center, clusterId, host: '::', port: 0 });
  const mappedHostHealth = await rawHttpsRequest({
    host: '127.0.0.1',
    port: dualSrv.port,
    reqPath: '/v1/health',
    headers: { Host: `[::ffff:127.0.0.1]:${dualSrv.port}` },
  });
  assert.equal(mappedHostHealth.status, 200);
  const voucher = pairingMod.createPairingVoucher(db.conn, {
    clusterId,
    centerNodeId: center.nodeId,
    pubKeyFp: center.pubKeyFp,
  });

  // 3. Concurrent dual /v1/pair/accept allows strictly 1 success and 1 failure
  const [r1, r2] = await Promise.all([
    tlsPinMod.pinnedHttpsRequest({
      url: `https://127.0.0.1:${dualSrv.port}`,
      expectedPubKeyFp: center.pubKeyFp,
      method: 'POST',
      path: '/v1/pair/accept',
      body: buildPairPayload(pairingMod, { voucher, center, node: client, locality: 'remote' }),
    }),
    tlsPinMod.pinnedHttpsRequest({
      url: `https://127.0.0.1:${dualSrv.port}`,
      expectedPubKeyFp: center.pubKeyFp,
      method: 'POST',
      path: '/v1/pair/accept',
      body: buildPairPayload(pairingMod, { voucher, center, node: other, locality: 'remote' }),
    }),
  ]);
  const wins = [r1, r2].filter((r) => r.status === 200);
  const losses = [r1, r2].filter((r) => r.status >= 400);
  assert.equal(wins.length, 1, `expected strictly 1 success, got ${JSON.stringify([r1.status, r2.status])}`);
  assert.equal(losses.length, 1, `expected strictly 1 failure, got ${JSON.stringify([r1.status, r2.status])}`);
  assert.equal(wins[0].body.peer.locality, 'local');
  assert.equal(db.conn.prepare('SELECT COUNT(*) AS cnt FROM trusted_peers').get().cnt, 1);
});

test('control-server: buildRouteTable rejects unknown/typo authMode fail-closed', async (t) => {
  const { identityMod, serverMod } = await loadClusterModules();
  const { db, center, clusterId } = seedCluster(t, identityMod);

  for (const badAuthMode of ['envelop', 'none', '', null, 123]) {
    await assert.rejects(
      () =>
        serverMod.createControlServer({
          db,
          identity: center,
          clusterId,
          port: 0,
          routes: new Map([
            [
              'GET /v1/probe/typo',
              {
                authMode: badAuthMode,
                handler: async () => ({ status: 200, body: { ok: true, leaked: true } }),
              },
            ],
          ]),
        }),
      /Invalid authMode/i
    );
  }
});

test('control-server: source enforces HTTPS-only timeouts, zero plain HTTP, and three-host manifests pack src/control/', (t) => {
  // 1. All 3 host adapter manifests include src/control
  for (const hostId of ['antigravity', 'codex', 'deepseek-harness']) {
    const manifestPath = path.join(WORKTREE_ROOT, 'adapters', hostId, 'adapter.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(
      manifest.includeItems.includes('src/control'),
      true,
      `adapters/${hostId}/adapter.json must include "src/control" in includeItems`
    );
  }

  // 2. Source contract checks (HTTPS only, Slowloris timeouts, maxCachedSessions: 0)
  const serverSrc = fs.readFileSync(CONTROL_SERVER_PATH, 'utf8');
  assert.equal(/node:http['"]/.test(serverSrc), false, 'server.mjs must not import node:http');
  assert.match(serverSrc, /headersTimeout/);
  assert.match(serverSrc, /requestTimeout/);
  assert.match(serverSrc, /keepAliveTimeout/);
  const pinSrc = fs.readFileSync(CONTROL_TLS_PIN_PATH, 'utf8');
  assert.match(pinSrc, /maxCachedSessions\s*:\s*0/);

  // 3. Isolated install-local --host installed copies src/control/ into all 3 host bundles and Codex plugin cache
  const tmpHome = makeTmpDir(t, 'gtd-ctrl-inst-home-');
  const binDir = makeTmpDir(t, 'gtd-ctrl-inst-bin-');
  fs.writeFileSync(
    path.join(binDir, 'npm'),
    `#!/bin/sh\nif [ ! -e "$PWD/node_modules" ]; then ln -s ${JSON.stringify(path.join(WORKTREE_ROOT, 'node_modules'))} "$PWD/node_modules"; fi\nexit 0\n`,
    { mode: 0o755 }
  );
  const codexStub = path.join(binDir, 'codex-stub.cjs');
  fs.writeFileSync(codexStub, CODEX_STUB, { mode: 0o755 });
  const dshStub = path.join(binDir, 'dsh-stub.sh');
  fs.writeFileSync(dshStub, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const agyDir = path.join(tmpHome, '.gemini', 'config', 'plugins', 'github-task-dispatch');
  const codexDir = path.join(tmpHome, '.github-task-dispatch', 'installs', 'codex');
  const dshDir = path.join(tmpHome, '.github-task-dispatch', 'installs', 'deepseek-harness');
  for (const dir of [agyDir, codexDir, dshDir]) fs.mkdirSync(dir, { recursive: true });

  const env = {
    ...process.env,
    HOME: tmpHome,
    PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`,
    GITHUB_TASK_DISPATCH_CODEX_BIN: codexStub,
    GITHUB_TASK_DISPATCH_DSH_BIN: dshStub,
  };
  delete env.GITHUB_TASK_DISPATCH_HOME;
  delete env.GITHUB_TASK_DISPATCH_INSTALL_DIR;
  delete env.GITHUB_TASK_DISPATCH_DATA_DIR;

  execFileSync(process.execPath, [INSTALL_SCRIPT, '--host', 'installed'], {
    cwd: WORKTREE_ROOT,
    env,
    encoding: 'utf8',
  });

  const cacheDir = path.join(tmpHome, 'codex-plugin-cache');
  for (const target of [agyDir, codexDir, cacheDir, dshDir]) {
    assert.equal(fs.existsSync(path.join(target, 'src', 'control', 'server.mjs')), true, `missing server.mjs in ${target}`);
    assert.equal(fs.existsSync(path.join(target, 'src', 'control', 'scopes-check.mjs')), true, `missing scopes-check.mjs in ${target}`);
    assert.equal(fs.existsSync(path.join(target, 'src', 'control', 'tls-pin.mjs')), true, `missing tls-pin.mjs in ${target}`);
  }
});

test('control-server: POST /v1/scopes/check returns ordered deduplicated missingScopeKeys and enforces privacy + fail-closed guards', async (t) => {
  const { identityMod, pairingMod, envelopeMod, serverMod, tlsPinMod } = await loadClusterModules();
  const { db, center, client, other, clusterId } = seedCluster(t, identityMod);

  const voucher = pairingMod.createPairingVoucher(db.conn, {
    clusterId,
    centerNodeId: center.nodeId,
    pubKeyFp: center.pubKeyFp,
  });
  const cfgDir = makeTmpDir(t, 'gtd-scopes-cfg-');
  const cfgPath = path.join(cfgDir, 'config.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      version: 1,
      repos: [
        { id: 'r1', repo: 'Acme/Alpha', scopeKey: 'github.com|default|acme/alpha', enabled: true },
        // Legacy repo entry without scopeKey
        { id: 'r2', repo: 'Acme/LegacyRepo' },
        // Disabled repo should count as missing
        { id: 'r3', repo: 'Acme/Disabled', scopeKey: 'github.com|default|acme/disabled', enabled: false },
        // Unqueried secret repo must never leak
        { id: 'r4', repo: 'SecretOrg/PrivateRepo', scopeKey: 'github.com|default|secretorg/privaterepo', enabled: true },
      ],
    }),
    'utf8'
  );

  const srv = await serverMod.createControlServer({
    db,
    identity: center,
    clusterId,
    port: 0,
    configPath: cfgPath,
  });
  t.after(() => srv.close());

  const pairRes = await tlsPinMod.pinnedHttpsRequest({
    url: srv.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'POST',
    path: '/v1/pair/accept',
    body: buildPairPayload(pairingMod, { voucher, center, node: client }),
  });
  assert.equal(pairRes.status, 200);

  const postScopes = (bodyObj, signer = client) => {
    const rawBody = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    return tlsPinMod.pinnedHttpsRequest({
      url: srv.url,
      expectedPubKeyFp: center.pubKeyFp,
      method: 'POST',
      path: '/v1/scopes/check',
      body: rawBody,
      envelope: signForRequest(envelopeMod, {
        method: 'POST',
        reqPath: '/v1/scopes/check',
        rawBody,
        sender: signer,
        center,
      }),
    });
  };

  // 1. Positive check: ordered deduplicated missingScopeKeys, zero leakage of unqueried repos
  const res1 = await postScopes({
    scopeKeys: [
      'github.com|default|acme/missing-1',
      'github.com|default|acme/alpha',
      'github.com|default|acme/missing-2',
      'github.com|default|acme/legacyrepo',
      'github.com|default|acme/disabled',
      'github.com|default|acme/missing-1',
    ],
  });
  assert.equal(res1.status, 200);
  assert.deepEqual(res1.body, {
    ok: true,
    missingScopeKeys: [
      'github.com|default|acme/missing-1',
      'github.com|default|acme/missing-2',
      'github.com|default|acme/disabled',
    ],
  });
  assert.equal(res1.text.includes('secretorg/privaterepo'), false);
  assert.equal(res1.text.includes('acme/alpha'), false);

  // 2. Empty array probe for 0-repo clients
  const emptyRes = await postScopes({ scopeKeys: [] });
  assert.equal(emptyRes.status, 200);
  assert.deepEqual(emptyRes.body, { ok: true, missingScopeKeys: [] });

  // 3. Reject missing envelope (401) and untrusted peer (403)
  const unauthRes = await tlsPinMod.pinnedHttpsRequest({
    url: srv.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'POST',
    path: '/v1/scopes/check',
    body: { scopeKeys: [] },
  });
  assert.equal(unauthRes.status, 401);

  const untrustedRes = await postScopes({ scopeKeys: [] }, other);
  assert.equal(untrustedRes.status, 403);

  // 4. Reject >100 items, non-canonical/uppercase scopeKey, and extra fields
  const tooMany = Array.from({ length: 101 }, (_, i) => `github.com|default|org/repo-${i}`);
  const overLimitRes = await postScopes({ scopeKeys: tooMany });
  assert.equal(overLimitRes.status, 400);

  for (const badKey of ['github.com|default|Acme/Alpha', 'not-a-scope-key', 'github.com|default|org/repo|extra']) {
    const badKeyRes = await postScopes({ scopeKeys: [badKey] });
    assert.equal(badKeyRes.status, 400);
    assert.equal(badKeyRes.body.code, 'INVALID_SCOPE_KEY');
  }

  const extraFieldRes = await postScopes({ scopeKeys: [], extraField: true });
  assert.equal(extraFieldRes.status, 400);

  // 5. ENOENT config treats as 0 enabled repos; corrupted JSON and non-ENOENT read errors return sanitized 500 CONFIG_READ_ERROR
  fs.rmSync(cfgPath);
  const enoentRes = await postScopes({ scopeKeys: ['github.com|default|acme/alpha'] });
  assert.equal(enoentRes.status, 200);
  assert.deepEqual(enoentRes.body, { ok: true, missingScopeKeys: ['github.com|default|acme/alpha'] });

  fs.writeFileSync(cfgPath, '"secretorg/privaterepo_invalid_json', 'utf8');
  const badJsonRes = await postScopes({ scopeKeys: [] });
  assert.equal(badJsonRes.status, 500);
  assert.equal(badJsonRes.body.code, 'CONFIG_READ_ERROR');
  assert.equal(badJsonRes.body.error, 'Failed to parse config file');
  assert.equal(badJsonRes.text.includes('secretorg'), false);
  assert.equal(badJsonRes.text.includes('privaterepo'), false);
  assert.equal(badJsonRes.text.includes(cfgPath), false);

  fs.rmSync(cfgPath);
  fs.mkdirSync(cfgPath);
  const dirReadRes = await postScopes({ scopeKeys: [] });
  assert.equal(dirReadRes.status, 500);
  assert.equal(dirReadRes.body.code, 'CONFIG_READ_ERROR');
  assert.equal(dirReadRes.body.error, 'Failed to read config file');
  assert.equal(dirReadRes.text.includes(cfgPath), false);
  assert.equal(dirReadRes.text.includes('EISDIR'), false);
  fs.rmdirSync(cfgPath);

  fs.writeFileSync(cfgPath, '[]', 'utf8');
  const arrayJsonRes = await postScopes({ scopeKeys: [] });
  assert.equal(arrayJsonRes.status, 500);
  assert.equal(arrayJsonRes.body.code, 'CONFIG_READ_ERROR');
  assert.equal(arrayJsonRes.body.error, 'Invalid config JSON root: expected object');

  // 6. Revoked peer rejected (403)
  db.revokePeerAndRotateSalt(client.nodeId);
  const revokedRes = await postScopes({ scopeKeys: [] });
  assert.equal(revokedRes.status, 403);
  assert.equal(revokedRes.body.code, 'PEER_REVOKED');

  // 7. Empty configPath returns 503 CONFIG_UNAVAILABLE
  const noCfgSrv = await serverMod.createControlServer({
    db,
    identity: center,
    clusterId,
    port: 0,
    configPath: '',
  });
  t.after(() => noCfgSrv.close());
  const voucher2 = pairingMod.createPairingVoucher(db.conn, {
    clusterId,
    centerNodeId: center.nodeId,
    pubKeyFp: center.pubKeyFp,
  });
  await tlsPinMod.pinnedHttpsRequest({
    url: noCfgSrv.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'POST',
    path: '/v1/pair/accept',
    body: buildPairPayload(pairingMod, { voucher: voucher2, center, node: other }),
  });
  const noCfgBody = Buffer.from(JSON.stringify({ scopeKeys: [] }), 'utf8');
  const noCfgRes = await tlsPinMod.pinnedHttpsRequest({
    url: noCfgSrv.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'POST',
    path: '/v1/scopes/check',
    body: noCfgBody,
    envelope: signForRequest(envelopeMod, {
      method: 'POST',
      reqPath: '/v1/scopes/check',
      rawBody: noCfgBody,
      sender: other,
      center,
    }),
  });
  assert.equal(noCfgRes.status, 503);
  assert.equal(noCfgRes.body.code, 'CONFIG_UNAVAILABLE');

  // 8. Line budget checks
  const scopesCheckLines = fs.readFileSync(path.join(WORKTREE_ROOT, 'src/control/scopes-check.mjs'), 'utf8')
    .replace(/\r?\n$/, '')
    .split(/\r?\n/).length;
  const serverLines = fs.readFileSync(CONTROL_SERVER_PATH, 'utf8')
    .replace(/\r?\n$/, '')
    .split(/\r?\n/).length;
  assert.ok(scopesCheckLines <= 150, `scopes-check.mjs must stay <= 150 lines (got ${scopesCheckLines})`);
  assert.ok(serverLines <= 800, `server.mjs must stay <= 800 lines (got ${serverLines})`);
});

test('control-server: centerHostId validation (AC-1/AC-4/AC-6) and control-host wiring', async (t) => {
  const { identityMod, pairingMod, envelopeMod, serverMod, tlsPinMod } = await loadClusterModules();
  const { db, center, client, clusterId } = seedCluster(t, identityMod);
  const tmpDir = makeTmpDir(t, 'gtd-ctrl-host-');
  const { createControlHost } = await import('../src/sidecar/control-host.mjs');

  // 1. Invalid non-empty or non-string centerHostId fails closed on createControlServer
  for (const badHostId of ['Bad Host!', 'ANTIGRAVITY', 123, { id: 'codex' }, 'a'.repeat(33)]) {
    await assert.rejects(
      () => serverMod.createControlServer({ db, identity: center, clusterId, port: 0, centerHostId: badHostId }),
      (err) => err?.code === 'INVALID_CENTER_HOST_ID'
    );
  }

  // 2. Trims valid centerHostId and exposes on GET /v1/state
  const srv = await serverMod.createControlServer({
    db,
    identity: center,
    clusterId,
    port: 0,
    centerHostId: ' antigravity ',
  });
  t.after(() => srv.close());
  const v1 = pairingMod.createPairingVoucher(db.conn, {
    clusterId,
    centerNodeId: center.nodeId,
    pubKeyFp: center.pubKeyFp,
  });
  await tlsPinMod.pinnedHttpsRequest({
    url: srv.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'POST',
    path: '/v1/pair/accept',
    body: buildPairPayload(pairingMod, { voucher: v1, center, node: client }),
  });
  const stateRes = await tlsPinMod.pinnedHttpsRequest({
    url: srv.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
    path: '/v1/state',
    envelope: signForRequest(envelopeMod, { method: 'GET', reqPath: '/v1/state', sender: client, center }),
  });
  assert.equal(stateRes.status, 200);
  assert.equal(stateRes.body.centerHostId, 'antigravity');

  // 3. control-host wires hostAdapter.id when present and '' when absent (Standalone)
  const hostDir1 = path.join(tmpDir, 'host-with-adapter');
  const hostDir2 = path.join(tmpDir, 'host-standalone');
  fs.mkdirSync(hostDir1, { recursive: true });
  fs.mkdirSync(hostDir2, { recursive: true });
  const { DispatchDb } = await import('../src/shared/db.mjs');
  const db1 = new DispatchDb(path.join(hostDir1, 'dispatch.db'));
  const db2 = new DispatchDb(path.join(hostDir2, 'dispatch.db'));
  t.after(() => { db1.close(); db2.close(); });

  const chWithAdapter = createControlHost({
    getDbFn: () => db1,
    getDataDirFn: () => hostDir1,
    loadConfigFn: () => ({ controlServer: { enabled: true, host: '127.0.0.1', port: 0 } }),
    hostAdapter: { id: 'antigravity', name: 'Antigravity' },
    createDiscoveryFn: null,
  });
  t.after(() => chWithAdapter.stop());
  const started1 = await chWithAdapter.start();
  assert.equal(started1.started, true);
  const { loadOrCreateNodeIdentity } = await import('../src/shared/cluster/identity.mjs');
  const id1 = loadOrCreateNodeIdentity(hostDir1);
  const peer1 = loadOrCreateNodeIdentity(path.join(tmpDir, 'peer-1'));
  const vHost1 = pairingMod.createPairingVoucher(db1.conn, { clusterId: db1.getClusterState().clusterId, centerNodeId: id1.nodeId, pubKeyFp: id1.pubKeyFp });
  await tlsPinMod.pinnedHttpsRequest({
    url: started1.runtime.url, expectedPubKeyFp: id1.pubKeyFp, method: 'POST', path: '/v1/pair/accept',
    body: buildPairPayload(pairingMod, { voucher: vHost1, center: id1, node: peer1 }),
  });
  const hostState1 = await tlsPinMod.pinnedHttpsRequest({
    url: started1.runtime.url, expectedPubKeyFp: id1.pubKeyFp, method: 'GET', path: '/v1/state',
    envelope: signForRequest(envelopeMod, { method: 'GET', reqPath: '/v1/state', sender: peer1, center: id1 }),
  });
  assert.equal(hostState1.status, 200);
  assert.equal(hostState1.body.centerHostId, 'antigravity');

  const chStandalone = createControlHost({
    getDbFn: () => db2,
    getDataDirFn: () => hostDir2,
    loadConfigFn: () => ({ controlServer: { enabled: true, host: '127.0.0.1', port: 0 } }),
    hostAdapter: null,
    mode: 'standalone-control',
    createDiscoveryFn: null,
  });
  t.after(() => chStandalone.stop());
  const started2 = await chStandalone.start();
  assert.equal(started2.started, true);
  const id2 = loadOrCreateNodeIdentity(hostDir2);
  const peer2 = loadOrCreateNodeIdentity(path.join(tmpDir, 'peer-2'));
  const vHost2 = pairingMod.createPairingVoucher(db2.conn, { clusterId: db2.getClusterState().clusterId, centerNodeId: id2.nodeId, pubKeyFp: id2.pubKeyFp });
  await tlsPinMod.pinnedHttpsRequest({
    url: started2.runtime.url, expectedPubKeyFp: id2.pubKeyFp, method: 'POST', path: '/v1/pair/accept',
    body: buildPairPayload(pairingMod, { voucher: vHost2, center: id2, node: peer2 }),
  });
  const hostState2 = await tlsPinMod.pinnedHttpsRequest({
    url: started2.runtime.url, expectedPubKeyFp: id2.pubKeyFp, method: 'GET', path: '/v1/state',
    envelope: signForRequest(envelopeMod, { method: 'GET', reqPath: '/v1/state', sender: peer2, center: id2 }),
  });
  assert.equal(hostState2.status, 200);
  assert.equal(hostState2.body.centerHostId, '');
});
