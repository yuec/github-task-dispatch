import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import tls from 'node:tls';
import { pathToFileURL } from 'node:url';
import { DispatchDb, LATEST_SCHEMA_VERSION } from '../src/shared/db.mjs';
import { initBaselineSchema, initV8Schema } from '../src/shared/db/schema.mjs';
import { HOST_CAPABILITY_ENUMS, listHostAdapters } from '../src/shared/hosts/registry.mjs';

const WORKTREE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const urlFor = (rel) => pathToFileURL(path.join(WORKTREE_ROOT, rel)).href;
const CLUSTER_IDENTITY_URL = urlFor('src/shared/cluster/identity.mjs');
const CLUSTER_PAIRING_URL = urlFor('src/shared/cluster/pairing.mjs');
const CLUSTER_ENVELOPE_URL = urlFor('src/shared/cluster/envelope.mjs');
const CONTROL_SERVER_URL = urlFor('src/control/server.mjs');
const CONTROL_TLS_PIN_URL = urlFor('src/control/tls-pin.mjs');
const CONTROL_EVENTS_URL = urlFor('src/control/events.mjs');
const HOST_RUNTIMES_URL = urlFor('src/shared/db/host-runtimes.mjs');
const MIGRATION_V9_URL = urlFor('src/shared/db/migration-v9.mjs');
const MIGRATION_V10_PATH = path.join(WORKTREE_ROOT, 'src/shared/db/migration-v10.mjs');
const HOST_RUNTIMES_PATH = path.join(WORKTREE_ROOT, 'src/shared/db/host-runtimes.mjs');
const CONTROL_EVENTS_PATH = path.join(WORKTREE_ROOT, 'src/control/events.mjs');
const V9_GLOBAL_TABLES = ['cluster_state', 'trusted_peers', 'nonce_cache', 'pairing_vouchers'];
const EXPECTED_HOST_RUNTIME_COLS = [
  'node_id', 'host_id', 'display_name', 'dispatch_transport', 'ui_surface', 'sidecar_control',
  'pid', 'runtime_available', 'capabilities_json', 'last_heartbeat_at', 'ttl_ms', 'status',
];

function makeTmpDir(t, prefix = 'gtd-hr-ev-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const lineCount = (rel) => fs.readFileSync(path.join(WORKTREE_ROOT, rel), 'utf8').replace(/\r?\n$/, '').split(/\r?\n/).length;
const listTables = (conn) => conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name);
const getTableInfo = (conn, name) => conn.prepare(`PRAGMA table_info(${name})`).all();

function seedV7Config(cfgPath, scopeRepo = 'acme/alpha') {
  const cfg = {
    version: 3,
    dispatchEnabled: true,
    githubAccounts: [],
    repos: [{ id: `repo:${scopeRepo}`, repo: scopeRepo, alias: 'alpha', localPath: '/tmp/alpha', enabled: true }],
    subscriptions: [{ id: 'sub:alpha:control', repo: scopeRepo, unit: 'Control', role: 'control', enabled: true }],
  };
  fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
}

function makeValidCapabilities(overrides = {}) {
  return {
    dispatchTransport: 'pull-only', livenessProbe: 'none', uiSurface: 'mcp-apps-sidebar',
    lifecycleHooks: 'none', sidecarHost: 'managed-child', sidecarControl: 'panel-managed',
    receiptProbe: 'none', replyRelay: 'none', sessionCleanup: 'none',
    ...overrides,
  };
}

function makeHeartbeatPayload(overrides = {}) {
  const capabilities = overrides.capabilities ?? makeValidCapabilities();
  return {
    hostId: 'custom.host_1-a', displayName: 'Custom Host 1',
    dispatchTransport: capabilities.dispatchTransport, uiSurface: capabilities.uiSurface,
    sidecarControl: capabilities.sidecarControl, pid: 4242, runtimeAvailable: true,
    capabilities, ttlMs: 90_000, status: 'online',
    ...overrides,
  };
}

async function loadAllModules() {
  const [identityMod, pairingMod, envelopeMod, serverMod, tlsPinMod, eventsMod, hostRuntimesMod] = await Promise.all([
    import(CLUSTER_IDENTITY_URL), import(CLUSTER_PAIRING_URL), import(CLUSTER_ENVELOPE_URL),
    import(CONTROL_SERVER_URL), import(CONTROL_TLS_PIN_URL), import(CONTROL_EVENTS_URL), import(HOST_RUNTIMES_URL),
  ]);
  return { identityMod, pairingMod, envelopeMod, serverMod, tlsPinMod, eventsMod, hostRuntimesMod };
}

function seedCluster(t, identityMod, { clusterId = 'cluster-ev-01', nowMs = Date.now() } = {}) {
  const dbDir = makeTmpDir(t, 'gtd-ev-db-');
  const dbPath = path.join(dbDir, 'dispatch.db');
  const db = new DispatchDb(dbPath);
  t.after(() => {
    try { db.close(); } catch (err) { assert.match(String(err?.message || err), /not open|closed/i); }
  });
  const center = identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-ev-center-'));
  const client = identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-ev-client-'));
  const other = identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-ev-other-'));
  const clusterState = db.initOrGetClusterState({ clusterId, centerNodeId: center.nodeId, nowMs });
  return { db, dbDir, dbPath, center, client, other, clusterId, clusterState };
}

function signFor(envelopeMod, { method, reqPath, rawBody = Buffer.alloc(0), sender, center, controlEpoch = 1, tsMs = Date.now(), nonce = crypto.randomBytes(16).toString('hex') }) {
  return envelopeMod.signEnvelope({
    method, path: reqPath, rawBody, senderNodeId: sender.nodeId, targetNodeId: center.nodeId,
    centerNodeId: center.nodeId, controlEpoch, privKeyPem: sender.privKeyPem, tsMs, nonce,
  });
}

async function waitForNonces(conn, pairs, timeoutMs = 2000) {
  const stmt = conn.prepare('SELECT 1 FROM nonce_cache WHERE sender_node_id = ? AND nonce = ?');
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const missing = pairs.filter(([senderNodeId, nonce]) => !stmt.get(senderNodeId, nonce));
    if (missing.length === 0) {
      // Allow the synchronous route handler in the same turn to finish registering the session and capturing baselineSaltEpoch.
      await new Promise((r) => setImmediate(r));
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for nonce_cache entries: ${missing.map(([s, n]) => `${s}:${n}`).join(', ')}`
      );
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function signedPostJson({ tlsPinMod, envelopeMod, srv, center, sender, reqPath, payload }) {
  const buf = Buffer.from(JSON.stringify(payload), 'utf8');
  return tlsPinMod.pinnedHttpsRequest({
    url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'POST', path: reqPath, body: buf,
    envelope: signFor(envelopeMod, { method: 'POST', reqPath, rawBody: buf, sender, center }),
  });
}

async function pairPeer(db, pairingMod, tlsPinMod, { srv, clusterId, center, peer, displayName = 'Peer' }) {
  const voucher = pairingMod.createPairingVoucher(db.conn, { clusterId, centerNodeId: center.nodeId, pubKeyFp: center.pubKeyFp });
  const tsMs = Date.now();
  const nonce = crypto.randomBytes(16).toString('hex');
  const signature = pairingMod.signPairingProof({
    voucherId: voucher.voucherId, centerNodeId: center.nodeId, nodeId: peer.nodeId,
    pubKeyFp: peer.pubKeyFp, tsMs, nonce, privKeyPem: peer.privKeyPem,
  });
  const res = await tlsPinMod.pinnedHttpsRequest({
    url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'POST', path: '/v1/pair/accept',
    body: {
      voucherId: voucher.voucherId, pairingToken: voucher.pairingToken, nodeId: peer.nodeId,
      pubKeyPem: peer.pubKeyPem, displayName, locality: 'local', tsMs, nonce, signature,
    },
  });
  assert.equal(res.status, 200);
  return res.body;
}

function rawHttpsRequest({ host, port, method = 'GET', reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      { host, port, method, path: reqPath, headers, rejectUnauthorized: false, maxCachedSessions: 0 },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          if (text) {
            try { json = JSON.parse(text); } catch (err) { json = { __rawText: text, __parseError: String(err?.message || err) }; }
          }
          resolve({ status: res.statusCode, headers: res.headers, text, body: json });
        });
      }
    );
    req.on('error', reject);
    if (body !== null) req.end(Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8'));
    else req.end();
  });
}

function parseSseFrames(text) {
  const frames = [];
  for (const block of String(text || '').split(/\r?\n\r?\n/)) {
    if (!block) continue;
    let id = null;
    let event = 'message';
    const dataLines = [];
    const comments = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith(':')) comments.push(line.slice(1).trim());
      else if (line.startsWith('id:')) id = line.slice(3).trim();
      else if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (comments.length > 0 && dataLines.length === 0 && id === null && event === 'message') {
      frames.push({ kind: 'comment', comment: comments.join('\n') });
    } else if (dataLines.length > 0 || id !== null || event !== 'message') {
      const rawData = dataLines.join('\n');
      let json = null;
      try { json = rawData ? JSON.parse(rawData) : null; } catch (err) { json = { __raw: rawData, __parseError: String(err?.message || err) }; }
      frames.push({ kind: 'event', id, event, rawData, data: json });
    }
  }
  return frames;
}

function startRawTlsServer(t, { certPem, keyPem, onAppData }) {
  return new Promise((resolve) => {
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
      socket.on('data', (chunk) => onAppData(chunk));
      socket.on('error', () => { return; });
    });
    // In TLS 1.3, when a client aborts immediately inside `secureConnect` before sending ClientFinished,
    // `secureConnection` may not fire on the server even though the TLS handshake & certificate exchange occurred.
    server.on('keylog', (line, tlsSocket) => {
      if (line.includes('SERVER_HANDSHAKE_TRAFFIC_SECRET')) {
        recordHandshake(tlsSocket);
      }
    });
    server.on('tlsClientError', () => { return; });
    server.listen(0, '127.0.0.1', () => {
      t.after(() => new Promise((done) => server.close(() => done())));
      resolve({ port: server.address().port, getHandshakes: () => handshakes });
    });
  });
}

function readSseUntil(streamResult, predicate, timeoutMs = 3000) {
  const stream = streamResult?.stream ?? streamResult?.response ?? streamResult;
  return new Promise((resolve, reject) => {
    let buf = '';
    let finished = false;
    const finish = (meta) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      stream.removeListener('close', onClose);
      stream.removeListener('error', onErr);
      resolve({ ...meta, text: buf, frames: parseSseFrames(buf) });
    };
    const timer = setTimeout(() => reject(new Error(`SSE wait timed out after ${timeoutMs}ms; buffer=${JSON.stringify(buf)}`)), timeoutMs);
    const onData = (chunk) => {
      buf += chunk.toString('utf8');
      if (predicate({ text: buf, frames: parseSseFrames(buf), ended: false, closed: false })) {
        finish({ ended: false, closed: false, error: null });
      }
    };
    const onEnd = () => finish({ ended: true, closed: false, error: null });
    const onClose = () => finish({ ended: false, closed: true, error: null });
    const onErr = (err) => finish({ ended: false, closed: true, error: err });
    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('close', onClose);
    stream.on('error', onErr);
  });
}

test('Schema v10: fresh empty DB, v7->v10 lossless upgrade, and v9->v10 without config.json', async (t) => {
  assert.equal(LATEST_SCHEMA_VERSION, 12);

  // 1. Fresh empty DB initializes at user_version = 12 with v9 4 tables + global host_runtimes
  const freshDb = new DispatchDb(path.join(makeTmpDir(t, 'gtd-v10-fresh-'), 'fresh.db'));
  t.after(() => freshDb.close());
  assert.equal(freshDb.getSchemaVersion(), 12);
  assert.equal(freshDb.conn.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  for (const tbl of [...V9_GLOBAL_TABLES, 'host_runtimes']) {
    assert.equal(listTables(freshDb.conn).includes(tbl), true, `missing table ${tbl}`);
  }
  const cols = getTableInfo(freshDb.conn, 'host_runtimes');
  assert.deepEqual(cols.map((c) => c.name), EXPECTED_HOST_RUNTIME_COLS);
  assert.equal(cols.some((c) => c.name === 'scope_key'), false, 'host_runtimes must be global without scope_key');
  assert.deepEqual(
    cols.filter((c) => Number(c.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk)).map((c) => c.name),
    ['node_id', 'host_id']
  );
  assert.equal(Number(cols.find((c) => c.name === 'ttl_ms').dflt_value), 90000);
  assert.equal(String(cols.find((c) => c.name === 'status').dflt_value).replace(/'/g, ''), 'online');

  // 2. Lossless v7 -> v10 upgrade with config.json
  const v7Dir = makeTmpDir(t, 'gtd-v10-from-v7-');
  const v7DbPath = path.join(v7Dir, 'v7.db');
  const v7CfgPath = path.join(v7Dir, 'config.json');
  seedV7Config(v7CfgPath, 'acme/alpha');
  const v7Conn = new DatabaseSync(v7DbPath);
  initBaselineSchema(v7Conn);
  v7Conn.prepare("INSERT INTO repos_sync_state (repo, etag, last_poll_at, updated_at) VALUES ('acme/alpha', '\"e7\"', 1000, 1000)").run();
  v7Conn.prepare("INSERT INTO repo_items (repo, number, kind, title, state, updated_at_ms, synced_at) VALUES ('acme/alpha', 7, 'issue', 'Keep V7 Row', 'open', 1000, 1000)").run();
  v7Conn.exec('PRAGMA user_version = 7');
  v7Conn.close();

  const upgradedV7 = new DispatchDb(v7DbPath, { configPath: v7CfgPath, nowMs: 1_750_000_000_000 });
  t.after(() => upgradedV7.close());
  assert.equal(upgradedV7.getSchemaVersion(), 12);
  assert.equal(upgradedV7.conn.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.equal(upgradedV7.getRepoItem('github.com|default|acme/alpha', 7)?.title, 'Keep V7 Row');
  for (const tbl of [...V9_GLOBAL_TABLES, 'host_runtimes']) {
    assert.equal(listTables(upgradedV7.conn).includes(tbl), true, `v7->v10 missing ${tbl}`);
  }

  // 3. v9 -> v10 without config.json must NOT trigger v8 backup or .v8.staged guard
  const { migrateToSchemaV9 } = await import(MIGRATION_V9_URL);
  const v9Dir = makeTmpDir(t, 'gtd-v10-from-v9-');
  const v9DbPath = path.join(v9Dir, 'v9.db');
  const v9Conn = new DatabaseSync(v9DbPath);
  initV8Schema(v9Conn);
  migrateToSchemaV9(v9Conn);
  v9Conn.prepare("INSERT INTO repos_sync_state (scope_key, git_host, account_id, repo, etag, last_poll_at, updated_at) VALUES ('github.com|default|acme/alpha', 'github.com', 'default', 'acme/alpha', '\"e9\"', 2000, 2000)").run();
  v9Conn.prepare("INSERT INTO cluster_state (id, cluster_id, center_node_id, control_epoch, cluster_salt, salt_epoch, created_at, updated_at) VALUES (1, 'c-v9', 'node:0000000000000001', 1, 'salt-v9', 1, 2000, 2000)").run();
  v9Conn.exec('PRAGMA user_version = 9');
  v9Conn.close();

  const upgradedV9 = new DispatchDb(v9DbPath);
  t.after(() => upgradedV9.close());
  assert.equal(upgradedV9.getSchemaVersion(), 12);
  assert.equal(upgradedV9.conn.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.equal(upgradedV9.getClusterState()?.clusterId, 'c-v9');
  assert.equal(upgradedV9.getRepoSyncState('github.com|default|acme/alpha')?.etag, '"e9"');
  assert.equal(listTables(upgradedV9.conn).includes('host_runtimes'), true);
  assert.deepEqual(fs.readdirSync(v9Dir).filter((f) => /bak|staged/i.test(f)), []);

  // 4. Structural boundaries: untouched schema.mjs, excluded from purge.mjs, line budgets, zero hardcoded host IDs
  assert.equal(/host_runtimes/.test(fs.readFileSync(path.join(WORKTREE_ROOT, 'src/shared/db/schema.mjs'), 'utf8')), false);
  assert.equal(/host_runtimes/.test(fs.readFileSync(path.join(WORKTREE_ROOT, 'src/shared/db/purge.mjs'), 'utf8')), false);
  assert.ok(lineCount('src/shared/db.mjs') <= 800, 'src/shared/db.mjs must stay <= 800 lines');
  for (const fullPath of [MIGRATION_V10_PATH, HOST_RUNTIMES_PATH, CONTROL_EVENTS_PATH]) {
    assert.equal(fs.existsSync(fullPath), true, `missing ${path.relative(WORKTREE_ROOT, fullPath)}`);
    const rel = path.relative(WORKTREE_ROOT, fullPath);
    assert.ok(lineCount(rel) <= 800, `${rel} must be <= 800 lines`);
    assert.equal(fs.readFileSync(fullPath, 'utf8').includes('\u00B7'), false, `${rel} must not contain U+00B7`);
  }
  const hrSrc = fs.readFileSync(HOST_RUNTIMES_PATH, 'utf8');
  for (const adapter of listHostAdapters()) {
    assert.equal(hrSrc.includes(`'${adapter.id}'`) || hrSrc.includes(`"${adapter.id}"`), false, `must not hardcode "${adapter.id}"`);
  }
});

test('host_runtimes: validates HOST_ID_RE, HOST_CAPABILITY_ENUMS, TTL clamping, status, strict isHostRuntimeOnline, and purge isolation', async (t) => {
  const [hrMod, registryMod] = await Promise.all([
    import(HOST_RUNTIMES_URL),
    import(pathToFileURL(path.join(WORKTREE_ROOT, 'src', 'shared', 'hosts', 'registry.mjs')).href),
  ]);
  assert.equal(hrMod.HOST_ID_RE, registryMod.HOST_ID_RE, 'host-runtimes.mjs must reuse registry.mjs HOST_ID_RE');
  const db = new DispatchDb(path.join(makeTmpDir(t, 'gtd-hr-unit-'), 'hr.db'));
  t.after(() => db.close());
  const nowMs = 1_750_000_000_000;
  const nodeId = 'node:1111111111111111';

  for (const badHostId of ['', 'UPPER', '-leading', '.dot', 'has space', 'a|b', 'x'.repeat(33)]) {
    assert.throws(() => hrMod.upsertHostRuntime(db.conn, { nodeId, ...makeHeartbeatPayload({ hostId: badHostId }) }, nowMs), /host.?id/i);
  }
  assert.throws(
    () => hrMod.upsertHostRuntime(db.conn, { nodeId, ...makeHeartbeatPayload({ capabilities: { ...makeValidCapabilities(), bogusCap: 'yes' } }) }, nowMs),
    /capabilit/i
  );
  for (const capKey of Object.keys(HOST_CAPABILITY_ENUMS)) {
    assert.throws(
      () => hrMod.upsertHostRuntime(db.conn, { nodeId, ...makeHeartbeatPayload({ capabilities: { ...makeValidCapabilities(), [capKey]: 'invalid-enum' } }) }, nowMs),
      new RegExp(`${capKey}|capabilit`, 'i')
    );
  }
  for (const badStatus of ['idle', 'busy', '']) {
    assert.throws(() => hrMod.upsertHostRuntime(db.conn, { nodeId, ...makeHeartbeatPayload({ status: badStatus }) }, nowMs), /status/i);
  }
  assert.throws(
    () => hrMod.upsertHostRuntime(db.conn, { nodeId, ...makeHeartbeatPayload({ dispatchTransport: 'cli-session', capabilities: makeValidCapabilities({ dispatchTransport: 'pull-only' }) }) }, nowMs),
    /conflicting.*dispatchTransport/i
  );
  assert.throws(
    () => hrMod.upsertHostRuntime(db.conn, { nodeId, ...makeHeartbeatPayload({ ui_surface: 'external-or-none', capabilities: makeValidCapabilities({ uiSurface: 'mcp-apps-sidebar' }) }) }, nowMs),
    /conflicting.*ui_surface/i
  );

  // TTL clamping [15_000, 300_000], default 90_000
  db.upsertHostRuntime({ nodeId, ...makeHeartbeatPayload({ hostId: 'h.low', ttlMs: 1_000 }) }, nowMs);
  db.upsertHostRuntime({ nodeId, ...makeHeartbeatPayload({ hostId: 'h.high', ttlMs: 999_999 }) }, nowMs);
  const noTtl = makeHeartbeatPayload({ hostId: 'h.default' });
  delete noTtl.ttlMs;
  db.upsertHostRuntime({ nodeId, ...noTtl }, nowMs);
  assert.equal(db.getHostRuntime(nodeId, 'h.low').ttlMs, 15_000);
  assert.equal(db.getHostRuntime(nodeId, 'h.high').ttlMs, 300_000);
  assert.equal(db.getHostRuntime(nodeId, 'h.default').ttlMs, 90_000);

  // Strict isHostRuntimeOnline(row, nowMs)
  assert.equal(hrMod.isHostRuntimeOnline({ status: 'online', runtime_available: 1, last_heartbeat_at: 1000, ttl_ms: 90_000 }, 90_999), true);
  assert.equal(hrMod.isHostRuntimeOnline({ status: 'online', runtime_available: 1, last_heartbeat_at: 1000, ttl_ms: 90_000 }, 91_000), false);
  assert.equal(hrMod.isHostRuntimeOnline({ status: 'online', runtime_available: 0, last_heartbeat_at: 1000, ttl_ms: 90_000 }, 50_000), false);
  assert.equal(hrMod.isHostRuntimeOnline({ status: 'offline', runtime_available: 1, last_heartbeat_at: 1000, ttl_ms: 90_000 }, 50_000), false);
  assert.equal(hrMod.isHostRuntimeOnline(null, 50_000), false);

  // Upsert on same PK (node_id, host_id) updates in place; deleteRepoData preserves host_runtimes
  db.upsertHostRuntime({ nodeId, ...makeHeartbeatPayload({ hostId: 'h.low', displayName: 'Updated', status: 'offline', ttlMs: 45_000 }) }, nowMs + 500);
  const updated = db.getHostRuntime(nodeId, 'h.low');
  assert.equal(updated.displayName, 'Updated');
  assert.equal(updated.status, 'offline');
  assert.equal(updated.ttlMs, 45_000);
  assert.equal(db.listHostRuntimes().length, 3);

  const scopeKey = 'github.com|default|acme/purge-test';
  db.upsertRepoItem({ scopeKey, repo: 'acme/purge-test', number: 1, kind: 'issue', title: 'Bye', state: 'open' }, nowMs);
  db.deleteRepoData(scopeKey, { nowMs });
  assert.equal(db.listHostRuntimes().length, 3);
});

test('heartbeat & GET /v1/state: auth, NODE_ID_MISMATCH, validation, query-bound signature, and sanitized scope projection', async (t) => {
  const { identityMod, pairingMod, envelopeMod, serverMod, tlsPinMod } = await loadAllModules();
  const { db, dbDir, center, client, clusterId } = seedCluster(t, identityMod);
  const secretToken = ['xoxb', '0000000', 'redacted-marker'].join('-');
  const alphaScope = 'github.com|default|acme/alpha';
  const betaScope = 'github.com|default|acme/beta';
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dbDir;
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
  });

  const cfgPath = path.join(dbDir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    version: 3, dispatchEnabled: true,
    channelAccounts: [{ id: 'slack-main', provider: 'slack', botToken: secretToken, appToken: ['xapp', '0000000', 'app-marker'].join('-') }],
    repos: [
      { id: `repo:${alphaScope}`, scopeKey: alphaScope, gitHost: 'github.com', accountId: 'default', repo: 'acme/alpha', enabled: true },
      { id: `repo:${betaScope}`, scopeKey: betaScope, gitHost: 'github.com', accountId: 'default', repo: 'acme/beta', enabled: true },
    ],
    subscriptions: [
      {
        id: 'sub:alpha:control', scopeKey: alphaScope, gitHost: 'github.com', accountId: 'default', repo: 'acme/alpha',
        unit: 'Control', role: 'control', nodeId: center.nodeId, hostId: 'center-host', enabled: true,
        humanChannel: { enabled: true, provider: 'slack', accountId: 'slack-main', channelId: 'C_ALPHA' },
      },
      {
        id: 'sub:alpha:worker', scopeKey: alphaScope, gitHost: 'github.com', accountId: 'default', repo: 'acme/alpha',
        unit: 'Worker', role: 'worker', enabled: true,
        poolMembers: [{ memberId: 'w-1', displayName: 'Worker 1', nodeId: client.nodeId, hostId: 'custom.host_1-a', enabled: true }],
      },
      { id: 'sub:beta:control', scopeKey: betaScope, gitHost: 'github.com', accountId: 'default', repo: 'acme/beta', unit: 'Control', role: 'control', enabled: true },
    ],
  }, null, 2), 'utf8');

  const nowMs = Date.now();
  db.upsertRepoItem({ scopeKey: alphaScope, repo: 'acme/alpha', number: 12, kind: 'issue', title: 'Alpha Task', state: 'open', stage: 'stage:work' }, nowMs);
  db.upsertRepoItem({ scopeKey: betaScope, repo: 'acme/beta', number: 99, kind: 'issue', title: 'Beta Secret Issue', state: 'open', stage: 'stage:judge' }, nowMs);
  db.acquireOccupancy({ memberId: 'w-1', scopeKey: alphaScope, repo: 'acme/alpha', number: 12, slot: 'default', subscriptionId: 'sub:alpha:worker', nowMs });
  db.acquireOccupancy({ memberId: 'b-1', scopeKey: betaScope, repo: 'acme/beta', number: 99, slot: 'default', subscriptionId: 'sub:beta:control', nowMs });

  const srv = await serverMod.createControlServer({ db, identity: center, clusterId, port: 0, configPath: cfgPath });
  t.after(() => srv.close());

  // Unpaired calls rejected with zero DB writes
  for (const [method, reqPath, body] of [
    ['POST', '/v1/clients/heartbeat', makeHeartbeatPayload()],
    ['GET', `/v1/state?scopeKey=${encodeURIComponent(alphaScope)}`, null],
    ['GET', '/v1/events?mode=poll&timeoutMs=50', null],
  ]) {
    const res = await tlsPinMod.pinnedHttpsRequest({ url: srv.url, expectedPubKeyFp: center.pubKeyFp, method, path: reqPath, ...(body ? { body } : {}) });
    assert.ok(res.status === 401 || res.status === 403, `expected 401/403 for unpaired ${method} ${reqPath}`);
  }
  assert.equal(db.conn.prepare('SELECT COUNT(*) AS cnt FROM host_runtimes').get().cnt, 0);

  await pairPeer(db, pairingMod, tlsPinMod, { srv, clusterId, center, peer: client });

  // Spoofed nodeId (including dual nodeId + node_id) -> 403 NODE_ID_MISMATCH; capability conflict -> 400
  for (const spoofed of [{ nodeId: 'node:deadbeefdeadbeef' }, { nodeId: client.nodeId, node_id: 'node:deadbeefdeadbeef' }]) {
    const mismatchRes = await signedPostJson({
      tlsPinMod, envelopeMod, srv, center, sender: client, reqPath: '/v1/clients/heartbeat',
      payload: makeHeartbeatPayload(spoofed),
    });
    assert.equal(mismatchRes.status, 403);
    assert.equal(mismatchRes.body?.code, 'NODE_ID_MISMATCH');
  }

  for (const badPayload of [
    { capabilities: { ...makeValidCapabilities(), dispatchTransport: 'carrier-pigeon' } },
    { dispatchTransport: 'cli-session', uiSurface: 'external-or-none', capabilities: makeValidCapabilities() },
    { sidecar_control: 'external-or-none', capabilities: makeValidCapabilities() },
  ]) {
    const badCapRes = await signedPostJson({
      tlsPinMod, envelopeMod, srv, center, sender: client, reqPath: '/v1/clients/heartbeat',
      payload: makeHeartbeatPayload(badPayload),
    });
    assert.equal(badCapRes.status, 400);
    assert.equal(badCapRes.body?.code, 'INVALID_HEARTBEAT');
  }
  assert.equal(db.conn.prepare('SELECT COUNT(*) AS cnt FROM host_runtimes').get().cnt, 0);

  // Valid heartbeat derives node_id from senderNodeId, clamps ttlMs, and ignores client lastHeartbeatAt
  const hbBefore = Date.now();
  const hbRes = await signedPostJson({
    tlsPinMod, envelopeMod, srv, center, sender: client, reqPath: '/v1/clients/heartbeat',
    payload: makeHeartbeatPayload({ ttlMs: 5_000, lastHeartbeatAt: 4_102_444_800_000, last_heartbeat_at: 4_102_444_800_000 }),
  });
  assert.equal(hbRes.status, 200);
  assert.equal(hbRes.body.ok, true);
  const storedHb = db.getHostRuntime(client.nodeId, 'custom.host_1-a');
  assert.equal(storedHb?.ttlMs, 15_000);
  assert.ok(storedHb.lastHeartbeatAt >= hbBefore && storedHb.lastHeartbeatAt <= Date.now() + 1000);
  assert.equal(db.getHostRuntime(client.nodeId, 'custom.host_1-a', { nowMs: storedHb.lastHeartbeatAt + 365 * 86_400_000 }).online, false);

  const zeroHbRes = await signedPostJson({
    tlsPinMod, envelopeMod, srv, center, sender: client, reqPath: '/v1/clients/heartbeat',
    payload: makeHeartbeatPayload({ hostId: 'custom.zero', lastHeartbeatAt: 0, last_heartbeat_at: 0 }),
  });
  assert.equal(zeroHbRes.status, 200);
  assert.equal(zeroHbRes.body.runtime.online, true);
  assert.ok(zeroHbRes.body.runtime.lastHeartbeatAt >= hbBefore);

  // Query-bound signature tamper check & invalid scopeKey check
  const alphaPath = `/v1/state?scopeKey=${encodeURIComponent(alphaScope)}`;
  const betaPath = `/v1/state?scopeKey=${encodeURIComponent(betaScope)}`;
  const tamperedRes = await tlsPinMod.pinnedHttpsRequest({
    url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'GET', path: betaPath,
    envelope: signFor(envelopeMod, { method: 'GET', reqPath: alphaPath, sender: client, center }),
  });
  assert.ok(tamperedRes.status === 401 || tamperedRes.status === 403);
  assert.equal(tamperedRes.body?.code, 'BAD_SIGNATURE');

  for (const badPath of ['/v1/state?scopeKey=NOT_A_VALID_SCOPE_KEY', `/v1/state?scopeKey=${encodeURIComponent(alphaScope)}&scopeKey=${encodeURIComponent(betaScope)}`]) {
    const invalidScopeRes = await tlsPinMod.pinnedHttpsRequest({
      url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'GET', path: badPath,
      envelope: signFor(envelopeMod, { method: 'GET', reqPath: badPath, sender: client, center }),
    });
    assert.equal(invalidScopeRes.status, 400);
    assert.equal(invalidScopeRes.body?.code, 'INVALID_SCOPE_KEY');
  }

  // Exact SQL stageSummary aggregation (> 200 open items) and corrupt config.json -> 500 CONFIG_READ_ERROR
  for (let i = 1000; i < 1205; i += 1) {
    db.upsertRepoItem({ scopeKey: alphaScope, repo: 'acme/alpha', number: i, kind: 'issue', title: `Item ${i}`, state: 'open', stage: 'stage:work' }, nowMs);
  }
  const stateRes = await tlsPinMod.pinnedHttpsRequest({
    url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'GET', path: alphaPath,
    envelope: signFor(envelopeMod, { method: 'GET', reqPath: alphaPath, sender: client, center }),
  });
  assert.equal(stateRes.status, 200);
  assert.equal(stateRes.body.ok, true);
  assert.equal(stateRes.body.proto, 1);
  assert.equal(stateRes.body.centerNodeId, center.nodeId);
  assert.equal(stateRes.body.controlEpoch, 1);
  assert.equal(stateRes.body.saltEpoch, 1);
  assert.equal(stateRes.body.instanceBootId, srv.instanceBootId);
  assert.equal(stateRes.body.controlOnline, true);
  assert.equal(typeof stateRes.body.serverTimeMs, 'number');
  assert.ok(stateRes.body.hostRuntimes.some((r) => r.nodeId === client.nodeId && r.hostId === 'custom.host_1-a'));
  assert.equal(stateRes.body.scope?.stageSummary?.['stage:work'], 206);
  const serialized = JSON.stringify(stateRes.body);
  for (const forbidden of [secretToken, 'app-marker', 'downloadUrl', 'clusterSalt', 'acme/beta', 'Beta Secret Issue']) {
    assert.equal(serialized.includes(forbidden), false, `state projection leaked ${forbidden}`);
  }
  assert.equal(serialized.includes('custom.host_1-a'), true);
  assert.equal(serialized.includes('stage:work'), true);

  const bareState = await tlsPinMod.pinnedHttpsRequest({
    url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'GET', path: '/v1/state',
    envelope: signFor(envelopeMod, { method: 'GET', reqPath: '/v1/state', sender: client, center }),
  });
  assert.equal(bareState.status, 200);
  assert.equal(bareState.body.controlOnline, true);
  assert.equal(bareState.body.scope ?? null, null);
  assert.deepEqual(bareState.body.configuredScopeKeys, [alphaScope, betaScope]);

  fs.writeFileSync(cfgPath, '{CORRUPT JSON', 'utf8');
  const corruptRes = await tlsPinMod.pinnedHttpsRequest({
    url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'GET', path: alphaPath,
    envelope: signFor(envelopeMod, { method: 'GET', reqPath: alphaPath, sender: client, center }),
  });
  assert.equal(corruptRes.status, 500);
  assert.equal(corruptRes.body?.code, 'CONFIG_READ_ERROR');

  const bareCorruptRes = await tlsPinMod.pinnedHttpsRequest({
    url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'GET', path: '/v1/state',
    envelope: signFor(envelopeMod, { method: 'GET', reqPath: '/v1/state', sender: client, center }),
  });
  assert.equal(bareCorruptRes.status, 500);
  assert.equal(bareCorruptRes.body?.code, 'CONFIG_READ_ERROR');
});

test('events: ring buffer resync, SSE keepalive/live push, long-poll timeout/wake, replay block, and zero-byte TLS stream pin', async (t) => {
  const { identityMod, pairingMod, envelopeMod, serverMod, tlsPinMod, eventsMod } = await loadAllModules();

  // Direct ring-buffer semantics and default poll/keepalive bounds
  assert.ok(eventsMod.MAX_EVENT_POLL_TIMEOUT_MS <= 25_000, 'max poll timeout must be <= 25s');
  assert.ok(eventsMod.DEFAULT_SSE_KEEPALIVE_MS >= 15_000 && eventsMod.DEFAULT_SSE_KEEPALIVE_MS <= 25_000, 'default SSE keepalive must be 15-25s');
  const bus = eventsMod.createControlEventBus({ instanceBootId: 'boot-1', controlEpoch: 1, maxBufferSize: 3 });
  t.after(() => bus.close());
  for (let i = 1; i <= 5; i += 1) bus.publish({ type: 'heartbeat', index: i });
  assert.equal(bus.getLatestSeq(), 5);
  assert.equal(bus.getEventsSince({ bootId: 'other-boot', sinceSeq: 4 }).resync, true);
  assert.equal(bus.getEventsSince({ bootId: 'boot-1', sinceSeq: 99 }).resync, true);
  assert.equal(bus.getEventsSince({ bootId: 'boot-1', sinceSeq: 0 }).resync, true);
  const edge = bus.getEventsSince({ bootId: 'boot-1', sinceSeq: 2 });
  assert.equal(edge.resync, false);
  assert.deepEqual(edge.events.map((e) => e.seq), [3, 4, 5]);

  // pinnedHttpsStreamRequest rejects plain http and sends 0 bytes to rogue Ed25519 TLS server
  const { db, center, client, clusterId } = seedCluster(t, identityMod);
  const rogue = identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-stream-rogue-'));
  const rogueCert = identityMod.createSelfSignedTlsCert({ privKeyPem: rogue.privKeyPem, pubKeyPem: rogue.pubKeyPem, nodeId: rogue.nodeId });
  await assert.rejects(
    () => tlsPinMod.pinnedHttpsStreamRequest({ url: 'http://127.0.0.1:45555', expectedPubKeyFp: center.pubKeyFp, method: 'GET', path: '/v1/events?mode=sse' }),
    /https/i
  );
  let rogueBytes = 0;
  const rogueSrv = await startRawTlsServer(t, { certPem: rogueCert.certPem, keyPem: rogue.privKeyPem, onAppData: (c) => { rogueBytes += c.length; } });
  await assert.rejects(
    () => tlsPinMod.pinnedHttpsStreamRequest({ url: `https://127.0.0.1:${rogueSrv.port}`, expectedPubKeyFp: center.pubKeyFp, method: 'GET', path: '/v1/events?mode=sse' }),
    /pin|fingerprint|mismatch|pubKeyFp/i
  );
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(rogueSrv.getHandshakes(), 1);
  assert.equal(rogueBytes, 0);

  // Live SSE keepalive, event push, AbortSignal, replay block, ring overflow resync, and long-poll timeout/wake
  const srv = await serverMod.createControlServer({ db, identity: center, clusterId, port: 0, maxEventsBuffer: 3, keepaliveIntervalMs: 120 });
  t.after(() => srv.close());
  await pairPeer(db, pairingMod, tlsPinMod, { srv, clusterId, center, peer: client });

  const ac = new AbortController();
  const ssePath = `/v1/events?bootId=${encodeURIComponent(srv.instanceBootId)}&mode=sse&sinceSeq=0`;
  const sseEnv = signFor(envelopeMod, { method: 'GET', reqPath: ssePath, sender: client, center });
  const sseConn = await tlsPinMod.pinnedHttpsStreamRequest({
    url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'GET', path: ssePath, envelope: sseEnv, signal: ac.signal,
  });
  assert.equal(sseConn.status, 200);
  assert.match(String(sseConn.headers['content-type'] || ''), /text\/event-stream/i);
  await readSseUntil(sseConn, ({ frames }) => frames.some((f) => f.kind === 'comment'), 2000);
  const eventSeen = readSseUntil(sseConn, ({ frames }) => frames.some((f) => f.kind === 'event' && f.data?.hostId === 'custom.sse'), 2000);
  assert.equal((await signedPostJson({ tlsPinMod, envelopeMod, srv, center, sender: client, reqPath: '/v1/clients/heartbeat', payload: makeHeartbeatPayload({ hostId: 'custom.sse' }) })).status, 200);
  await eventSeen;
  // Envelope metadata (seq, type, tsMs) cannot be overwritten by evt.data
  const spoofSeen = readSseUntil(sseConn, ({ frames }) => frames.some((f) => f.event === 'custom_evt' && f.data?.hostId === 'h1'), 2000);
  const publishedSpoof = srv.events.publish({ type: 'custom_evt', data: { seq: 999, type: 'resync', tsMs: 0, hostId: 'h1' } });
  const spoofRes = await spoofSeen;
  const spoofFrame = spoofRes.frames.find((f) => f.event === 'custom_evt');
  assert.equal(spoofFrame?.data?.seq, publishedSpoof.seq);
  assert.equal(spoofFrame?.data?.type, 'custom_evt');
  assert.equal(spoofFrame?.data?.tsMs, publishedSpoof.tsMs);
  ac.abort();

  // Reconnect reusing old nonce rejected
  const replayRes = await tlsPinMod.pinnedHttpsRequest({ url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'GET', path: ssePath, envelope: sseEnv });
  assert.ok(replayRes.status === 401 || replayRes.status === 403 || replayRes.status === 409);
  assert.equal(replayRes.body?.code, 'NONCE_REPLAY');

  // Overflow ring buffer (maxEventsBuffer = 3), then verify bootId mismatch, future sinceSeq, and overflow resync
  for (let i = 1; i <= 4; i += 1) {
    await signedPostJson({ tlsPinMod, envelopeMod, srv, center, sender: client, reqPath: '/v1/clients/heartbeat', payload: makeHeartbeatPayload({ hostId: `overflow-${i}` }) });
  }
  for (const resyncPath of [
    '/v1/events?bootId=wrong-boot&mode=sse&sinceSeq=0',
    `/v1/events?bootId=${encodeURIComponent(srv.instanceBootId)}&mode=sse&sinceSeq=999`,
    `/v1/events?bootId=${encodeURIComponent(srv.instanceBootId)}&mode=sse&sinceSeq=0`,
  ]) {
    const conn = await tlsPinMod.pinnedHttpsStreamRequest({
      url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'GET', path: resyncPath,
      envelope: signFor(envelopeMod, { method: 'GET', reqPath: resyncPath, sender: client, center }),
    });
    const res = await readSseUntil(conn, ({ frames }) => frames.some((f) => f.event === 'resync'), 2000);
    const frame = res.frames.find((f) => f.event === 'resync');
    assert.ok(frame, `expected resync event for ${resyncPath}`);
    assert.equal(frame.data?.instanceBootId, srv.instanceBootId);
    assert.equal(typeof frame.data?.latestSeq, 'number');
    assert.ok(frame.data?.reason);
    conn.destroy?.();
  }

  // Long-poll timeout and live wake
  const latestSeq = srv.events.getLatestSeq();
  const timeoutPath = `/v1/events?bootId=${encodeURIComponent(srv.instanceBootId)}&mode=poll&sinceSeq=${latestSeq}&timeoutMs=150`;
  const timeoutRes = await tlsPinMod.pinnedHttpsRequest({
    url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'GET', path: timeoutPath,
    envelope: signFor(envelopeMod, { method: 'GET', reqPath: timeoutPath, sender: client, center }),
  });
  assert.equal(timeoutRes.status, 200);
  assert.equal(timeoutRes.body.resync, false);
  assert.deepEqual(timeoutRes.body.events, []);

  const wakeNonce = crypto.randomBytes(16).toString('hex');
  const wakePath = `/v1/events?bootId=${encodeURIComponent(srv.instanceBootId)}&mode=poll&sinceSeq=${latestSeq}&timeoutMs=5000`;
  const pollPromise = tlsPinMod.pinnedHttpsRequest({
    url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'GET', path: wakePath,
    envelope: signFor(envelopeMod, { method: 'GET', reqPath: wakePath, sender: client, center, nonce: wakeNonce }),
  });
  await waitForNonces(db.conn, [[client.nodeId, wakeNonce]]);
  await signedPostJson({ tlsPinMod, envelopeMod, srv, center, sender: client, reqPath: '/v1/clients/heartbeat', payload: makeHeartbeatPayload({ hostId: 'custom.poll' }) });
  const wakeRes = await pollPromise;
  assert.equal(wakeRes.status, 200);
  assert.ok(wakeRes.body.events.some((e) => e.data?.hostId === 'custom.poll'));
  await assert.rejects(
    () => waitForNonces(db.conn, [[client.nodeId, 'missing-nonce-timeout-check']], 25),
    /Timed out after 25ms waiting for nonce_cache entries/
  );
});

test('revocation: events.closePeer and cross-process DB revoked_at cut SSE (push & keepalive) and pending long-poll', async (t) => {
  const { identityMod, pairingMod, envelopeMod, serverMod, tlsPinMod } = await loadAllModules();
  const { db, dbPath, center, client, other, clusterId } = seedCluster(t, identityMod);
  const srv = await serverMod.createControlServer({ db, identity: center, clusterId, port: 0, keepaliveIntervalMs: 120 });
  t.after(() => srv.close());
  await pairPeer(db, pairingMod, tlsPinMod, { srv, clusterId, center, peer: client, displayName: 'Target' });
  await pairPeer(db, pairingMod, tlsPinMod, { srv, clusterId, center, peer: other, displayName: 'Other' });

  // 1. Explicit events.closePeer(nodeId) closes target SSE immediately
  const ssePath1 = `/v1/events?bootId=${encodeURIComponent(srv.instanceBootId)}&mode=sse&sinceSeq=0`;
  const sse1Nonce = crypto.randomBytes(16).toString('hex');
  const sse1 = await tlsPinMod.pinnedHttpsStreamRequest({
    url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'GET', path: ssePath1,
    envelope: signFor(envelopeMod, { method: 'GET', reqPath: ssePath1, sender: client, center, nonce: sse1Nonce }),
  });
  assert.equal(sse1.status, 200);
  const closeWait1 = readSseUntil(sse1, ({ ended, closed }) => ended || closed, 2000);
  await waitForNonces(db.conn, [[client.nodeId, sse1Nonce]]);
  srv.events.closePeer(client.nodeId);
  assert.equal((await closeWait1).ended || (await closeWait1).closed, true);

  // 2. Cross-process DB revocation + salt_epoch rotation: revoked B disconnects, active A gets salt_epoch_changed resync
  const seqBefore = srv.events.getLatestSeq();
  const ssePath2 = `/v1/events?bootId=${encodeURIComponent(srv.instanceBootId)}&mode=sse&sinceSeq=${seqBefore}`;
  const sseB = await tlsPinMod.pinnedHttpsStreamRequest({
    url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'GET', path: ssePath2,
    envelope: signFor(envelopeMod, { method: 'GET', reqPath: ssePath2, sender: client, center }),
  });
  assert.equal(sseB.status, 200);
  const sseA = await tlsPinMod.pinnedHttpsStreamRequest({
    url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'GET', path: ssePath2,
    envelope: signFor(envelopeMod, { method: 'GET', reqPath: ssePath2, sender: other, center }),
  });
  assert.equal(sseA.status, 200);
  const keepaliveCutB = readSseUntil(sseB, ({ ended, closed }) => ended || closed, 2000);
  const resyncWaitA = readSseUntil(sseA, ({ frames }) => frames.some((f) => f.event === 'resync'), 2000);
  const pollPath = `/v1/events?bootId=${encodeURIComponent(srv.instanceBootId)}&mode=poll&sinceSeq=${seqBefore}&timeoutMs=5000`;
  const pollStart = Date.now();
  const pollBNonce = crypto.randomBytes(16).toString('hex');
  const pollANonce = crypto.randomBytes(16).toString('hex');
  const pollB = tlsPinMod.pinnedHttpsRequest({
    url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'GET', path: pollPath,
    envelope: signFor(envelopeMod, { method: 'GET', reqPath: pollPath, sender: client, center, nonce: pollBNonce }),
  });
  const pollA = tlsPinMod.pinnedHttpsRequest({
    url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'GET', path: pollPath,
    envelope: signFor(envelopeMod, { method: 'GET', reqPath: pollPath, sender: other, center, nonce: pollANonce }),
  });
  await waitForNonces(db.conn, [
    [client.nodeId, pollBNonce],
    [other.nodeId, pollANonce],
  ]);

  const extConn = new DatabaseSync(dbPath);
  extConn.exec('PRAGMA busy_timeout = 5000;');
  try {
    extConn.prepare('UPDATE trusted_peers SET revoked_at = ? WHERE node_id = ?').run(Date.now(), client.nodeId);
    extConn.prepare('UPDATE cluster_state SET salt_epoch = salt_epoch + 1 WHERE id = 1').run();
  } finally {
    extConn.close();
  }

  // Keepalive tick disconnects B and sends salt_epoch_changed resync to active A
  const cutRes = await keepaliveCutB;
  assert.equal(cutRes.ended || cutRes.closed, true, 'keepalive tick must detect cross-process revocation and cut SSE');
  assert.equal(cutRes.frames.some((f) => f.event === 'resync'), false);
  const resyncARes = await resyncWaitA;
  const resyncAFrame = resyncARes.frames.find((f) => f.event === 'resync');
  assert.equal(resyncAFrame?.data?.reason, 'salt_epoch_changed');
  assert.equal(resyncAFrame?.data?.saltEpoch, 2);

  // Event from `other` wakes/cuts revoked B long-poll without leaking `other.secret`, while A gets salt_epoch_changed resync
  assert.equal((await signedPostJson({ tlsPinMod, envelopeMod, srv, center, sender: other, reqPath: '/v1/clients/heartbeat', payload: makeHeartbeatPayload({ hostId: 'other.secret' }) })).status, 200);
  const [pollBRes, pollARes] = await Promise.all([pollB, pollA]);
  assert.ok(Date.now() - pollStart < 2000);
  assert.equal(pollBRes.status, 403);
  assert.equal(pollBRes.body?.code, 'PEER_REVOKED');
  assert.equal(JSON.stringify(pollBRes.body).includes('other.secret'), false);
  assert.equal(pollARes.status, 200);
  assert.equal(pollARes.body?.resync, true);
  assert.equal(pollARes.body?.reason, 'salt_epoch_changed');
  assert.equal(pollARes.body?.saltEpoch, 2);
});

test('Host whitelist: loopback-strict vs non-loopback LAN interfaces, allowedHosts, IPv6 brackets, and Origin block', async (t) => {
  const { identityMod, serverMod } = await loadAllModules();
  const { db, center, clusterId } = seedCluster(t, identityMod);
  const externalIps = [];
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const addr of addrs || []) {
      if (!addr || addr.internal) continue;
      if (addr.family === 'IPv4') externalIps.push({ family: 4, host: addr.address });
      else if (addr.family === 'IPv6' && !addr.address.toLowerCase().startsWith('fe80:')) externalIps.push({ family: 6, host: addr.address });
    }
  }

  const loopSrv = await serverMod.createControlServer({
    db, identity: center, clusterId, host: '127.0.0.1', port: 0, allowedHosts: ['control.lan.local', '[2001:db8::42]'],
  });
  t.after(() => loopSrv.close());
  for (const okHost of [`127.0.0.1:${loopSrv.port}`, `LOCALHOST:${loopSrv.port}`, `CONTROL.LAN.LOCAL:${loopSrv.port}`, `[2001:DB8::42]:${loopSrv.port}`]) {
    assert.equal((await rawHttpsRequest({ host: '127.0.0.1', port: loopSrv.port, reqPath: '/v1/health', headers: { Host: okHost } })).status, 200, okHost);
  }
  for (const badHost of [
    `evil.example.com:${loopSrv.port}`, `control.lan.local:${loopSrv.port + 1}`, `2001:db8::42:${loopSrv.port}`,
    ...externalIps.map((x) => (x.family === 6 ? `[${x.host}]:${loopSrv.port}` : `${x.host}:${loopSrv.port}`)),
  ]) {
    const res = await rawHttpsRequest({ host: '127.0.0.1', port: loopSrv.port, reqPath: '/v1/health', headers: { Host: badHost } });
    assert.equal(res.status, 403, badHost);
    assert.equal(res.body?.code, 'HOST_REJECTED');
  }

  const lanSrv = await serverMod.createControlServer({ db, identity: center, clusterId, host: '0.0.0.0', port: 0 });
  t.after(() => lanSrv.close());
  for (const info of externalIps) {
    const h = info.family === 6 ? `[${info.host}]:${lanSrv.port}` : `${info.host}:${lanSrv.port}`;
    assert.equal((await rawHttpsRequest({ host: '127.0.0.1', port: lanSrv.port, reqPath: '/v1/health', headers: { Host: h } })).status, 200, h);
  }
  const rebind = await rawHttpsRequest({ host: '127.0.0.1', port: lanSrv.port, reqPath: '/v1/health', headers: { Host: `evil.example.com:${lanSrv.port}` } });
  assert.equal(rebind.status, 403);
  assert.equal(rebind.body?.code, 'HOST_REJECTED');
  for (const headers of [{ Origin: 'https://evil.example.com' }, { Origin: 'null' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
    const res = await rawHttpsRequest({ host: '127.0.0.1', port: lanSrv.port, reqPath: '/v1/health', headers });
    assert.equal(res.status, 403);
    assert.equal(res.body?.code, 'ORIGIN_REJECTED');
  }
});
