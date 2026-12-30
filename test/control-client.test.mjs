import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { DispatchDb } from '../src/shared/db.mjs';
import {
  HOST_CAPABILITY_ENUMS,
  HostAdapterRegistry,
  getDefaultHostRegistry,
  getHostAdapter,
  listHostAdapters,
} from '../src/shared/hosts/index.mjs';
import { buildIsolatedEnv, installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const WORKTREE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const urlFor = (rel) => pathToFileURL(path.join(WORKTREE_ROOT, rel)).href;

const CONTROL_CLIENT_PATH = path.join(WORKTREE_ROOT, 'src/client/control-client.mjs');
const CONTROL_CLIENT_STATE_PATH = path.join(WORKTREE_ROOT, 'src/client/control-client-state.mjs');
const THIN_RUNTIME_PATH = path.join(WORKTREE_ROOT, 'src/server/thin-client-runtime.mjs');
const CLIENT_STATE_PATH = path.join(WORKTREE_ROOT, 'src/server/client-state.mjs');
const STATE_PATH = path.join(WORKTREE_ROOT, 'src/server/state.mjs');
const MCP_SERVER_PATH = path.join(WORKTREE_ROOT, 'src/server/mcp-server.mjs');
const ACTIONS_DIR = path.join(WORKTREE_ROOT, 'src/server/actions');

const CONTROL_CLIENT_URL = urlFor('src/client/control-client.mjs');
const CLIENT_STATE_URL = urlFor('src/server/client-state.mjs');
const CLUSTER_IDENTITY_URL = urlFor('src/shared/cluster/identity.mjs');
const CLUSTER_PAIRING_URL = urlFor('src/shared/cluster/pairing.mjs');
const CLUSTER_ENVELOPE_URL = urlFor('src/shared/cluster/envelope.mjs');
const CLUSTER_LAN_URL = urlFor('src/shared/cluster/lan-discovery.mjs');
const CLUSTER_STATE_URL = urlFor('src/shared/db/cluster-state.mjs');
const CONTROL_SERVER_URL = urlFor('src/control/server.mjs');
const CONTROL_TLS_PIN_URL = urlFor('src/control/tls-pin.mjs');

const MIDDLE_DOT = '\u00b7';
const TEST_FAKE_FP = 'deadbeef01234567'.repeat(4);

const ALLOWED_OFFLINE_ACTIONS = [
  'ui_check_health',
  'ui_open_external_url',
  'ui_list_conversations',
  'ui_pick_directory',
];
const OFFLINE_RECOVERY_ACTIONS = ['ui_control_self_revoke'];

function makeTmpDir(t, prefix = 'gtd-client-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function lineCount(relPath) {
  const raw = fs.readFileSync(path.join(WORKTREE_ROOT, relPath), 'utf8');
  return raw ? raw.replace(/\r?\n$/, '').split(/\r?\n/).length : 0;
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

async function waitForCondition(predicate, timeoutMs = 4000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function discoverRegisteredActions() {
  const uiActions = [];
  const channelActions = [];
  for (const file of fs.readdirSync(ACTIONS_DIR).sort()) {
    if (!file.endsWith('.mjs')) continue;
    const text = fs.readFileSync(path.join(ACTIONS_DIR, file), 'utf8');
    if (file === 'business-flows.mjs') {
      for (const m of text.matchAll(/'(ui_[a-z0-9_]+)'/g)) {
        if (m[1].startsWith('ui_channel_')) channelActions.push(m[1]);
        else uiActions.push(m[1]);
      }
      continue;
    }
    for (const m of text.matchAll(/registerUiAction\(\s*['"`](ui_[a-z0-9_]+)['"`]/g)) {
      if (m[1].startsWith('ui_channel_')) channelActions.push(m[1]);
      else uiActions.push(m[1]);
    }
  }
  return {
    uiActions: [...new Set(uiActions)].sort(),
    channelActions: [...new Set(channelActions)].sort(),
  };
}

function createFakeScheduler() {
  let nextId = 1;
  const timers = [];
  return {
    timers,
    hasPending: () => timers.some((item) => !item.cancelled && !item.fired),
    delays: () => timers.map((item) => item.delayMs),
    scheduleFn(fn, delayMs) {
      const entry = { id: nextId++, fn, delayMs, cancelled: false, fired: false };
      timers.push(entry);
      return entry.id;
    },
    clearScheduleFn(id) {
      const found = timers.find((item) => item.id === id);
      if (found) found.cancelled = true;
    },
    async flushNext() {
      const next = timers.find((item) => !item.cancelled && !item.fired);
      if (!next) return false;
      next.fired = true;
      await next.fn();
      return true;
    },
  };
}

function makeCustomHostAdapter(id = 'custom.thin-host') {
  const noop = () => '';
  return {
    id,
    name: 'Custom Thin Host',
    capabilities: {
      dispatchTransport: 'pull-only',
      livenessProbe: 'none',
      uiSurface: 'external-or-none',
      lifecycleHooks: 'none',
      sidecarHost: 'managed-child',
      sidecarControl: 'external-managed',
      receiptProbe: 'none',
      replyRelay: 'none',
      sessionCleanup: 'none',
    },
    resolveDataDir: () => '/tmp/custom-thin-host',
    isOwnPluginDataDir: () => false,
    getRuntimeStatus: () => ({ available: true }),
    getCliCommand: () => 'custom-thin-cli',
    isActiveInEnv: () => false,
    detectSessionId: noop,
    extractMetaConversationId: noop,
    getUiToolMeta: () => ({}),
    getHandshakeFallbackHint: noop,
    getDefaultView: () => 'board',
    getToolchainExtras: () => [],
    getConversationEnvVar: noop,
  };
}

async function loadClusterModules() {
  const [identityMod, pairingMod, envelopeMod, serverMod, tlsPinMod, clientMod, clientStateMod] = await Promise.all([
    import(CLUSTER_IDENTITY_URL),
    import(CLUSTER_PAIRING_URL),
    import(CLUSTER_ENVELOPE_URL),
    import(CONTROL_SERVER_URL),
    import(CONTROL_TLS_PIN_URL),
    import(CONTROL_CLIENT_URL),
    import(CLIENT_STATE_URL),
  ]);
  return { identityMod, pairingMod, envelopeMod, serverMod, tlsPinMod, clientMod, clientStateMod };
}

async function seedPairedServer(t, mods, { clusterId = 'cluster-client-01', epoch = 1, maxEventsBuffer = 64 } = {}) {
  const dbDir = makeTmpDir(t, 'gtd-ctrl-client-db-');
  const dbPath = path.join(dbDir, 'dispatch.db');
  const db = new DispatchDb(dbPath);
  t.after(() => {
    try {
      db.close();
    } catch (err) {
      assert.match(String(err?.message || err), /not open|closed/i);
    }
  });
  const center = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-cc-center-'));
  const client = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-cc-client-'));
  const rogue = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-cc-rogue-'));
  db.initOrGetClusterState({ clusterId, centerNodeId: center.nodeId, nowMs: Date.now() });
  if (epoch > 1) {
    db.conn.prepare('UPDATE cluster_state SET control_epoch = ? WHERE id = 1').run(epoch);
  }
  const srv = await mods.serverMod.createControlServer({
    db,
    identity: center,
    clusterId,
    host: '127.0.0.1',
    port: 0,
    maxEventsBuffer,
    sseKeepaliveMs: 200,
  });
  t.after(() => srv.close());

  const voucher = mods.pairingMod.createPairingVoucher(db.conn, {
    clusterId,
    centerNodeId: center.nodeId,
    pubKeyFp: center.pubKeyFp,
  });
  const tsMs = Date.now();
  const nonce = crypto.randomBytes(16).toString('hex');
  const signature = mods.pairingMod.signPairingProof({
    voucherId: voucher.voucherId,
    centerNodeId: center.nodeId,
    nodeId: client.nodeId,
    pubKeyFp: client.pubKeyFp,
    tsMs,
    nonce,
    privKeyPem: client.privKeyPem,
  });
  const pairRes = await mods.tlsPinMod.pinnedHttpsRequest({
    url: srv.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'POST',
    path: '/v1/pair/accept',
    body: {
      voucherId: voucher.voucherId,
      pairingToken: voucher.pairingToken,
      nodeId: client.nodeId,
      pubKeyPem: client.pubKeyPem,
      displayName: 'Thin Client Test',
      locality: 'local',
      tsMs,
      nonce,
      signature,
    },
  });
  assert.equal(pairRes.status, 200);
  return { db, dbDir, dbPath, center, client, rogue, clusterId, srv };
}

function startMcpStdioClient(t, { dataDir, extraEnv = {}, nodeArgs = [] }) {
  const child = spawn(process.execPath, [...nodeArgs, MCP_SERVER_PATH], {
    cwd: WORKTREE_ROOT,
    env: buildIsolatedEnv({
      GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
      GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN: '1',
      GITHUB_TASK_DISPATCH_DISABLE_OSASCRIPT: '1',
      GTD_NO_SIDECAR_AUTOSTART: '1',
      ...extraEnv,
    }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  let stderrBuf = '';
  const pending = new Map();
  let nextId = 1;

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk;
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (err) {
        assert.fail(`Invalid JSON-RPC line from MCP server: ${line} (${err?.message || err})`);
      }
      if (msg.id && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      }
    }
  });

  const close = () =>
    new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch (err) {
          assert.match(String(err?.code || err), /ESRCH|EPERM/);
        }
        resolve();
      }, 1500);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.stdin.end();
        child.kill('SIGTERM');
      } catch (err) {
        clearTimeout(timer);
        assert.match(String(err?.code || err), /ESRCH|EPIPE|ERR_STREAM/);
        resolve();
      }
    });
  t.after(close);

  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC timeout for ${method} (stderr: ${stderrBuf.trim() || 'none'})`));
      }, 8000);
      pending.set(id, { resolve, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  const init = async () => {
    const res = await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'gtd-thin-client-test', version: '1.0.0' },
    });
    assert.equal(res.error, undefined, `initialize failed: ${JSON.stringify(res.error)}`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    return res;
  };

  return { init, rpc, close, getStderr: () => stderrBuf };
}

function parseToolPayload(rpcRes) {
  assert.equal(rpcRes?.error, undefined, `unexpected JSON-RPC error: ${JSON.stringify(rpcRes?.error)}`);
  const result = rpcRes?.result || {};
  const text = result.content?.[0]?.text || '';
  let body = result.structuredContent || null;
  if (!body && text) {
    try {
      body = JSON.parse(text);
    } catch (err) {
      body = { __rawText: text, __parseError: String(err?.message || err) };
    }
  }
  return { isError: Boolean(result.isError), body, text };
}

test('static hygiene & thin-client contract: zero DB/pollers, dynamic HostAdapterRegistry, file-size limits, and dual-map gate', () => {
  assert.equal(fs.existsSync(CONTROL_CLIENT_PATH), true, 'src/client/control-client.mjs must exist');
  assert.equal(fs.existsSync(CONTROL_CLIENT_STATE_PATH), true, 'src/client/control-client-state.mjs must exist');
  assert.equal(fs.existsSync(THIN_RUNTIME_PATH), true, 'src/server/thin-client-runtime.mjs must exist');
  assert.equal(fs.existsSync(CLIENT_STATE_PATH), true, 'src/server/client-state.mjs must exist');

  const clientSrc = fs.readFileSync(CONTROL_CLIENT_PATH, 'utf8');
  const clientStateHelperSrc = fs.readFileSync(CONTROL_CLIENT_STATE_PATH, 'utf8');
  const thinRuntimeSrc = fs.readFileSync(THIN_RUNTIME_PATH, 'utf8');
  const clientStateSrc = fs.readFileSync(CLIENT_STATE_PATH, 'utf8');
  const stateSrc = fs.readFileSync(STATE_PATH, 'utf8');
  const mcpSrc = fs.readFileSync(MCP_SERVER_PATH, 'utf8');

  // Reuses pinnedHttpsRequest and pinnedHttpsStreamRequest, zero direct DB or pollers.
  assert.match(clientSrc, /pinnedHttpsRequest/);
  assert.match(clientSrc, /pinnedHttpsStreamRequest/);
  assert.doesNotMatch(clientSrc, /node:sqlite|DatabaseSync|shared\/db\.mjs|getSharedDb/);
  assert.doesNotMatch(clientSrc, /github-sync|slack-socket|sidecar\/runner|createSidecarRunner/);
  assert.doesNotMatch(clientSrc, /\bencodeURI\s*\(/);
  assert.match(clientSrc, /getDefaultHostRegistry|getHostAdapter/);
  assert.doesNotMatch(thinRuntimeSrc, /node:sqlite|DatabaseSync|shared\/db\.mjs|getSharedDb/);

  // Zero hardcoded built-in host IDs inside Thin Client runtime.
  for (const adapter of listHostAdapters()) {
    assert.equal(
      new RegExp(`['"]${adapter.id}['"]`).test(clientSrc),
      false,
      `control-client.mjs must not hardcode host ID "${adapter.id}"`
    );
  }

  // Zero U+00B7 middle-dot.
  assert.equal(clientSrc.includes(MIDDLE_DOT), false, 'control-client.mjs contains U+00B7');
  assert.equal(clientStateHelperSrc.includes(MIDDLE_DOT), false, 'control-client-state.mjs contains U+00B7');
  assert.equal(thinRuntimeSrc.includes(MIDDLE_DOT), false, 'thin-client-runtime.mjs contains U+00B7');
  assert.equal(clientStateSrc.includes(MIDDLE_DOT), false, 'client-state.mjs contains U+00B7');
  assert.equal(mcpSrc.includes(MIDDLE_DOT), false, 'mcp-server.mjs contains U+00B7');

  // File-size limits and 3 prod deps ratchet.
  for (const rel of [
    'src/client/control-client.mjs',
    'src/client/control-client-state.mjs',
    'src/server/thin-client-runtime.mjs',
    'src/server/client-state.mjs',
    'src/server/mcp-server.mjs',
    'src/server/state.mjs',
    'src/shared/db/migration-v8.mjs',
  ]) {
    assert.ok(lineCount(rel) <= 800, `${rel}=${lineCount(rel)} > 800`);
  }
  assert.ok(
    lineCount('src/sidecar/daemon.mjs') <= 1051,
    `daemon.mjs=${lineCount('src/sidecar/daemon.mjs')} > 1051`
  );
  const pkg = JSON.parse(fs.readFileSync(path.join(WORKTREE_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}).sort(), [
    '@modelcontextprotocol/ext-apps',
    '@modelcontextprotocol/sdk',
    'zod',
  ]);

  // state.mjs delegates thin-client projection to client-state.mjs.
  assert.match(stateSrc, /client-state\.mjs/);

  // mcp-server.mjs enforces CONTROL_OFFLINE_ALLOWED_ACTIONS across both handler Maps.
  assert.match(mcpSrc, /CONTROL_OFFLINE_ALLOWED_ACTIONS/);
  assert.match(mcpSrc, /CONTROL_OFFLINE/);
  assert.ok(
    mcpSrc.indexOf('CONTROL_OFFLINE_ALLOWED_ACTIONS') >= 0,
    'mcp-server.mjs must declare default-deny CONTROL_OFFLINE_ALLOWED_ACTIONS'
  );
  for (const name of ['ui_get_state', 'ui_check_health', 'ui_open_external_url', 'ui_list_conversations', 'ui_pick_directory']) {
    assert.match(mcpSrc, new RegExp(`['"]${name}['"]`), `allowlist missing ${name}`);
  }
});

test('control-client target priority: manualUrl > trusted LAN discovery > passive registryUrl metadata', async (t) => {
  const clientMod = await import(CONTROL_CLIENT_URL);
  const centerNodeId = 'node:1111222233334444';
  const pinnedFp = TEST_FAKE_FP;
  const wrongFp = '0000111122223333'.repeat(4);

  const identity = {
    nodeId: 'node:aaaabbbbccccdddd',
    pubKeyFp: '9999888877776666'.repeat(4),
    pubKeyPem: '',
    privKeyPem: '',
  };

  // 1. Explicit manualUrl beats LAN discovery and registryUrl.
  const c1 = clientMod.createControlClient({
    identity,
    centerNodeId,
    expectedPubKeyFp: pinnedFp,
    controlClient: {
      discoveryMode: 'lan',
      manualUrl: 'https://127.0.0.1:49443',
      expectedPubKeyFp: pinnedFp,
      registryUrl: 'https://registry.example.com',
    },
    discovery: {
      getCandidates: () => [
        { address: '127.0.0.1', httpsPort: 49444, centerNodeId, pubKeyFp: pinnedFp, controlEpoch: 2 },
      ],
    },
  });
  t.after(() => c1.stop());
  const t1 = c1.getResolvedTarget();
  assert.equal(t1.source, 'manual');
  assert.equal(t1.url, 'https://127.0.0.1:49443');

  // 2. LAN discovery hit accepted only when centerNodeId AND pubKeyFp match (discovery != trust).
  const c2 = clientMod.createControlClient({
    identity,
    centerNodeId,
    expectedPubKeyFp: pinnedFp,
    controlClient: {
      discoveryMode: 'lan',
      manualUrl: '',
      expectedPubKeyFp: pinnedFp,
      registryUrl: 'https://registry.example.com',
    },
    discovery: {
      getCandidates: () => [
        { address: '127.0.0.1', httpsPort: 49501, centerNodeId: 'node:evil000000000000', pubKeyFp: pinnedFp, controlEpoch: 9 },
        { address: '127.0.0.1', httpsPort: 49502, centerNodeId, pubKeyFp: wrongFp, controlEpoch: 9 },
        { address: '127.0.0.1', httpsPort: 49503, centerNodeId, pubKeyFp: pinnedFp, controlEpoch: 3 },
      ],
    },
  });
  t.after(() => c2.stop());
  const t2 = c2.getResolvedTarget();
  assert.equal(t2.source, 'lan');
  assert.equal(t2.url, 'https://127.0.0.1:49503');

  // 3. Mismatched LAN beacon ignored; registryUrl kept passively without speculative connect.
  const c3 = clientMod.createControlClient({
    identity,
    centerNodeId,
    expectedPubKeyFp: pinnedFp,
    controlClient: {
      discoveryMode: 'lan',
      manualUrl: '',
      expectedPubKeyFp: pinnedFp,
      registryUrl: 'https://registry.example.com',
    },
    discovery: {
      getCandidates: () => [
        { address: '127.0.0.1', httpsPort: 49504, centerNodeId, pubKeyFp: wrongFp, controlEpoch: 5 },
      ],
    },
  });
  t.after(() => c3.stop());
  const t3 = c3.getResolvedTarget();
  assert.equal(t3.source, 'registry');
  assert.equal(t3.url, 'https://registry.example.com');
  assert.equal(t3.passive, true);
});

test('control-client live flow: pinned HTTPS via manualUrl and LAN discovery, dynamic HostAdapterRegistry heartbeat, SSE, resync, and poll fallback', async (t) => {
  const mods = await loadClusterModules();
  const { db, center, client, clusterId, srv } = await seedPairedServer(t, mods, {
    epoch: 2,
    maxEventsBuffer: 2,
  });

  // Register a custom adapter in an isolated registry to verify zero hardcoded host IDs.
  const customRegistry = new HostAdapterRegistry();
  const customAdapter = makeCustomHostAdapter('custom.thin_01');
  customRegistry.register(customAdapter);
  assert.ok(getDefaultHostRegistry());
  assert.equal(typeof getHostAdapter, 'function');
  assert.ok(HOST_CAPABILITY_ENUMS.dispatchTransport.includes(customAdapter.capabilities.dispatchTransport));

  // A. Connect via explicit manualUrl over pinned HTTPS + SSE + dynamic heartbeat.
  const sseClient = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: {
      discoveryMode: 'manual',
      manualUrl: srv.url,
      expectedPubKeyFp: center.pubKeyFp,
      registryUrl: '',
    },
    hostRegistry: customRegistry,
    hostAdapter: customAdapter,
    hostId: customAdapter.id,
    eventMode: 'sse',
    heartbeatIntervalMs: 5000,
    requestTimeoutMs: 3000,
  });
  t.after(() => sseClient.stop());

  await sseClient.start();
  await waitForCondition(() => {
    const st = sseClient.getState();
    return st.connectionState === 'online' && st.readonlySnapshot === false && st.lastSyncedAt > 0;
  });

  const s1 = sseClient.getState();
  assert.equal(s1.controlMode, 'thin-client');
  assert.equal(s1.centerNodeId, center.nodeId);
  assert.equal(s1.controlEpoch, 2);
  assert.ok(Array.isArray(s1.hostRuntimes));
  assert.ok(
    s1.hostRuntimes.some((row) => (row.host_id || row.hostId) === customAdapter.id),
    'server must receive dynamic host adapter heartbeat from thin client'
  );

  // Trigger live SSE event by updating a second runtime on Control server.
  db.upsertHostRuntime(
    {
      nodeId: center.nodeId,
      hostId: 'peer.live-sse',
      displayName: 'Peer Live SSE',
      dispatchTransport: 'pull-only',
      uiSurface: 'external-or-none',
      sidecarControl: 'external-managed',
      pid: 9999,
      runtimeAvailable: true,
      capabilities: customAdapter.capabilities,
      ttlMs: 90_000,
      status: 'online',
    },
    Date.now()
  );
  srv.events.publish({ type: 'host_runtime_updated', hostId: 'peer.live-sse' });

  // Overflow ring buffer (maxEventsBuffer = 2) to force event: resync -> GET /v1/state.
  for (let i = 0; i < 4; i += 1) {
    srv.events.publish({ type: 'binding_updated', index: i });
  }
  await waitForCondition(() => {
    const st = sseClient.getState();
    return Array.isArray(st.hostRuntimes) && st.hostRuntimes.some((row) => (row.host_id || row.hostId) === 'peer.live-sse');
  });

  // B. Connect via LAN discovery hit and consume updates via poll fallback.
  const pollClient = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: {
      discoveryMode: 'lan',
      manualUrl: '',
      expectedPubKeyFp: center.pubKeyFp,
      registryUrl: '',
    },
    discovery: {
      getCandidates: () => [
        {
          address: '127.0.0.1',
          httpsPort: srv.port,
          centerNodeId: center.nodeId,
          pubKeyFp: center.pubKeyFp,
          controlEpoch: 2,
          instanceBootId: srv.instanceBootId,
        },
      ],
    },
    hostRegistry: getDefaultHostRegistry(),
    hostId: listHostAdapters()[0].id,
    eventMode: 'poll',
    pollTimeoutMs: 500,
    requestTimeoutMs: 3000,
  });
  t.after(() => pollClient.stop());

  await pollClient.start();
  await waitForCondition(() => pollClient.getState().connectionState === 'online');
  assert.equal(pollClient.getResolvedTarget().source, 'lan');

  db.upsertHostRuntime(
    {
      nodeId: center.nodeId,
      hostId: 'peer.live-poll',
      displayName: 'Peer Live Poll',
      dispatchTransport: 'pull-only',
      uiSurface: 'external-or-none',
      sidecarControl: 'external-managed',
      pid: 10001,
      runtimeAvailable: true,
      capabilities: customAdapter.capabilities,
      ttlMs: 90_000,
      status: 'online',
    },
    Date.now()
  );
  srv.events.publish({ type: 'host_runtime_updated', hostId: 'peer.live-poll' });
  await waitForCondition(() => {
    const st = pollClient.getState();
    return Array.isArray(st.hostRuntimes) && st.hostRuntimes.some((row) => (row.host_id || row.hostId) === 'peer.live-poll');
  });
  assert.equal(typeof clusterId, 'string');
});

test('control-client fail-closed offline transitions: stop, pubKeyFp mismatch, centerNodeId mismatch, epoch rollback, and 1s->2s->5s->15s backoff with jitter', async (t) => {
  const mods = await loadClusterModules();
  const { db, center, client, rogue, srv } = await seedPairedServer(t, mods, { epoch: 5 });
  const scheduler = createFakeScheduler();
  let jitterRoll = 0.5;

  const cc = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: {
      discoveryMode: 'manual',
      manualUrl: srv.url,
      expectedPubKeyFp: center.pubKeyFp,
      registryUrl: '',
    },
    hostRegistry: getDefaultHostRegistry(),
    hostId: listHostAdapters()[0].id,
    eventMode: 'sse',
    requestTimeoutMs: 1500,
    heartbeatIntervalMs: 60_000,
    scheduleFn: scheduler.scheduleFn,
    clearScheduleFn: scheduler.clearScheduleFn,
    randomFn: () => jitterRoll,
  });
  t.after(() => cc.stop());

  await cc.start();
  await waitForCondition(() => cc.getState().connectionState === 'online');
  const lastGood = cc.getState();
  assert.ok(lastGood.lastSyncedAt > 0);
  assert.equal(lastGood.controlEpoch, 5);

  // 1. Control server shutdown -> control_offline with readonlySnapshot preserved + exponential backoff 1s -> 2s -> 5s -> 15s (capped).
  await srv.close();
  await waitForCondition(() => cc.getState().connectionState === 'control_offline');
  const offline = cc.getState();
  assert.equal(offline.readonlySnapshot, true);
  assert.equal(offline.lastSyncedAt, lastGood.lastSyncedAt);
  assert.ok(String(offline.offlineReason || '').length > 0);
  assert.equal(offline.controlEpoch, 5);

  // Flush reconnect ticks and verify 1s -> 2s -> 5s -> 15s -> 15s (jitter band around each base).
  for (let i = 0; i < 4; i += 1) {
    jitterRoll = i % 2 === 0 ? 0.2 : 0.8;
    const prevCount = scheduler.delays().length;
    const flushed = await scheduler.flushNext();
    if (!flushed) break;
    await waitForCondition(() => scheduler.delays().length > prevCount, 2000, 10);
  }
  const reconnectDelays = scheduler.delays().filter((d) => d > 0 && d <= 20_000);
  assert.ok(reconnectDelays.length >= 4, `expected >= 4 backoff delays, got ${JSON.stringify(reconnectDelays)}`);
  const expectedBases = [1000, 2000, 5000, 15_000];
  for (let i = 0; i < expectedBases.length; i += 1) {
    const base = expectedBases[i];
    const actual = reconnectDelays[i];
    assert.ok(
      actual >= base * 0.5 && actual <= base * 1.5,
      `backoff[${i}]=${actual}ms outside jittered band for base=${base}ms (all=${JSON.stringify(reconnectDelays)})`
    );
  }
  if (reconnectDelays.length >= 5) {
    assert.ok(reconnectDelays[4] <= 15_000 * 1.5, `backoff must cap at 15s (got ${reconnectDelays[4]}ms)`);
  }

  // 2. pubKeyFp mismatch -> immediately control_offline, never trusts rogue cert.
  const rogueDbDir = makeTmpDir(t, 'gtd-ctrl-rogue-db-');
  const rogueDb = new DispatchDb(path.join(rogueDbDir, 'dispatch.db'));
  t.after(() => {
    try {
      rogueDb.close();
    } catch (err) {
      assert.match(String(err?.message || err), /not open|closed/i);
    }
  });
  rogueDb.initOrGetClusterState({ clusterId: 'cluster-rogue-01', centerNodeId: rogue.nodeId, nowMs: Date.now() });
  const rogueSrv = await mods.serverMod.createControlServer({
    db: rogueDb,
    identity: rogue,
    clusterId: 'cluster-rogue-01',
    host: '127.0.0.1',
    port: 0,
  });
  t.after(() => rogueSrv.close());
  const fpMismatchClient = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: {
      discoveryMode: 'manual',
      manualUrl: rogueSrv.url,
      expectedPubKeyFp: center.pubKeyFp,
      registryUrl: '',
    },
    requestTimeoutMs: 1500,
    scheduleFn: () => 0,
    clearScheduleFn: () => undefined,
  });
  t.after(() => fpMismatchClient.stop());
  await fpMismatchClient.start();
  assert.equal(fpMismatchClient.getState().connectionState, 'control_offline');
  assert.equal(fpMismatchClient.getState().readonlySnapshot, true);
  assert.ok(String(fpMismatchClient.getState().offlineReason || '').length > 0);

  // 3. centerNodeId mismatch -> immediately control_offline.
  const nodeMismatchClient = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: 'node:0000000000000000',
    expectedPubKeyFp: rogue.pubKeyFp,
    controlClient: {
      discoveryMode: 'manual',
      manualUrl: rogueSrv.url,
      expectedPubKeyFp: rogue.pubKeyFp,
      registryUrl: '',
    },
    requestTimeoutMs: 1500,
    scheduleFn: () => 0,
    clearScheduleFn: () => undefined,
  });
  t.after(() => nodeMismatchClient.stop());
  await nodeMismatchClient.start();
  assert.equal(nodeMismatchClient.getState().connectionState, 'control_offline');
  assert.equal(nodeMismatchClient.getState().readonlySnapshot, true);
  assert.ok(String(nodeMismatchClient.getState().offlineReason || '').length > 0);

  // 4. controlEpoch rollback -> rejected, stays control_offline, preserves higher-epoch snapshot.
  const rolledBack = await seedPairedServer(t, mods, { epoch: 5 });
  const epochClient = mods.clientMod.createControlClient({
    identity: rolledBack.client,
    centerNodeId: rolledBack.center.nodeId,
    expectedPubKeyFp: rolledBack.center.pubKeyFp,
    controlClient: {
      discoveryMode: 'manual',
      manualUrl: rolledBack.srv.url,
      expectedPubKeyFp: rolledBack.center.pubKeyFp,
      registryUrl: '',
    },
    eventMode: 'poll',
    pollTimeoutMs: 200,
    requestTimeoutMs: 1500,
    scheduleFn: () => 0,
    clearScheduleFn: () => undefined,
  });
  t.after(() => epochClient.stop());
  await epochClient.start();
  await waitForCondition(() => epochClient.getState().connectionState === 'online');
  assert.equal(epochClient.getState().controlEpoch, 5);

  rolledBack.db.conn.prepare('UPDATE cluster_state SET control_epoch = 3 WHERE id = 1').run();
  rolledBack.srv.events.publish({ type: 'resync', controlEpoch: 3 });
  await waitForCondition(() => epochClient.getState().connectionState === 'control_offline');
  const rbState = epochClient.getState();
  assert.equal(rbState.readonlySnapshot, true);
  assert.equal(rbState.controlEpoch, 5, 'epoch rollback must not overwrite higher-epoch snapshot');
  assert.match(String(rbState.offlineReason || ''), /epoch/i);
});

test('mcp-server thin-client offline gate: dual-Map default-deny CONTROL_OFFLINE, read short-circuits skip DB, window_handshake fail-closed', async (t) => {
  const dataDir = makeTmpDir(t, 'gtd-mcp-offline-');
  const cfgPath = path.join(dataDir, 'config.json');
  const dbPath = path.join(dataDir, 'dispatch.db');
  fs.writeFileSync(
    cfgPath,
    `${JSON.stringify(
      {
        version: 3,
        dispatchEnabled: false,
        repos: [],
        subscriptions: [],
        controlClient: {
          discoveryMode: 'manual',
          manualUrl: 'https://127.0.0.1:1',
          expectedPubKeyFp: TEST_FAKE_FP,
          registryUrl: '',
        },
      },
      null,
      2
    )}\n`,
    'utf8'
  );

  // Also test with a pre-existing DB file so we can prove zero writes / zero -wal / zero -shm.
  const seedDb = new DispatchDb(dbPath);
  seedDb.setKv('offline_sentinel', { untouched: true });
  seedDb.close();
  const dbHashBefore = sha256File(dbPath);

  const client = startMcpStdioClient(t, { dataDir });
  await client.init();

  // 1. open_task_dispatch short-circuits without opening/writing DB or registering pull-only pane owner.
  const openRes = parseToolPayload(
    await client.rpc('tools/call', {
      name: 'open_task_dispatch',
      arguments: { repo: 'acme/alpha', conversationId: 'conv-offline-01' },
    })
  );
  assert.equal(openRes.body?.controlMode, 'thin-client');
  assert.equal(openRes.body?.connectionState, 'control_offline');
  assert.equal(openRes.body?.readonlySnapshot, true);
  assert.ok('lastSyncedAt' in (openRes.body || {}));
  assert.ok('offlineReason' in (openRes.body || {}));
  assert.ok('hostRuntimes' in (openRes.body || {}));
  assert.ok('networkDiagnostics' in (openRes.body || {}));

  // 2. ui_get_state short-circuits cleanly.
  const getStateRes = parseToolPayload(
    await client.rpc('tools/call', {
      name: 'ui_get_state',
      arguments: { conversationId: 'conv-offline-01' },
    })
  );
  assert.equal(getStateRes.body?.connectionState, 'control_offline');
  assert.equal(getStateRes.body?.readonlySnapshot, true);

  // 3. window_handshake fails closed for both identify and bind.
  for (const args of [
    { action: 'identify', conversationId: 'conv-offline-01' },
    { action: 'bind', subscriptionId: 'sub:acme__alpha:worker', conversationId: 'conv-offline-01' },
  ]) {
    const hsRes = parseToolPayload(
      await client.rpc('tools/call', { name: 'window_handshake', arguments: args })
    );
    assert.equal(hsRes.body?.code || hsRes.body?.errorCode, 'CONTROL_OFFLINE', `window_handshake ${args.action}`);
    assert.equal(hsRes.body?.ok, false);
  }

  // 4. Default-deny gate covers EVERY write action in BOTH ui_action and ui_channel_action Maps.
  const { uiActions, channelActions } = discoverRegisteredActions();
  assert.ok(uiActions.length > 0 && channelActions.length > 0);
  const allowedSet = new Set([...ALLOWED_OFFLINE_ACTIONS, ...OFFLINE_RECOVERY_ACTIONS]);

  for (const action of [...uiActions.filter((a) => !allowedSet.has(a)), 'ui_unknown_mutation']) {
    const res = parseToolPayload(
      await client.rpc('tools/call', {
        name: 'ui_action',
        arguments: { action, params: {} },
      })
    );
    assert.equal(
      res.body?.code || res.body?.errorCode,
      'CONTROL_OFFLINE',
      `ui_action "${action}" must fail closed with CONTROL_OFFLINE`
    );
  }

  for (const action of [...channelActions.filter((a) => !allowedSet.has(a)), 'ui_channel_unknown_mutation']) {
    const res = parseToolPayload(
      await client.rpc('tools/call', {
        name: 'ui_channel_action',
        arguments: { action, params: {} },
      })
    );
    assert.equal(
      res.body?.code || res.body?.errorCode,
      'CONTROL_OFFLINE',
      `ui_channel_action "${action}" must fail closed with CONTROL_OFFLINE`
    );
  }

  // Explicit read/diagnostic/recovery actions are NOT blocked by CONTROL_OFFLINE.
  for (const allowedAction of ALLOWED_OFFLINE_ACTIONS) {
    const res = parseToolPayload(
      await client.rpc('tools/call', {
        name: 'ui_action',
        arguments: { action: allowedAction, params: {} },
      })
    );
    assert.notEqual(
      res.body?.code || res.body?.errorCode,
      'CONTROL_OFFLINE',
      `allowed action "${allowedAction}" must bypass CONTROL_OFFLINE gate`
    );
  }

  // Redundant ui_get_state passed via ui_action must fail closed with CONTROL_OFFLINE rather than throwing Unknown UI action.
  const uiGetViaAction = parseToolPayload(
    await client.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_get_state', params: {} },
    })
  );
  assert.equal(uiGetViaAction.body?.code || uiGetViaAction.body?.errorCode, 'CONTROL_OFFLINE');

  // 5. Prove pre-existing dispatch.db stayed byte-identical with zero -wal/-shm side effects.
  assert.equal(sha256File(dbPath), dbHashBefore, 'offline MCP server must not mutate dispatch.db');
  assert.equal(fs.existsSync(`${dbPath}-wal`), false, 'offline MCP server must not create -wal');
  assert.equal(fs.existsSync(`${dbPath}-shm`), false, 'offline MCP server must not create -shm');

  // Also test completely absent dispatch.db stays absent.
  const emptyDir = makeTmpDir(t, 'gtd-mcp-offline-empty-');
  fs.writeFileSync(
    path.join(emptyDir, 'config.json'),
    fs.readFileSync(cfgPath, 'utf8'),
    'utf8'
  );
  const emptyClient = startMcpStdioClient(t, { dataDir: emptyDir });
  await emptyClient.init();
  const emptyOpen = parseToolPayload(
    await emptyClient.rpc('tools/call', { name: 'open_task_dispatch', arguments: {} })
  );
  assert.equal(emptyOpen.body?.connectionState, 'control_offline');
  assert.equal(
    fs.existsSync(path.join(emptyDir, 'dispatch.db')),
    false,
    'open_task_dispatch in offline Thin Client mode must skip getSharedDb() and not create dispatch.db'
  );

  // Offline recovery action ui_control_self_revoke must bypass CONTROL_OFFLINE and clear local pairing.
  const selfRevokeRes = parseToolPayload(
    await emptyClient.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_control_self_revoke', params: {} },
    })
  );
  assert.notEqual(selfRevokeRes.body?.code || selfRevokeRes.body?.errorCode, 'CONTROL_OFFLINE');
  assert.equal(selfRevokeRes.body?.ok, true);
  assert.equal(selfRevokeRes.body?.centerRevoked, false);
});

test('client-state projection returns required Thin Client fields cleanly', async () => {
  const clientStateMod = await import(CLIENT_STATE_URL);
  assert.equal(typeof clientStateMod.buildClientUiState, 'function');
  const projected = clientStateMod.buildClientUiState({
    clientState: {
      controlMode: 'thin-client',
      connectionState: 'control_offline',
      readonlySnapshot: true,
      lastSyncedAt: 1700000000000,
      offlineReason: 'CONTROL_UNREACHABLE',
      hostRuntimes: [{ nodeId: 'node:1', hostId: 'custom.a', status: 'online' }],
      networkDiagnostics: [{ code: 'EPERM', iface: 'en0', guidance: 'check local network permission' }],
      snapshot: { repos: [] },
    },
  });
  assert.equal(projected.controlMode, 'thin-client');
  assert.equal(projected.connectionState, 'control_offline');
  assert.equal(projected.readonlySnapshot, true);
  assert.equal(projected.lastSyncedAt, 1700000000000);
  assert.equal(projected.offlineReason, 'CONTROL_UNREACHABLE');
  assert.equal(projected.hostRuntimes.length, 1);
  assert.equal(projected.networkDiagnostics.length, 1);
});

test('regression: isThinClientConfig ignores passive registryUrl and passive-only MCP boots in local mode', async (t) => {
  const clientStateMod = await import(CLIENT_STATE_URL);
  assert.equal(
    clientStateMod.isThinClientConfig({
      controlClient: {
        discoveryMode: 'lan',
        manualUrl: '',
        expectedPubKeyFp: '',
        registryUrl: 'https://reg.example.com',
      },
    }),
    false,
    'passive registryUrl metadata alone must NOT lock host into thin-client mode'
  );
  assert.equal(
    clientStateMod.isThinClientConfig({
      controlClient: {
        discoveryMode: 'lan',
        manualUrl: '',
        expectedPubKeyFp: TEST_FAKE_FP,
        registryUrl: '',
      },
    }),
    true
  );
  assert.equal(
    clientStateMod.isThinClientConfig({
      controlServer: { enabled: true },
      controlClient: {
        discoveryMode: 'manual',
        manualUrl: 'https://127.0.0.1:49443',
        expectedPubKeyFp: TEST_FAKE_FP,
      },
    }),
    false
  );

  const dataDir = makeTmpDir(t, 'gtd-mcp-passive-reg-');
  fs.writeFileSync(
    path.join(dataDir, 'config.json'),
    `${JSON.stringify(
      {
        version: 3,
        dispatchEnabled: false,
        repos: [],
        subscriptions: [],
        controlClient: {
          discoveryMode: 'lan',
          manualUrl: '',
          expectedPubKeyFp: '',
          registryUrl: 'https://reg.example.com',
        },
      },
      null,
      2
    )}\n`,
    'utf8'
  );
  const client = startMcpStdioClient(t, { dataDir });
  await client.init();
  const res = parseToolPayload(
    await client.rpc('tools/call', { name: 'open_task_dispatch', arguments: {} })
  );
  assert.notEqual(res.body?.controlMode, 'thin-client');
  assert.notEqual(res.body?.offlineReason, 'REGISTRY_PASSIVE_ONLY');
});

test('regression: mcp-server wires createLanDiscovery and avoids concurrent start NOT_STARTED race', async (t) => {
  const mods = await loadClusterModules();
  const lanMod = await import(CLUSTER_LAN_URL);
  const { center, client, srv } = await seedPairedServer(t, mods, { epoch: 2 });

  // Reserve an ephemeral UDP port for isolated LAN discovery testing.
  const probeSock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  await new Promise((resolve, reject) => {
    probeSock.once('error', reject);
    probeSock.bind(0, '127.0.0.1', () => {
      probeSock.off('error', reject);
      resolve();
    });
  });
  const lanPort = probeSock.address().port;
  await new Promise((resolve) => probeSock.close(() => resolve()));

  const dataDir = makeTmpDir(t, 'gtd-mcp-lan-');
  // Persist client Ed25519 identity inside dataDir/identity/node.key.
  const idDir = path.join(dataDir, 'identity');
  fs.mkdirSync(idDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(idDir, 'node.key'), client.privKeyPem, { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(path.join(idDir, 'node.pub'), client.pubKeyPem, { encoding: 'utf8', mode: 0o644 });

  const cfgPath = path.join(dataDir, 'config.json');
  fs.writeFileSync(
    cfgPath,
    `${JSON.stringify(
      {
        version: 3,
        dispatchEnabled: false,
        repos: [],
        subscriptions: [],
        controlClient: {
          discoveryMode: 'lan',
          manualUrl: '',
          expectedPubKeyFp: center.pubKeyFp,
          registryUrl: '',
        },
      },
      null,
      2
    )}\n`,
    'utf8'
  );

  // Broadcast LAN beacon periodically on loopback to lanPort.
  const sender = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  t.after(() => new Promise((resolve) => sender.close(() => resolve())));
  const beaconBuf = Buffer.from(
    JSON.stringify(
      lanMod.buildBeaconPayload({
        nodeId: center.nodeId,
        pubKeyFp: center.pubKeyFp,
        centerNodeId: center.nodeId,
        controlEpoch: 2,
        instanceBootId: srv.instanceBootId,
        httpsPort: srv.port,
      })
    ),
    'utf8'
  );
  const beaconTimer = setInterval(() => {
    sender.send(beaconBuf, lanPort, '127.0.0.1', () => {});
  }, 40);
  beaconTimer.unref?.();
  t.after(() => clearInterval(beaconTimer));

  const mcp = startMcpStdioClient(t, {
    dataDir,
    extraEnv: { GITHUB_TASK_DISPATCH_LAN_PORT: String(lanPort) },
  });
  await mcp.init();

  // Wait until LAN discovery + Thin Client come online.
  await waitForCondition(async () => {
    const r = parseToolPayload(await mcp.rpc('tools/call', { name: 'open_task_dispatch', arguments: {} }));
    return r.body?.connectionState === 'online';
  }, 5000, 50);

  // Trigger a config switch and immediately fire two concurrent open_task_dispatch requests:
  // neither may ever observe NOT_STARTED from an unawaited start().
  fs.writeFileSync(
    cfgPath,
    `${JSON.stringify(
      {
        version: 3,
        dispatchEnabled: false,
        repos: [],
        subscriptions: [],
        controlClient: {
          discoveryMode: 'manual',
          manualUrl: srv.url,
          expectedPubKeyFp: center.pubKeyFp,
          registryUrl: '',
        },
      },
      null,
      2
    )}\n`,
    'utf8'
  );
  const [cA, cB] = await Promise.all([
    mcp.rpc('tools/call', { name: 'open_task_dispatch', arguments: {} }).then(parseToolPayload),
    mcp.rpc('tools/call', { name: 'open_task_dispatch', arguments: {} }).then(parseToolPayload),
  ]);
  for (const res of [cA, cB]) {
    assert.equal(res.body?.controlMode, 'thin-client');
    assert.notEqual(res.body?.offlineReason, 'NOT_STARTED');
    assert.equal(res.body?.connectionState, 'online');
  }
});

test('regression: control-client connEpoch heartbeat race, SSE 403 PEER_REVOKED, latestSeq bounds, and epoch drift reset', async (t) => {
  const mods = await loadClusterModules();
  const clusterStateMod = await import(CLUSTER_STATE_URL);

  // 1. SSE 403 { code: 'PEER_REVOKED' } preserves real error code instead of STALE_CONTROL_EPOCH.
  const revokedEnv = await seedPairedServer(t, mods, { epoch: 2 });
  const revokedClient = mods.clientMod.createControlClient({
    identity: revokedEnv.client,
    centerNodeId: revokedEnv.center.nodeId,
    expectedPubKeyFp: revokedEnv.center.pubKeyFp,
    controlClient: {
      discoveryMode: 'manual',
      manualUrl: revokedEnv.srv.url,
      expectedPubKeyFp: revokedEnv.center.pubKeyFp,
      registryUrl: '',
    },
    eventMode: 'sse',
    heartbeatIntervalMs: 60_000,
    requestTimeoutMs: 2000,
    scheduleFn: () => 0,
    clearScheduleFn: () => undefined,
  });
  t.after(() => revokedClient.stop());
  await revokedClient.start();
  await waitForCondition(() => revokedClient.getState().connectionState === 'online');

  clusterStateMod.revokePeerAndRotateSalt(revokedEnv.db.conn, revokedEnv.client.nodeId, { nowMs: Date.now() });
  revokedEnv.srv.events.closePeer(revokedEnv.client.nodeId, 'PEER_REVOKED');
  await waitForCondition(() => revokedClient.getState().connectionState === 'control_offline');
  // Re-connect attempt on SSE hits 403 { code: 'PEER_REVOKED' }.
  const revokedClient2 = mods.clientMod.createControlClient({
    identity: revokedEnv.client,
    centerNodeId: revokedEnv.center.nodeId,
    expectedPubKeyFp: revokedEnv.center.pubKeyFp,
    controlClient: {
      discoveryMode: 'manual',
      manualUrl: revokedEnv.srv.url,
      expectedPubKeyFp: revokedEnv.center.pubKeyFp,
      registryUrl: '',
    },
    eventMode: 'sse',
    requestTimeoutMs: 2000,
    scheduleFn: () => 0,
    clearScheduleFn: () => undefined,
  });
  t.after(() => revokedClient2.stop());
  await revokedClient2.start();
  assert.equal(revokedClient2.getState().connectionState, 'control_offline');
  assert.equal(revokedClient2.getState().offlineReason, 'PEER_REVOKED');

  // 2. Rollback 5 -> 3 must reset activeEpoch to 5 on enterOffline (no unbounded drift across retries),
  //    and epoch jump 2 -> 7 must succeed on RECONNECT_0.
  const observedEpochs = [];
  const seenSinceSeqs = [];
  const center2 = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-mock-center-'));
  const client2 = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-mock-client-'));
  const tlsCert = mods.identityMod.createSelfSignedTlsCert({
    privKeyPem: center2.privKeyPem,
    pubKeyPem: center2.pubKeyPem,
    nodeId: center2.nodeId,
    extraIps: ['127.0.0.1'],
  });

  let serverEpoch = 2;
  let sseConnCount = 0;
  let heartbeatRelease = null;
  let failFirstHeartbeatSlowly = false;
  let sendInvalidResyncSeq = false;
  const invalidResyncPayloads = [[], {}, true, false, null, '', '0x10', '1e2', -1, '-1'];
  let nextInvalidResyncIdx = 0;
  const openSseResponses = new Set();

  const mockSrv = https.createServer({ key: center2.privKeyPem, cert: tlsCert.certPem }, (req, res) => {
    const url = new URL(req.url, 'https://127.0.0.1');
    const rawEnv = req.headers['x-gtd-envelope'];
    let env = null;
    if (typeof rawEnv === 'string' && rawEnv) {
      try {
        env = JSON.parse(Buffer.from(rawEnv, 'base64url').toString('utf8'));
      } catch {
        env = null;
      }
    }
    if (env && url.pathname === '/v1/state') {
      observedEpochs.push(env.controlEpoch);
    }

    if (url.pathname === '/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, status: 'ok', instanceBootId: 'boot-1' }));
      return;
    }

    if (env && env.controlEpoch !== serverEpoch) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'STALE_CONTROL_EPOCH', error: 'stale epoch' }));
      return;
    }

    if (url.pathname === '/v1/state') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          proto: 1,
          centerNodeId: center2.nodeId,
          controlEpoch: serverEpoch,
          saltEpoch: 1,
          instanceBootId: 'boot-1',
          hostRuntimes: [],
          scope: null,
        })
      );
      return;
    }

    if (url.pathname === '/v1/clients/heartbeat') {
      if (failFirstHeartbeatSlowly) {
        failFirstHeartbeatSlowly = false;
        heartbeatRelease = () => {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, code: 'STALE_HEARTBEAT_FAIL', error: 'late fail' }));
        };
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, runtime: { hostId: 'custom.a' } }));
      return;
    }

    if (url.pathname === '/v1/events') {
      seenSinceSeqs.push(url.searchParams.get('sinceSeq'));
      sseConnCount += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      openSseResponses.add(res);
      res.on('close', () => openSseResponses.delete(res));
      if (sseConnCount === 1) {
        res.write(`id: 3\nevent: host_runtime\ndata: ${JSON.stringify({ seq: 3 })}\n\n`);
      } else if (sendInvalidResyncSeq) {
        sendInvalidResyncSeq = false;
        const badSeq = invalidResyncPayloads[nextInvalidResyncIdx % invalidResyncPayloads.length];
        nextInvalidResyncIdx += 1;
        res.write(
          `event: resync\ndata: ${JSON.stringify({ latestSeq: badSeq, controlEpoch: serverEpoch })}\n\n` +
            `id: 99\nevent: host_runtime\ndata: ${JSON.stringify({ seq: 99 })}\n\n`
        );
      }
    }
  });
  await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
  const mockUrl = `https://127.0.0.1:${mockSrv.address().port}`;
  t.after(() => {
    for (const r of openSseResponses) r.destroy();
    return new Promise((resolve) => mockSrv.close(() => resolve()));
  });

  const scheduler = createFakeScheduler();
  const raceClient = mods.clientMod.createControlClient({
    identity: client2,
    centerNodeId: center2.nodeId,
    expectedPubKeyFp: center2.pubKeyFp,
    controlClient: {
      discoveryMode: 'manual',
      manualUrl: mockUrl,
      expectedPubKeyFp: center2.pubKeyFp,
      registryUrl: '',
    },
    hostAdapter: makeCustomHostAdapter('custom.race'),
    eventMode: 'sse',
    heartbeatIntervalMs: 50,
    requestTimeoutMs: 2000,
    scheduleFn: scheduler.scheduleFn,
    clearScheduleFn: scheduler.clearScheduleFn,
  });
  t.after(() => raceClient.stop());

  await raceClient.start();
  await waitForCondition(() => raceClient.getState().connectionState === 'online');

  // 2a + 2d: Trigger an in-flight heartbeat that hangs, then drop SSE, reconnect (getting resync with latestSeq: null),
  // restore online, and THEN fail the old connection's in-flight heartbeat -> must stay online and keep sinceSeq=3!
  failFirstHeartbeatSlowly = true;
  sendInvalidResyncSeq = true;
  // Flush the heartbeat timer to start the hanging heartbeat from connEpoch 1.
  assert.equal(await scheduler.flushNext(), true);
  await waitForCondition(() => typeof heartbeatRelease === 'function');

  // Drop SSE on connEpoch 1 -> enters control_offline and schedules reconnect.
  for (const r of [...openSseResponses]) r.destroy();
  await waitForCondition(() => raceClient.getState().connectionState === 'control_offline');

  // Flush reconnect timer -> connEpoch 2 comes online and receives resync(latestSeq: []) + trailing id:99.
  assert.equal(await scheduler.flushNext(), true);
  await waitForCondition(() => raceClient.getState().connectionState === 'online' && seenSinceSeqs.length >= 3);
  assert.equal(seenSinceSeqs[2], '3', 'resync with latestSeq: [] and trailing event must not overwrite lastSeq=3');

  // Verify remaining invalid latestSeq payloads ({}, true, false, null, '', '0x10', '1e2', -1, '-1') all preserve lastSeq=3.
  for (let i = 1; i < invalidResyncPayloads.length; i += 1) {
    const prevCount = seenSinceSeqs.length;
    sendInvalidResyncSeq = true;
    for (const r of [...openSseResponses]) r.destroy();
    await waitForCondition(() => raceClient.getState().connectionState === 'control_offline');
    assert.equal(await scheduler.flushNext(), true);
    await waitForCondition(() => raceClient.getState().connectionState === 'online' && seenSinceSeqs.length >= prevCount + 2);
    assert.equal(
      seenSinceSeqs[seenSinceSeqs.length - 1],
      '3',
      `invalid latestSeq=${JSON.stringify(invalidResyncPayloads[i])} must not overwrite lastSeq=3`
    );
  }

  // Now release the stale connEpoch 1 heartbeat with HTTP 500!
  heartbeatRelease();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(
    raceClient.getState().connectionState,
    'online',
    'late heartbeat failure from prior connEpoch must NOT knock new online connection offline'
  );

  // 2b: Server jumps 2 -> 7; drop SSE -> first reconnect must immediately recover to epoch 7!
  serverEpoch = 7;
  for (const r of [...openSseResponses]) r.destroy();
  await waitForCondition(() => raceClient.getState().connectionState === 'control_offline');
  assert.equal(await scheduler.flushNext(), true);
  await waitForCondition(() => raceClient.getState().connectionState === 'online');
  assert.equal(raceClient.getState().controlEpoch, 7, 'must recover from epoch 2 -> 7 on RECONNECT_0');

  // 2b: Server rolls back 7 -> 3; across 2 reconnect ticks, probe always starts at 7 (zero unbounded drift!).
  observedEpochs.length = 0;
  serverEpoch = 3;
  for (const r of [...openSseResponses]) r.destroy();
  await waitForCondition(() => raceClient.getState().connectionState === 'control_offline');
  assert.equal(await scheduler.flushNext(), true, 'round 1 reconnect timer must exist');
  await waitForCondition(() => scheduler.hasPending());
  const round1Epochs = [...observedEpochs];
  observedEpochs.length = 0;
  assert.equal(await scheduler.flushNext(), true, 'round 2 reconnect timer must exist');
  await waitForCondition(() => scheduler.hasPending());
  const round2Epochs = [...observedEpochs];
  assert.equal(round1Epochs.length, 16);
  assert.equal(round2Epochs.length, 16);
  assert.equal(round1Epochs[0], 7);
  assert.equal(round2Epochs[0], 7, 'activeEpoch must reset to state.controlEpoch=7 on enterOffline (zero drift)');
  assert.deepEqual(round2Epochs, round1Epochs);

  // 2b: Fresh client connecting to epoch 40 via manualUrl without LAN fails closed cleanly in bounded attempts.
  serverEpoch = 40;
  observedEpochs.length = 0;
  const highEpochClient = mods.clientMod.createControlClient({
    identity: client2,
    centerNodeId: center2.nodeId,
    expectedPubKeyFp: center2.pubKeyFp,
    controlClient: {
      discoveryMode: 'manual',
      manualUrl: mockUrl,
      expectedPubKeyFp: center2.pubKeyFp,
      registryUrl: '',
    },
    requestTimeoutMs: 2000,
    scheduleFn: () => 0,
    clearScheduleFn: () => undefined,
  });
  t.after(() => highEpochClient.stop());
  await highEpochClient.start();
  assert.equal(highEpochClient.getState().connectionState, 'control_offline');
  assert.equal(highEpochClient.getState().offlineReason, 'STALE_CONTROL_EPOCH');
  assert.ok(observedEpochs.length <= 16, `bounded probe must not exceed 16 requests (got ${observedEpochs.length})`);

  // 3. runSseOnce post-readStreamErrorBody isConnAlive guard: slow non-200 SSE error stream stopped mid-read
  //    must not call enterOffline or clobber a subsequent start().
  let releaseSlowSseError = null;
  let sseMode = 'slow-503';
  const sseGuardSrv = https.createServer({ key: center2.privKeyPem, cert: tlsCert.certPem }, (req, res) => {
    const url = new URL(req.url, 'https://127.0.0.1');
    if (url.pathname === '/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, centerNodeId: center2.nodeId, controlEpoch: 2 }));
      return;
    }
    if (url.pathname === '/v1/state') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          proto: 1,
          centerNodeId: center2.nodeId,
          controlEpoch: 2,
          saltEpoch: 1,
          instanceBootId: 'boot-sse-guard',
          hostRuntimes: [],
          scope: null,
        })
      );
      return;
    }
    if (url.pathname === '/v1/clients/heartbeat') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, runtime: { hostId: 'custom.sse-guard' } }));
      return;
    }
    if (url.pathname === '/v1/events') {
      if (sseMode === 'slow-503') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        releaseSlowSseError = () => {
          res.end(JSON.stringify({ ok: false, code: 'SLOW_503_LATE', error: 'late' }));
        };
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      openSseResponses.add(res);
      res.on('close', () => openSseResponses.delete(res));
    }
  });
  await new Promise((resolve) => sseGuardSrv.listen(0, '127.0.0.1', resolve));
  const sseGuardUrl = `https://127.0.0.1:${sseGuardSrv.address().port}`;
  t.after(() => {
    sseGuardSrv.closeAllConnections?.();
    return new Promise((resolve) => sseGuardSrv.close(() => resolve()));
  });

  const sseGuardClient = mods.clientMod.createControlClient({
    identity: client2,
    centerNodeId: center2.nodeId,
    expectedPubKeyFp: center2.pubKeyFp,
    controlClient: {
      discoveryMode: 'manual',
      manualUrl: sseGuardUrl,
      expectedPubKeyFp: center2.pubKeyFp,
      registryUrl: '',
    },
    hostAdapter: makeCustomHostAdapter('custom.sse-guard'),
    eventMode: 'sse',
    heartbeatIntervalMs: 60_000,
    requestTimeoutMs: 2000,
    scheduleFn: () => 0,
    clearScheduleFn: () => undefined,
  });
  t.after(() => sseGuardClient.stop());
  await sseGuardClient.start();
  await waitForCondition(() => typeof releaseSlowSseError === 'function');
  sseGuardClient.stop();
  sseMode = 'ok';
  await sseGuardClient.start();
  await waitForCondition(() => sseGuardClient.getState().connectionState === 'online');
  releaseSlowSseError();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(
    sseGuardClient.getState().connectionState,
    'online',
    'late non-200 readStreamErrorBody completion from stopped connection must not disrupt new stream'
  );
});

test('regression: mcp-server resolveThinClientState concurrent A->A->B config switch does not roll back B', async (t) => {
  const mods = await loadClusterModules();
  const envB = await seedPairedServer(t, mods, { clusterId: 'cluster-switch-b', epoch: 2 });

  const centerA = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-hold-a-'));
  const certA = mods.identityMod.createSelfSignedTlsCert({
    privKeyPem: centerA.privKeyPem,
    pubKeyPem: centerA.pubKeyPem,
    nodeId: centerA.nodeId,
    extraIps: ['127.0.0.1'],
  });
  let releaseHealthA = null;
  const holdSrvA = https.createServer({ key: centerA.privKeyPem, cert: certA.certPem }, (req, res) => {
    if (req.url === '/v1/health') {
      releaseHealthA = () => {
        if (res.headersSent || res.writableEnded || res.destroyed) return;
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'SWITCHED_AWAY' }));
      };
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => holdSrvA.listen(0, '127.0.0.1', resolve));
  const holdUrlA = `https://127.0.0.1:${holdSrvA.address().port}`;
  t.after(() => {
    releaseHealthA?.();
    holdSrvA.closeAllConnections?.();
    return new Promise((resolve) => holdSrvA.close(() => resolve()));
  });

  const dataDir = makeTmpDir(t, 'gtd-mcp-switch-');
  const idDir = path.join(dataDir, 'identity');
  fs.mkdirSync(idDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(idDir, 'node.key'), envB.client.privKeyPem, { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(path.join(idDir, 'node.pub'), envB.client.pubKeyPem, { encoding: 'utf8', mode: 0o644 });

  const cfgPath = path.join(dataDir, 'config.json');
  const writeCfg = (cc) => {
    fs.writeFileSync(
      cfgPath,
      `${JSON.stringify({ version: 3, dispatchEnabled: false, repos: [], subscriptions: [], controlClient: cc }, null, 2)}\n`,
      'utf8'
    );
  };
  writeCfg({
    discoveryMode: 'manual',
    manualUrl: holdUrlA,
    expectedPubKeyFp: centerA.pubKeyFp,
    registryUrl: '',
  });

  const mcp = startMcpStdioClient(t, { dataDir });
  await mcp.init();

  // Req 1 enters config A and blocks on holdSrvA /v1/health.
  const p1 = mcp.rpc('tools/call', { name: 'open_task_dispatch', arguments: {} }).then(parseToolPayload);
  await waitForCondition(() => typeof releaseHealthA === 'function');

  // Req 2 also sees config A and awaits activeThinClientStartPromise (startPromiseA).
  const p2 = mcp.rpc('tools/call', { name: 'open_task_dispatch', arguments: {} }).then(parseToolPayload);
  await new Promise((r) => setTimeout(r, 30));

  // Req 3 switches config to B while Req 2 is still awaiting startPromiseA.
  writeCfg({
    discoveryMode: 'manual',
    manualUrl: envB.srv.url,
    expectedPubKeyFp: envB.center.pubKeyFp,
    registryUrl: '',
  });
  const r3 = parseToolPayload(await mcp.rpc('tools/call', { name: 'open_task_dispatch', arguments: {} }));
  assert.equal(r3.body?.connectionState, 'online');
  assert.equal(r3.body?.centerNodeId, envB.center.nodeId);

  // Release A so Req 1 and Req 2 wake up: neither may detach B or roll back to A.
  releaseHealthA();
  const [r1, r2] = await Promise.all([p1, p2]);
  for (const res of [r1, r2]) {
    assert.equal(res.body?.connectionState, 'online');
    assert.equal(res.body?.centerNodeId, envB.center.nodeId);
  }

  const r4 = parseToolPayload(await mcp.rpc('tools/call', { name: 'open_task_dispatch', arguments: {} }));
  assert.equal(r4.body?.connectionState, 'online');
  assert.equal(r4.body?.centerNodeId, envB.center.nodeId);
});

test('Thin Client ui_save_config switching back to standalone writes config.json once and returns standalone state', async (t) => {
  const mods = await loadClusterModules();
  const { srv, center, client } = await seedPairedServer(t, mods);

  const dataDir = makeTmpDir(t, 'gtd-thin-to-standalone-');
  const idDir = path.join(dataDir, 'identity');
  fs.mkdirSync(idDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(idDir, 'node.key'), client.privKeyPem, { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(path.join(idDir, 'node.pub'), client.pubKeyPem, { encoding: 'utf8', mode: 0o644 });

  const cfgPath = path.join(dataDir, 'config.json');
  const writeCfg = (cc) => {
    fs.writeFileSync(
      cfgPath,
      `${JSON.stringify({ version: 3, dispatchEnabled: false, repos: [], subscriptions: [], controlClient: cc }, null, 2)}\n`,
      'utf8'
    );
  };
  writeCfg({
    discoveryMode: 'manual',
    manualUrl: srv.url,
    expectedPubKeyFp: center.pubKeyFp,
    registryUrl: '',
  });

  const renameLogPath = path.join(dataDir, 'config-renames.log');
  const preloadPath = path.join(dataDir, 'track-config-writes.mjs');
  fs.writeFileSync(
    preloadPath,
    `import fs from 'node:fs';
const logPath = process.env.GTD_TEST_RENAME_LOG;
const targetCfg = process.env.GTD_TEST_CFG_PATH;
const origRenameSync = fs.renameSync;
fs.renameSync = function patchedRenameSync(src, dest) {
  if (dest === targetCfg) {
    fs.appendFileSync(logPath, String(dest) + '\\n', 'utf8');
  }
  return origRenameSync.call(this, src, dest);
};
`,
    'utf8'
  );

  const mcp = startMcpStdioClient(t, {
    dataDir,
    nodeArgs: ['--import', preloadPath],
    extraEnv: {
      GTD_TEST_RENAME_LOG: renameLogPath,
      GTD_TEST_CFG_PATH: cfgPath,
    },
  });
  await mcp.init();

  const openRes = parseToolPayload(await mcp.rpc('tools/call', { name: 'open_task_dispatch', arguments: {} }));
  assert.equal(openRes.body?.controlMode, 'thin-client');
  assert.equal(openRes.body?.connectionState, 'online');

  // Non-cluster keys in ui_save_config must be blocked in Wave 1 online Thin Client mode with CONTROL_WRITE_PENDING.
  const blockedRes = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_save_config',
        params: {
          dispatchEnabled: true,
          controlClient: {
            discoveryMode: 'lan',
            manualUrl: '',
            expectedPubKeyFp: '',
            registryUrl: '',
          },
        },
      },
    })
  );
  assert.equal(blockedRes.body?.ok, false);
  assert.equal(blockedRes.body?.code, 'CONTROL_WRITE_PENDING');
  assert.equal(blockedRes.body?.errorCode, 'CONTROL_WRITE_PENDING');
  assert.equal(fs.existsSync(path.join(dataDir, 'dispatch.db')), false);

  // Disconnecting back to standalone via { controlClient } alone writes config.json once and returns standalone state.
  const saveRes = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_save_config',
        params: {
          controlClient: {
            discoveryMode: 'lan',
            manualUrl: '',
            expectedPubKeyFp: '',
            registryUrl: '',
          },
        },
      },
    })
  );
  assert.notEqual(saveRes.raw?.isError, true);
  assert.notEqual(saveRes.body?.state?.controlMode, 'thin-client');
  assert.equal(saveRes.body?.state?.config?.controlClient?.manualUrl, '');
  assert.equal(saveRes.body?.state?.config?.controlClient?.expectedPubKeyFp, '');
  assert.equal(fs.existsSync(path.join(dataDir, 'dispatch.db')), true, 'Standalone state must initialize dispatch.db');

  const writes = fs.readFileSync(renameLogPath, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(writes.length, 1, `Expected config.json to be written exactly ONCE when switching back to standalone, got ${writes.length}`);

  const standaloneSaveRes = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_save_config', params: { dispatchEnabled: true } },
    })
  );
  assert.equal(standaloneSaveRes.body?.state?.config?.dispatchEnabled, true);
});

test('control-client dynamic scopeKey: setScopeKey alpha->beta->alpha race, deleted scope ghost clearing, and directoryHash auto-refresh', async (t) => {
  const mods = await loadClusterModules();
  const center = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-scope-center-'));
  const client = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-scope-client-'));
  const tlsCert = mods.identityMod.createSelfSignedTlsCert({
    privKeyPem: center.privKeyPem,
    pubKeyPem: center.pubKeyPem,
    nodeId: center.nodeId,
    extraIps: ['127.0.0.1'],
  });

  const SCOPE_A = 'github.com|default|acme/alpha';
  const SCOPE_B = 'github.com|default|acme/beta';
  const SCOPE_G = 'github.com|default|acme/gamma';
  const SCOPE_DEL = 'github.com|default|acme/deleted';

  let currentDirHash = 'hash-v1';
  let currentRepos = [
    { id: 'r-a', scopeKey: SCOPE_A, repo: 'acme/alpha', enabled: true },
    { id: 'r-b', scopeKey: SCOPE_B, repo: 'acme/beta', enabled: true },
  ];
  let delayBetaResolve = null;
  const bareRequests = [];

  const mockSrv = https.createServer({ key: center.privKeyPem, cert: tlsCert.certPem }, (req, res) => {
    const url = new URL(req.url, 'https://127.0.0.1');
    if (url.pathname === '/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, centerNodeId: center.nodeId, controlEpoch: 2 }));
      return;
    }
    if (url.pathname === '/v1/clients/heartbeat') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, runtime: { nodeId: client.nodeId, hostId: 'custom.scope' } }));
      return;
    }
    if (url.pathname === '/v1/events') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, resync: false, latestSeq: 0, events: [] }));
      return;
    }
    if (url.pathname === '/v1/state') {
      const sk = url.searchParams.get('scopeKey') || '';
      const sendState = () => {
        if (!sk) {
          bareRequests.push(currentDirHash);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              proto: 1,
              centerNodeId: center.nodeId,
              controlEpoch: 2,
              saltEpoch: 1,
              instanceBootId: 'boot-scope',
              hostRuntimes: [],
              directoryHash: currentDirHash,
              configuredScopeKeys: currentRepos.map((r) => r.scopeKey),
              repos: currentRepos,
              scope: null,
            })
          );
          return;
        }
        const matchedRepo = currentRepos.filter((r) => r.scopeKey === sk);
        const tasks =
          sk === SCOPE_A
            ? [{ scope_key: SCOPE_A, number: 11, title: 'Alpha task' }]
            : sk === SCOPE_B
              ? [{ scope_key: SCOPE_B, number: 22, title: 'Beta task' }]
              : [];
        const occupancies =
          sk === SCOPE_A ? [{ scope_key: SCOPE_A, number: 11, unit: 'Worker-A', status: 'busy' }] : [];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            proto: 1,
            centerNodeId: center.nodeId,
            controlEpoch: 2,
            saltEpoch: 1,
            instanceBootId: 'boot-scope',
            hostRuntimes: [],
            directoryHash: currentDirHash,
            configuredScopeKeys: matchedRepo.map((r) => r.scopeKey),
            repos: matchedRepo,
            scope: {
              scopeKey: sk,
              control: null,
              subscriptions: [],
              tasks,
              occupancies,
              syncStates: { [sk]: { scope_key: sk, last_poll_at: 1000 } },
              agentStates: { [sk]: [] },
              syncSummary: { [sk]: { lastPollAt: 1000 } },
            },
          })
        );
      };
      if (sk === SCOPE_B && delayBetaResolve) {
        const prev = delayBetaResolve;
        delayBetaResolve = () => {
          prev();
          sendState();
        };
        return;
      }
      sendState();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
  const mockUrl = `https://127.0.0.1:${mockSrv.address().port}`;
  t.after(() => {
    mockSrv.closeAllConnections?.();
    return new Promise((resolve) => mockSrv.close(() => resolve()));
  });

  const cc = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp },
    hostAdapter: makeCustomHostAdapter('custom.scope'),
    scopeKey: SCOPE_A,
    eventMode: 'poll',
    pollTimeoutMs: 50,
    heartbeatIntervalMs: 60_000,
    requestTimeoutMs: 3000,
  });
  t.after(() => cc.stop());

  await cc.start();
  const sA = cc.getState();
  assert.equal(sA.scopeKey, SCOPE_A);
  assert.equal(sA.tasks[0]?.title, 'Alpha task');
  assert.equal(sA.repos?.length ?? sA.directory.repos.length, 2);
  assert.deepEqual(sA.configuredScopeKeys.sort(), [SCOPE_A, SCOPE_B].sort());

  // 1. alpha -> beta (delayed) -> alpha (fast): delayed beta must NOT overwrite alpha!
  let betaArrivedAtServer = false;
  delayBetaResolve = () => {
    betaArrivedAtServer = true;
  };
  const pBeta = cc.setScopeKey(SCOPE_B);
  await new Promise((r) => setTimeout(r, 25));
  const sAlphaAgain = await cc.setScopeKey(SCOPE_A);
  assert.equal(sAlphaAgain.scopeKey, SCOPE_A);
  assert.equal(sAlphaAgain.tasks[0]?.title, 'Alpha task');
  const releaseBeta = delayBetaResolve;
  delayBetaResolve = null;
  releaseBeta();
  await pBeta;
  assert.equal(betaArrivedAtServer, true);
  assert.equal(cc.getState().scopeKey, SCOPE_A);
  assert.equal(cc.getState().tasks[0]?.title, 'Alpha task');

  // 2. Switching to unknown/deleted scopeKey clears old tasks & occupancies (zero ghost data).
  const sDel = await cc.setScopeKey(SCOPE_DEL);
  assert.equal(sDel.scopeKey, SCOPE_DEL);
  assert.deepEqual(sDel.tasks, []);
  assert.deepEqual(sDel.occupancies, []);

  // 3. When Center adds gamma (directoryHash changes), scoped fetch auto-pulls bare GET /v1/state without clearing active scope!
  await cc.setScopeKey(SCOPE_A);
  const bareCountBefore = bareRequests.length;
  currentDirHash = 'hash-v2';
  currentRepos = [
    { id: 'r-a', scopeKey: SCOPE_A, repo: 'acme/alpha', enabled: true },
    { id: 'r-g', scopeKey: SCOPE_G, repo: 'acme/gamma', enabled: true },
  ];
  const refreshedA = await cc.fetchScopeState(SCOPE_A);
  assert.equal(bareRequests.length, bareCountBefore + 1);
  assert.deepEqual(refreshedA.configuredScopeKeys.sort(), [SCOPE_A, SCOPE_G].sort());
  assert.equal(refreshedA.scope?.scopeKey, SCOPE_A);
  assert.equal(refreshedA.tasks[0]?.title, 'Alpha task');
});

test('MCP Thin Client: dynamic scopeKey/repo fetch, concurrent multi-window isolation, stale local cfg ignored, and Wave 1 CONTROL_WRITE_PENDING gate', async (t) => {
  const mods = await loadClusterModules();
  const { db, srv, center, client } = await seedPairedServer(t, mods, { epoch: 2 });

  const SCOPE_A = 'github.com|default|acme/alpha';
  const SCOPE_B = 'github.com|default|acme/beta';
  const SCOPE_G = 'github.com|default|acme/gamma';
  const centerDir = makeTmpDir(t, 'gtd-mcp-center-cfg-');
  const centerCfgPath = path.join(centerDir, 'config.json');
  const writeCenterCfg = (repos, subs) => {
    fs.writeFileSync(
      centerCfgPath,
      JSON.stringify({
        version: 3,
        dispatchEnabled: false,
        pollIntervalSec: 42,
        channelPollIntervalSec: 7,
        repos,
        subscriptions: subs,
      }),
      'utf8'
    );
  };
  writeCenterCfg(
    [
      { id: 'ra', scopeKey: SCOPE_A, gitHost: 'github.com', accountId: 'default', repo: 'acme/alpha', enabled: true },
      { id: 'rb', scopeKey: SCOPE_B, gitHost: 'github.com', accountId: 'default', repo: 'acme/beta', enabled: true },
    ],
    [
      { id: 'sub:a:ctrl', scopeKey: SCOPE_A, repo: 'acme/alpha', unit: 'Control', role: 'control', enabled: true, routeMode: 'per-role', conversationId: 'conv-center-a', rules: { itemKinds: ['issue'], allLabels: [], anyLabels: [], excludeLabels: [] } },
      { id: 'sub:b:work', scopeKey: SCOPE_B, repo: 'acme/beta', unit: 'Worker-B', role: 'worker', enabled: true, routeMode: 'ephemeral', rules: { itemKinds: ['issue'], allLabels: ['stage:work'], anyLabels: [], excludeLabels: [] } },
    ]
  );

  // Seed separate tasks and sync states for alpha & beta in Center DB.
  const now = Date.now();
  db.upsertRepoItem({ scope_key: SCOPE_A, git_host: 'github.com', account_id: 'default', repo: 'acme/alpha', number: 101, kind: 'issue', title: 'Alpha Issue 101', state: 'open', labels: ['stage:work'], stage: 'stage:work', updated_at_ms: now });
  db.upsertRepoItem({ scope_key: SCOPE_B, git_host: 'github.com', account_id: 'default', repo: 'acme/beta', number: 202, kind: 'issue', title: 'Beta Issue 202', state: 'open', labels: ['stage:work'], stage: 'stage:work', updated_at_ms: now });
  db.upsertRepoSyncState(SCOPE_A, { last_poll_at: now - 1000 });
  db.upsertRepoSyncState(SCOPE_B, { last_poll_at: now - 2000 });

  // Spin up dedicated Control server wired to centerCfgPath.
  const multiSrv = await mods.serverMod.createControlServer({
    db,
    identity: center,
    clusterId: db.getClusterState().clusterId,
    host: '127.0.0.1',
    port: 0,
    configPath: centerCfgPath,
  });
  t.after(() => multiSrv.close());

  const thinDir = makeTmpDir(t, 'gtd-mcp-thin-wave1-');
  const idDir = path.join(thinDir, 'identity');
  fs.mkdirSync(idDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(idDir, 'node.key'), client.privKeyPem, { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(path.join(idDir, 'node.pub'), client.pubKeyPem, { encoding: 'utf8', mode: 0o644 });

  // Seed stale local config.json with bogus repos/subs/dispatchEnabled/pollIntervalSec to prove it is ignored.
  const thinCfgPath = path.join(thinDir, 'config.json');
  const initialThinCfg = {
    version: 3,
    dispatchEnabled: true,
    pollIntervalSec: 5,
    repos: [{ id: 'stale', scopeKey: 'github.com|default|stale/ghost', repo: 'stale/ghost', enabled: true }],
    subscriptions: [{ id: 'sub:stale', repo: 'stale/ghost', unit: 'Stale', role: 'worker', enabled: true }],
    githubAccounts: [{ id: 'gh-stale', label: 'Stale', login: 'stale-login', host: 'github.com', source: 'gh' }],
    channelAccounts: [{ id: 'ch-stale', provider: 'slack', label: 'StaleSlack' }],
    controlClient: { discoveryMode: 'manual', manualUrl: multiSrv.url, expectedPubKeyFp: center.pubKeyFp, registryUrl: '' },
  };
  fs.writeFileSync(thinCfgPath, `${JSON.stringify(initialThinCfg, null, 2)}\n`, 'utf8');

  const cleanConvEnv = {
    CLAUDE_CODE_SESSION_ID: '',
    GTD_CONVERSATION_ID: '',
    MCP_CONVERSATION_ID: '',
  };
  for (const a of listHostAdapters()) {
    const k = getHostAdapter(a.id)?.getConversationEnvVar?.() || '';
    if (k) cleanConvEnv[k] = '';
  }
  const mcp = startMcpStdioClient(t, { dataDir: thinDir, extraEnv: cleanConvEnv });
  await mcp.init();

  // 1. open_task_dispatch with scopeKey returns Center authoritative state and ignores stale local config.
  const openAlpha = parseToolPayload(
    await mcp.rpc('tools/call', { name: 'open_task_dispatch', arguments: { scopeKey: SCOPE_A } })
  );
  assert.equal(openAlpha.body?.controlMode, 'thin-client');
  assert.equal(openAlpha.body?.controlOnline, true);
  assert.equal(openAlpha.body?.localNodeId, client.nodeId);
  assert.equal(openAlpha.body?.config?.dispatchEnabled, false);
  assert.equal(openAlpha.body?.config?.pollIntervalSec, 42);
  assert.equal(openAlpha.body?.config?.repos?.some((r) => r.repo === 'stale/ghost'), false);
  assert.deepEqual(openAlpha.body?.configuredScopeKeys?.sort(), [SCOPE_A, SCOPE_B].sort());
  assert.equal(openAlpha.body?.tasks?.[0]?.number, 101);
  assert.equal(openAlpha.body?.config?.subscriptions?.[0]?.windowBound, true);
  assert.ok(openAlpha.body?.syncStates?.[SCOPE_A]?.last_poll_at > 0);

  // 2. Concurrent ui_get_state calls for alpha and beta in the same MCP process stay isolated.
  const [resAlpha, resBeta] = await Promise.all([
    mcp.rpc('tools/call', { name: 'ui_get_state', arguments: { scopeKey: SCOPE_A } }).then(parseToolPayload),
    mcp.rpc('tools/call', { name: 'ui_get_state', arguments: { scopeKey: SCOPE_B } }).then(parseToolPayload),
  ]);
  assert.equal(resAlpha.body?.tasks?.length, 1);
  assert.equal(resAlpha.body?.tasks?.[0]?.number, 101);
  assert.equal(resAlpha.body?.config?.subscriptions?.[0]?.id, 'sub:a:ctrl');
  assert.equal(resBeta.body?.tasks?.length, 1);
  assert.equal(resBeta.body?.tasks?.[0]?.number, 202);
  assert.equal(resBeta.body?.config?.subscriptions?.[0]?.id, 'sub:b:work');

  // 3. Center adds gamma; ui_get_state discovers gamma dynamically via directoryHash auto-refresh.
  writeCenterCfg(
    [
      { id: 'ra', scopeKey: SCOPE_A, gitHost: 'github.com', accountId: 'default', repo: 'acme/alpha', enabled: true },
      { id: 'rb', scopeKey: SCOPE_B, gitHost: 'github.com', accountId: 'default', repo: 'acme/beta', enabled: true },
      { id: 'rg', scopeKey: SCOPE_G, gitHost: 'github.com', accountId: 'default', repo: 'acme/gamma', enabled: true },
    ],
    []
  );
  const resAfterAdd = parseToolPayload(
    await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: { repo: 'acme/alpha' } })
  );
  assert.deepEqual(resAfterAdd.body?.configuredScopeKeys?.sort(), [SCOPE_A, SCOPE_B, SCOPE_G].sort());
  assert.equal(resAfterAdd.body?.tasks?.[0]?.number, 101);

  // 4. Wave 2 online writes pass through to Center; Non-Goals stay CONTROL_WRITE_PENDING.
  for (const [action, params] of [
    ['ui_sync_now', { repo: 'acme/alpha' }],
    ['ui_save_repo', { repo: { scopeKey: SCOPE_A, repo: 'acme/alpha' } }],
    ['ui_delete_repo', { scopeKey: SCOPE_A }],
    ['ui_init_factory', { repo: 'acme/alpha' }],
    ['ui_bind_conversation_repo', { repo: 'acme/alpha' }],
    ['ui_unbind_conversation_repo', {}],
    ['ui_trigger_dispatch', { repo: 'acme/alpha', number: 101 }],
    ['ui_post_comment', { repo: 'acme/alpha', number: 101, body: 'hi' }],
    ['ui_save_config', { dispatchEnabled: true }],
    ['ui_save_config', { pollIntervalSec: 15 }],
    ['ui_save_config', { controlServer: { enabled: true, port: 8443, displayName: 'TestCenter' } }],
  ]) {
    const res = parseToolPayload(
      await mcp.rpc('tools/call', { name: 'ui_action', arguments: { action, params } })
    );
    assert.equal(res.body?.ok, false, `${action} must fail with CONTROL_WRITE_PENDING`);
    assert.equal(res.body?.code, 'CONTROL_WRITE_PENDING', `${action} code`);
    assert.equal(res.body?.errorCode, 'CONTROL_WRITE_PENDING', `${action} errorCode`);
    assert.equal(res.body?.action, action);
  }

  const chRes = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_channel_action',
      arguments: { action: 'ui_channel_send_message', params: { subscriptionId: 'sub:a:ctrl', text: 'hi' } },
    })
  );
  assert.equal(chRes.body?.ok, false);
  assert.equal(chRes.body?.code, 'CONTROL_WRITE_PENDING');
  assert.equal(chRes.body?.errorCode, 'CONTROL_WRITE_PENDING');

  // Wave 2 enabled writes: ui_apply_preset -> ui_save_subscription -> ui_bind_conversation -> ui_delete_subscription -> window_handshake
  const presetRes = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_apply_preset', params: { repo: 'acme/alpha', preset: 'simple' } },
    })
  );
  assert.equal(presetRes.body?.ok, true, `ui_apply_preset failed: ${JSON.stringify(presetRes.body)}`);
  assert.equal(presetRes.body?.presetResult?.preset, 'simple');
  assert.ok((presetRes.body?.state?.config?.subscriptions || []).length >= 2);
  const presetWorkerSub = (presetRes.body?.state?.config?.subscriptions || []).find((s) => s.role === 'worker');
  assert.ok(presetWorkerSub?.id, 'preset must create a worker subscription');

  const saveSubRes = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_save_subscription',
        params: { subscription: { scopeKey: SCOPE_A, repo: 'acme/alpha', unit: 'Worker-X', role: 'worker' } },
      },
    })
  );
  assert.equal(saveSubRes.body?.ok, true, `ui_save_subscription failed: ${JSON.stringify(saveSubRes.body)}`);
  const savedSubId = saveSubRes.body?.subscription?.id;
  assert.ok(savedSubId);
  assert.ok(saveSubRes.body?.state?.config?.subscriptions?.some((s) => s.id === savedSubId && s.unit === 'Worker-X'));

  const bindRes = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_bind_conversation',
        params: { subscriptionId: savedSubId, conversationId: 'conv-x' },
      },
    })
  );
  assert.equal(bindRes.body?.ok, true, `ui_bind_conversation failed: ${JSON.stringify(bindRes.body)}`);
  assert.equal(bindRes.body?.boundConversationId, 'conv-x');
  const boundSub = bindRes.body?.state?.config?.subscriptions?.find((s) => s.id === savedSubId);
  assert.equal(boundSub?.windowBound, true);

  const delSubRes = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_delete_subscription', params: { subscriptionId: savedSubId } },
    })
  );
  assert.equal(delSubRes.body?.ok, true, `ui_delete_subscription failed: ${JSON.stringify(delSubRes.body)}`);
  assert.equal(delSubRes.body?.deleted, true);
  assert.equal(delSubRes.body?.state?.config?.subscriptions?.some((s) => s.id === savedSubId), false);

  const hsIdentifyRes = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'window_handshake',
      arguments: { action: 'identify', nonce: 'pane_wave2_mcp_01', conversationId: 'conv-thin-1' },
    })
  );
  assert.equal(hsIdentifyRes.body?.ok, true, `window_handshake identify failed: ${JSON.stringify(hsIdentifyRes.body)}`);
  assert.equal(hsIdentifyRes.body?.action, 'identify');

  // Bind without explicit conversationId resolves via Center GET /v1/handshakes/status?action=identify&nonce=...
  const hsBindRes = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'window_handshake',
      arguments: { action: 'bind', subscriptionId: presetWorkerSub.id, nonce: 'pane_wave2_mcp_01' },
    })
  );
  assert.equal(hsBindRes.body?.ok, true, `window_handshake bind failed: ${JSON.stringify(hsBindRes.body)}`);
  assert.equal(hsBindRes.body?.action, 'bind');
  assert.equal(hsBindRes.body?.identitySource, 'nonce_lookup');
  assert.equal(hsBindRes.body?.conversationId, 'conv-thin-1');

  // Zero dispatch.db created & non-cluster config.json keys remained untouched.
  assert.equal(fs.existsSync(path.join(thinDir, 'dispatch.db')), false, 'online Thin Client must never create dispatch.db');
  const diskAfter = JSON.parse(fs.readFileSync(thinCfgPath, 'utf8'));
  assert.equal(diskAfter.dispatchEnabled, true);
  assert.equal(diskAfter.pollIntervalSec, 5);
  assert.equal(diskAfter.controlServer?.enabled ?? false, false);
  assert.ok(srv.url);
});

test('regression(#265): stale seq isolation, cacheGeneration invalidation, INVALID_SCOPE_KEY eviction, bare failure truncation & non-hash field refresh', async (t) => {
  const mods = await loadClusterModules();
  const center = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-265-center-'));
  const client = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-265-client-'));
  const tlsCert = mods.identityMod.createSelfSignedTlsCert({
    privKeyPem: center.privKeyPem,
    pubKeyPem: center.pubKeyPem,
    nodeId: center.nodeId,
    extraIps: ['127.0.0.1'],
  });

  const SCOPE_A = 'github.com|default|acme/alpha';
  const SCOPE_B = 'github.com|default|acme/beta';
  const SCOPE_G = 'github.com|default|acme/gamma';

  let mode = 'normal';
  let seqCounter = 0;
  let releaseDelayedScopeA = null;
  let pendingInvalidationEvents = [];
  let failBareNext = false;
  let invalidScopeA = false;
  let currentDirHash = 'hash-v1';
  let currentRepos = [
    { id: 'ra', scopeKey: SCOPE_A, accountId: 'default', githubAccountId: 'default', repo: 'acme/alpha', enabled: true },
    { id: 'rb', scopeKey: SCOPE_B, accountId: 'gh-beta', githubAccountId: 'gh-beta', repo: 'acme/beta', enabled: true },
  ];
  let authDefault = { ok: false, login: '', error: 'expired' };
  let authBeta = { ok: true, login: 'beta-bot', error: '' };
  let avatars = { 'ch-a': '' };
  let scopeGaps = { 'ch-a': { missing: ['reactions:read'] } };

  const buildDirFields = (sk) => {
    const isScopedB = sk === SCOPE_B;
    return {
      directoryHash: currentDirHash,
      configuredScopeKeys: sk ? currentRepos.filter((r) => r.scopeKey === sk).map((r) => r.scopeKey) : currentRepos.map((r) => r.scopeKey),
      repos: sk ? currentRepos.filter((r) => r.scopeKey === sk) : currentRepos,
      dispatchEnabled: false,
      pollIntervalSec: 60,
      channelPollIntervalSec: 3,
      channelAccounts: sk === SCOPE_B ? [] : [{ id: 'ch-a', provider: 'slack', label: 'AlphaSlack' }],
      channelAccountAvatars: !isScopedB && avatars['ch-a'] ? { 'ch-a': avatars['ch-a'] } : {},
      channelScopeGaps: !isScopedB && scopeGaps['ch-a'] ? { 'ch-a': scopeGaps['ch-a'] } : {},
      githubAccounts: [{ id: 'gh-beta', label: 'Beta', login: 'beta-bot', host: 'github.com', source: 'gh' }],
      auth: isScopedB ? { ok: false, login: '', error: '' } : authDefault,
      githubAccountsAuth: isScopedB ? { 'gh-beta': authBeta } : { default: authDefault, ...(sk ? {} : { 'gh-beta': authBeta }) },
    };
  };

  let holdFirstScopeA = false;
  let scopeTaskTitle = 'v1-initial';
  const mockSrv = https.createServer({ key: center.privKeyPem, cert: tlsCert.certPem }, (req, res) => {
    const url = new URL(req.url, 'https://127.0.0.1');
    if (url.pathname === '/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, centerNodeId: center.nodeId, controlEpoch: 2 }));
      return;
    }
    if (url.pathname === '/v1/clients/heartbeat') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, runtime: { nodeId: client.nodeId, hostId: 'custom.repro' } }));
      return;
    }
    if (url.pathname === '/v1/events') {
      const evts = pendingInvalidationEvents.splice(0, pendingInvalidationEvents.length);
      if (evts.length === 0) {
        const timer = setTimeout(() => {
          if (res.writableEnded) return;
          const delayedEvts = pendingInvalidationEvents.splice(0, pendingInvalidationEvents.length);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, proto: 1, resync: false, latestSeq: seqCounter, events: delayedEvts }));
        }, 25);
        res.on('close', () => clearTimeout(timer));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, resync: false, latestSeq: seqCounter, events: evts }));
      return;
    }
    if (url.pathname === '/v1/state') {
      const sk = url.searchParams.get('scopeKey') || '';
      if (!sk && failBareNext) {
        failBareNext = false;
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'TEMP_FAIL', error: 'TEMP_FAIL' }));
        return;
      }
      if (sk === SCOPE_A && invalidScopeA) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'INVALID_SCOPE_KEY', error: 'deleted scope' }));
        return;
      }
      if (sk === SCOPE_A && mode === 'stale-seq-race' && holdFirstScopeA) {
        holdFirstScopeA = false;
        const stalePayload = {
          ok: true,
          proto: 1,
          centerNodeId: center.nodeId,
          controlEpoch: 2,
          saltEpoch: 1,
          instanceBootId: 'boot-stale',
          hostRuntimes: [{ nodeId: 'node:stale', hostId: 'stale' }],
          directoryHash: 'hash-old',
          configuredScopeKeys: [SCOPE_A],
          repos: [{ id: 'ra', scopeKey: SCOPE_A, repo: 'acme/alpha', enabled: true }],
          sidecar: { running: false, status: 'stale', lastTickAt: 1000, lastError: 'stale', updatedAt: 1000, stale: true },
          scope: { scopeKey: SCOPE_A, subscriptions: [], tasks: [{ scope_key: SCOPE_A, number: 1, title: 'STALE_SEQ_1' }] },
        };
        releaseDelayedScopeA = () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(stalePayload));
        };
        return;
      }
      if (sk === SCOPE_A && mode === 'in-flight-inv' && holdFirstScopeA) {
        holdFirstScopeA = false;
        const preInvPayload = {
          ok: true,
          proto: 1,
          centerNodeId: center.nodeId,
          controlEpoch: 2,
          saltEpoch: 1,
          instanceBootId: 'boot-ok',
          hostRuntimes: [{ nodeId: 'node:fresh', hostId: 'custom.repro' }],
          ...buildDirFields(SCOPE_A),
          sidecar: { running: true, status: 'ok', lastTickAt: 2000, lastError: '', updatedAt: 2000, stale: false },
          scope: { scopeKey: SCOPE_A, subscriptions: [], tasks: [{ scope_key: SCOPE_A, number: 1, title: 'v1-STALE-PRE-INV' }] },
        };
        releaseDelayedScopeA = () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(preInvPayload));
        };
        return;
      }
      const dir = buildDirFields(sk);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          proto: 1,
          centerNodeId: center.nodeId,
          controlEpoch: 2,
          saltEpoch: 2,
          instanceBootId: 'boot-fresh',
          hostRuntimes: [{ nodeId: 'node:fresh', hostId: 'custom.repro' }],
          ...dir,
          sidecar: { running: true, status: 'ok', lastTickAt: 9000, lastError: '', updatedAt: 9000, stale: false },
          scope: sk
            ? {
                scopeKey: sk,
                subscriptions: [],
                tasks: [{ scope_key: sk, number: 1, title: sk === SCOPE_A ? scopeTaskTitle : 'beta-task' }],
                occupancies: sk === SCOPE_A ? [{ scope_key: SCOPE_A, number: 1, unit: 'Worker-A', status: 'busy' }] : [],
              }
            : null,
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
  const mockUrl = `https://127.0.0.1:${mockSrv.address().port}`;
  t.after(() => {
    mockSrv.closeAllConnections?.();
    return new Promise((resolve) => mockSrv.close(() => resolve()));
  });

  const cc = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp },
    hostAdapter: makeCustomHostAdapter('custom.repro'),
    scopeKey: SCOPE_A,
    eventMode: 'poll',
    pollTimeoutMs: 40,
    heartbeatIntervalMs: 60_000,
    requestTimeoutMs: 3000,
  });
  t.after(() => cc.stop());
  await cc.start();

  // 1. Defect 1: out-of-order stale fetchScopeState(seq=1) must NOT mutate directory or hostRuntimes after seq=2 completes.
  mode = 'stale-seq-race';
  holdFirstScopeA = true;
  scopeTaskTitle = 'FRESH_SEQ_2';
  const pSeq1 = cc.fetchScopeState(SCOPE_A);
  await waitForCondition(() => typeof releaseDelayedScopeA === 'function');
  const seq2Res = await cc.fetchScopeState(SCOPE_A);
  assert.equal(seq2Res.tasks[0]?.title, 'FRESH_SEQ_2');
  const finishSeq1 = releaseDelayedScopeA;
  releaseDelayedScopeA = null;
  finishSeq1();
  const seq1Res = await pSeq1;
  assert.equal(seq1Res.tasks[0]?.title, 'FRESH_SEQ_2');
  const afterSeq1 = cc.getState();
  assert.equal(afterSeq1.directoryHash, 'hash-v1');
  assert.deepEqual(afterSeq1.configuredScopeKeys.sort(), [SCOPE_A, SCOPE_B].sort());
  assert.equal(afterSeq1.sidecar.status, 'ok');
  assert.equal(afterSeq1.hostRuntimes.some((h) => h.nodeId === 'node:stale'), false);

  // 2. Defect 4b: non-hash fields (auth, channelAccountAvatars, channelScopeGaps) refresh on resync/scope_updated,
  //    and scoped response for SCOPE_B (non-default auth) does NOT overwrite global default auth!
  authDefault = { ok: true, login: 'recovered-user', error: '' };
  avatars = { 'ch-a': 'data:image/png;base64,NEWAVATAR' };
  scopeGaps = {};
  seqCounter += 1;
  pendingInvalidationEvents.push({ type: 'resync', data: { seq: seqCounter, controlEpoch: 2 } });
  await waitForCondition(() => cc.getState().auth?.login === 'recovered-user', 3000, 20);
  assert.equal(cc.getState().auth.ok, true);
  assert.equal(cc.getState().channelAccountAvatars['ch-a'], 'data:image/png;base64,NEWAVATAR');
  assert.deepEqual(cc.getState().channelScopeGaps, {});
  const switchedB = await cc.setScopeKey(SCOPE_B);
  assert.equal(switchedB.auth.login, 'recovered-user', 'scoped non-default repo must not wipe global default auth');
  assert.equal(switchedB.githubAccountsAuth['gh-beta']?.login, 'beta-bot');

  // 3. Defect 2: in-flight fetchScopeState crossing scope_updated invalidation must NOT resurrect v1-STALE-PRE-INV.
  mode = 'in-flight-inv';
  holdFirstScopeA = true;
  scopeTaskTitle = 'v2-AFTER-INV';
  const pPreInv = cc.fetchScopeState(SCOPE_A);
  await waitForCondition(() => typeof releaseDelayedScopeA === 'function');
  seqCounter += 1;
  pendingInvalidationEvents.push({ type: 'scope_updated', data: { seq: seqCounter, scopeKey: SCOPE_A, controlEpoch: 2 } });
  await waitForCondition(() => pendingInvalidationEvents.length === 0, 3000, 20);
  await new Promise((r) => setTimeout(r, 40));
  const finishPreInv = releaseDelayedScopeA;
  releaseDelayedScopeA = null;
  finishPreInv();
  const postInvRet = await pPreInv;
  assert.notEqual(postInvRet.tasks[0]?.title, 'v1-STALE-PRE-INV');
  // Switching to SCOPE_A while offline after pre-inv rejection must never resurrect v1-STALE-PRE-INV.
  mode = 'normal';

  // 4. Defect 3: INVALID_SCOPE_KEY evicts previously cached scope so offline switch-back yields empty tasks/occupancies.
  await cc.setScopeKey(SCOPE_A);
  assert.equal(cc.getState().tasks[0]?.title, 'v2-AFTER-INV');
  invalidScopeA = true;
  const afterInvalid = await cc.setScopeKey(SCOPE_A);
  assert.deepEqual(afterInvalid.tasks, []);
  assert.deepEqual(afterInvalid.occupancies, []);
  // Stop client (offline) and switch away then back to SCOPE_A -> must remain empty (zero ghost data).
  cc.stop();
  await cc.setScopeKey(SCOPE_B);
  const offlineBackA = await cc.setScopeKey(SCOPE_A);
  assert.deepEqual(offlineBackA.tasks, []);
  assert.deepEqual(offlineBackA.occupancies, []);

  // 5. Defect 4a: failed bare directory refresh when directoryHash changes must NOT truncate multi-repo directory to 1 repo.
  invalidScopeA = false;
  const cc2 = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp },
    hostAdapter: makeCustomHostAdapter('custom.repro'),
    scopeKey: SCOPE_A,
    eventMode: 'poll',
    pollTimeoutMs: 60_000,
    heartbeatIntervalMs: 60_000,
    requestTimeoutMs: 3000,
  });
  t.after(() => cc2.stop());
  await cc2.start();
  assert.equal(cc2.getState().directory.repos.length, 2);

  currentDirHash = 'hash-v2';
  currentRepos = [
    { id: 'ra', scopeKey: SCOPE_A, accountId: 'default', githubAccountId: 'default', repo: 'acme/alpha', enabled: true },
    { id: 'rb', scopeKey: SCOPE_B, accountId: 'gh-beta', githubAccountId: 'gh-beta', repo: 'acme/beta', enabled: true },
    { id: 'rg', scopeKey: SCOPE_G, accountId: 'default', githubAccountId: 'default', repo: 'acme/gamma', enabled: true },
  ];
  failBareNext = true;
  await assert.rejects(() => cc2.fetchScopeState(SCOPE_A), (err) => err?.code === 'TEMP_FAIL');
  assert.equal(cc2.getState().directory.repos.length, 2, 'failed bare refresh must not truncate repos to 1');
  assert.deepEqual(cc2.getState().configuredScopeKeys.sort(), [SCOPE_A, SCOPE_B].sort());
  // Retry succeeds and discovers all 3 repos.
  const recovered = await cc2.fetchScopeState(SCOPE_A);
  assert.equal(recovered.directory.repos.length, 3);
  assert.deepEqual(recovered.configuredScopeKeys.sort(), [SCOPE_A, SCOPE_B, SCOPE_G].sort());
});

test('regression(#265): thin-client-runtime resolveThinClientState blocks pre-invalidation cache resurrection and evicts INVALID_SCOPE_KEY', async (t) => {
  const mods = await loadClusterModules();
  const runtimeMod = await import(urlFor('src/server/thin-client-runtime.mjs'));
  const center = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-rt-center-'));
  const client = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-rt-client-'));
  const tlsCert = mods.identityMod.createSelfSignedTlsCert({
    privKeyPem: center.privKeyPem,
    pubKeyPem: center.pubKeyPem,
    nodeId: center.nodeId,
    extraIps: ['127.0.0.1'],
  });
  const SCOPE_A = 'github.com|default|acme/alpha';
  const SCOPE_B = 'github.com|default|acme/beta';

  let invalidScopeA = false;
  let taskTitleA = 'Alpha Cached';
  let holdScopeAResolve = null;
  let holdNextScopeA = false;
  let serverOnline = true;

  const mockSrv = https.createServer({ key: center.privKeyPem, cert: tlsCert.certPem }, (req, res) => {
    if (!serverOnline) {
      res.destroy();
      return;
    }
    const url = new URL(req.url, 'https://127.0.0.1');
    if (url.pathname === '/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, centerNodeId: center.nodeId, controlEpoch: 2 }));
      return;
    }
    if (url.pathname === '/v1/clients/heartbeat') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, runtime: { nodeId: client.nodeId, hostId: 'custom.rt' } }));
      return;
    }
    if (url.pathname === '/v1/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': ok\n\n');
      return;
    }
    if (url.pathname === '/v1/state') {
      const sk = url.searchParams.get('scopeKey') || '';
      if (sk === SCOPE_A && invalidScopeA) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'INVALID_SCOPE_KEY', error: 'Scope rejected' }));
        return;
      }
      const sendOk = (title) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            proto: 1,
            centerNodeId: center.nodeId,
            controlEpoch: 2,
            saltEpoch: 1,
            instanceBootId: 'boot-rt',
            hostRuntimes: [],
            directoryHash: 'hash-rt',
            configuredScopeKeys: [SCOPE_A, SCOPE_B],
            repos: [
              { id: 'ra', scopeKey: SCOPE_A, repo: 'acme/alpha', enabled: true },
              { id: 'rb', scopeKey: SCOPE_B, repo: 'acme/beta', enabled: true },
            ],
            scope: sk
              ? {
                  scopeKey: sk,
                  subscriptions: [],
                  tasks: sk === SCOPE_A ? [{ scope_key: SCOPE_A, number: 101, title }] : [],
                  occupancies: sk === SCOPE_A ? [{ scope_key: SCOPE_A, number: 101, unit: 'Worker-A', status: 'busy' }] : [],
                }
              : null,
          })
        );
      };
      if (sk === SCOPE_A && holdNextScopeA) {
        holdNextScopeA = false;
        const capturedTitle = taskTitleA;
        holdScopeAResolve = () => sendOk(capturedTitle);
        return;
      }
      sendOk(taskTitleA);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
  const mockUrl = `https://127.0.0.1:${mockSrv.address().port}`;
  t.after(() => {
    mockSrv.closeAllConnections?.();
    return new Promise((resolve) => mockSrv.close(() => resolve()));
  });

  const thinDir = makeTmpDir(t, 'gtd-rt-thin-');
  const idDir = path.join(thinDir, 'identity');
  fs.mkdirSync(idDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(idDir, 'node.key'), client.privKeyPem, { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(path.join(idDir, 'node.pub'), client.pubKeyPem, { encoding: 'utf8', mode: 0o644 });

  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = thinDir;
  t.after(async () => {
    await runtimeMod.detachActiveThinClient();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
  });

  const cfg = {
    version: 3,
    controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp, registryUrl: '' },
  };
  const s1 = await runtimeMod.resolveThinClientState(cfg, { scopeKey: SCOPE_A, hostAdapter: makeCustomHostAdapter('custom.rt') });
  assert.equal(s1.tasks?.[0]?.title, 'Alpha Cached');

  // 1. In-flight resolveThinClientState invalidated by invalidateScopeSnapshotCache must not cache v1-STALE-PRE-INV.
  holdNextScopeA = true;
  taskTitleA = 'v1-STALE-PRE-INV';
  const pStale = runtimeMod.resolveThinClientState(cfg, { scopeKey: SCOPE_A, hostAdapter: makeCustomHostAdapter('custom.rt') });
  await waitForCondition(() => typeof holdScopeAResolve === 'function');
  runtimeMod.invalidateScopeSnapshotCache(SCOPE_A);
  taskTitleA = 'v2-FRESH';
  const releaseStale = holdScopeAResolve;
  holdScopeAResolve = null;
  releaseStale();
  const resAfterRetry = await pStale;
  assert.equal(resAfterRetry.tasks?.[0]?.title, 'v2-FRESH');

  // 2. INVALID_SCOPE_KEY evicts scopeSnapshotCache so offline fallback returns empty tasks/occupancies.
  invalidScopeA = true;
  const sInvalid = await runtimeMod.resolveThinClientState(cfg, { scopeKey: SCOPE_A, hostAdapter: makeCustomHostAdapter('custom.rt') });
  assert.deepEqual(sInvalid.tasks, []);
  assert.deepEqual(sInvalid.occupancies, []);

  // Switch offline -> SCOPE_A must stay empty (zero ghost data).
  serverOnline = false;
  const sOffline = await runtimeMod.resolveThinClientState(
    { ...cfg, controlClient: { ...cfg.controlClient, manualUrl: 'https://127.0.0.1:1' } },
    { scopeKey: SCOPE_A, hostAdapter: makeCustomHostAdapter('custom.rt') }
  );
  assert.equal(sOffline.connectionState, 'control_offline');
  assert.deepEqual(sOffline.tasks, []);
  assert.deepEqual(sOffline.occupancies, []);
});

test('regression(#265-r2): double bare failure preserves multi-repo directory, bare invalidation/seq guard blocks late rollback, and stale INVALID_SCOPE_KEY never evicts newer cache', async (t) => {
  const mods = await loadClusterModules();
  const runtimeMod = await import(urlFor('src/server/thin-client-runtime.mjs'));
  const center = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-265r2-center-'));
  const client = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-265r2-client-'));
  const tlsCert = mods.identityMod.createSelfSignedTlsCert({
    privKeyPem: center.privKeyPem,
    pubKeyPem: center.pubKeyPem,
    nodeId: center.nodeId,
    extraIps: ['127.0.0.1'],
  });

  const SCOPE_A = 'github.com|default|acme/alpha';
  const SCOPE_B = 'github.com|default|acme/beta';
  const SCOPE_G = 'github.com|default|acme/gamma';

  let currentDirHash = 'hash-v1';
  let currentRepos = [
    { id: 'ra', scopeKey: SCOPE_A, repo: 'acme/alpha', enabled: true },
    { id: 'rb', scopeKey: SCOPE_B, repo: 'acme/beta', enabled: true },
  ];
  let failBareCount = 0;
  let holdNextBareResolve = null;
  let holdNextBareFlag = false;
  let authState = { ok: false, login: '', error: 'expired' };
  let avatars = { 'ch-a': '' };
  let scopeGaps = { 'ch-a': { missing: ['reactions:read'] } };

  let nextScopeAResponse = null;
  let holdNextScopeAResolve = null;
  let scopeATasks = [{ scope_key: SCOPE_A, number: 1, title: 'INITIAL_A' }];
  let pendingEvents = [];
  let seqCounter = 0;

  const buildPayload = (sk) => ({
    ok: true,
    proto: 1,
    centerNodeId: center.nodeId,
    controlEpoch: 2,
    saltEpoch: 1,
    instanceBootId: 'boot-r2',
    hostRuntimes: [{ nodeId: client.nodeId, hostId: 'custom.r2' }],
    directoryHash: currentDirHash,
    configuredScopeKeys: sk
      ? currentRepos.filter((r) => r.scopeKey === sk).map((r) => r.scopeKey)
      : currentRepos.map((r) => r.scopeKey),
    repos: sk ? currentRepos.filter((r) => r.scopeKey === sk) : currentRepos,
    dispatchEnabled: false,
    pollIntervalSec: 60,
    channelPollIntervalSec: 3,
    channelAccounts: sk ? [] : [{ id: 'ch-a', provider: 'slack', label: 'AlphaSlack' }],
    channelAccountAvatars: !sk && avatars['ch-a'] ? { 'ch-a': avatars['ch-a'] } : {},
    channelScopeGaps: !sk && scopeGaps['ch-a'] ? { 'ch-a': scopeGaps['ch-a'] } : {},
    githubAccounts: [],
    auth: authState,
    githubAccountsAuth: { default: authState },
    scope: sk ? { scopeKey: sk, subscriptions: [], tasks: sk === SCOPE_A ? scopeATasks : [], occupancies: [] } : null,
  });

  const mockSrv = https.createServer({ key: center.privKeyPem, cert: tlsCert.certPem }, (req, res) => {
    const url = new URL(req.url, 'https://127.0.0.1');
    if (url.pathname === '/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, centerNodeId: center.nodeId, controlEpoch: 2 }));
      return;
    }
    if (url.pathname === '/v1/clients/heartbeat') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, runtime: { nodeId: client.nodeId, hostId: 'custom.r2' } }));
      return;
    }
    if (url.pathname === '/v1/events') {
      if (url.searchParams.get('mode') === 'sse') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
        res.write(': ok\n\n');
        return;
      }
      const evts = pendingEvents.splice(0, pendingEvents.length);
      if (evts.length === 0) {
        const timer = setTimeout(() => {
          if (res.writableEnded) return;
          const late = pendingEvents.splice(0, pendingEvents.length);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, proto: 1, resync: false, latestSeq: seqCounter, events: late }));
        }, 25);
        res.on('close', () => clearTimeout(timer));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, resync: false, latestSeq: seqCounter, events: evts }));
      return;
    }
    if (url.pathname === '/v1/state') {
      const sk = url.searchParams.get('scopeKey') || '';
      if (!sk && failBareCount > 0) {
        failBareCount -= 1;
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'TEMP_BARE_FAIL', error: 'temporary failure' }));
        return;
      }
      if (!sk && holdNextBareFlag) {
        holdNextBareFlag = false;
        const snapshot = buildPayload('');
        holdNextBareResolve = () => {
          if (res.writableEnded) return;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(snapshot));
        };
        return;
      }
      if (sk === SCOPE_A && nextScopeAResponse === 'hold-invalid') {
        nextScopeAResponse = null;
        holdNextScopeAResolve = () => {
          if (res.writableEnded) return;
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, code: 'INVALID_SCOPE_KEY', error: 'stale deleted scope' }));
        };
        return;
      }
      if (sk === SCOPE_A && nextScopeAResponse === '503') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'TEMP_503', error: 'temporarily unavailable' }));
        return;
      }
      if (sk === SCOPE_A && nextScopeAResponse === 'invalid') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'INVALID_SCOPE_KEY', error: 'deleted scope' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(buildPayload(sk)));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
  const mockUrl = `https://127.0.0.1:${mockSrv.address().port}`;
  t.after(() => {
    mockSrv.closeAllConnections?.();
    return new Promise((resolve) => mockSrv.close(() => resolve()));
  });

  // --- 1. Defect 1 (TEST_A_DOUBLE_BARE_FAIL): consecutive bare refresh failures must NOT truncate directory to 1 repo ---
  const cc1 = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp },
    hostAdapter: makeCustomHostAdapter('custom.r2'),
    scopeKey: SCOPE_A,
    eventMode: 'poll',
    pollTimeoutMs: 40,
    heartbeatIntervalMs: 60_000,
    requestTimeoutMs: 3000,
  });
  t.after(() => cc1.stop());
  await cc1.start();
  assert.equal(cc1.getState().directory.repos.length, 2);

  currentDirHash = 'hash-v2';
  currentRepos = [
    { id: 'ra', scopeKey: SCOPE_A, repo: 'acme/alpha', enabled: true },
    { id: 'rb', scopeKey: SCOPE_B, repo: 'acme/beta', enabled: true },
    { id: 'rg', scopeKey: SCOPE_G, repo: 'acme/gamma', enabled: true },
  ];
  failBareCount = 2;
  await assert.rejects(() => cc1.fetchScopeState(SCOPE_A), (err) => err?.code === 'TEMP_BARE_FAIL');
  assert.equal(cc1.getState().directory.repos.length, 2, '1st bare failure must preserve 2 repos');
  assert.equal(cc1.getState().directoryHash, 'hash-v1');

  await assert.rejects(() => cc1.fetchScopeState(SCOPE_A), (err) => err?.code === 'TEMP_BARE_FAIL');
  assert.equal(cc1.getState().directory.repos.length, 2, '2nd consecutive bare failure must STILL preserve 2 repos (never truncate to 1)');
  assert.deepEqual(cc1.getState().configuredScopeKeys.sort(), [SCOPE_A, SCOPE_B].sort());
  assert.equal(cc1.getState().directoryHash, 'hash-v1');

  const recoveredDir = await cc1.fetchScopeState(SCOPE_A);
  assert.equal(recoveredDir.directory.repos.length, 3);
  assert.equal(recoveredDir.directoryHash, 'hash-v2');
  assert.deepEqual(recoveredDir.configuredScopeKeys.sort(), [SCOPE_A, SCOPE_B, SCOPE_G].sort());

  // --- 2. Defect 2 (TEST_B_TRACE): delayed pre-invalidation bare GET /v1/state must NOT roll back post-resync auth/avatars ---
  currentDirHash = 'hash-v3';
  holdNextBareFlag = true;
  const pHeldBare = cc1.fetchScopeState(SCOPE_A);
  await waitForCondition(() => typeof holdNextBareResolve === 'function');

  // While old bare (auth='expired') is held, auth recovers and resync triggers fresh bare fetch.
  authState = { ok: true, login: 'recovered-after-inv', error: '' };
  avatars = { 'ch-a': 'data:image/png;base64,RECOVERED' };
  scopeGaps = {};
  seqCounter += 1;
  pendingEvents.push({ type: 'resync', data: { seq: seqCounter, controlEpoch: 2 } });
  await waitForCondition(
    () =>
      cc1.getState().auth?.login === 'recovered-after-inv' &&
      cc1.getState().channelAccountAvatars?.['ch-a'] === 'data:image/png;base64,RECOVERED' &&
      Object.keys(cc1.getState().channelScopeGaps || {}).length === 0,
    3000,
    20
  );
  assert.equal(cc1.getState().channelAccountAvatars['ch-a'], 'data:image/png;base64,RECOVERED');
  assert.deepEqual(cc1.getState().channelScopeGaps, {});

  // Now release the held pre-invalidation bare response (carrying auth='expired').
  const releaseHeldBare = holdNextBareResolve;
  holdNextBareResolve = null;
  releaseHeldBare();
  await pHeldBare;

  assert.equal(cc1.getState().auth?.ok, true, 'late pre-invalidation bare response must NOT roll back auth');
  assert.equal(cc1.getState().auth?.login, 'recovered-after-inv');
  assert.equal(cc1.getState().channelAccountAvatars['ch-a'], 'data:image/png;base64,RECOVERED');
  assert.deepEqual(cc1.getState().channelScopeGaps, {});

  // --- 3. Defect 3 (TEST_D_STALE_INVALID_EVICTS_NEWER): stale seq=1 INVALID_SCOPE_KEY must NOT evict newer seq=2 cache ---
  // 3a. control-client fetchScopeState + setScopeKey
  nextScopeAResponse = 'hold-invalid';
  const pStaleInvalid = cc1.fetchScopeState(SCOPE_A, { updateActiveState: true });
  await waitForCondition(() => typeof holdNextScopeAResolve === 'function');

  scopeATasks = [{ scope_key: SCOPE_A, number: 7, title: 'NEW_RECREATED_A' }];
  const r2Client = await cc1.setScopeKey(SCOPE_A);
  assert.equal(r2Client.tasks?.[0]?.title, 'NEW_RECREATED_A');

  const releaseStaleInvalid = holdNextScopeAResolve;
  holdNextScopeAResolve = null;
  releaseStaleInvalid();
  await assert.rejects(() => pStaleInvalid, (err) => err?.code === 'INVALID_SCOPE_KEY');

  // Active state and offline switch-back must retain NEW_RECREATED_A.
  assert.equal(cc1.getState().tasks?.[0]?.title, 'NEW_RECREATED_A');
  cc1.stop();
  await cc1.setScopeKey(SCOPE_B);
  const offlineBack = await cc1.setScopeKey(SCOPE_A);
  assert.equal(offlineBack.tasks?.[0]?.title, 'NEW_RECREATED_A');

  // 3b. thin-client-runtime resolveThinClientState
  const thinDir = makeTmpDir(t, 'gtd-265r2-thin-');
  const idDir = path.join(thinDir, 'identity');
  fs.mkdirSync(idDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(idDir, 'node.key'), client.privKeyPem, { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(path.join(idDir, 'node.pub'), client.pubKeyPem, { encoding: 'utf8', mode: 0o644 });

  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = thinDir;
  t.after(async () => {
    await runtimeMod.detachActiveThinClient();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
  });

  const rtCfg = {
    version: 3,
    controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp, registryUrl: '' },
  };
  await runtimeMod.resolveThinClientState(rtCfg, { scopeKey: SCOPE_A, hostAdapter: makeCustomHostAdapter('custom.r2') });

  nextScopeAResponse = 'hold-invalid';
  const pRtStaleInvalid = runtimeMod.resolveThinClientState(rtCfg, {
    scopeKey: SCOPE_A,
    hostAdapter: makeCustomHostAdapter('custom.r2'),
  });
  await waitForCondition(() => typeof holdNextScopeAResolve === 'function');

  scopeATasks = [{ scope_key: SCOPE_A, number: 7, title: 'NEW_RECREATED_A' }];
  const rtR2 = await runtimeMod.resolveThinClientState(rtCfg, {
    scopeKey: SCOPE_A,
    hostAdapter: makeCustomHostAdapter('custom.r2'),
  });
  assert.equal(rtR2.tasks?.[0]?.title, 'NEW_RECREATED_A');

  const releaseRtInvalid = holdNextScopeAResolve;
  holdNextScopeAResolve = null;
  releaseRtInvalid();
  const rtR1 = await pRtStaleInvalid;
  assert.equal(rtR1.tasks?.[0]?.title, 'NEW_RECREATED_A', 'stale INVALID_SCOPE_KEY must not wipe newer runtime snapshot');

  // Offline fallback via resolveThinClientState (transient 503 on scope) must still return NEW_RECREATED_A.
  nextScopeAResponse = '503';
  const rtOfflineKept = await runtimeMod.resolveThinClientState(
    rtCfg,
    { scopeKey: SCOPE_A, hostAdapter: makeCustomHostAdapter('custom.r2') }
  );
  assert.equal(rtOfflineKept.connectionState, 'control_offline');
  assert.equal(rtOfflineKept.tasks?.[0]?.title, 'NEW_RECREATED_A');

  // Negative/boundary check: a fresh (seq=3 >= seq=2) INVALID_SCOPE_KEY MUST still evict.
  nextScopeAResponse = 'invalid';
  const rtFreshInvalid = await runtimeMod.resolveThinClientState(rtCfg, {
    scopeKey: SCOPE_A,
    hostAdapter: makeCustomHostAdapter('custom.r2'),
  });
  assert.deepEqual(rtFreshInvalid.tasks, []);
  nextScopeAResponse = '503';
  const rtOfflineEvicted = await runtimeMod.resolveThinClientState(
    rtCfg,
    { scopeKey: SCOPE_A, hostAdapter: makeCustomHostAdapter('custom.r2') }
  );
  assert.equal(rtOfflineEvicted.connectionState, 'control_offline');
  assert.deepEqual(rtOfflineEvicted.tasks, []);
});

test('regression(#265-r4): late in-flight bare/resync responses after offline or stop never flip online or mutate stopped state', async (t) => {
  const mods = await loadClusterModules();
  const center = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-265r4-center-'));
  const client = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-265r4-client-'));
  const tlsCert = mods.identityMod.createSelfSignedTlsCert({
    privKeyPem: center.privKeyPem,
    pubKeyPem: center.pubKeyPem,
    nodeId: center.nodeId,
    extraIps: ['127.0.0.1'],
  });

  const SCOPE_A = 'github.com|default|acme/alpha';
  const SCOPE_B = 'github.com|default|acme/beta';

  let serverEpoch = 2;
  let bareServerEpoch = null;
  let currentDirHash = 'hash-v1';
  let currentRepos = [
    { id: 'ra', scopeKey: SCOPE_A, repo: 'acme/alpha', enabled: true },
    { id: 'rb', scopeKey: SCOPE_B, repo: 'acme/beta', enabled: true },
  ];
  let scopeATasks = [{ scope_key: SCOPE_A, number: 1, title: 'INITIAL_A' }];
  let runtimeHostNode = client.nodeId;
  let bareHostNode = '';
  let failHeartbeats = false;
  let holdNextBareFlag = false;
  let holdNextBareResolve = null;
  let holdNextScopeAFlag = false;
  let holdNextScopeAResolve = null;
  let seqCounter = 1;
  let activeEventPolls = 0;
  const pendingEvents = [];

  const buildPayload = (sk) => ({
    ok: true,
    proto: 1,
    centerNodeId: center.nodeId,
    controlEpoch: !sk && bareServerEpoch !== null ? bareServerEpoch : serverEpoch,
    saltEpoch: 1,
    instanceBootId: 'boot-r4',
    hostRuntimes: [{ nodeId: !sk && bareHostNode ? bareHostNode : runtimeHostNode, hostId: 'custom.r4' }],
    directoryHash: currentDirHash,
    configuredScopeKeys: sk ? [sk] : currentRepos.map((r) => r.scopeKey),
    repos: sk ? currentRepos.filter((r) => r.scopeKey === sk) : currentRepos,
    dispatchEnabled: false,
    pollIntervalSec: 60,
    channelPollIntervalSec: 3,
    channelAccounts: [],
    githubAccounts: [],
    auth: { ok: true, login: 'octocat', error: '' },
    githubAccountsAuth: { default: { ok: true, login: 'octocat', error: '' } },
    scope: sk ? { scopeKey: sk, subscriptions: [], tasks: sk === SCOPE_A ? scopeATasks : [], occupancies: [] } : null,
  });

  const mockSrv = https.createServer({ key: center.privKeyPem, cert: tlsCert.certPem }, (req, res) => {
    const url = new URL(req.url, 'https://127.0.0.1');
    if (url.pathname === '/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, centerNodeId: center.nodeId, controlEpoch: serverEpoch }));
      return;
    }
    if (url.pathname === '/v1/clients/heartbeat') {
      if (failHeartbeats) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'HEARTBEAT_DOWN', error: 'heartbeat down' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, runtime: { nodeId: client.nodeId, hostId: 'custom.r4' } }));
      return;
    }
    if (url.pathname === '/v1/events') {
      const evts = pendingEvents.splice(0, pendingEvents.length);
      if (evts.length === 0) {
        activeEventPolls += 1;
        let closed = false;
        const cleanupWaiter = () => {
          if (closed) return;
          closed = true;
          activeEventPolls = Math.max(0, activeEventPolls - 1);
          clearTimeout(timer);
        };
        const timer = setTimeout(() => {
          if (closed || res.writableEnded || res.destroyed || req.destroyed) {
            cleanupWaiter();
            return;
          }
          cleanupWaiter();
          const late = pendingEvents.splice(0, pendingEvents.length);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, proto: 1, resync: false, latestSeq: seqCounter, events: late }));
        }, 25);
        req.on('close', cleanupWaiter);
        res.on('close', cleanupWaiter);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, resync: false, latestSeq: seqCounter, events: evts }));
      return;
    }
    if (url.pathname === '/v1/state') {
      const sk = url.searchParams.get('scopeKey') || '';
      if (!sk && holdNextBareFlag) {
        holdNextBareFlag = false;
        const snap = buildPayload('');
        holdNextBareResolve = () => {
          if (res.writableEnded) return;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(snap));
        };
        return;
      }
      if (sk === SCOPE_A && holdNextScopeAFlag) {
        holdNextScopeAFlag = false;
        const snap = buildPayload(SCOPE_A);
        holdNextScopeAResolve = () => {
          if (res.writableEnded) return;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(snap));
        };
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(buildPayload(sk)));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
  const mockUrl = `https://127.0.0.1:${mockSrv.address().port}`;
  t.after(() => {
    mockSrv.closeAllConnections?.();
    return new Promise((resolve) => mockSrv.close(() => resolve()));
  });

  // 1. PROBE_1_OFFLINE_THEN_LATE_BARE: heartbeat failure -> control_offline; releasing held bare response must NOT flip back to online.
  const cc1 = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp },
    hostAdapter: makeCustomHostAdapter('custom.r4'),
    scopeKey: SCOPE_A,
    eventMode: 'poll',
    pollTimeoutMs: 40,
    heartbeatIntervalMs: 60,
    requestTimeoutMs: 3000,
  });
  t.after(() => cc1.stop());
  await cc1.start();
  assert.equal(cc1.getState().connectionState, 'online');

  currentDirHash = 'hash-v2';
  bareServerEpoch = 3;
  bareHostNode = 'node:late-bare';
  holdNextBareFlag = true;
  const pLateBare1 = cc1.fetchScopeState(SCOPE_A);
  await waitForCondition(() => typeof holdNextBareResolve === 'function');

  failHeartbeats = true;
  await waitForCondition(() => cc1.getState().connectionState === 'control_offline', 3000, 20);
  const offlineBeforeBare = cc1.getState();
  assert.equal(offlineBeforeBare.readonlySnapshot, true);
  assert.equal(offlineBeforeBare.offlineReason, 'HEARTBEAT_DOWN');
  assert.equal(offlineBeforeBare.tasks?.[0]?.title, 'INITIAL_A', 'offline must retain cached scope snapshot');

  const releaseBare1 = holdNextBareResolve;
  holdNextBareResolve = null;
  releaseBare1();
  await pLateBare1;

  const offlineAfterBare = cc1.getState();
  assert.equal(offlineAfterBare.connectionState, 'control_offline');
  assert.equal(offlineAfterBare.readonlySnapshot, true);
  assert.equal(offlineAfterBare.offlineReason, 'HEARTBEAT_DOWN');
  assert.equal(offlineAfterBare.directoryHash, offlineBeforeBare.directoryHash);
  assert.equal(offlineAfterBare.controlEpoch, offlineBeforeBare.controlEpoch);
  assert.equal(offlineAfterBare.lastSyncedAt, offlineBeforeBare.lastSyncedAt);
  assert.equal(offlineAfterBare.hostRuntimes.some((h) => h.nodeId === 'node:late-bare'), false);
  cc1.stop();
  await waitForCondition(() => activeEventPolls === 0, 1000, 10);

  // 2. PROBE_2_STOP_THEN_LATE_BARE: stop() before held bare resolves must NOT mutate directoryHash or lastSyncedAt.
  failHeartbeats = false;
  serverEpoch = 2;
  bareServerEpoch = null;
  bareHostNode = '';
  currentDirHash = 'hash-v1';
  runtimeHostNode = client.nodeId;

  const cc2 = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp },
    hostAdapter: makeCustomHostAdapter('custom.r4'),
    scopeKey: SCOPE_A,
    eventMode: 'poll',
    pollTimeoutMs: 60_000,
    heartbeatIntervalMs: 60_000,
    requestTimeoutMs: 3000,
  });
  t.after(() => cc2.stop());
  await cc2.start();
  assert.equal(cc2.getState().directoryHash, 'hash-v1');

  currentDirHash = 'hash-v3';
  serverEpoch = 4;
  holdNextBareFlag = true;
  const pLateBare2 = cc2.fetchScopeState(SCOPE_A);
  await waitForCondition(() => typeof holdNextBareResolve === 'function');

  const beforeStop = cc2.getState();
  cc2.stop();

  const releaseBare2 = holdNextBareResolve;
  holdNextBareResolve = null;
  releaseBare2();
  await pLateBare2;

  const afterStopBare = cc2.getState();
  assert.equal(afterStopBare.directoryHash, 'hash-v1');
  assert.equal(afterStopBare.lastSyncedAt, beforeStop.lastSyncedAt);
  assert.equal(afterStopBare.controlEpoch, beforeStop.controlEpoch);
  await waitForCondition(() => activeEventPolls === 0, 1000, 10);

  // 3. PROBE_3_OFFLINE_THEN_LATE_RESYNC_PULL: resync -> pullState in-flight, heartbeat fails -> control_offline; late pullState must NOT flip back to online.
  serverEpoch = 2;
  currentDirHash = 'hash-v1';
  scopeATasks = [{ scope_key: SCOPE_A, number: 1, title: 'BEFORE_RESYNC' }];
  const cc3 = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp },
    hostAdapter: makeCustomHostAdapter('custom.r4'),
    scopeKey: SCOPE_A,
    eventMode: 'poll',
    pollTimeoutMs: 40,
    heartbeatIntervalMs: 60,
    requestTimeoutMs: 3000,
  });
  t.after(() => cc3.stop());
  await cc3.start();
  assert.equal(cc3.getState().tasks?.[0]?.title, 'BEFORE_RESYNC');

  scopeATasks = [{ scope_key: SCOPE_A, number: 9, title: 'LATE_RESYNC_TASK' }];
  serverEpoch = 5;
  holdNextScopeAFlag = true;
  seqCounter += 1;
  pendingEvents.push({ type: 'resync', data: { seq: seqCounter, controlEpoch: 2 } });
  await waitForCondition(() => typeof holdNextScopeAResolve === 'function', 3000, 20);

  failHeartbeats = true;
  await waitForCondition(() => cc3.getState().connectionState === 'control_offline', 3000, 20);
  const offlineBeforeResyncPull = cc3.getState();
  assert.equal(offlineBeforeResyncPull.readonlySnapshot, true);
  assert.equal(offlineBeforeResyncPull.offlineReason, 'HEARTBEAT_DOWN');

  const releaseLateResync = holdNextScopeAResolve;
  holdNextScopeAResolve = null;
  releaseLateResync();
  await new Promise((r) => setTimeout(r, 60));

  const offlineAfterResyncPull = cc3.getState();
  assert.equal(offlineAfterResyncPull.connectionState, 'control_offline');
  assert.equal(offlineAfterResyncPull.readonlySnapshot, true);
  assert.equal(offlineAfterResyncPull.offlineReason, 'HEARTBEAT_DOWN');
  assert.equal(offlineAfterResyncPull.controlEpoch, offlineBeforeResyncPull.controlEpoch);
  assert.equal(offlineAfterResyncPull.lastSyncedAt, offlineBeforeResyncPull.lastSyncedAt);
  assert.notEqual(offlineAfterResyncPull.tasks?.[0]?.title, 'LATE_RESYNC_TASK');

  // Positive check: when heartbeat recovers and client reconnects, it transitions cleanly back to online.
  failHeartbeats = false;
  await waitForCondition(() => cc3.getState().connectionState === 'online', 5000, 25);
  assert.equal(cc3.getState().readonlySnapshot, false);
  assert.equal(cc3.getState().tasks?.[0]?.title, 'LATE_RESYNC_TASK');
});


test('Wave 2/2 (#271) control-client mutations: STALE_CONTROL_EPOCH zero-retry, protocol errors, writeTimeoutMs, offline/TLS pin, bareDirectoryHash reset & in-flight GET race', async (t) => {
  const mods = await loadClusterModules();
  const center = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-271-center-'));
  const client = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-271-client-'));
  const rogue = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-271-rogue-'));
  const tlsCert = mods.identityMod.createSelfSignedTlsCert({
    privKeyPem: center.privKeyPem,
    pubKeyPem: center.pubKeyPem,
    nodeId: center.nodeId,
    extraIps: ['127.0.0.1'],
  });

  const SCOPE_A = 'github.com|default|acme/alpha';
  let currentDirHash = 'dir-hash-v1';
  let currentScopeSubs = [
    { id: 'sub:a:w1', scopeKey: SCOPE_A, repo: 'acme/alpha', unit: 'Worker-1', role: 'worker', enabled: true, routeMode: 'ephemeral' },
  ];
  let mutationMode = 'normal';
  let saveAttempts = 0;
  let bareGetCount = 0;
  let holdNextScopeAResolve = null;
  let holdNextScopeA = false;
  let holdWriteMs = 0;

  const mockSrv = https.createServer({ key: center.privKeyPem, cert: tlsCert.certPem }, (req, res) => {
    const url = new URL(req.url, 'https://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      if (url.pathname === '/v1/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, proto: 1, centerNodeId: center.nodeId, controlEpoch: 2, instanceBootId: 'boot-271' }));
        return;
      }
      if (url.pathname === '/v1/clients/heartbeat') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, proto: 1, runtime: { nodeId: client.nodeId, hostId: 'custom.271', status: 'online' } }));
        return;
      }
      if (url.pathname === '/v1/events') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, proto: 1, resync: false, latestSeq: 1, instanceBootId: 'boot-271', events: [] }));
        return;
      }
      if (url.pathname === '/v1/state') {
        const sk = url.searchParams.get('scopeKey') || '';
        if (!sk) {
          bareGetCount += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true, proto: 1, centerNodeId: center.nodeId, controlEpoch: 2, saltEpoch: 1, instanceBootId: 'boot-271',
            directoryHash: currentDirHash, configuredScopeKeys: [SCOPE_A],
            repos: [{ id: 'ra', scopeKey: SCOPE_A, repo: 'acme/alpha', enabled: true }],
            dispatchEnabled: false, pollIntervalSec: 60, channelPollIntervalSec: 3,
          }));
          return;
        }
        if (holdNextScopeA) {
          holdNextScopeA = false;
          await new Promise((resolve) => { holdNextScopeAResolve = resolve; });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true, proto: 1, centerNodeId: center.nodeId, controlEpoch: 2, saltEpoch: 1, instanceBootId: 'boot-271',
          directoryHash: currentDirHash, configuredScopeKeys: [SCOPE_A],
          repos: [{ id: 'ra', scopeKey: SCOPE_A, repo: 'acme/alpha', enabled: true }],
          scope: { scopeKey: SCOPE_A, subscriptions: currentScopeSubs, tasks: [] },
        }));
        return;
      }
      if (url.pathname === '/v1/subscriptions/save') {
        saveAttempts += 1;
        if (holdWriteMs > 0) {
          await new Promise((r) => setTimeout(r, holdWriteMs));
        }
        if (mutationMode === 'stale_epoch') {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, code: 'STALE_CONTROL_EPOCH', error: 'Control epoch mismatch' }));
          return;
        }
        if (mutationMode === 'payload_too_large') {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, code: 'PAYLOAD_TOO_LARGE', error: 'Body exceeds 64KB' }));
          return;
        }
        if (mutationMode === 'role_protected') {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, code: 'CONTROL_ROLE_PROTECTED', error: 'Control role is bound to another node' }));
          return;
        }
        if (mutationMode === 'rollback_epoch') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true, proto: 1, controlEpoch: 1, saltEpoch: 1, instanceBootId: 'boot-271',
            directoryHash: 'dir-hash-rollback',
            scope: { scopeKey: SCOPE_A, subscriptions: [{ id: 'sub:stale', scopeKey: SCOPE_A, unit: 'Stale' }], tasks: [] },
          }));
          return;
        }
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        assert.equal(parsed.subscription?.workspacePath, undefined, 'localPath/workspacePath must be stripped');
        assert.equal(parsed.subscription?.localPath, undefined);
        currentDirHash = 'dir-hash-v2';
        currentScopeSubs = [
          ...currentScopeSubs,
          { id: 'sub:a:w2', scopeKey: SCOPE_A, repo: 'acme/alpha', unit: 'Worker-2', role: 'worker', enabled: true, routeMode: 'ephemeral' },
        ];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true, proto: 1, subscription: currentScopeSubs[1], warnings: [],
          directoryHash: currentDirHash, controlEpoch: 2, saltEpoch: 1, instanceBootId: 'boot-271',
          scope: { scopeKey: SCOPE_A, subscriptions: currentScopeSubs, tasks: [] },
        }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'NOT_FOUND', error: 'Not found' }));
    });
  });
  await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => mockSrv.close());
  const mockUrl = `https://127.0.0.1:${mockSrv.address().port}`;

  const cc = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp },
    hostAdapter: makeCustomHostAdapter('custom.271'),
    scopeKey: SCOPE_A,
    eventMode: 'poll',
    pollTimeoutMs: 60_000,
    heartbeatIntervalMs: 60_000,
    requestTimeoutMs: 3000,
    writeTimeoutMs: 250,
  });
  t.after(() => cc.stop());
  await cc.start();
  assert.equal(cc.getState().config.subscriptions.length, 1);
  const bareCountAtStart = bareGetCount;

  // 1. STALE_CONTROL_EPOCH must fail-closed after exactly 1 attempt (zero retry!).
  mutationMode = 'stale_epoch';
  saveAttempts = 0;
  await assert.rejects(
    () => cc.saveSubscription({ subscription: { scopeKey: SCOPE_A, repo: 'acme/alpha', unit: 'W2', role: 'worker' } }),
    (err) => err?.code === 'STALE_CONTROL_EPOCH' && err?.errorCode === 'STALE_CONTROL_EPOCH'
  );
  assert.equal(saveAttempts, 1, 'STALE_CONTROL_EPOCH must never auto-retry on write');

  // 2. Protocol/validation error codes pass through verbatim.
  mutationMode = 'payload_too_large';
  await assert.rejects(
    () => cc.saveSubscription({ subscription: { scopeKey: SCOPE_A, repo: 'acme/alpha', unit: 'W2', role: 'worker' } }),
    (err) => err?.code === 'PAYLOAD_TOO_LARGE' && err?.errorCode === 'PAYLOAD_TOO_LARGE'
  );
  mutationMode = 'role_protected';
  await assert.rejects(
    () => cc.saveSubscription({ subscription: { scopeKey: SCOPE_A, repo: 'acme/alpha', unit: 'Control', role: 'control' } }),
    (err) => err?.code === 'CONTROL_ROLE_PROTECTED' && err?.errorCode === 'CONTROL_ROLE_PROTECTED'
  );

  // 3. controlEpoch rollback in mutation response is rejected before committing stale scope.
  mutationMode = 'rollback_epoch';
  await assert.rejects(
    () => cc.saveSubscription({ subscription: { scopeKey: SCOPE_A, repo: 'acme/alpha', unit: 'W2', role: 'worker' } }),
    (err) => err?.code === 'CONTROL_EPOCH_ROLLBACK'
  );
  assert.equal(cc.getState().config.subscriptions.length, 1);

  // 4. Independent writeTimeoutMs triggers CONTROL_OFFLINE on slow write.
  mutationMode = 'normal';
  holdWriteMs = 400;
  await assert.rejects(
    () => cc.saveSubscription({ subscription: { scopeKey: SCOPE_A, repo: 'acme/alpha', unit: 'W2', role: 'worker' } }),
    (err) => err?.code === 'CONTROL_OFFLINE' && err?.errorCode === 'CONTROL_OFFLINE'
  );
  holdWriteMs = 0;

  // 5. In-flight GET /v1/state race + bareDirectoryHash invalidation on directoryHash change.
  holdNextScopeA = true;
  const staleGetPromise = cc.fetchScopeState(SCOPE_A);
  await waitForCondition(() => typeof holdNextScopeAResolve === 'function');

  const saveRes = await cc.saveSubscription({
    subscription: {
      scopeKey: SCOPE_A,
      repo: 'acme/alpha',
      unit: 'Worker-2',
      role: 'worker',
      workspacePath: '/should/be/stripped',
      localPath: '/should/be/stripped',
    },
  });
  assert.equal(saveRes.ok, true);
  assert.equal(cc.getState().config.subscriptions.length, 2);

  // Now release the old delayed GET /v1/state (which carried only 1 subscription); it MUST NOT roll back Worker-2.
  const releaseStaleGet = holdNextScopeAResolve;
  holdNextScopeAResolve = null;
  releaseStaleGet();
  const staleGetResult = await staleGetPromise;
  assert.equal(staleGetResult.config.subscriptions.length, 2, 'in-flight GET must return post-write scope');
  assert.equal(cc.getState().config.subscriptions.length, 2, 'client state must retain post-write scope');

  // Next fetchScopeState sees invalidated bareDirectoryHash and triggers bare directory refresh.
  await cc.fetchScopeState(SCOPE_A);
  assert.ok(bareGetCount > bareCountAtStart, 'directoryHash change during write must trigger bare directory refresh');

  // 6. TLS pin mismatch fails closed with CONTROL_OFFLINE.
  const wrongPinClient = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: rogue.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: rogue.pubKeyFp },
    hostAdapter: makeCustomHostAdapter('custom.271'),
    scopeKey: SCOPE_A,
  });
  t.after(() => wrongPinClient.stop());
  await wrongPinClient.start();
  assert.equal(wrongPinClient.getState().connectionState, 'control_offline');
  await assert.rejects(
    () => wrongPinClient.applyPreset({ scopeKey: SCOPE_A, preset: 'simple' }),
    (err) => err?.code === 'CONTROL_OFFLINE'
  );
});

test('Wave 2/2 (#271) ui_wait_handshake SSE & Poll wakeup, handshake_updated zero-resync, ui_get_state({ identifyNonce }) anti-oracle null, listener cleanup & supersede', async (t) => {
  const mods = await loadClusterModules();
  const { handleThinClientUiAction } = await import(urlFor('src/server/thin-client-writes.mjs'));
  const { db, center, client, clusterId } = await seedPairedServer(t, mods);

  const SCOPE_A = 'github.com|default|acme/alpha';
  const cfgPath = path.join(makeTmpDir(t, 'gtd-271-wait-cfg-'), 'config.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      version: 3,
      dispatchEnabled: false,
      repos: [{ id: 'ra', scopeKey: SCOPE_A, gitHost: 'github.com', accountId: 'default', repo: 'acme/alpha', enabled: true }],
      subscriptions: [
        { id: 'sub:a:worker', scopeKey: SCOPE_A, repo: 'acme/alpha', unit: 'Worker-A', role: 'worker', enabled: true, routeMode: 'per-role', rules: { itemKinds: ['issue'], allLabels: ['stage:work'], anyLabels: [], excludeLabels: [] } },
      ],
    }),
    'utf8'
  );

  const srv = await mods.serverMod.createControlServer({
    db,
    identity: center,
    clusterId,
    host: '127.0.0.1',
    port: 0,
    configPath: cfgPath,
  });
  t.after(() => srv.close());

  const hostAdapter = makeCustomHostAdapter('custom.wait');
  const fakeStateRuntime = { extractCallConversationId: (_extra, explicit) => String(explicit || '').trim() };

  let expectedHostRuntimeCount = 0;
  for (const eventMode of ['sse', 'poll']) {
    expectedHostRuntimeCount += 1;
    const nonce = `pane_${eventMode}_wait_01`;
    const convId = `conv_${eventMode}_matched`;
    let stateInvalidationsOnHandshake = 0;
    let totalInvalidationsInWindow = 0;
    let measureInvalidations = false;
    const cc = mods.clientMod.createControlClient({
      identity: client,
      centerNodeId: center.nodeId,
      expectedPubKeyFp: center.pubKeyFp,
      controlClient: { discoveryMode: 'manual', manualUrl: srv.url, expectedPubKeyFp: center.pubKeyFp },
      hostAdapter,
      scopeKey: SCOPE_A,
      eventMode,
      pollTimeoutMs: 400,
      heartbeatIntervalMs: 60_000,
      onStateInvalidated: ({ type }) => {
        if (type === 'handshake_updated') stateInvalidationsOnHandshake += 1;
        if (measureInvalidations) totalInvalidationsInWindow += 1;
      },
    });
    t.after(() => cc.stop());
    let seenHostRuntimes = 0;
    const initialHostRuntimeSettled = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`${eventMode}: timed out waiting for initial host_runtime events (${seenHostRuntimes}/${expectedHostRuntimeCount})`)),
        3000
      );
      timer.unref?.();
      const unsub = cc.subscribeEvents((evt) => {
        if (evt?.type === 'host_runtime' || evt?.type === 'host_runtime_updated') {
          seenHostRuntimes += 1;
        }
        if (seenHostRuntimes >= expectedHostRuntimeCount || evt?.type === 'resync') {
          clearTimeout(timer);
          unsub();
          resolve();
        }
      });
    });
    await cc.start();
    // Wait deterministically for all queued host_runtime events + resyncAndPull on SSE/poll to settle.
    await initialHostRuntimeSettled;

    const genBeforeHandshake = cc.getCacheGeneration();
    measureInvalidations = true;

    const waitPromise = handleThinClientUiAction({
      action: 'ui_wait_handshake',
      args: { action: 'ui_wait_handshake', params: { action: 'identify', nonce, waitTimeoutMs: 5000 } },
      extra: {},
      cfg: { controlClient: { manualUrl: srv.url, expectedPubKeyFp: center.pubKeyFp } },
      hostAdapter,
      getActiveThinClient: () => cc,
    });

    await new Promise((r) => setTimeout(r, 80));
    await cc.identifyHandshake({ conversationId: convId, nonce });

    const waitRes = parseToolPayload({ result: await waitPromise });
    measureInvalidations = false;
    assert.equal(waitRes.body?.matched, true, `${eventMode}: ui_wait_handshake must wake up`);
    assert.equal(waitRes.body?.action, 'identify');
    assert.equal(waitRes.body?.conversationId, convId);
    assert.equal(waitRes.body?.identifiedSession?.nonce, nonce);
    assert.equal(waitRes.body?.state?.identifiedSession?.nonce, nonce);
    assert.equal(waitRes.body?.state?.identifiedSession?.conversationId, convId);
    assert.equal(cc.getCacheGeneration(), genBeforeHandshake, `${eventMode}: handshake_updated must NOT trigger resyncAndPull`);
    assert.equal(stateInvalidationsOnHandshake, 0);
    assert.equal(totalInvalidationsInWindow, 0);
    cc.stop();
  }

  // Test bind wakeup + timeout + supersede via SSE client
  const sseCc = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: srv.url, expectedPubKeyFp: center.pubKeyFp },
    hostAdapter,
    scopeKey: SCOPE_A,
    eventMode: 'sse',
    heartbeatIntervalMs: 60_000,
  });
  t.after(() => sseCc.stop());
  await sseCc.start();

  const startedAt = Date.now();
  const bindWaitPromise = handleThinClientUiAction({
    action: 'ui_wait_handshake',
    args: {
      action: 'ui_wait_handshake',
      params: { action: 'bind', subscriptionId: 'sub:a:worker', startedAt, waitTimeoutMs: 5000 },
    },
    extra: {},
    cfg: { controlClient: { manualUrl: srv.url, expectedPubKeyFp: center.pubKeyFp } },
    hostAdapter,
    getActiveThinClient: () => sseCc,
    stateRuntime: fakeStateRuntime,
  });
  await new Promise((r) => setTimeout(r, 80));
  await sseCc.bindHandshake({ subscriptionId: 'sub:a:worker', conversationId: 'conv-bound-271', windowMode: 'bound' });

  const bindWaitRes = parseToolPayload({ result: await bindWaitPromise });
  assert.equal(bindWaitRes.body?.matched, true);
  assert.equal(bindWaitRes.body?.action, 'bind');
  assert.equal(bindWaitRes.body?.conversationId, 'conv-bound-271');
  assert.equal(bindWaitRes.body?.lastBindEvent?.subscriptionId, 'sub:a:worker');
  assert.equal(bindWaitRes.body?.state?.lastBindEvent?.subscriptionId, 'sub:a:worker');
  assert.equal(bindWaitRes.body?.state?.lastBindEvent?.conversationId, 'conv-bound-271');

  // Supersede & timeout cleanup: verify second wait supersedes first cleanly and unknown nonce times out cleanly.
  const firstWait = handleThinClientUiAction({
    action: 'ui_wait_handshake',
    args: { action: 'ui_wait_handshake', params: { action: 'identify', nonce: 'pane_sup_01', waitTimeoutMs: 5000 } },
    extra: {},
    cfg: { controlClient: { manualUrl: srv.url, expectedPubKeyFp: center.pubKeyFp } },
    hostAdapter,
    getActiveThinClient: () => sseCc,
    stateRuntime: fakeStateRuntime,
  });
  const secondWait = handleThinClientUiAction({
    action: 'ui_wait_handshake',
    args: { action: 'ui_wait_handshake', params: { action: 'identify', nonce: 'pane_sup_01', waitTimeoutMs: 80 } },
    extra: {},
    cfg: { controlClient: { manualUrl: srv.url, expectedPubKeyFp: center.pubKeyFp } },
    hostAdapter,
    getActiveThinClient: () => sseCc,
    stateRuntime: fakeStateRuntime,
  });
  const [firstRes, secondRes] = await Promise.all([
    firstWait.then((r) => parseToolPayload({ result: r })),
    secondWait.then((r) => parseToolPayload({ result: r })),
  ]);
  assert.equal(firstRes.body?.cancelled, true);
  assert.equal(firstRes.body?.reason, 'superseded');
  assert.equal(secondRes.body?.timedOut, true);
  assert.equal(secondRes.body?.matched, false);
});

test('Wave 2/2 (#271) MCP Thin Client write passthrough: ui_get_state({ identifyNonce }), window_handshake stripping, ui_release_slot, resolveThinClientState GET race & error passthrough', async (t) => {
  const mods = await loadClusterModules();
  const { db, center, client, rogue, clusterId } = await seedPairedServer(t, mods);

  // Insert peer directly into trusted_peers so we can test cross-node nonce anti-oracle in ui_get_state({ identifyNonce })
  const rogueTs = Date.now();
  db.conn.prepare(
    `INSERT OR IGNORE INTO trusted_peers (node_id, pub_key_pem, pub_key_fp, display_name, cluster_id, locality, paired_at)
     VALUES (?, ?, ?, ?, ?, 'local', ?)`
  ).run(rogue.nodeId, rogue.pubKeyPem, rogue.pubKeyFp, 'Rogue Peer', clusterId, rogueTs);

  const SCOPE_A = 'github.com|default|acme/alpha';
  const centerCfgDir = makeTmpDir(t, 'gtd-271-mcp-center-');
  const centerCfgPath = path.join(centerCfgDir, 'config.json');
  fs.writeFileSync(
    centerCfgPath,
    JSON.stringify({
      version: 3,
      dispatchEnabled: false,
      repos: [{ id: 'ra', scopeKey: SCOPE_A, gitHost: 'github.com', accountId: 'default', repo: 'acme/alpha', enabled: true }],
      subscriptions: [
        {
          id: 'sub:a:ctrl', scopeKey: SCOPE_A, repo: 'acme/alpha', unit: 'Control', role: 'control',
          enabled: true, routeMode: 'per-role', nodeId: '', hostId: 'antigravity', conversationId: 'conv-center-ctrl',
          rules: { itemKinds: ['issue'], allLabels: [], anyLabels: [], excludeLabels: [] },
        },
        {
          id: 'sub:a:pool', scopeKey: SCOPE_A, repo: 'acme/alpha', unit: 'Worker', role: 'worker',
          enabled: true, routeMode: 'pool',
          poolMembers: [{ memberId: 'w-a', unit: 'Worker-A', windowMode: 'bound', enabled: true }],
          rules: { itemKinds: ['issue'], allLabels: ['stage:work'], anyLabels: [], excludeLabels: [] },
        },
      ],
    }),
    'utf8'
  );

  const srv = await mods.serverMod.createControlServer({
    db,
    identity: center,
    clusterId,
    host: '127.0.0.1',
    port: 0,
    configPath: centerCfgPath,
  });
  t.after(() => srv.close());

  // Record a rogue-owned nonce on Center directly
  const { recordIdentifyNonce } = await import(urlFor('src/shared/operations/handshake-store.mjs'));
  recordIdentifyNonce(db, 'pane_rogue_other_01', { conversationId: 'conv-rogue-secret', hostId: 'codex', nodeId: rogue.nodeId }, { ownerNodeId: rogue.nodeId, omitWorkspaceFields: true });

  const thinDir = makeTmpDir(t, 'gtd-271-mcp-thin-');
  const idDir = path.join(thinDir, 'identity');
  fs.mkdirSync(idDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(idDir, 'node.key'), client.privKeyPem, { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(path.join(idDir, 'node.pub'), client.pubKeyPem, { encoding: 'utf8', mode: 0o644 });
  const thinCfgPath = path.join(thinDir, 'config.json');
  fs.writeFileSync(
    thinCfgPath,
    JSON.stringify({
      version: 3,
      controlClient: { discoveryMode: 'manual', manualUrl: srv.url, expectedPubKeyFp: center.pubKeyFp, registryUrl: '' },
    }),
    'utf8'
  );

  const cleanConvEnv = {
    CLAUDE_CODE_SESSION_ID: '',
    GTD_CONVERSATION_ID: '',
    MCP_CONVERSATION_ID: '',
  };
  for (const a of listHostAdapters()) {
    const k = getHostAdapter(a.id)?.getConversationEnvVar?.() || '';
    if (k) cleanConvEnv[k] = '';
  }
  const mcp = startMcpStdioClient(t, { dataDir: thinDir, extraEnv: cleanConvEnv });
  await mcp.init();

  // 1. window_handshake identify strips local workspace/project fields and attaches hostId.
  const idRes = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'window_handshake',
      arguments: {
        action: 'identify',
        nonce: 'pane_thin_271_01',
        conversationId: 'conv-thin-271',
        workspacePath: '/secret/thin/ws',
        projectId: 'proj-secret',
      },
    })
  );
  assert.equal(idRes.body?.ok, true);
  assert.ok(idRes.body?.hostId);
  const storedIdentify = db.getKv('identify_nonces', {})['pane_thin_271_01'];
  assert.equal(storedIdentify?.conversationId, 'conv-thin-271');
  assert.equal(storedIdentify?.localPath, undefined);
  assert.equal(storedIdentify?.factoryConfigPath, undefined);

  // 2. ui_get_state({ identifyNonce }) returns own session, silently returns null for unknown/rogue nonce.
  const ownGet = parseToolPayload(
    await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: { scopeKey: SCOPE_A, identifyNonce: 'pane_thin_271_01' } })
  );
  assert.equal(ownGet.body?.identifiedSession?.nonce, 'pane_thin_271_01');
  assert.equal(ownGet.body?.identifiedSession?.conversationId, 'conv-thin-271');

  const unknownGet = parseToolPayload(
    await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: { scopeKey: SCOPE_A, identifyNonce: 'pane_missing_99' } })
  );
  assert.equal(unknownGet.body?.identifiedSession, null);
  assert.equal(unknownGet.body?.controlOnline, true);

  const rogueGet = parseToolPayload(
    await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: { scopeKey: SCOPE_A, identifyNonce: 'pane_rogue_other_01' } })
  );
  assert.equal(rogueGet.body?.identifiedSession, null);
  assert.equal(rogueGet.body?.controlOnline, true);

  // 3. Protocol error passthrough: ROLE_ALREADY_BOUND, CONTROL_ROLE_PROTECTED, MEMBER_ID_REQUIRED, MISSING_RELEASE_SELECTOR.
  const alreadyBoundRes = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_bind_conversation', params: { subscriptionId: 'sub:a:ctrl', conversationId: 'conv-steal' } },
    })
  );
  assert.equal(alreadyBoundRes.body?.ok, false);
  assert.equal(alreadyBoundRes.body?.code, 'ROLE_ALREADY_BOUND');
  assert.equal(alreadyBoundRes.body?.errorCode, 'ROLE_ALREADY_BOUND');

  const protectedRes = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_delete_subscription', params: { subscriptionId: 'sub:a:ctrl' } },
    })
  );
  assert.equal(protectedRes.body?.ok, false);
  assert.equal(protectedRes.body?.code, 'CONTROL_ROLE_PROTECTED');
  assert.equal(protectedRes.body?.errorCode, 'CONTROL_ROLE_PROTECTED');

  const memberReqRes = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_bind_conversation', params: { subscriptionId: 'sub:a:pool', conversationId: 'conv-pool' } },
    })
  );
  assert.equal(memberReqRes.body?.ok, false);
  assert.equal(memberReqRes.body?.code, 'MEMBER_ID_REQUIRED');

  const missingRelRes = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_release_slot', params: { scopeKey: SCOPE_A } },
    })
  );
  assert.equal(missingRelRes.body?.ok, false);
  assert.equal(missingRelRes.body?.code, 'MISSING_RELEASE_SELECTOR');

  // 4. Positive ui_bind_conversation (bound -> ephemeral -> unbind) & ui_release_slot.
  const poolBindRes = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_bind_conversation',
        params: { subscriptionId: 'sub:a:pool', memberId: 'w-a', windowMode: 'bound', conversationId: 'conv-pool-1' },
      },
    })
  );
  assert.equal(poolBindRes.body?.ok, true);
  assert.equal(poolBindRes.body?.boundConversationId, 'conv-pool-1');

  const poolEphRes = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_bind_conversation',
        params: { subscriptionId: 'sub:a:pool', memberId: 'w-a', windowMode: 'ephemeral' },
      },
    })
  );
  assert.equal(poolEphRes.body?.ok, true);
  assert.equal(poolEphRes.body?.boundConversationId, '');

  const poolUnbindRes = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_bind_conversation',
        params: { subscriptionId: 'sub:a:pool', memberId: 'w-a', windowMode: 'unbind' },
      },
    })
  );
  assert.equal(poolUnbindRes.body?.ok, true);

  // Seed an active occupancy so ui_release_slot can release it
  db.acquireOccupancy({ memberId: 'w-a', subscriptionId: 'sub:a:pool', scopeKey: SCOPE_A, number: 101, unit: 'Worker-A', slot: 'default' });

  const releaseRes = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_release_slot', params: { scopeKey: SCOPE_A, number: 101 } },
    })
  );
  assert.equal(releaseRes.body?.ok, true);
  assert.ok(releaseRes.body?.released >= 1);
  assert.equal(releaseRes.body?.state?.occupancies?.length, 0);

  // 5. Center offline fails closed with CONTROL_OFFLINE and zero local dispatch.db.
  await srv.close();
  const offlineRes = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_delete_subscription', params: { subscriptionId: 'sub:a:pool' } },
    })
  );
  assert.equal(offlineRes.body?.ok, false);
  assert.equal(offlineRes.body?.code, 'CONTROL_OFFLINE');
  assert.equal(offlineRes.body?.errorCode, 'CONTROL_OFFLINE');
  assert.equal(fs.existsSync(path.join(thinDir, 'dispatch.db')), false);
});


test('Wave 2/2 (#271) boundary: thin-client-runtime resolveThinClientState in-flight GET /v1/state never rolls back concurrent write result', async (t) => {
  const mods = await loadClusterModules();
  const { resolveThinClientState, getActiveThinClient, detachActiveThinClient } = await import(
    urlFor('src/server/thin-client-runtime.mjs')
  );
  const { handleThinClientUiAction } = await import(urlFor('src/server/thin-client-writes.mjs'));

  const center = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-271-race-center-'));
  const client = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-271-race-client-'));
  const tlsCert = mods.identityMod.createSelfSignedTlsCert({
    privKeyPem: center.privKeyPem,
    pubKeyPem: center.pubKeyPem,
    nodeId: center.nodeId,
    extraIps: ['127.0.0.1'],
  });

  const SCOPE_A = 'github.com|default|acme/alpha';
  let currentSubs = [
    { id: 'sub:v1', scopeKey: SCOPE_A, repo: 'acme/alpha', unit: 'V1', role: 'worker', enabled: true, routeMode: 'ephemeral' },
  ];
  let holdScopeGet = false;
  let releaseScopeGet = null;

  const mockSrv = https.createServer({ key: center.privKeyPem, cert: tlsCert.certPem }, (req, res) => {
    const url = new URL(req.url, 'https://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      if (url.pathname === '/v1/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, proto: 1, centerNodeId: center.nodeId, controlEpoch: 1, instanceBootId: 'boot-race' }));
        return;
      }
      if (url.pathname === '/v1/clients/heartbeat') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, proto: 1, runtime: { nodeId: client.nodeId, hostId: 'custom.race', status: 'online' } }));
        return;
      }
      if (url.pathname === '/v1/events') {
        if (url.searchParams.get('mode') === 'sse') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, code: 'INVALID_MODE', error: 'Use poll mode in mock' }));
          return;
        }
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, proto: 1, resync: false, latestSeq: 1, instanceBootId: 'boot-race', events: [] }));
          }
        }, 120);
        return;
      }
      if (url.pathname === '/v1/state') {
        const sk = url.searchParams.get('scopeKey') || '';
        if (!sk) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true, proto: 1, centerNodeId: center.nodeId, controlEpoch: 1, saltEpoch: 1, instanceBootId: 'boot-race',
            directoryHash: 'h1', configuredScopeKeys: [SCOPE_A], repos: [{ id: 'ra', scopeKey: SCOPE_A, repo: 'acme/alpha', enabled: true }],
          }));
          return;
        }
        const snapSubs = currentSubs.map((s) => ({ ...s }));
        if (holdScopeGet) {
          holdScopeGet = false;
          await new Promise((r) => { releaseScopeGet = r; });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true, proto: 1, centerNodeId: center.nodeId, controlEpoch: 1, saltEpoch: 1, instanceBootId: 'boot-race',
          directoryHash: 'h1', configuredScopeKeys: [SCOPE_A], repos: [{ id: 'ra', scopeKey: SCOPE_A, repo: 'acme/alpha', enabled: true }],
          scope: { scopeKey: SCOPE_A, subscriptions: snapSubs, tasks: [] },
        }));
        return;
      }
      if (url.pathname === '/v1/subscriptions/save') {
        currentSubs = [
          ...currentSubs,
          { id: 'sub:v2', scopeKey: SCOPE_A, repo: 'acme/alpha', unit: 'V2', role: 'worker', enabled: true, routeMode: 'ephemeral' },
        ];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true, proto: 1, subscription: currentSubs[1], warnings: [], directoryHash: 'h1',
          controlEpoch: 1, saltEpoch: 1, instanceBootId: 'boot-race',
          scope: { scopeKey: SCOPE_A, subscriptions: currentSubs, tasks: [] },
        }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'NOT_FOUND', error: 'Not found' }));
    });
  });
  await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => mockSrv.close());
  const mockUrl = `https://127.0.0.1:${mockSrv.address().port}`;

  const thinDir = makeTmpDir(t, 'gtd-271-race-thin-');
  const idDir = path.join(thinDir, 'identity');
  fs.mkdirSync(idDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(idDir, 'node.key'), client.privKeyPem, { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(path.join(idDir, 'node.pub'), client.pubKeyPem, { encoding: 'utf8', mode: 0o644 });

  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = thinDir;
  t.after(async () => {
    await detachActiveThinClient();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
  });

  const cfg = {
    controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp },
  };
  const hostAdapter = makeCustomHostAdapter('custom.race');
  const initialState = await resolveThinClientState(cfg, { scopeKey: SCOPE_A, hostAdapter });
  assert.equal(initialState.config.subscriptions.length, 1);

  // Start a delayed GET /v1/state via resolveThinClientState, which captures V1 on server before pausing.
  holdScopeGet = true;
  const inFlightGet = resolveThinClientState(cfg, { scopeKey: SCOPE_A, hostAdapter });
  await waitForCondition(() => typeof releaseScopeGet === 'function');

  // Complete a write while the old GET /v1/state is still in-flight.
  const writePayload = parseToolPayload({
    result: await handleThinClientUiAction({
      action: 'ui_save_subscription',
      args: {
        action: 'ui_save_subscription',
        params: { subscription: { scopeKey: SCOPE_A, repo: 'acme/alpha', unit: 'V2', role: 'worker' } },
      },
      extra: {},
      cfg,
      hostAdapter,
      getActiveThinClient,
      stateRuntime: { extractCallConversationId: () => '' },
    }),
  });
  assert.equal(writePayload.body?.ok, true);
  assert.equal(writePayload.body?.state?.config?.subscriptions?.length, 2);

  // Release the stale V1 GET /v1/state response; resolveThinClientState must NOT roll back V2!
  const release = releaseScopeGet;
  releaseScopeGet = null;
  release();
  const afterStaleGet = await inFlightGet;
  assert.equal(afterStaleGet.config.subscriptions.length, 2, 'stale GET must not roll back post-write snapshot');

  const subsequentGet = await resolveThinClientState(cfg, { scopeKey: SCOPE_A, hostAdapter });
  assert.equal(subsequentGet.config.subscriptions.length, 2, 'subsequent resolveThinClientState must keep V2');
});

test('Wave 2/2 (#271) regression: in-flight write resolving after stop() or control_offline never mutates state or triggers onStateInvalidated, and preserves saltEpoch/instanceBootId', async (t) => {
  const mods = await loadClusterModules();
  const { resolveThinClientState, getActiveThinClient, detachActiveThinClient } = await import(
    urlFor('src/server/thin-client-runtime.mjs')
  );
  const { handleThinClientUiAction } = await import(urlFor('src/server/thin-client-writes.mjs'));
  const center = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-271-stop-center-'));
  const client = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-271-stop-client-'));
  const tlsCert = mods.identityMod.createSelfSignedTlsCert({
    privKeyPem: center.privKeyPem,
    pubKeyPem: center.pubKeyPem,
    nodeId: center.nodeId,
    extraIps: ['127.0.0.1'],
  });

  const SCOPE_A = 'github.com|default|acme/alpha';
  let releaseWrite = null;
  let dropEventsWith500 = false;
  let omitHeaderFieldsOnSave = false;

  const mockSrv = https.createServer({ key: center.privKeyPem, cert: tlsCert.certPem }, (req, res) => {
    const url = new URL(req.url, 'https://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      if (url.pathname === '/v1/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, proto: 1, centerNodeId: center.nodeId, controlEpoch: 1, instanceBootId: 'boot-stop' }));
        return;
      }
      if (url.pathname === '/v1/clients/heartbeat') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, proto: 1, runtime: { nodeId: client.nodeId, hostId: 'custom.stop', status: 'online' } }));
        return;
      }
      if (url.pathname === '/v1/events') {
        if (dropEventsWith500) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, code: 'DROP_OFFLINE', error: 'drop' }));
          return;
        }
        if (url.searchParams.get('mode') === 'sse') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, code: 'INVALID_MODE', error: 'Use poll' }));
          return;
        }
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, proto: 1, resync: false, latestSeq: 1, instanceBootId: 'boot-stop', events: [] }));
          }
        }, 40);
        return;
      }
      if (url.pathname === '/v1/state') {
        const sk = url.searchParams.get('scopeKey') || '';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true, proto: 1, centerNodeId: center.nodeId, controlEpoch: 1, saltEpoch: 7, instanceBootId: 'boot-stop',
          directoryHash: 'h1', configuredScopeKeys: [SCOPE_A], repos: [{ id: 'ra', scopeKey: SCOPE_A, repo: 'acme/alpha', enabled: true }],
          ...(sk ? { scope: { scopeKey: SCOPE_A, subscriptions: [{ id: 'sub:1', scopeKey: SCOPE_A, unit: 'W1', role: 'worker', enabled: true, routeMode: 'ephemeral' }], tasks: [] } } : {}),
        }));
        return;
      }
      if (url.pathname === '/v1/subscriptions/save') {
        await new Promise((r) => { releaseWrite = r; });
        const sub2 = { id: 'sub:2', scopeKey: SCOPE_A, repo: 'acme/alpha', unit: 'W2', role: 'worker', enabled: true, routeMode: 'ephemeral' };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true, proto: 1, subscription: sub2, warnings: [], directoryHash: 'h2',
          controlEpoch: 2,
          ...(omitHeaderFieldsOnSave ? {} : { saltEpoch: 9, instanceBootId: 'boot-new' }),
          scope: {
            scopeKey: SCOPE_A,
            subscriptions: [
              { id: 'sub:1', scopeKey: SCOPE_A, unit: 'W1', role: 'worker', enabled: true, routeMode: 'ephemeral' },
              sub2,
            ],
            tasks: [],
          },
        }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'NOT_FOUND', error: 'Not found' }));
    });
  });
  await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => mockSrv.close());
  const mockUrl = `https://127.0.0.1:${mockSrv.address().port}`;

  // A. Direct client: stop() during in-flight write prevents commitMutationState & onStateInvalidated.
  let invalidatedAfterStop = 0;
  let trackInvalidation = false;
  const ccStop = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp },
    hostAdapter: makeCustomHostAdapter('custom.stop'),
    scopeKey: SCOPE_A,
    eventMode: 'poll',
    pollTimeoutMs: 100,
    heartbeatIntervalMs: 60_000,
    writeTimeoutMs: 5000,
    onStateInvalidated: () => {
      if (trackInvalidation) invalidatedAfterStop += 1;
    },
  });
  t.after(() => ccStop.stop());
  await ccStop.start();
  assert.equal(ccStop.getState().controlEpoch, 1);
  assert.equal(ccStop.getState().saltEpoch, 7);
  assert.equal(ccStop.getState().instanceBootId, 'boot-stop');
  const genBeforeStop = ccStop.getCacheGeneration();

  const stopWritePromise = ccStop.saveSubscription({
    subscription: { scopeKey: SCOPE_A, repo: 'acme/alpha', unit: 'W2', role: 'worker' },
  });
  await waitForCondition(() => typeof releaseWrite === 'function');
  trackInvalidation = true;
  ccStop.stop();
  const rel1 = releaseWrite;
  releaseWrite = null;
  rel1();

  const stopWriteRes = await stopWritePromise;
  assert.equal(stopWriteRes.ok, true, 'persisted receipt must still be returned to caller');
  assert.equal(invalidatedAfterStop, 0, 'stop() must prevent onStateInvalidated on late write resolution');
  assert.equal(ccStop.getState().controlEpoch, 1, 'stop() must keep controlEpoch immutable');
  assert.equal(ccStop.getState().config.subscriptions.length, 1, 'stop() must keep subscriptions immutable');
  assert.equal(ccStop.getCacheGeneration(), genBeforeStop, 'stop() must keep cacheGeneration immutable');

  // B. Direct client: transitioning to control_offline during in-flight write prevents commitMutationState.
  let invalidatedAfterOffline = 0;
  let trackOfflineInvalidation = false;
  const ccOffline = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp },
    hostAdapter: makeCustomHostAdapter('custom.stop'),
    scopeKey: SCOPE_A,
    eventMode: 'poll',
    pollTimeoutMs: 50,
    heartbeatIntervalMs: 60_000,
    writeTimeoutMs: 5000,
    onStateInvalidated: () => {
      if (trackOfflineInvalidation) invalidatedAfterOffline += 1;
    },
  });
  t.after(() => ccOffline.stop());
  await ccOffline.start();
  const genBeforeOffline = ccOffline.getCacheGeneration();

  const offlineWritePromise = ccOffline.saveSubscription({
    subscription: { scopeKey: SCOPE_A, repo: 'acme/alpha', unit: 'W2', role: 'worker' },
  });
  await waitForCondition(() => typeof releaseWrite === 'function');
  dropEventsWith500 = true;
  await waitForCondition(() => ccOffline.getState().connectionState === 'control_offline', 2000);
  trackOfflineInvalidation = true;
  const rel2 = releaseWrite;
  releaseWrite = null;
  rel2();

  const offlineWriteRes = await offlineWritePromise;
  assert.equal(offlineWriteRes.ok, true);
  assert.equal(invalidatedAfterOffline, 0, 'control_offline must prevent onStateInvalidated on late write');
  assert.equal(ccOffline.getState().controlEpoch, 1);
  assert.equal(ccOffline.getState().config.subscriptions.length, 1);
  assert.equal(ccOffline.getCacheGeneration(), genBeforeOffline);
  dropEventsWith500 = false;

  // C. validateMutationHeader preserves existing saltEpoch/instanceBootId when omitted on response.
  const ccHeader = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp },
    hostAdapter: makeCustomHostAdapter('custom.stop'),
    scopeKey: SCOPE_A,
    eventMode: 'poll',
    pollTimeoutMs: 100,
    heartbeatIntervalMs: 60_000,
    writeTimeoutMs: 5000,
  });
  t.after(() => ccHeader.stop());
  await ccHeader.start();
  omitHeaderFieldsOnSave = true;
  const hdrWritePromise = ccHeader.saveSubscription({
    subscription: { scopeKey: SCOPE_A, repo: 'acme/alpha', unit: 'W2', role: 'worker' },
  });
  await waitForCondition(() => typeof releaseWrite === 'function');
  const rel3 = releaseWrite;
  releaseWrite = null;
  rel3();
  await hdrWritePromise;
  assert.equal(ccHeader.getState().controlEpoch, 2);
  assert.equal(ccHeader.getState().saltEpoch, 7, 'omitted saltEpoch must not reset to 0');
  assert.equal(ccHeader.getState().instanceBootId, 'boot-stop', 'omitted instanceBootId must not reset to empty');
  omitHeaderFieldsOnSave = false;

  // D. thin-client-writes skips commitThinClientScopeSnapshot if getActiveThinClient() !== client (detached).
  const thinDir = makeTmpDir(t, 'gtd-271-detach-thin-');
  const idDir = path.join(thinDir, 'identity');
  fs.mkdirSync(idDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(idDir, 'node.key'), client.privKeyPem, { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(path.join(idDir, 'node.pub'), client.pubKeyPem, { encoding: 'utf8', mode: 0o644 });
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = thinDir;
  t.after(async () => {
    await detachActiveThinClient();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
  });

  const cfg = { controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp } };
  const hostAdapter = makeCustomHostAdapter('custom.stop');
  await resolveThinClientState(cfg, { scopeKey: SCOPE_A, hostAdapter });

  const uiWritePromise = handleThinClientUiAction({
    action: 'ui_save_subscription',
    args: {
      action: 'ui_save_subscription',
      params: { subscription: { scopeKey: SCOPE_A, repo: 'acme/alpha', unit: 'W2', role: 'worker' } },
    },
    extra: {},
    cfg,
    hostAdapter,
    getActiveThinClient,
  });
  await waitForCondition(() => typeof releaseWrite === 'function');
  await detachActiveThinClient();
  const rel4 = releaseWrite;
  releaseWrite = null;
  rel4();
  const uiWriteRes = parseToolPayload({ result: await uiWritePromise });
  assert.equal(uiWriteRes.body?.ok, true);
  // Old detached client's write must NOT have left 2-sub snapshot in runtime cache (mock /v1/state still has 1 sub).
  const afterDetachState = await resolveThinClientState(cfg, { scopeKey: SCOPE_A, hostAdapter });
  assert.equal(afterDetachState.config.subscriptions.length, 1);
});

test('Wave 2/2 (#271) real MCP stdio ui_wait_handshake: identify, bind (with/without scopeKey), prevConvId+clock-skew, timeout & multi-repo isolation', async (t) => {
  const mods = await loadClusterModules();
  const { db, center, client, clusterId } = await seedPairedServer(t, mods);

  const SCOPE_A = 'github.com|default|acme/alpha';
  const SCOPE_B = 'github.com|default|acme/beta';
  const cfgPath = path.join(makeTmpDir(t, 'gtd-271-mcp-wait-cfg-'), 'config.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      version: 3,
      dispatchEnabled: false,
      repos: [
        { id: 'ra', scopeKey: SCOPE_A, gitHost: 'github.com', accountId: 'default', repo: 'acme/alpha', enabled: true },
        { id: 'rb', scopeKey: SCOPE_B, gitHost: 'github.com', accountId: 'default', repo: 'acme/beta', enabled: true },
      ],
      subscriptions: [
        { id: 'sub:a:w1', scopeKey: SCOPE_A, repo: 'acme/alpha', unit: 'Worker-A', role: 'worker', enabled: true, routeMode: 'ephemeral', rules: { itemKinds: ['issue'], allLabels: ['stage:work'], anyLabels: [], excludeLabels: [] } },
        { id: 'sub:b:w1', scopeKey: SCOPE_B, repo: 'acme/beta', unit: 'Worker-B', role: 'worker', enabled: true, routeMode: 'ephemeral', rules: { itemKinds: ['issue'], allLabels: ['stage:work'], anyLabels: [], excludeLabels: [] } },
      ],
    }),
    'utf8'
  );
  const now = Date.now();
  db.upsertRepoItem({ scope_key: SCOPE_A, git_host: 'github.com', account_id: 'default', repo: 'acme/alpha', number: 101, kind: 'issue', title: 'Alpha Issue', state: 'open', labels: ['stage:work'], stage: 'stage:work', updated_at_ms: now });
  db.upsertRepoItem({ scope_key: SCOPE_B, git_host: 'github.com', account_id: 'default', repo: 'acme/beta', number: 202, kind: 'issue', title: 'Beta Issue', state: 'open', labels: ['stage:work'], stage: 'stage:work', updated_at_ms: now });

  const srv = await mods.serverMod.createControlServer({
    db,
    identity: center,
    clusterId,
    host: '127.0.0.1',
    port: 0,
    configPath: cfgPath,
  });
  t.after(() => srv.close());

  const thinDir = makeTmpDir(t, 'gtd-271-mcp-wait-thin-');
  const idDir = path.join(thinDir, 'identity');
  fs.mkdirSync(idDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(idDir, 'node.key'), client.privKeyPem, { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(path.join(idDir, 'node.pub'), client.pubKeyPem, { encoding: 'utf8', mode: 0o644 });
  fs.writeFileSync(
    path.join(thinDir, 'config.json'),
    JSON.stringify({
      version: 3,
      controlClient: { discoveryMode: 'manual', manualUrl: srv.url, expectedPubKeyFp: center.pubKeyFp, registryUrl: '' },
    }),
    'utf8'
  );

  const cleanConvEnv = { CLAUDE_CODE_SESSION_ID: '', GTD_CONVERSATION_ID: '', MCP_CONVERSATION_ID: '' };
  for (const a of listHostAdapters()) {
    const k = getHostAdapter(a.id)?.getConversationEnvVar?.() || '';
    if (k) cleanConvEnv[k] = '';
  }
  const mcp = startMcpStdioClient(t, { dataDir: thinDir, extraEnv: cleanConvEnv });
  await mcp.init();

  // Warm both repos in the same MCP stdio process.
  const initA = parseToolPayload(await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: { scopeKey: SCOPE_A } }));
  const initB = parseToolPayload(await mcp.rpc('tools/call', { name: 'ui_get_state', arguments: { scopeKey: SCOPE_B } }));
  assert.equal(initA.body?.activeScopeKey, SCOPE_A);
  assert.equal(initA.body?.tasks?.[0]?.number, 101);
  assert.equal(initB.body?.activeScopeKey, SCOPE_B);
  assert.equal(initB.body?.tasks?.[0]?.number, 202);

  // 1. identify with scopeKey returns matched identifiedSession AND full non-empty SCOPE_A state.
  const idWaitPromise = mcp.rpc('tools/call', {
    name: 'ui_action',
    arguments: {
      action: 'ui_wait_handshake',
      params: { action: 'identify', nonce: 'pane_mcp_wait_01', scopeKey: SCOPE_A, waitTimeoutMs: 5000 },
    },
  });
  await new Promise((r) => setTimeout(r, 80));
  await mcp.rpc('tools/call', {
    name: 'window_handshake',
    arguments: { action: 'identify', nonce: 'pane_mcp_wait_01', conversationId: 'conv-mcp-id-01' },
  });
  const idWaitRes = parseToolPayload(await idWaitPromise);
  assert.equal(idWaitRes.body?.matched, true);
  assert.equal(idWaitRes.body?.conversationId, 'conv-mcp-id-01');
  assert.equal(idWaitRes.body?.state?.activeScopeKey, SCOPE_A);
  assert.deepEqual(idWaitRes.body?.state?.config?.subscriptions?.map((s) => s.id), ['sub:a:w1']);
  assert.deepEqual(idWaitRes.body?.state?.tasks?.map((x) => x.number), [101]);
  assert.equal(idWaitRes.body?.state?.identifiedSession?.conversationId, 'conv-mcp-id-01');

  // 2. bind with scopeKey returns matched bind AND refreshed SCOPE_A state (non-empty subs & tasks).
  const bindWaitA = mcp.rpc('tools/call', {
    name: 'ui_action',
    arguments: {
      action: 'ui_wait_handshake',
      params: { action: 'bind', subscriptionId: 'sub:a:w1', startedAt: Date.now(), scopeKey: SCOPE_A, waitTimeoutMs: 5000 },
    },
  });
  await new Promise((r) => setTimeout(r, 80));
  await mcp.rpc('tools/call', {
    name: 'window_handshake',
    arguments: { action: 'bind', subscriptionId: 'sub:a:w1', conversationId: 'conv-mcp-bind-a1' },
  });
  const bindResA = parseToolPayload(await bindWaitA);
  assert.equal(bindResA.body?.matched, true);
  assert.equal(bindResA.body?.conversationId, 'conv-mcp-bind-a1');
  assert.equal(bindResA.body?.state?.activeScopeKey, SCOPE_A);
  assert.equal(bindResA.body?.state?.config?.subscriptions?.[0]?.id, 'sub:a:w1');
  assert.equal(bindResA.body?.state?.config?.subscriptions?.[0]?.conversationId, 'conv-mcp-bind-a1');
  assert.equal(bindResA.body?.state?.config?.subscriptions?.[0]?.windowBound, true);
  assert.deepEqual(bindResA.body?.state?.tasks?.map((x) => x.number), [101]);

  // 3. bind WITHOUT explicit scopeKey resolves SCOPE_B from cached scope snapshots without cross-repo contamination.
  const bindWaitB = mcp.rpc('tools/call', {
    name: 'ui_action',
    arguments: {
      action: 'ui_wait_handshake',
      params: { action: 'bind', subscriptionId: 'sub:b:w1', startedAt: Date.now(), waitTimeoutMs: 5000 },
    },
  });
  await new Promise((r) => setTimeout(r, 80));
  await mcp.rpc('tools/call', {
    name: 'window_handshake',
    arguments: { action: 'bind', subscriptionId: 'sub:b:w1', conversationId: 'conv-mcp-bind-b1' },
  });
  const bindResB = parseToolPayload(await bindWaitB);
  assert.equal(bindResB.body?.matched, true);
  assert.equal(bindResB.body?.conversationId, 'conv-mcp-bind-b1');
  assert.equal(bindResB.body?.state?.activeScopeKey, SCOPE_B);
  assert.equal(bindResB.body?.state?.config?.subscriptions?.[0]?.id, 'sub:b:w1');
  assert.equal(bindResB.body?.state?.config?.subscriptions?.[0]?.conversationId, 'conv-mcp-bind-b1');
  assert.deepEqual(bindResB.body?.state?.tasks?.map((x) => x.number), [202]);

  // 4. bind with prevConvId + future clock skew (startedAt: Date.now() + 60000) matches immediately via currentConvId !== prevConvId.
  const skewRes = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_wait_handshake',
        params: {
          action: 'bind',
          subscriptionId: 'sub:a:w1',
          prevConvId: 'conv-old',
          startedAt: Date.now() + 60_000,
          waitTimeoutMs: 250,
          scopeKey: SCOPE_A,
        },
      },
    })
  );
  assert.equal(skewRes.body?.matched, true, 'must match via currentConvId !== prevConvId despite clock skew');
  assert.equal(skewRes.body?.timedOut, false);
  assert.equal(skewRes.body?.conversationId, 'conv-mcp-bind-a1');
  assert.equal(skewRes.body?.state?.activeScopeKey, SCOPE_A);
  assert.deepEqual(skewRes.body?.state?.config?.subscriptions?.map((s) => s.id), ['sub:a:w1']);
  assert.deepEqual(skewRes.body?.state?.tasks?.map((x) => x.number), [101]);

  // 5. timeout preserves SCOPE_A state (non-empty activeScopeKey, subscriptions, tasks).
  const timeoutRes = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_wait_handshake',
        params: { action: 'identify', nonce: 'pane_mcp_timeout_99', waitTimeoutMs: 80, scopeKey: SCOPE_A },
      },
    })
  );
  assert.equal(timeoutRes.body?.matched, false);
  assert.equal(timeoutRes.body?.timedOut, true);
  assert.equal(timeoutRes.body?.state?.activeScopeKey, SCOPE_A);
  assert.deepEqual(timeoutRes.body?.state?.config?.subscriptions?.map((s) => s.id), ['sub:a:w1']);
  assert.deepEqual(timeoutRes.body?.state?.tasks?.map((x) => x.number), [101]);
});

test('AC-1/AC-3/AC-4/AC-6: control-client validates centerHostId, preserves across mutations, and clears on Standalone switch', async (t) => {
  const mods = await loadClusterModules();
  const stateMod = await import('../src/client/control-client-state.mjs');
  const tmpDir = makeTmpDir(t, 'gtd-cc-centerhost-');
  const centerDir = path.join(tmpDir, 'center');
  const clientDir = path.join(tmpDir, 'client');
  fs.mkdirSync(centerDir, { recursive: true });
  fs.mkdirSync(clientDir, { recursive: true });

  const center = mods.identityMod.loadOrCreateNodeIdentity(centerDir);
  const client = mods.identityMod.loadOrCreateNodeIdentity(clientDir);
  const clusterId = 'cluster-centerhost-test';
  const db = new DispatchDb(path.join(centerDir, 'dispatch.db'));
  t.after(() => db.close());
  db.initOrGetClusterState({ clusterId, centerNodeId: center.nodeId, nowMs: Date.now() });

  // Unit validation of createInitialClientState & validateStateHeaderPayload
  assert.equal(stateMod.createInitialClientState(center.nodeId).centerHostId, '');
  assert.equal(
    stateMod.validateStateHeaderPayload({ centerNodeId: center.nodeId, controlEpoch: 1 }, { cleanCenterNodeId: center.nodeId }).centerHostId,
    ''
  );
  assert.equal(
    stateMod.validateStateHeaderPayload(
      { centerNodeId: center.nodeId, controlEpoch: 1, centerHostId: ' antigravity ' },
      { cleanCenterNodeId: center.nodeId }
    ).centerHostId,
    'antigravity'
  );
  for (const badCenterHost of ['Bad Host!', 'ANTIGRAVITY', 123, { id: 'codex' }]) {
    assert.throws(
      () =>
        stateMod.validateStateHeaderPayload(
          { centerNodeId: center.nodeId, controlEpoch: 1, centerHostId: badCenterHost },
          { cleanCenterNodeId: center.nodeId }
        ),
      (err) => err?.code === 'INVALID_CENTER_HOST_ID'
    );
  }

  const SCOPE = 'github.com|default|acme/centerhost';
  const cfgPath = path.join(centerDir, 'config.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      version: 3,
      repos: [{ id: `repo:${SCOPE}`, scopeKey: SCOPE, repo: 'acme/centerhost', enabled: true }],
      subscriptions: [
        {
          id: 'sub:ch:ctrl',
          scopeKey: SCOPE,
          repo: 'acme/centerhost',
          unit: 'Control',
          role: 'control',
          routeMode: 'per-role',
          nodeId: '',
          hostId: '',
          conversationId: 'conv-center-ctrl',
          enabled: true,
        },
      ],
    }),
    'utf8'
  );

  // Start host-managed Center (antigravity) and pair client (codex)
  const srvHost = await mods.serverMod.createControlServer({
    db,
    identity: center,
    clusterId,
    port: 0,
    configPath: cfgPath,
    centerHostId: 'antigravity',
  });
  let activeSrv = srvHost;
  t.after(() => activeSrv?.close());

  const voucher = mods.pairingMod.createPairingVoucher(db.conn, { clusterId, centerNodeId: center.nodeId, pubKeyFp: center.pubKeyFp });
  const nowMs = Date.now();
  const nonce = crypto.randomBytes(16).toString('hex');
  const sig = mods.pairingMod.signPairingProof({
    voucherId: voucher.voucherId,
    centerNodeId: center.nodeId,
    nodeId: client.nodeId,
    pubKeyFp: client.pubKeyFp,
    tsMs: nowMs,
    nonce,
    privKeyPem: client.privKeyPem,
  });
  const pairRes = await mods.tlsPinMod.pinnedHttpsRequest({
    url: srvHost.url, expectedPubKeyFp: center.pubKeyFp, method: 'POST', path: '/v1/pair/accept',
    body: { voucherId: voucher.voucherId, pairingToken: voucher.pairingToken, nodeId: client.nodeId, pubKeyPem: client.pubKeyPem, displayName: 'Client', locality: 'local', tsMs: nowMs, nonce, signature: sig },
  });
  assert.equal(pairRes.status, 200);

  let manualUrl = srvHost.url;
  const cc = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: { discoveryMode: 'manual', get manualUrl() { return manualUrl; }, expectedPubKeyFp: center.pubKeyFp },
    hostAdapter: makeCustomHostAdapter('codex'),
    scopeKey: SCOPE,
    eventMode: 'poll',
    pollTimeoutMs: 50,
    heartbeatIntervalMs: 60_000,
    writeTimeoutMs: 5000,
  });
  t.after(() => cc.stop());
  await cc.start();

  // AC-1 & AC-2: centerHostId is 'antigravity' (not client's 'codex'), boundHostId is 'antigravity'
  const st1 = cc.getState();
  assert.equal(st1.connectionState, 'online');
  assert.equal(st1.centerHostId, 'antigravity');
  assert.equal(st1.scope.control.boundHostId, 'antigravity');
  assert.equal(st1.config.subscriptions[0].boundHostId, 'antigravity');

  // AC-3: mutation response keeps centerHostId and boundHostId without flicker
  const saveRes = await cc.saveSubscription({
    subscription: { scopeKey: SCOPE, repo: 'acme/centerhost', unit: 'Worker', role: 'worker', routeMode: 'ephemeral' },
  });
  assert.equal(saveRes.ok, true);
  const stAfterMut = cc.getState();
  assert.equal(stAfterMut.centerHostId, 'antigravity');
  assert.equal(stAfterMut.scope.control.boundHostId, 'antigravity');
  assert.equal(stAfterMut.config.subscriptions.find((s) => s.id === 'sub:ch:ctrl').boundHostId, 'antigravity');

  // AC-6: restart Center as Standalone (centerHostId: '') -> state.centerHostId resets to ''
  const hostPort = new URL(srvHost.url).port;
  await srvHost.close();
  const srvStandalone = await mods.serverMod.createControlServer({
    db,
    identity: center,
    clusterId,
    port: Number(hostPort),
    configPath: cfgPath,
    centerHostId: '',
  });
  activeSrv = srvStandalone;
  manualUrl = srvStandalone.url;
  await waitForCondition(
    () => cc.getState().connectionState === 'online' && cc.getState().instanceBootId === srvStandalone.instanceBootId
  );
  const stStandalone = cc.getState();
  assert.equal(stStandalone.centerHostId, '');
  assert.equal(stStandalone.scope.control.boundHostId, '');
});

test('issue #288: agent_liveness helper normalizes scopeKeys, control-client invalidates targeted scopes without /v1/health or bare /v1/state, and handles offline catch-up', async (t) => {
  const mods = await loadClusterModules();
  const stateMod = await import(urlFor('src/client/control-client-state.mjs'));
  const runtimeMod = await import(urlFor('src/server/thin-client-runtime.mjs'));

  const SCOPE_A = 'github.com|default|acme/alpha';
  const SCOPE_B = 'github.com|default|acme/beta';
  const SCOPE_C = 'github.com|default|acme/gamma';

  // 1. Unit checks for normalizeInvalidationScopeKeys & resolveAgentLivenessInvalidation
  assert.deepEqual(
    stateMod.normalizeInvalidationScopeKeys([
      ` ${SCOPE_A} `,
      'malformed',
      '',
      null,
      123,
      SCOPE_B,
      SCOPE_A,
      'github.com|default|Acme/Alpha',
    ]),
    [SCOPE_A, SCOPE_B]
  );
  assert.deepEqual(stateMod.resolveAgentLivenessInvalidation({ scopeKeys: [SCOPE_A] }), {
    scopeKeys: [SCOPE_A],
    hasExplicitScopes: true,
    scopeKey: SCOPE_A,
  });
  assert.deepEqual(stateMod.resolveAgentLivenessInvalidation({ scopeKeys: [SCOPE_A, SCOPE_B] }), {
    scopeKeys: [SCOPE_A, SCOPE_B],
    hasExplicitScopes: true,
    scopeKey: '',
  });
  assert.deepEqual(stateMod.resolveAgentLivenessInvalidation({ scopeKeys: ['malformed', ''] }), {
    scopeKeys: [],
    hasExplicitScopes: false,
    scopeKey: '',
  });
  assert.deepEqual(stateMod.resolveAgentLivenessInvalidation({}), {
    scopeKeys: [],
    hasExplicitScopes: false,
    scopeKey: '',
  });

  // 2. Real HTTPS mock server tracking /v1/health, bare /v1/state, and scoped /v1/state calls
  const center = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-288-center-'));
  const client = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-288-client-'));
  const tlsCert = mods.identityMod.createSelfSignedTlsCert({
    privKeyPem: center.privKeyPem,
    pubKeyPem: center.pubKeyPem,
    nodeId: center.nodeId,
    extraIps: ['127.0.0.1'],
  });

  let healthCalls = 0;
  let bareStateCalls = 0;
  const scopedCalls = new Map();
  let sseRes = null;
  let sseSeq = 10;
  let serverOnline = true;
  const statusByScope = {
    [SCOPE_A]: 'busy',
    [SCOPE_B]: 'idle',
    [SCOPE_C]: 'idle',
  };

  const resetCounters = () => {
    healthCalls = 0;
    bareStateCalls = 0;
    scopedCalls.clear();
  };

  const emitSse = (eventType, dataObj) => {
    assert.ok(sseRes && !sseRes.destroyed, 'SSE stream must be connected');
    sseSeq += 1;
    const payload = { ...dataObj, seq: sseSeq, type: eventType, tsMs: Date.now() };
    sseRes.write(`id: ${sseSeq}\nevent: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`);
    return sseSeq;
  };

  const mockSrv = https.createServer({ key: center.privKeyPem, cert: tlsCert.certPem }, (req, res) => {
    if (!serverOnline) {
      res.destroy();
      return;
    }
    const url = new URL(req.url, 'https://127.0.0.1');
    if (url.pathname === '/v1/health') {
      healthCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, centerNodeId: center.nodeId, controlEpoch: 1 }));
      return;
    }
    if (url.pathname === '/v1/clients/heartbeat') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, runtime: { nodeId: client.nodeId, hostId: 'custom.288' } }));
      return;
    }
    if (url.pathname === '/v1/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': ok\n\n');
      sseRes = res;
      req.on('close', () => {
        if (sseRes === res) sseRes = null;
      });
      return;
    }
    if (url.pathname === '/v1/state') {
      const sk = url.searchParams.get('scopeKey') || '';
      if (!sk) bareStateCalls += 1;
      else scopedCalls.set(sk, (scopedCalls.get(sk) || 0) + 1);
      const agentStatus = statusByScope[sk] || 'idle';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          proto: 1,
          centerNodeId: center.nodeId,
          controlEpoch: 1,
          saltEpoch: 1,
          instanceBootId: 'boot-288',
          hostRuntimes: [],
          directoryHash: 'hash-288-stable',
          configuredScopeKeys: [SCOPE_A, SCOPE_B, SCOPE_C],
          repos: [
            { id: 'ra', scopeKey: SCOPE_A, repo: 'acme/alpha', enabled: true },
            { id: 'rb', scopeKey: SCOPE_B, repo: 'acme/beta', enabled: true },
            { id: 'rc', scopeKey: SCOPE_C, repo: 'acme/gamma', enabled: true },
          ],
          scope: sk
            ? {
                scopeKey: sk,
                subscriptions: [],
                tasks: [{ scope_key: sk, number: 1, title: `Task ${sk}` }],
                occupancies: [],
                agentStates: {
                  'sub:ctrl': {
                    subscriptionId: 'sub:ctrl',
                    role: 'control',
                    status: agentStatus,
                    isConversationActive: agentStatus === 'busy',
                    conversationRunState: agentStatus === 'busy' ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE',
                  },
                },
              }
            : null,
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
  const mockUrl = `https://127.0.0.1:${mockSrv.address().port}`;
  t.after(() => {
    mockSrv.closeAllConnections?.();
    return new Promise((resolve) => mockSrv.close(() => resolve()));
  });

  // 2A. createControlClient({ scopeKey: SCOPE_A }) mode
  const invalidatedEvents = [];
  const sseEvents = [];
  const cc = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp },
    hostAdapter: makeCustomHostAdapter('custom.288'),
    scopeKey: SCOPE_A,
    eventMode: 'sse',
    heartbeatIntervalMs: 60_000,
    onStateInvalidated: (info) => invalidatedEvents.push(info),
  });
  t.after(() => cc.stop());
  const unsub = cc.subscribeEvents((evt) => sseEvents.push(evt));
  t.after(unsub);

  await cc.start();
  await waitForCondition(() => Boolean(sseRes));
  await cc.fetchScopeState(SCOPE_B);
  assert.equal(cc.getState().scope.agentStates['sub:ctrl'].status, 'busy');
  assert.equal(cc.getScopeSnapshot(SCOPE_B).scope.agentStates['sub:ctrl'].status, 'idle');

  // Targeted agent_liveness for active SCOPE_A: refreshes SCOPE_A without /v1/health or bare /v1/state, keeps SCOPE_B cached
  resetCounters();
  invalidatedEvents.length = 0;
  sseEvents.length = 0;
  statusByScope[SCOPE_A] = 'idle';
  const seq1 = emitSse('agent_liveness', { scopeKeys: [SCOPE_A] });
  await waitForCondition(() => cc.getState().scope?.agentStates?.['sub:ctrl']?.status === 'idle');
  assert.equal(healthCalls, 0, 'agent_liveness must NOT call /v1/health');
  assert.equal(bareStateCalls, 0, 'agent_liveness must NOT clear bareDirectoryHash or pull bare /v1/state');
  assert.equal(scopedCalls.get(SCOPE_A), 1, 'targeted agent_liveness must refresh activeScopeKey once');
  assert.equal(scopedCalls.get(SCOPE_B) || 0, 0);
  assert.ok(cc.getScopeSnapshot(SCOPE_B).scope, 'unrelated SCOPE_B cache must remain intact');
  assert.deepEqual(invalidatedEvents, [
    {
      type: 'agent_liveness',
      scopeKey: SCOPE_A,
      scopeKeys: [SCOPE_A],
      cacheGeneration: invalidatedEvents[0].cacheGeneration,
    },
  ]);
  assert.ok(
    sseEvents.some((e) => e.type === 'agent_liveness' && e.seq === seq1 && Array.isArray(e.data?.scopeKeys)),
    'subscribeEvents must receive agent_liveness'
  );

  // Unrelated agent_liveness for SCOPE_B: evicts SCOPE_B only, does NOT evict or pull active SCOPE_A
  resetCounters();
  invalidatedEvents.length = 0;
  statusByScope[SCOPE_A] = 'busy';
  emitSse('agent_liveness', { scopeKeys: [SCOPE_B] });
  await waitForCondition(() => invalidatedEvents.length === 1);
  assert.equal(healthCalls, 0);
  assert.equal(bareStateCalls, 0);
  assert.equal(scopedCalls.get(SCOPE_A) || 0, 0, 'unrelated agent_liveness must NOT pull activeScopeKey');
  assert.equal(cc.getState().scope.agentStates['sub:ctrl'].status, 'idle', 'activeScopeKey must keep cached state');
  assert.equal(cc.getScopeSnapshot(SCOPE_B).scope, null, 'SCOPE_B must be evicted from scopeCache');
  assert.equal(invalidatedEvents[0].scopeKey, SCOPE_B);
  assert.deepEqual(invalidatedEvents[0].scopeKeys, [SCOPE_B]);

  // Malformed scopeKeys: ['malformed'] -> hasExplicitScopes=false -> global cache clear + pulls activeScopeKey
  await cc.fetchScopeState(SCOPE_B);
  assert.ok(cc.getScopeSnapshot(SCOPE_B).scope);
  resetCounters();
  invalidatedEvents.length = 0;
  emitSse('agent_liveness', { scopeKeys: ['malformed'] });
  await waitForCondition(() => cc.getState().scope?.agentStates?.['sub:ctrl']?.status === 'busy');
  assert.equal(healthCalls, 0);
  assert.equal(bareStateCalls, 0);
  assert.equal(scopedCalls.get(SCOPE_A), 1, 'all-malformed scopeKeys must refresh activeScopeKey instead of leaving stale scope');
  assert.equal(cc.getScopeSnapshot(SCOPE_B).scope, null, 'all-malformed scopeKeys must clear all cached scopes');
  assert.equal(invalidatedEvents[0].scopeKey, '');
  assert.deepEqual(invalidatedEvents[0].scopeKeys, []);

  // Boundary: control_offline -> reconnect via pullStateWithEpochSync catches up missed agent_liveness change
  serverOnline = false;
  sseRes?.destroy();
  sseRes = null;
  await waitForCondition(() => cc.getState().connectionState === 'control_offline');
  statusByScope[SCOPE_A] = 'idle';
  serverOnline = true;
  await waitForCondition(() => cc.getState().connectionState === 'online', 6000);
  assert.equal(
    cc.getState().scope?.agentStates?.['sub:ctrl']?.status,
    'idle',
    'reconnect pullStateWithEpochSync must catch up missed liveness transition'
  );
  cc.stop();

  // 2B. Production thin-client-runtime mode (activeScopeKey === ''): no bare /v1/state pull, multi-scope vs single-scope invalidation
  const thinDir = makeTmpDir(t, 'gtd-288-rt-');
  const idDir = path.join(thinDir, 'identity');
  fs.mkdirSync(idDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(idDir, 'node.key'), client.privKeyPem, { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(path.join(idDir, 'node.pub'), client.pubKeyPem, { encoding: 'utf8', mode: 0o644 });

  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = thinDir;
  t.after(async () => {
    await runtimeMod.detachActiveThinClient();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
  });

  const rtCfg = {
    version: 3,
    controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp, registryUrl: '' },
  };
  statusByScope[SCOPE_A] = 'busy';
  statusByScope[SCOPE_B] = 'busy';
  statusByScope[SCOPE_C] = 'busy';

  const sA1 = await runtimeMod.resolveThinClientState(rtCfg, { scopeKey: SCOPE_A, hostAdapter: makeCustomHostAdapter('custom.288') });
  const sB1 = await runtimeMod.resolveThinClientState(rtCfg, { scopeKey: SCOPE_B, hostAdapter: makeCustomHostAdapter('custom.288') });
  const sC1 = await runtimeMod.resolveThinClientState(rtCfg, { scopeKey: SCOPE_C, hostAdapter: makeCustomHostAdapter('custom.288') });
  assert.equal(sA1.agentStates['sub:ctrl'].status, 'busy');
  assert.equal(sB1.agentStates['sub:ctrl'].status, 'busy');
  assert.equal(sC1.agentStates['sub:ctrl'].status, 'busy');
  await waitForCondition(() => Boolean(sseRes));

  // Multi-scope agent_liveness [SCOPE_A, SCOPE_B, 'malformed'] with activeScopeKey === '':
  // must NOT pull bare /v1/state or /v1/health, and must invalidate SCOPE_A & SCOPE_B individually without clearing SCOPE_C
  const rtClient = runtimeMod.getActiveThinClient();
  resetCounters();
  statusByScope[SCOPE_A] = 'idle';
  statusByScope[SCOPE_B] = 'idle';
  statusByScope[SCOPE_C] = 'idle';
  const genBefore = rtClient.getCacheGeneration();
  emitSse('agent_liveness', { scopeKeys: [SCOPE_A, SCOPE_B, 'malformed', ''] });
  await waitForCondition(() => rtClient.getCacheGeneration() > genBefore);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(healthCalls, 0, 'thin-client-runtime activeScopeKey="" must NOT call /v1/health');
  assert.equal(bareStateCalls, 0, 'thin-client-runtime activeScopeKey="" must NOT pull bare /v1/state');
  assert.equal(scopedCalls.size, 0, 'thin-client-runtime activeScopeKey="" must NOT eagerly pull scopes on SSE');
  assert.equal(rtClient.getScopeSnapshot(SCOPE_A).scope, null);
  assert.equal(rtClient.getScopeSnapshot(SCOPE_B).scope, null);
  assert.equal(
    rtClient.getScopeSnapshot(SCOPE_C).scope?.agentStates?.['sub:ctrl']?.status,
    'busy',
    'SCOPE_C must stay in client scopeCache (no global clear, no "a,b" key)'
  );

  // Verify thin-client-runtime fresh snapshot cache eviction via hasCachedScopeSnapshot(),
  // while staleScopeSnapshotCache remains available for offline readonly fallback (#393).
  assert.equal(runtimeMod.hasCachedScopeSnapshot(SCOPE_A), false, 'SCOPE_A fresh snapshot cache must be evicted');
  assert.equal(runtimeMod.hasCachedScopeSnapshot(SCOPE_B), false, 'SCOPE_B fresh snapshot cache must be evicted');
  assert.equal(runtimeMod.hasCachedScopeSnapshot(SCOPE_C), true, 'SCOPE_C fresh snapshot cache must NOT be evicted by [SCOPE_A, SCOPE_B]');
  serverOnline = false;
  const offlineA = await runtimeMod.resolveThinClientState(rtCfg, { scopeKey: SCOPE_A, hostAdapter: makeCustomHostAdapter('custom.288') });
  const offlineC = await runtimeMod.resolveThinClientState(rtCfg, { scopeKey: SCOPE_C, hostAdapter: makeCustomHostAdapter('custom.288') });
  assert.equal(offlineA.connectionState, 'control_offline');
  assert.equal(offlineA.readonlySnapshot, true);
  assert.equal(offlineA.agentStates['sub:ctrl']?.status, 'busy', 'SCOPE_A offline fallback must recover from staleScopeSnapshotCache');
  assert.equal(offlineC.agentStates['sub:ctrl']?.status, 'busy', 'SCOPE_C snapshot must NOT be evicted by [SCOPE_A, SCOPE_B]');

  // All-malformed scopeKeys: ['malformed'] on thin-client-runtime falls back to global fresh snapshot cache clear
  serverOnline = true;
  await runtimeMod.resolveThinClientState(rtCfg, { scopeKey: SCOPE_A, hostAdapter: makeCustomHostAdapter('custom.288') });
  await runtimeMod.resolveThinClientState(rtCfg, { scopeKey: SCOPE_C, hostAdapter: makeCustomHostAdapter('custom.288') });
  const genBeforeMalformed = rtClient.getCacheGeneration();
  emitSse('agent_liveness', { scopeKeys: ['malformed'] });
  await waitForCondition(() => rtClient.getCacheGeneration() > genBeforeMalformed);
  assert.equal(runtimeMod.hasCachedScopeSnapshot(SCOPE_A), false, 'all-malformed scopeKeys must clear SCOPE_A fresh snapshot');
  assert.equal(runtimeMod.hasCachedScopeSnapshot(SCOPE_C), false, 'all-malformed scopeKeys must clear SCOPE_C fresh snapshot');
  serverOnline = false;
  const offMalformedA = await runtimeMod.resolveThinClientState(rtCfg, { scopeKey: SCOPE_A, hostAdapter: makeCustomHostAdapter('custom.288') });
  const offMalformedC = await runtimeMod.resolveThinClientState(rtCfg, { scopeKey: SCOPE_C, hostAdapter: makeCustomHostAdapter('custom.288') });
  assert.equal(offMalformedA.connectionState, 'control_offline');
  assert.equal(offMalformedC.connectionState, 'control_offline');
  assert.equal(offMalformedA.agentStates['sub:ctrl']?.status, 'idle', 'SCOPE_A offline fallback recovers from staleScopeSnapshotCache');
  assert.equal(offMalformedC.agentStates['sub:ctrl']?.status, 'idle', 'SCOPE_C offline fallback recovers from staleScopeSnapshotCache');

  // Single-repo scope_updated without scopeKeys must NOT degrade to global clear
  serverOnline = true;
  await runtimeMod.resolveThinClientState(rtCfg, { scopeKey: SCOPE_A, hostAdapter: makeCustomHostAdapter('custom.288') });
  await runtimeMod.resolveThinClientState(rtCfg, { scopeKey: SCOPE_B, hostAdapter: makeCustomHostAdapter('custom.288') });
  resetCounters();
  const genBeforeScopeUpd = rtClient.getCacheGeneration();
  emitSse('scope_updated', { scopeKey: SCOPE_A });
  await waitForCondition(() => rtClient.getCacheGeneration() > genBeforeScopeUpd && bareStateCalls > 0);
  assert.equal(runtimeMod.hasCachedScopeSnapshot(SCOPE_A), false, 'SCOPE_A fresh snapshot must be invalidated by scope_updated');
  assert.equal(runtimeMod.hasCachedScopeSnapshot(SCOPE_B), true, 'single-repo scope_updated must NOT clear SCOPE_B fresh snapshot');
  serverOnline = false;
  const afterSingleScopeOffB = await runtimeMod.resolveThinClientState(rtCfg, { scopeKey: SCOPE_B, hostAdapter: makeCustomHostAdapter('custom.288') });
  const afterSingleScopeOffA = await runtimeMod.resolveThinClientState(rtCfg, { scopeKey: SCOPE_A, hostAdapter: makeCustomHostAdapter('custom.288') });
  assert.equal(afterSingleScopeOffA.connectionState, 'control_offline');
  assert.equal(afterSingleScopeOffA.readonlySnapshot, true);
  assert.equal(afterSingleScopeOffA.agentStates['sub:ctrl']?.status, 'idle', 'SCOPE_A offline fallback recovers from staleScopeSnapshotCache');
  assert.equal(afterSingleScopeOffB.agentStates['sub:ctrl']?.status, 'idle', 'single-repo scope_updated must NOT clear SCOPE_B snapshot');
});

test('regression(#288): in-flight bare directory GET survives concurrent agent_liveness without duplicate bare pulls, while preserving resync/stop guards', async (t) => {
  const mods = await loadClusterModules();
  const center = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-288r-center-'));
  const client = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-288r-client-'));
  const tlsCert = mods.identityMod.createSelfSignedTlsCert({
    privKeyPem: center.privKeyPem,
    pubKeyPem: center.pubKeyPem,
    nodeId: center.nodeId,
    extraIps: ['127.0.0.1'],
  });

  const SCOPE_A = 'github.com|default|acme/alpha';
  const SCOPE_B = 'github.com|default|acme/beta';

  let healthCalls = 0;
  let bareStateCalls = 0;
  const scopedCalls = new Map();
  let currentDirHash = 'hash-init';
  let currentRepos = [
    { id: 'ra', scopeKey: SCOPE_A, repo: 'acme/alpha', enabled: true },
    { id: 'rb', scopeKey: SCOPE_B, repo: 'acme/beta', enabled: true },
  ];
  let statusByScope = { [SCOPE_A]: 'busy', [SCOPE_B]: 'idle' };
  let holdNextBare = false;
  let heldBareResolve = null;
  let sseRes = null;
  let sseSeq = 10;

  const resetCounters = () => {
    healthCalls = 0;
    bareStateCalls = 0;
    scopedCalls.clear();
  };

  const emitSse = (eventType, dataObj) => {
    assert.ok(sseRes && !sseRes.destroyed, 'SSE stream must be connected');
    sseSeq += 1;
    const payload = { ...dataObj, seq: sseSeq, type: eventType, tsMs: Date.now() };
    sseRes.write(`id: ${sseSeq}\nevent: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`);
    return sseSeq;
  };

  const mockSrv = https.createServer({ key: center.privKeyPem, cert: tlsCert.certPem }, (req, res) => {
    const url = new URL(req.url, 'https://127.0.0.1');
    if (url.pathname === '/v1/health') {
      healthCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, centerNodeId: center.nodeId, controlEpoch: 1 }));
      return;
    }
    if (url.pathname === '/v1/clients/heartbeat') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, runtime: { nodeId: client.nodeId, hostId: 'custom.288r' } }));
      return;
    }
    if (url.pathname === '/v1/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': ok\n\n');
      sseRes = res;
      req.on('close', () => {
        if (sseRes === res) sseRes = null;
      });
      return;
    }
    if (url.pathname === '/v1/state') {
      const sk = url.searchParams.get('scopeKey') || '';
      const buildStateBody = () => JSON.stringify({
        ok: true,
        proto: 1,
        centerNodeId: center.nodeId,
        controlEpoch: 1,
        saltEpoch: 1,
        instanceBootId: 'boot-288r',
        hostRuntimes: [],
        directoryHash: currentDirHash,
        configuredScopeKeys: currentRepos.map((r) => r.scopeKey),
        repos: currentRepos,
        scope: sk
          ? {
              scopeKey: sk,
              subscriptions: [],
              tasks: [{ scope_key: sk, number: 1, title: `Task ${sk}` }],
              occupancies: [],
              agentStates: {
                'sub:ctrl': {
                  subscriptionId: 'sub:ctrl',
                  role: 'control',
                  status: statusByScope[sk] || 'idle',
                  isConversationActive: (statusByScope[sk] || 'idle') === 'busy',
                  conversationRunState: (statusByScope[sk] || 'idle') === 'busy' ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE',
                },
              },
            }
          : null,
      });
      if (!sk) {
        bareStateCalls += 1;
        if (holdNextBare) {
          holdNextBare = false;
          const captured = buildStateBody();
          heldBareResolve = () => {
            if (res.writableEnded || res.destroyed) return;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(captured);
          };
          return;
        }
      } else {
        scopedCalls.set(sk, (scopedCalls.get(sk) || 0) + 1);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(buildStateBody());
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
  const mockUrl = `https://127.0.0.1:${mockSrv.address().port}`;
  t.after(() => {
    heldBareResolve?.();
    mockSrv.closeAllConnections?.();
    return new Promise((resolve) => mockSrv.close(() => resolve()));
  });

  const invalidatedEvents = [];
  const cc = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp },
    hostAdapter: makeCustomHostAdapter('custom.288r'),
    scopeKey: SCOPE_A,
    eventMode: 'sse',
    heartbeatIntervalMs: 60_000,
    onStateInvalidated: (info) => invalidatedEvents.push(info),
  });
  t.after(() => cc.stop());

  await cc.start();
  await waitForCondition(() => Boolean(sseRes));

  const cases = [
    { label: 'unrelated [B]', payload: { scopeKeys: [SCOPE_B] }, expectsActiveRefresh: false },
    { label: 'active [A]', payload: { scopeKeys: [SCOPE_A] }, expectsActiveRefresh: true },
    { label: "all-malformed ['malformed']", payload: { scopeKeys: ['malformed'] }, expectsActiveRefresh: true },
    { label: 'omitted scopeKeys {}', payload: {}, expectsActiveRefresh: true },
  ];

  for (let i = 0; i < cases.length; i += 1) {
    const tc = cases[i];
    statusByScope[SCOPE_A] = 'busy';
    await cc.setScopeKey(SCOPE_A);
    await cc.fetchScopeState(SCOPE_B);
    assert.equal(cc.getState().scope?.agentStates?.['sub:ctrl']?.status, 'busy');

    resetCounters();
    invalidatedEvents.length = 0;
    const nextHash = `hash-h2-${i}`;
    currentDirHash = nextHash;
    holdNextBare = true;
    heldBareResolve = null;

    const pFetch = cc.fetchScopeState(SCOPE_A);
    await waitForCondition(() => bareStateCalls === 1 && typeof heldBareResolve === 'function');

    statusByScope[SCOPE_A] = 'idle';
    emitSse('agent_liveness', tc.payload);
    if (tc.expectsActiveRefresh) {
      await waitForCondition(() => cc.getState().scope?.agentStates?.['sub:ctrl']?.status === 'idle');
    } else {
      await waitForCondition(() => invalidatedEvents.some((e) => e.type === 'agent_liveness'));
    }

    const release = heldBareResolve;
    heldBareResolve = null;
    release();
    await pFetch;
    await cc.fetchScopeState(SCOPE_A);

    assert.equal(bareStateCalls, 1, `${tc.label}: agent_liveness must NOT discard same-hash in-flight bare GET (expected 1 bare GET, got ${bareStateCalls})`);
    assert.equal(healthCalls, 0, `${tc.label}: agent_liveness must NOT trigger /v1/health`);
    assert.equal(cc.getState().directoryHash, nextHash, `${tc.label}: directoryHash must commit to ${nextHash}`);
    if (tc.expectsActiveRefresh) {
      assert.equal(cc.getState().scope?.agentStates?.['sub:ctrl']?.status, 'idle', `${tc.label}: active scope must keep refreshed idle state`);
    } else {
      assert.equal(cc.getScopeSnapshot(SCOPE_B).scope, null, `${tc.label}: unrelated SCOPE_B must still be evicted`);
    }
  }

  // Negative/boundary: real directory invalidation (resync) during held bare GET MUST discard stale bare response and re-pull.
  resetCounters();
  currentDirHash = 'hash-before-resync';
  holdNextBare = true;
  heldBareResolve = null;
  const pResyncRace = cc.fetchScopeState(SCOPE_A);
  await waitForCondition(() => bareStateCalls === 1 && typeof heldBareResolve === 'function');

  currentDirHash = 'hash-after-resync';
  currentRepos = [
    { id: 'ra', scopeKey: SCOPE_A, repo: 'acme/alpha', enabled: true },
    { id: 'rb', scopeKey: SCOPE_B, repo: 'acme/beta', enabled: true },
    { id: 'rc', scopeKey: 'github.com|default|acme/gamma', repo: 'acme/gamma', enabled: true },
  ];
  emitSse('resync', { latestSeq: sseSeq + 1, controlEpoch: 1 });
  await waitForCondition(() => cc.getState().directoryHash === 'hash-after-resync' && bareStateCalls === 2);

  const releaseStaleBare = heldBareResolve;
  heldBareResolve = null;
  releaseStaleBare();
  await pResyncRace;
  assert.equal(cc.getState().directoryHash, 'hash-after-resync', 'late pre-resync bare response must NOT roll back directoryHash');
  assert.equal(cc.getState().directory.repos.length, 3, 'late pre-resync bare response must NOT roll back repos');

  // Negative/boundary: stop() during held bare GET must ignore late bare response.
  currentDirHash = 'hash-during-stop';
  holdNextBare = true;
  heldBareResolve = null;
  const pStopRace = cc.fetchScopeState(SCOPE_A);
  await waitForCondition(() => typeof heldBareResolve === 'function');
  cc.stop();
  const releaseStoppedBare = heldBareResolve;
  heldBareResolve = null;
  releaseStoppedBare();
  await pStopRace;
  assert.equal(cc.getState().directoryHash, 'hash-after-resync', 'late post-stop bare response must NOT mutate directoryHash');
});

test('issue #302: resolveThinClientState retries once on invalidation, keeps scope=null on persistent invalidation or uncached offline without caching empty scope', async (t) => {
  const mods = await loadClusterModules();
  const runtimeMod = await import(urlFor('src/server/thin-client-runtime.mjs'));
  const center = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-302-center-'));
  const client = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-302-client-'));
  const tlsCert = mods.identityMod.createSelfSignedTlsCert({
    privKeyPem: center.privKeyPem,
    pubKeyPem: center.pubKeyPem,
    nodeId: center.nodeId,
    extraIps: ['127.0.0.1'],
  });
  const SCOPE_A = 'github.com|default|acme/alpha';
  const SCOPE_B = 'github.com|default|acme/beta';

  let scopeAFetchCount = 0;
  let holdScopeACount = 0;
  let holdResolve = null;
  let serverDown = false;

  const mockSrv = https.createServer({ key: center.privKeyPem, cert: tlsCert.certPem }, (req, res) => {
    if (serverDown) {
      res.destroy();
      return;
    }
    const url = new URL(req.url, 'https://127.0.0.1');
    if (url.pathname === '/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, centerNodeId: center.nodeId, controlEpoch: 2 }));
      return;
    }
    if (url.pathname === '/v1/clients/heartbeat') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, runtime: { nodeId: client.nodeId, hostId: 'custom.302' } }));
      return;
    }
    if (url.pathname === '/v1/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': ok\n\n');
      return;
    }
    if (url.pathname === '/v1/state') {
      const sk = url.searchParams.get('scopeKey') || '';
      const sendState = () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            proto: 1,
            centerNodeId: center.nodeId,
            controlEpoch: 2,
            saltEpoch: 1,
            instanceBootId: 'boot-302',
            hostRuntimes: [],
            directoryHash: 'hash-302',
            configuredScopeKeys: [SCOPE_A, SCOPE_B],
            repos: [
              { id: 'ra', scopeKey: SCOPE_A, repo: 'acme/alpha', enabled: true },
              { id: 'rb', scopeKey: SCOPE_B, repo: 'acme/beta', enabled: true },
            ],
            scope: sk
              ? {
                  scopeKey: sk,
                  subscriptions: [{ id: `sub:${sk}:ctrl`, scopeKey: sk, unit: 'Control', role: 'control', enabled: true }],
                  tasks: [],
                  occupancies: [],
                }
              : null,
          })
        );
      };
      if (sk === SCOPE_A) {
        scopeAFetchCount += 1;
        if (holdScopeACount > 0) {
          holdScopeACount -= 1;
          holdResolve = sendState;
          return;
        }
      }
      sendState();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
  const mockUrl = `https://127.0.0.1:${mockSrv.address().port}`;
  t.after(() => {
    mockSrv.closeAllConnections?.();
    return new Promise((resolve) => mockSrv.close(() => resolve()));
  });

  const thinDir = makeTmpDir(t, 'gtd-302-thin-');
  const idDir = path.join(thinDir, 'identity');
  fs.mkdirSync(idDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(idDir, 'node.key'), client.privKeyPem, { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(path.join(idDir, 'node.pub'), client.pubKeyPem, { encoding: 'utf8', mode: 0o644 });

  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = thinDir;
  t.after(async () => {
    await runtimeMod.detachActiveThinClient();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
  });

  const cfg = {
    version: 3,
    controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp, registryUrl: '' },
  };

  // 1. Double invalidation (attempt 0 + attempt 1) without cachedSnap -> returns scope: null, subscriptions: [], and does NOT cache scope: null.
  holdScopeACount = 2;
  const pDoubleInv = runtimeMod.resolveThinClientState(cfg, { scopeKey: SCOPE_A, hostAdapter: makeCustomHostAdapter('custom.302') });
  await waitForCondition(() => typeof holdResolve === 'function');
  runtimeMod.invalidateScopeSnapshotCache(SCOPE_A);
  const rel1 = holdResolve;
  holdResolve = null;
  rel1();

  await waitForCondition(() => typeof holdResolve === 'function');
  runtimeMod.invalidateScopeSnapshotCache(SCOPE_A);
  const rel2 = holdResolve;
  holdResolve = null;
  rel2();

  const doubleInvRes = await pDoubleInv;
  assert.equal(scopeAFetchCount, 2, 'must retry once when attempt 0 is invalidated');
  assert.equal(doubleInvRes.scope, null, 'persistent invalidation must return scope: null (never fake empty scope)');
  assert.deepEqual(doubleInvRes.config.subscriptions, []);
  assert.equal(runtimeMod.hasCachedScopeSnapshot(SCOPE_A), false, 'scope: null fallback must not populate scopeSnapshotCache');

  // 2. Uncached offline fallback for SCOPE_B -> returns connectionState=control_offline and scope: null.
  serverDown = true;
  const offlineUncached = await runtimeMod.resolveThinClientState(
    { ...cfg, controlClient: { ...cfg.controlClient, manualUrl: 'https://127.0.0.1:1' } },
    { scopeKey: SCOPE_B, hostAdapter: makeCustomHostAdapter('custom.302') }
  );
  assert.equal(offlineUncached.connectionState, 'control_offline');
  assert.equal(offlineUncached.scope, null, 'uncached offline state must keep scope: null');
  assert.deepEqual(offlineUncached.config.subscriptions, []);
});

const GH_STUB_337_SOURCE = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const scenarioFile = process.env.GH_STUB_SCENARIO_FILE || '';
const scenario = scenarioFile && fs.existsSync(scenarioFile) ? JSON.parse(fs.readFileSync(scenarioFile, 'utf8')) : {};
if (scenario.logFile) {
  fs.appendFileSync(scenario.logFile, JSON.stringify({
    args,
    ghToken: process.env.GH_TOKEN || '',
    ghHost: process.env.GH_HOST || '',
  }) + '\\n');
}
const target = args[1] || '';
let rule = null;
if (Array.isArray(scenario.rules)) {
  rule = scenario.rules.find((r) => target.includes(r.match)) || null;
}
if (!rule) rule = scenario.default || { exitCode: 0, stdout: '[]', stderr: '' };
if (rule.stdout !== undefined && rule.stdout !== '') process.stdout.write(String(rule.stdout));
if (rule.stderr !== undefined && rule.stderr !== '') process.stderr.write(String(rule.stderr));
process.exit(Number(rule.exitCode || 0));
`;

function createGhStub337(t, rootDir, name = 'gh') {
  const stubPath = path.join(rootDir, `fake-${name}.cjs`);
  const scenarioFile = path.join(rootDir, `${name}-scenario.json`);
  const logFile = path.join(rootDir, `${name}-calls.ndjson`);
  fs.writeFileSync(stubPath, GH_STUB_337_SOURCE, { mode: 0o755 });
  const setScenario = (data) => {
    if (fs.existsSync(logFile)) fs.unlinkSync(logFile);
    fs.writeFileSync(scenarioFile, JSON.stringify({ logFile, ...data }), 'utf8');
  };
  const readCalls = () => {
    if (!fs.existsSync(logFile)) return [];
    return fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  };
  setScenario({});
  return { stubPath, scenarioFile, logFile, setScenario, readCalls };
}

function createCleanConvEnv() {
  const env = {
    CLAUDE_CODE_SESSION_ID: '',
    GTD_CONVERSATION_ID: '',
    MCP_CONVERSATION_ID: '',
  };
  for (const a of listHostAdapters()) {
    const k = getHostAdapter(a.id)?.getConversationEnvVar?.() || '';
    if (k) env[k] = '';
  }
  return env;
}

function readHttpsJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve(null);
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

test('issue #337: Thin Client online ui_list_github_repos & ui_connect_repo forward signed requests, strip local fields, preserve multi-repo directory, and avoid local writes', async (t) => {
  const mods = await loadClusterModules();
  const writesMod = await import(urlFor('src/server/thin-client-writes.mjs'));
  const secretStoreMod = await import(urlFor('src/shared/channels/secret-store.mjs'));
  const ghAccountsMod = await import(urlFor('src/shared/github-accounts.mjs'));

  assert.equal(writesMod.THIN_CLIENT_WRITE_ACTIONS.has('ui_list_github_repos'), true, 'THIN_CLIENT_WRITE_ACTIONS must include ui_list_github_repos');
  assert.equal(writesMod.THIN_CLIENT_WRITE_ACTIONS.has('ui_connect_repo'), true, 'THIN_CLIENT_WRITE_ACTIONS must include ui_connect_repo');

  for (const rel of ['src/client/control-client.mjs', 'src/server/mcp-server.mjs', 'src/control/server.mjs']) {
    assert.ok(lineCount(rel) <= 800, `${rel}=${lineCount(rel)} > 800`);
  }

  const { db, center, client } = await seedPairedServer(t, mods, { epoch: 2 });
  const SCOPE_A = 'github.com|default|acme/alpha';
  const SCOPE_B = 'github.com|default|acme/beta';
  const SCOPE_G = 'github.com|default|acme/gamma';
  const SCOPE_D = 'github.com|default|acme/delta';
  const FAKE_ACCT_A_CRED = 'fake-acct-a-cred-337';

  const centerDir = makeTmpDir(t, 'gtd-337-center-');
  const centerCfgPath = path.join(centerDir, 'config.json');
  const centerSecretsPath = path.join(centerDir, 'channel-secrets.json');
  secretStoreMod.setChannelSecret(ghAccountsMod.githubSecretKey('acct-a'), { token: FAKE_ACCT_A_CRED, host: 'github.com' }, centerSecretsPath);
  fs.writeFileSync(
    centerCfgPath,
    JSON.stringify({
      version: 3,
      dispatchEnabled: false,
      pollIntervalSec: 42,
      channelPollIntervalSec: 7,
      githubAccounts: [
        { id: 'acct-a', label: 'Account A', login: 'octo-a', host: 'github.com', source: 'token', createdAt: 1, updatedAt: 1 },
      ],
      repos: [
        { id: 'ra', scopeKey: SCOPE_A, gitHost: 'github.com', accountId: 'default', repo: 'acme/alpha', enabled: true },
        { id: 'rb', scopeKey: SCOPE_B, gitHost: 'github.com', accountId: 'default', repo: 'acme/beta', enabled: true },
      ],
      subscriptions: [
        { id: 'sub:a:ctrl', scopeKey: SCOPE_A, repo: 'acme/alpha', unit: 'Control', role: 'control', enabled: true, routeMode: 'per-role', conversationId: 'conv-keep-a', rules: { itemKinds: ['issue'], allLabels: [], anyLabels: [], excludeLabels: [] } },
      ],
    }),
    'utf8'
  );

  const centerGh = createGhStub337(t, centerDir, 'center-gh');
  const thinDir = makeTmpDir(t, 'gtd-337-thin-');
  const thinGh = createGhStub337(t, thinDir, 'thin-gh');

  const prevGhBin = process.env.GITHUB_TASK_DISPATCH_GH_BIN;
  const prevGhScenario = process.env.GH_STUB_SCENARIO_FILE;
  process.env.GITHUB_TASK_DISPATCH_GH_BIN = centerGh.stubPath;
  process.env.GH_STUB_SCENARIO_FILE = centerGh.scenarioFile;
  t.after(() => {
    if (prevGhBin === undefined) delete process.env.GITHUB_TASK_DISPATCH_GH_BIN;
    else process.env.GITHUB_TASK_DISPATCH_GH_BIN = prevGhBin;
    if (prevGhScenario === undefined) delete process.env.GH_STUB_SCENARIO_FILE;
    else process.env.GH_STUB_SCENARIO_FILE = prevGhScenario;
  });

  const deltaFactoryDoc = {
    version: '3.0.0',
    repo: 'acme/delta',
    units: {
      control: { id: 'Control' },
      workers: [{ id: 'Worker-A', capabilities: ['fullstack'] }],
    },
  };
  centerGh.setScenario({
    rules: [
      {
        match: '/user/repos',
        exitCode: 0,
        stdout: JSON.stringify([
          { full_name: 'acme/gamma', description: `Located at ${centerDir}/secret-repo`, private: true, pushed_at: '2026-12-29T00:00:00Z' },
          { full_name: 'acme/delta', description: 'Factory repo', private: false, pushed_at: '2026-12-28T00:00:00Z' },
        ]),
      },
      {
        match: '/repos/acme/gamma/contents/factory/config.json',
        exitCode: 1,
        stderr: 'gh: Not Found (HTTP 404)',
      },
      {
        match: '/repos/acme/delta/contents/factory/config.json',
        exitCode: 0,
        stdout: JSON.stringify(deltaFactoryDoc),
      },
    ],
  });

  const repoSrv = await mods.serverMod.createControlServer({
    db,
    identity: center,
    clusterId: db.getClusterState().clusterId,
    host: '127.0.0.1',
    port: 0,
    configPath: centerCfgPath,
  });
  t.after(() => repoSrv.close());

  const idDir = path.join(thinDir, 'identity');
  fs.mkdirSync(idDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(idDir, 'node.key'), client.privKeyPem, { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(path.join(idDir, 'node.pub'), client.pubKeyPem, { encoding: 'utf8', mode: 0o644 });

  const thinCfgPath = path.join(thinDir, 'config.json');
  fs.writeFileSync(
    thinCfgPath,
    `${JSON.stringify({
      version: 3,
      dispatchEnabled: true,
      pollIntervalSec: 5,
      repos: [{ id: 'stale', scopeKey: 'github.com|default|stale/ghost', repo: 'stale/ghost', enabled: true }],
      controlClient: { discoveryMode: 'manual', manualUrl: repoSrv.url, expectedPubKeyFp: center.pubKeyFp, registryUrl: '' },
    }, null, 2)}\n`,
    'utf8'
  );

  const mcp = startMcpStdioClient(t, {
    dataDir: thinDir,
    extraEnv: {
      ...createCleanConvEnv(),
      GITHUB_TASK_DISPATCH_GH_BIN: thinGh.stubPath,
      GH_STUB_SCENARIO_FILE: thinGh.scenarioFile,
    },
  });
  await mcp.init();

  const openRes = parseToolPayload(
    await mcp.rpc('tools/call', { name: 'open_task_dispatch', arguments: { scopeKey: SCOPE_A } })
  );
  assert.equal(openRes.body?.controlOnline, true);
  assert.deepEqual(openRes.body?.configuredScopeKeys?.slice().sort(), [SCOPE_A, SCOPE_B].sort());

  // 1. ui_list_github_repos forwards signed request with optional accountId/limit, strips localPath, and returns sanitized repos.
  const listRes = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_list_github_repos', params: { accountId: 'acct-a', limit: 15, localPath: '/tmp/must-strip' } },
    })
  );
  assert.equal(listRes.body?.ok, true, `ui_list_github_repos failed: ${JSON.stringify(listRes.body)}`);
  assert.equal(listRes.body?.repos?.length, 2);
  assert.equal(listRes.body?.repos?.[0]?.nameWithOwner, 'acme/gamma');
  assert.equal(String(listRes.body?.repos?.[0]?.description || '').includes(centerDir), false, 'Center path must be sanitized from description');
  const listCalls = centerGh.readCalls();
  assert.equal(listCalls.length, 1);
  assert.equal(listCalls[0].ghToken, FAKE_ACCT_A_CRED);
  assert.match(String(listCalls[0].args?.[1] || ''), /per_page=15/);

  // 2. ui_connect_repo strips all 6 local fields, connects plain repo, and preserves multi-repo directory immediately.
  const connectPlain = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_connect_repo',
        params: {
          repo: 'acme/gamma',
          localPath: '/tmp/must-strip-local',
          workspacePath: '/tmp/must-strip-ws',
          hostPaths: { local: '/tmp/must-strip-hp' },
          factoryConfigPath: 'factory/config.json',
          hostProjectId: 'hp-should-strip',
          projectId: 'p-should-strip',
        },
      },
    })
  );
  assert.equal(connectPlain.body?.ok, true, `ui_connect_repo (plain) failed: ${JSON.stringify(connectPlain.body)}`);
  assert.equal(connectPlain.body?.alreadyConfigured, false);
  assert.equal(connectPlain.body?.connectResult?.mode, 'plain');
  assert.deepEqual(
    (connectPlain.body?.state?.configuredScopeKeys || []).slice().sort(),
    [SCOPE_A, SCOPE_B, SCOPE_G].sort(),
    'configuredScopeKeys must immediately include gamma and retain alpha/beta'
  );
  assert.deepEqual(
    (connectPlain.body?.state?.config?.repos || []).map((r) => r.scopeKey).sort(),
    [SCOPE_A, SCOPE_B, SCOPE_G].sort(),
    'state.config.repos must immediately include gamma and retain alpha/beta'
  );

  // 3. Re-connecting existing repo returns alreadyConfigured=true and keeps all repos.
  const connectExisting = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_connect_repo', params: { repo: 'acme/gamma' } },
    })
  );
  assert.equal(connectExisting.body?.ok, true);
  assert.equal(connectExisting.body?.alreadyConfigured, true);
  assert.equal(connectExisting.body?.connectResult?.mode, 'existing');
  assert.deepEqual(
    (connectExisting.body?.state?.configuredScopeKeys || []).slice().sort(),
    [SCOPE_A, SCOPE_B, SCOPE_G].sort()
  );

  // 4. Connecting factory repo returns imported subscriptions and preserves all 4 repos.
  const connectFactory = parseToolPayload(
    await mcp.rpc('tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_connect_repo', params: { repo: 'acme/delta', localPath: '/tmp/strip-factory-local' } },
    })
  );
  assert.equal(connectFactory.body?.ok, true, `ui_connect_repo (factory) failed: ${JSON.stringify(connectFactory.body)}`);
  assert.equal(connectFactory.body?.alreadyConfigured, false);
  assert.equal(connectFactory.body?.connectResult?.mode, 'factory');
  assert.deepEqual(
    (connectFactory.body?.state?.configuredScopeKeys || []).slice().sort(),
    [SCOPE_A, SCOPE_B, SCOPE_D, SCOPE_G].sort()
  );
  assert.equal(connectFactory.body?.state?.scope?.scopeKey, SCOPE_D);
  assert.ok((connectFactory.body?.state?.config?.subscriptions || []).length >= 2, 'factory repo state must include imported subscriptions');

  // 5. Thin Client performed zero local gh invocations and zero local DB/config writes.
  assert.equal(thinGh.readCalls().length, 0, 'Thin Client must never invoke local gh');
  assert.equal(fs.existsSync(path.join(thinDir, 'dispatch.db')), false, 'Thin Client must never create local dispatch.db');
  const diskAfter = JSON.parse(fs.readFileSync(thinCfgPath, 'utf8'));
  assert.equal(diskAfter.dispatchEnabled, true);
  assert.equal(diskAfter.pollIntervalSec, 5);
  assert.equal(diskAfter.repos?.[0]?.repo, 'stale/ghost');
});

test('issue #337: offline, PEER_REVOKED, and HTTP error passthrough (401/400/409/504 GH_TIMEOUT != CONTROL_OFFLINE)', async (t) => {
  const mods = await loadClusterModules();
  const writesMod = await import(urlFor('src/server/thin-client-writes.mjs'));
  const center = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-337-err-center-'));
  const client = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-337-err-client-'));
  const tlsCert = mods.identityMod.createSelfSignedTlsCert({
    privKeyPem: center.privKeyPem,
    pubKeyPem: center.pubKeyPem,
    nodeId: center.nodeId,
    extraIps: ['127.0.0.1'],
  });
  const SCOPE_A = 'github.com|default|acme/alpha';

  // 1. Offline Thin Client MCP returns CONTROL_OFFLINE for both actions with zero local gh calls.
  const offlineDir = makeTmpDir(t, 'gtd-337-offline-');
  const offlineGh = createGhStub337(t, offlineDir, 'offline-gh');
  const offIdDir = path.join(offlineDir, 'identity');
  fs.mkdirSync(offIdDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(offIdDir, 'node.key'), client.privKeyPem, { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(path.join(offIdDir, 'node.pub'), client.pubKeyPem, { encoding: 'utf8', mode: 0o644 });
  fs.writeFileSync(
    path.join(offlineDir, 'config.json'),
    JSON.stringify({
      version: 3,
      controlClient: { discoveryMode: 'manual', manualUrl: 'https://127.0.0.1:1', expectedPubKeyFp: center.pubKeyFp, registryUrl: '' },
    }),
    'utf8'
  );
  const offlineMcp = startMcpStdioClient(t, {
    dataDir: offlineDir,
    extraEnv: {
      ...createCleanConvEnv(),
      GITHUB_TASK_DISPATCH_GH_BIN: offlineGh.stubPath,
      GH_STUB_SCENARIO_FILE: offlineGh.scenarioFile,
    },
  });
  await offlineMcp.init();
  for (const [action, params] of [
    ['ui_list_github_repos', {}],
    ['ui_connect_repo', { repo: 'acme/gamma' }],
  ]) {
    const res = parseToolPayload(await offlineMcp.rpc('tools/call', { name: 'ui_action', arguments: { action, params } }));
    assert.equal(res.body?.ok, false, `${action} offline must fail`);
    assert.equal(res.body?.code, 'CONTROL_OFFLINE', `${action} offline code`);
    assert.equal(res.body?.errorCode, 'CONTROL_OFFLINE', `${action} offline errorCode`);
  }
  assert.equal(offlineGh.readCalls().length, 0, 'Offline Thin Client must never fall back to local gh');

  // 2. Mock HTTPS server verifies outbound local-field stripping and exact HTTP non-200 error passthrough.
  let nextResp = { status: 200, body: { ok: true, proto: 1, repos: [] } };
  const receivedRequests = [];
  const mockSrv = https.createServer({ key: center.privKeyPem, cert: tlsCert.certPem }, async (req, res) => {
    const url = new URL(req.url, 'https://127.0.0.1');
    if (url.pathname === '/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, centerNodeId: center.nodeId, controlEpoch: 2 }));
      return;
    }
    if (url.pathname === '/v1/clients/heartbeat') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, runtime: { nodeId: client.nodeId, hostId: 'custom.337' } }));
      return;
    }
    if (url.pathname === '/v1/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': ok\n\n');
      return;
    }
    if (url.pathname === '/v1/state') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        proto: 1,
        centerNodeId: center.nodeId,
        controlEpoch: 2,
        saltEpoch: 1,
        instanceBootId: 'boot-337-err',
        hostRuntimes: [],
        directoryHash: 'hash-err-1',
        configuredScopeKeys: [SCOPE_A],
        repos: [{ id: 'ra', scopeKey: SCOPE_A, repo: 'acme/alpha', enabled: true }],
        scope: null,
      }));
      return;
    }
    if (url.pathname === '/v1/github/repos' || url.pathname === '/v1/repos/connect') {
      const body = await readHttpsJsonBody(req);
      receivedRequests.push({ path: url.pathname, body });
      res.writeHead(nextResp.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(nextResp.body));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
  const mockUrl = `https://127.0.0.1:${mockSrv.address().port}`;
  t.after(() => {
    mockSrv.closeAllConnections?.();
    return new Promise((resolve) => mockSrv.close(() => resolve()));
  });

  const cc = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp },
    hostAdapter: makeCustomHostAdapter('custom.337'),
    eventMode: 'sse',
    heartbeatIntervalMs: 60_000,
  });
  t.after(() => cc.stop());
  await cc.start();

  assert.equal(typeof cc.listGithubRepos, 'function', 'control-client must expose listGithubRepos');
  assert.equal(typeof cc.connectRepo, 'function', 'control-client must expose connectRepo');

  // Verify local fields are stripped before wire transmission.
  const localExtras = {
    localPath: '/tmp/l',
    workspacePath: '/tmp/w',
    hostPaths: { a: '/tmp/h' },
    factoryConfigPath: 'factory/config.json',
    hostProjectId: 'hp-1',
    projectId: 'p-1',
  };
  await cc.listGithubRepos({ accountId: 'acct-a', repo: 'acme/alpha', scopeKey: SCOPE_A, limit: 20, ...localExtras });
  nextResp = {
    status: 200,
    body: {
      ok: true,
      proto: 1,
      alreadyConfigured: true,
      connectResult: { mode: 'existing', repo: { scopeKey: SCOPE_A, repo: 'acme/alpha' }, importedSubscriptions: [], syncResult: null, syncError: '', factoryProbeError: '' },
      directoryHash: 'hash-err-1',
      directory: { directoryHash: 'hash-err-1', configuredScopeKeys: [SCOPE_A], repos: [{ id: 'ra', scopeKey: SCOPE_A, repo: 'acme/alpha', enabled: true }] },
      scope: { scopeKey: SCOPE_A, subscriptions: [], tasks: [], occupancies: [] },
      controlEpoch: 2,
    },
  };
  await cc.connectRepo({ repo: 'acme/alpha', githubAccountId: 'acct-a', scopeKey: SCOPE_A, ...localExtras });
  assert.equal(receivedRequests.length, 2);
  for (const field of Object.keys(localExtras)) {
    assert.equal(Object.prototype.hasOwnProperty.call(receivedRequests[0].body, field), false, `/v1/github/repos leaked ${field}`);
    assert.equal(Object.prototype.hasOwnProperty.call(receivedRequests[1].body, field), false, `/v1/repos/connect leaked ${field}`);
  }
  assert.deepEqual(receivedRequests[0].body, { accountId: 'acct-a', repo: 'acme/alpha', scopeKey: SCOPE_A, limit: 20 });

  // Verify exact error passthrough via handleThinClientUiAction (including PEER_REVOKED and 504 GH_TIMEOUT != CONTROL_OFFLINE).
  const cfg = { version: 3, controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp } };
  const errorCases = [
    { action: 'ui_list_github_repos', params: {}, status: 403, code: 'PEER_REVOKED', error: '节点已被撤销' },
    { action: 'ui_connect_repo', params: { repo: 'acme/gamma' }, status: 403, code: 'PEER_REVOKED', error: '节点已被撤销' },
    { action: 'ui_list_github_repos', params: {}, status: 401, code: 'github_account_auth_failed', error: 'GitHub 账号认证失败' },
    { action: 'ui_list_github_repos', params: { accountId: 'missing' }, status: 400, code: 'GITHUB_ACCOUNT_NOT_FOUND', error: '未找到指定 GitHub 账号' },
    { action: 'ui_connect_repo', params: { repo: 'acme/alpha' }, status: 409, code: 'REPO_ACCOUNT_AMBIGUOUS', error: '仓库存在多个账号绑定，请指定账号' },
    { action: 'ui_list_github_repos', params: {}, status: 504, code: 'GH_TIMEOUT', error: 'GitHub 查询超时' },
    { action: 'ui_connect_repo', params: { repo: 'acme/gamma' }, status: 504, code: 'GH_TIMEOUT', error: '远程接入探测超时' },
    { action: 'ui_connect_repo', params: { repo: 'acme/gamma' }, status: 400, code: 'LOCAL_PATH_FORBIDDEN', error: '禁止传入本地路径' },
  ];
  for (const ec of errorCases) {
    nextResp = { status: ec.status, body: { ok: false, code: ec.code, errorCode: ec.code, error: ec.error } };
    const toolRes = parseToolPayload({
      result: await writesMod.handleThinClientUiAction({
        action: ec.action,
        args: { action: ec.action, params: ec.params },
        extra: {},
        cfg,
        hostAdapter: makeCustomHostAdapter('custom.337'),
        getActiveThinClient: () => cc,
      }),
    });
    assert.equal(toolRes.body?.ok, false, `${ec.action} ${ec.status} ${ec.code} must fail`);
    assert.equal(toolRes.body?.code, ec.code, `${ec.action} ${ec.status} must preserve ${ec.code}`);
    assert.equal(toolRes.body?.errorCode, ec.code, `${ec.action} ${ec.status} must preserve errorCode ${ec.code}`);
    assert.equal(toolRes.body?.error, ec.error, `${ec.action} ${ec.status} must preserve message`);
    if (ec.code === 'GH_TIMEOUT') {
      assert.notEqual(toolRes.body?.code, 'CONTROL_OFFLINE', '504 GH_TIMEOUT must NOT be disguised as CONTROL_OFFLINE');
    }
  }
});

test('issue #337: per-request timeout keeps DEFAULT_WRITE_TIMEOUT_MS=10000 while listGithubRepos & connectRepo survive short writeTimeoutMs', async (t) => {
  const mods = await loadClusterModules();
  const mutationsMod = await import(urlFor('src/client/control-client-mutations.mjs'));
  assert.equal(mutationsMod.DEFAULT_WRITE_TIMEOUT_MS, 10_000, 'Global DEFAULT_WRITE_TIMEOUT_MS must stay 10_000ms');

  const center = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-337-to-center-'));
  const client = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-337-to-client-'));
  const tlsCert = mods.identityMod.createSelfSignedTlsCert({
    privKeyPem: center.privKeyPem,
    pubKeyPem: center.pubKeyPem,
    nodeId: center.nodeId,
    extraIps: ['127.0.0.1'],
  });
  const SCOPE_A = 'github.com|default|acme/alpha';

  const mockSrv = https.createServer({ key: center.privKeyPem, cert: tlsCert.certPem }, (req, res) => {
    const url = new URL(req.url, 'https://127.0.0.1');
    if (url.pathname === '/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, centerNodeId: center.nodeId, controlEpoch: 2 }));
      return;
    }
    if (url.pathname === '/v1/clients/heartbeat') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, runtime: { nodeId: client.nodeId, hostId: 'custom.337' } }));
      return;
    }
    if (url.pathname === '/v1/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': ok\n\n');
      return;
    }
    if (url.pathname === '/v1/state') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, proto: 1, centerNodeId: center.nodeId, controlEpoch: 2, saltEpoch: 1, instanceBootId: 'boot-337-to',
        hostRuntimes: [], directoryHash: 'hash-to-1', configuredScopeKeys: [SCOPE_A],
        repos: [{ id: 'ra', scopeKey: SCOPE_A, repo: 'acme/alpha', enabled: true }], scope: null,
      }));
      return;
    }
    if (url.pathname === '/v1/subscriptions/save' || url.pathname === '/v1/github/repos' || url.pathname === '/v1/repos/connect') {
      const timer = setTimeout(() => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (url.pathname === '/v1/github/repos') {
          res.end(JSON.stringify({ ok: true, proto: 1, repos: [{ nameWithOwner: 'acme/gamma', description: '', isPrivate: false, updatedAt: '' }] }));
        } else if (url.pathname === '/v1/repos/connect') {
          res.end(JSON.stringify({
            ok: true, proto: 1, alreadyConfigured: true,
            connectResult: { mode: 'existing', repo: { scopeKey: SCOPE_A, repo: 'acme/alpha' }, importedSubscriptions: [], syncResult: null, syncError: '', factoryProbeError: '' },
            directoryHash: 'hash-to-1',
            directory: { directoryHash: 'hash-to-1', configuredScopeKeys: [SCOPE_A], repos: [{ id: 'ra', scopeKey: SCOPE_A, repo: 'acme/alpha', enabled: true }] },
            scope: { scopeKey: SCOPE_A, subscriptions: [], tasks: [], occupancies: [] },
            controlEpoch: 2,
          }));
        } else {
          res.end(JSON.stringify({ ok: true, proto: 1, scopeKey: SCOPE_A, scope: { scopeKey: SCOPE_A, subscriptions: [] }, controlEpoch: 2 }));
        }
      }, 260);
      res.on('close', () => clearTimeout(timer));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
  const mockUrl = `https://127.0.0.1:${mockSrv.address().port}`;
  t.after(() => {
    mockSrv.closeAllConnections?.();
    return new Promise((resolve) => mockSrv.close(() => resolve()));
  });

  const cc = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp },
    hostAdapter: makeCustomHostAdapter('custom.337'),
    eventMode: 'sse',
    writeTimeoutMs: 120,
    heartbeatIntervalMs: 60_000,
  });
  t.after(() => cc.stop());
  await cc.start();

  assert.equal(typeof cc.listGithubRepos, 'function', 'control-client must expose listGithubRepos');
  assert.equal(typeof cc.connectRepo, 'function', 'control-client must expose connectRepo');

  await assert.rejects(
    () => cc.saveSubscription({ subscription: { scopeKey: SCOPE_A, repo: 'acme/alpha', unit: 'Worker-1', role: 'worker' } }),
    (err) => err?.code === 'CONTROL_OFFLINE',
    'fast write saveSubscription must still time out at writeTimeoutMs (120ms)'
  );

  const listRes = await cc.listGithubRepos({});
  assert.equal(listRes.ok, true, 'listGithubRepos must survive short writeTimeoutMs via per-request timeoutMs');
  const connectRes = await cc.connectRepo({ repo: 'acme/alpha' });
  assert.equal(connectRes.ok, true, 'connectRepo must survive short writeTimeoutMs via per-request timeoutMs');
});

test('issue #337: atomic bare directory commit blocks late stale bare GET /v1/state rollback and ignores malformed directory', async (t) => {
  const mods = await loadClusterModules();
  const center = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-337-race-center-'));
  const client = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-337-race-client-'));
  const tlsCert = mods.identityMod.createSelfSignedTlsCert({
    privKeyPem: center.privKeyPem,
    pubKeyPem: center.pubKeyPem,
    nodeId: center.nodeId,
    extraIps: ['127.0.0.1'],
  });
  const SCOPE_A = 'github.com|default|acme/alpha';
  const SCOPE_B = 'github.com|default|acme/beta';
  const SCOPE_G = 'github.com|default|acme/gamma';
  const REPO_A = { id: 'ra', scopeKey: SCOPE_A, repo: 'acme/alpha', enabled: true };
  const REPO_B = { id: 'rb', scopeKey: SCOPE_B, repo: 'acme/beta', enabled: true };
  const REPO_G = { id: 'rg', scopeKey: SCOPE_G, repo: 'acme/gamma', enabled: true };

  let scopedHash = 'hash-v1';
  let holdNextBare = false;
  let releaseHeldBare = null;
  let connectCount = 0;

  const mockSrv = https.createServer({ key: center.privKeyPem, cert: tlsCert.certPem }, (req, res) => {
    const url = new URL(req.url, 'https://127.0.0.1');
    if (url.pathname === '/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, centerNodeId: center.nodeId, controlEpoch: 2 }));
      return;
    }
    if (url.pathname === '/v1/clients/heartbeat') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, runtime: { nodeId: client.nodeId, hostId: 'custom.337' } }));
      return;
    }
    if (url.pathname === '/v1/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': ok\n\n');
      return;
    }
    if (url.pathname === '/v1/state') {
      const sk = url.searchParams.get('scopeKey') || '';
      if (!sk && holdNextBare) {
        holdNextBare = false;
        releaseHeldBare = () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true, proto: 1, centerNodeId: center.nodeId, controlEpoch: 2, saltEpoch: 1, instanceBootId: 'boot-337-race',
            hostRuntimes: [], directoryHash: 'hash-v2-stale',
            configuredScopeKeys: [SCOPE_A, SCOPE_B],
            repos: [REPO_A, REPO_B],
            scope: null,
          }));
        };
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, proto: 1, centerNodeId: center.nodeId, controlEpoch: 2, saltEpoch: 1, instanceBootId: 'boot-337-race',
        hostRuntimes: [],
        directoryHash: scopedHash,
        configuredScopeKeys: sk ? [sk] : [SCOPE_A, SCOPE_B],
        repos: sk ? [REPO_A] : [REPO_A, REPO_B],
        scope: sk ? { scopeKey: sk, subscriptions: [], tasks: [], occupancies: [] } : null,
      }));
      return;
    }
    if (url.pathname === '/v1/repos/connect') {
      connectCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (connectCount === 1) {
        res.end(JSON.stringify({
          ok: true,
          proto: 1,
          alreadyConfigured: false,
          connectResult: { mode: 'plain', repo: REPO_G, importedSubscriptions: [], syncResult: null, syncError: '', factoryProbeError: '' },
          directoryHash: 'hash-v3-gamma',
          directory: {
            directoryHash: 'hash-v3-gamma',
            configuredScopeKeys: [SCOPE_A, SCOPE_B, SCOPE_G],
            repos: [REPO_A, REPO_B, REPO_G],
          },
          scope: { scopeKey: SCOPE_G, subscriptions: [], tasks: [], occupancies: [] },
          controlEpoch: 2,
        }));
        return;
      }
      // Second call returns malformed directory (missing arrays) -> must NOT wipe existing [alpha, beta, gamma].
      res.end(JSON.stringify({
        ok: true,
        proto: 1,
        alreadyConfigured: true,
        connectResult: { mode: 'existing', repo: REPO_G, importedSubscriptions: [], syncResult: null, syncError: '', factoryProbeError: '' },
        directoryHash: 'hash-v3-gamma',
        directory: { directoryHash: 'hash-bad', repos: 'not-an-array' },
        scope: { scopeKey: SCOPE_G, subscriptions: [], tasks: [], occupancies: [] },
        controlEpoch: 2,
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
  const mockUrl = `https://127.0.0.1:${mockSrv.address().port}`;
  t.after(() => {
    mockSrv.closeAllConnections?.();
    return new Promise((resolve) => mockSrv.close(() => resolve()));
  });

  const cc = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp },
    hostAdapter: makeCustomHostAdapter('custom.337'),
    eventMode: 'sse',
    heartbeatIntervalMs: 60_000,
  });
  t.after(() => cc.stop());
  await cc.start();
  await cc.fetchScopeState(SCOPE_A);
  assert.deepEqual(cc.getState().configuredScopeKeys.slice().sort(), [SCOPE_A, SCOPE_B].sort());
  assert.equal(typeof cc.connectRepo, 'function', 'control-client must expose connectRepo');

  // Trigger held stale bare GET /v1/state.
  scopedHash = 'hash-v2-stale';
  holdNextBare = true;
  const staleFetchPromise = cc.fetchScopeState(SCOPE_A);
  await waitForCondition(() => typeof releaseHeldBare === 'function');

  // While stale bare GET is in-flight, connectRepo commits complete directory [alpha, beta, gamma].
  await cc.connectRepo({ repo: 'acme/gamma' });
  assert.equal(cc.getState().directoryHash, 'hash-v3-gamma');
  assert.deepEqual(cc.getState().configuredScopeKeys.slice().sort(), [SCOPE_A, SCOPE_B, SCOPE_G].sort());
  assert.deepEqual(cc.getState().config.repos.map((r) => r.scopeKey).sort(), [SCOPE_A, SCOPE_B, SCOPE_G].sort());

  // Release delayed stale bare GET -> must NOT roll back directoryHash or repos.
  const finishStaleBare = releaseHeldBare;
  releaseHeldBare = null;
  finishStaleBare();
  await staleFetchPromise;

  assert.equal(cc.getState().directoryHash, 'hash-v3-gamma', 'delayed stale bare GET must NOT roll back directoryHash');
  assert.deepEqual(cc.getState().configuredScopeKeys.slice().sort(), [SCOPE_A, SCOPE_B, SCOPE_G].sort(), 'delayed stale bare GET must NOT roll back configuredScopeKeys');
  assert.deepEqual(cc.getState().config.repos.map((r) => r.scopeKey).sort(), [SCOPE_A, SCOPE_B, SCOPE_G].sort(), 'delayed stale bare GET must NOT roll back repos');

  // Malformed directory payload must be ignored without wiping existing bare directory.
  await cc.connectRepo({ repo: 'acme/gamma' });
  assert.equal(cc.getState().directoryHash, 'hash-v3-gamma');
  assert.deepEqual(cc.getState().configuredScopeKeys.slice().sort(), [SCOPE_A, SCOPE_B, SCOPE_G].sort());
  assert.deepEqual(cc.getState().config.repos.map((r) => r.scopeKey).sort(), [SCOPE_A, SCOPE_B, SCOPE_G].sort());
});

test('issue #337: commitThinClientScopeSnapshot rejects scope=null and ui_connect_repo falls back to res.scope across scope_updated SSE race', async (t) => {
  const runtimeMod = await import(urlFor('src/server/thin-client-runtime.mjs'));
  const writesMod = await import(urlFor('src/server/thin-client-writes.mjs'));
  t.after(() => runtimeMod.invalidateScopeSnapshotCache(''));

  const SCOPE_A = 'github.com|default|acme/alpha';
  const SCOPE_G = 'github.com|default|acme/gamma';
  const REPO_A = { id: 'ra', scopeKey: SCOPE_A, repo: 'acme/alpha', enabled: true };
  const REPO_G = { id: 'rg', scopeKey: SCOPE_G, repo: 'acme/gamma', enabled: true };
  const importedSub = { id: 'sub:g:ctrl', scopeKey: SCOPE_G, repo: 'acme/gamma', unit: 'Control', role: 'control', enabled: true };

  // 1. commitThinClientScopeSnapshot must ignore snapshot with scope == null.
  runtimeMod.invalidateScopeSnapshotCache('');
  runtimeMod.commitThinClientScopeSnapshot(SCOPE_G, { activeScopeKey: SCOPE_G, scope: null, config: { subscriptions: [] } });
  assert.equal(runtimeMod.hasCachedScopeSnapshot(SCOPE_G), false, 'scope: null snapshot must not be cached');

  runtimeMod.commitThinClientScopeSnapshot(SCOPE_G, {
    activeScopeKey: SCOPE_G,
    scope: { scopeKey: SCOPE_G, subscriptions: [importedSub] },
    config: { subscriptions: [importedSub] },
  });
  assert.equal(runtimeMod.hasCachedScopeSnapshot(SCOPE_G), true);
  runtimeMod.commitThinClientScopeSnapshot(SCOPE_G, { activeScopeKey: SCOPE_G, scope: null, config: { subscriptions: [] } });
  assert.equal(runtimeMod.hasCachedScopeSnapshot(SCOPE_G), true, 'scope: null snapshot must not evict an existing valid snapshot');

  // 2. ui_connect_repo SSE race: scope_updated arrives between connectRepo returning and buildMutationUiState.
  runtimeMod.invalidateScopeSnapshotCache('');
  const raceDirectory = {
    directoryHash: 'hash-race-g',
    configuredScopeKeys: [SCOPE_A, SCOPE_G],
    repos: [REPO_A, REPO_G],
    dispatchEnabled: false,
    pollIntervalSec: 60,
    channelPollIntervalSec: 3,
    githubAccounts: [],
    channelAccounts: [],
  };
  const fakeResScope = {
    scopeKey: SCOPE_G,
    subscriptions: [importedSub],
    tasks: [],
    occupancies: [],
  };
  const fakeClient = {
    getState: () => ({
      connectionState: 'online',
      directory: raceDirectory,
      configuredScopeKeys: [SCOPE_A, SCOPE_G],
      config: { repos: [REPO_A, REPO_G], subscriptions: [] },
      scope: null,
      hostRuntimes: [],
    }),
    getScopeSnapshot: (sk) => ({
      connectionState: 'online',
      activeScopeKey: sk,
      scopeKey: sk,
      directory: raceDirectory,
      configuredScopeKeys: [SCOPE_A, SCOPE_G],
      config: { repos: [REPO_A, REPO_G], subscriptions: [] },
      // Simulate scope_updated SSE clearing scopeCache before buildMutationUiState reads it.
      scope: null,
      hostRuntimes: [],
    }),
    connectRepo: async () => ({
      ok: true,
      proto: 1,
      alreadyConfigured: false,
      connectResult: {
        mode: 'factory',
        repo: REPO_G,
        importedSubscriptions: [importedSub],
        syncResult: null,
        syncError: '',
        factoryProbeError: '',
      },
      directoryHash: 'hash-race-g',
      directory: raceDirectory,
      scope: fakeResScope,
      controlEpoch: 2,
    }),
  };

  const toolRes = parseToolPayload({
    result: await writesMod.handleThinClientUiAction({
      action: 'ui_connect_repo',
      args: { action: 'ui_connect_repo', params: { repo: 'acme/gamma', localPath: '/tmp/strip-me' } },
      extra: {},
      cfg: { version: 3, controlClient: { discoveryMode: 'manual', manualUrl: 'https://127.0.0.1:1', expectedPubKeyFp: TEST_FAKE_FP } },
      hostAdapter: makeCustomHostAdapter('custom.337'),
      getActiveThinClient: () => fakeClient,
    }),
  });
  assert.equal(toolRes.body?.ok, true, `ui_connect_repo failed: ${JSON.stringify(toolRes.body)}`);
  assert.equal(toolRes.body?.alreadyConfigured, false);
  assert.equal(toolRes.body?.connectResult?.mode, 'factory');
  assert.equal(toolRes.body?.state?.scope?.scopeKey, SCOPE_G, 'ui_connect_repo must fall back to res.scope when SSE clears scope cache');
  assert.equal(toolRes.body?.state?.config?.subscriptions?.[0]?.id, 'sub:g:ctrl', 'returned state must retain factory subscriptions across SSE race');
  assert.deepEqual(
    (toolRes.body?.state?.configuredScopeKeys || []).slice().sort(),
    [SCOPE_A, SCOPE_G].sort()
  );
});

test('issue #376 unit: control-client-headers validates/normalizes 5 guard fields, isFencedResyncReason, consumeSseStream resyncData, and snapshot conflict clone', async (t) => {
  const { PassThrough } = await import('node:stream');
  const headersMod = await import(urlFor('src/client/control-client-headers.mjs'));
  const stateMod = await import(urlFor('src/client/control-client-state.mjs'));
  const centerNodeId = 'node:1111222233334444';
  const syntheticPem = '-----BEGIN PRIVATE KEY-----\nMIIFakeKeyMaterialForRedLightTestOnly\n-----END PRIVATE KEY-----';
  const syntheticToken = 'ghp_' + 'Z'.repeat(38);
  const syntheticSlackToken = 'xoxb-' + '1234567890';
  const fakePosixPath = path.join('/Users', 'fake-dev', 'secret-dir', 'node.key');

  // 1. Initial client state defaults for all 5 guard fields
  const initial = headersMod.createInitialClientState(centerNodeId);
  assert.equal(initial.clusterRole, 'center');
  assert.equal(initial.maxKnownEpoch, 0);
  assert.equal(initial.fencedReason, '');
  assert.equal(initial.conflict, null);
  assert.equal(initial.fencedAt, null);

  // 2. isFencedResyncReason matches trimmed lowercased fenced reasons only
  assert.equal(typeof headersMod.isFencedResyncReason, 'function', 'control-client-headers must export isFencedResyncReason');
  for (const r of ['fenced_standby', ' FENCED_STANDBY ', 'split_brain_conflict', 'Split_Brain_Conflict', 'control_fenced', '\tCONTROL_FENCED\n']) {
    assert.equal(headersMod.isFencedResyncReason(r), true, `expected fenced reason: ${JSON.stringify(r)}`);
  }
  for (const r of ['salt_epoch_changed', 'stale_control_epoch', 'boot_changed', 'seq_gap', '', '   ', null, undefined, 123, {}]) {
    assert.equal(headersMod.isFencedResyncReason(r), false, `expected non-fenced reason: ${JSON.stringify(r)}`);
  }

  // 3. Pre-check priority: identity/epoch errors must throw before guard-field validation
  assert.throws(
    () => headersMod.validateStateHeaderPayload(
      { centerNodeId: 'node:9999888877776666', controlEpoch: 2, clusterRole: 'BAD_ROLE', maxKnownEpoch: -5 },
      { cleanCenterNodeId: centerNodeId, currentControlEpoch: 1 }
    ),
    (err) => err?.code === 'CENTER_NODE_MISMATCH'
  );
  assert.throws(
    () => headersMod.validateStateHeaderPayload(
      { centerNodeId, centerHostId: 'BAD HOST!', controlEpoch: 2, clusterRole: 'BAD_ROLE', maxKnownEpoch: 'x' },
      { cleanCenterNodeId: centerNodeId, currentControlEpoch: 1 }
    ),
    (err) => err?.code === 'INVALID_CENTER_HOST_ID'
  );
  assert.throws(
    () => headersMod.validateStateHeaderPayload(
      { centerNodeId, controlEpoch: 0, clusterRole: 'BAD_ROLE', maxKnownEpoch: null },
      { cleanCenterNodeId: centerNodeId, currentControlEpoch: 1 }
    ),
    (err) => err?.code === 'INVALID_CONTROL_EPOCH'
  );
  assert.throws(
    () => headersMod.validateStateHeaderPayload(
      { centerNodeId, controlEpoch: 3, clusterRole: 'BAD_ROLE', maxKnownEpoch: false },
      { cleanCenterNodeId: centerNodeId, currentControlEpoch: 5 }
    ),
    (err) => err?.code === 'CONTROL_EPOCH_ROLLBACK'
  );

  // 4. Omitted fields remain undefined (legacy Center & partial mutation compatibility)
  const omitted = headersMod.validateStateHeaderPayload(
    { centerNodeId, controlEpoch: 4 },
    { cleanCenterNodeId: centerNodeId, currentControlEpoch: 4 }
  );
  assert.equal(omitted.clusterRole, undefined);
  assert.equal(omitted.maxKnownEpoch, undefined);
  assert.equal(omitted.fencedReason, undefined);
  assert.equal(omitted.conflict, undefined);
  assert.equal(omitted.fencedAt, undefined);

  // 5. Strict fail-closed validation on invalid explicit clusterRole / maxKnownEpoch
  for (const badRole of [null, '', '   ', 123, false, {}, [], 'CENTER', 'FENCED_STANDBY', 'standby']) {
    assert.throws(
      () => headersMod.validateStateHeaderPayload(
        { centerNodeId, controlEpoch: 4, clusterRole: badRole },
        { cleanCenterNodeId: centerNodeId, currentControlEpoch: 4 }
      ),
      (err) => err?.code === 'INVALID_CLUSTER_ROLE',
      `expected INVALID_CLUSTER_ROLE for ${JSON.stringify(badRole)}`
    );
  }
  for (const badMax of [null, '', false, true, [], {}, -1, 1.5, NaN, Infinity, -Infinity, '5']) {
    assert.throws(
      () => headersMod.validateStateHeaderPayload(
        { centerNodeId, controlEpoch: 4, clusterRole: 'center', maxKnownEpoch: badMax },
        { cleanCenterNodeId: centerNodeId, currentControlEpoch: 4 }
      ),
      (err) => err?.code === 'INVALID_MAX_KNOWN_EPOCH',
      `expected INVALID_MAX_KNOWN_EPOCH for ${String(badMax)}`
    );
  }
  assert.equal(
    headersMod.validateStateHeaderPayload(
      { centerNodeId, controlEpoch: 4, clusterRole: 'center', maxKnownEpoch: 0 },
      { cleanCenterNodeId: centerNodeId, currentControlEpoch: 4 }
    ).maxKnownEpoch,
    0
  );

  // 6. Sanitization & normalization of fencedReason, conflict (with NaN detectedAt), and fencedAt
  const validPayload = {
    centerNodeId,
    controlEpoch: 5,
    clusterRole: 'fenced_standby',
    maxKnownEpoch: 8,
    fencedReason: `HIGHER_EPOCH ${syntheticToken} ${fakePosixPath}`,
    conflict: {
      reason: `HIGHER_EPOCH ${syntheticPem} ${syntheticSlackToken}`,
      source: `beacon ${fakePosixPath}`,
      localEpoch: 5,
      remoteEpoch: 8,
      extraSecretField: 'MUST_DROP',
    },
    fencedAt: 1798626000000,
  };
  const v1 = headersMod.validateStateHeaderPayload(validPayload, { cleanCenterNodeId: centerNodeId, currentControlEpoch: 5 });
  const v2 = headersMod.validateStateHeaderPayload(validPayload, { cleanCenterNodeId: centerNodeId, currentControlEpoch: 5 });
  assert.equal(v1.clusterRole, 'fenced_standby');
  assert.equal(v1.maxKnownEpoch, 8);
  assert.equal(v1.fencedAt, 1798626000000);
  assert.equal(v1.fencedReason.includes(syntheticToken), false);
  assert.equal(v1.fencedReason.includes(fakePosixPath), false);
  assert.equal(v1.conflict.detectedAt, undefined, 'must pass NaN so omitted detectedAt is never fabricated');
  assert.equal(v1.conflict.extraSecretField, undefined);
  assert.equal(v1.conflict.reason.includes('BEGIN PRIVATE KEY'), false);
  assert.equal(v1.conflict.reason.includes(syntheticSlackToken), false);
  assert.equal(v1.conflict.source.includes(fakePosixPath), false);
  assert.deepEqual(v1.conflict, v2.conflict, 'repeated validation must stay deterministic');

  for (const badConflict of [{}, [], 'text', 42, null]) {
    const res = headersMod.validateStateHeaderPayload(
      { centerNodeId, controlEpoch: 5, clusterRole: 'fenced_standby', conflict: badConflict },
      { cleanCenterNodeId: centerNodeId, currentControlEpoch: 5 }
    );
    assert.equal(res.conflict, null, `expected null conflict for ${JSON.stringify(badConflict)}`);
  }
  for (const badTs of [0, -100, NaN, Infinity, -Infinity, '1798626000000', null, false]) {
    const res = headersMod.validateStateHeaderPayload(
      { centerNodeId, controlEpoch: 5, clusterRole: 'fenced_standby', fencedAt: badTs },
      { cleanCenterNodeId: centerNodeId, currentControlEpoch: 5 }
    );
    assert.equal(res.fencedAt, null, `expected null fencedAt for ${String(badTs)}`);
  }

  // 7. applyValidatedStateHeader: fenced update, partial omitted preservation, explicit nulls, and center recovery reset
  const st = headersMod.createInitialClientState(centerNodeId);
  headersMod.applyValidatedStateHeader(st, v1);
  assert.equal(st.clusterRole, 'fenced_standby');
  assert.equal(st.maxKnownEpoch, 8);
  assert.ok(st.fencedReason.includes('HIGHER_EPOCH'));
  assert.ok(st.conflict && st.conflict.remoteEpoch === 8);
  assert.equal(st.fencedAt, 1798626000000);

  // Pre-check error must NOT contaminate state
  assert.throws(() => {
    const h = headersMod.validateStateHeaderPayload(
      { centerNodeId: 'node:0000111122223333', controlEpoch: 9, clusterRole: 'center', maxKnownEpoch: 9 },
      { cleanCenterNodeId: centerNodeId, currentControlEpoch: st.controlEpoch }
    );
    headersMod.applyValidatedStateHeader(st, h);
  }, (err) => err?.code === 'CENTER_NODE_MISMATCH');
  assert.equal(st.clusterRole, 'fenced_standby');
  assert.equal(st.maxKnownEpoch, 8);

  // Omitted clusterRole (partial mutation response) must NEVER clear or overwrite existing 5 guard fields
  const partialHeader = headersMod.validateStateHeaderPayload(
    { centerNodeId, controlEpoch: 5, fencedReason: '', conflict: null, fencedAt: null, maxKnownEpoch: 5 },
    { cleanCenterNodeId: centerNodeId, currentControlEpoch: 5 }
  );
  headersMod.applyValidatedStateHeader(st, partialHeader);
  assert.equal(st.clusterRole, 'fenced_standby');
  assert.equal(st.maxKnownEpoch, 8);
  assert.ok(st.fencedReason.includes('HIGHER_EPOCH'));
  assert.ok(st.conflict !== null);
  assert.equal(st.fencedAt, 1798626000000);

  // Non-center response with explicit nulls clears those fields and floors maxKnownEpoch >= controlEpoch
  const fencedLower = headersMod.validateStateHeaderPayload(
    { centerNodeId, controlEpoch: 6, clusterRole: 'split_brain_conflict', maxKnownEpoch: 3, fencedReason: '', conflict: null, fencedAt: null },
    { cleanCenterNodeId: centerNodeId, currentControlEpoch: 5 }
  );
  headersMod.applyValidatedStateHeader(st, fencedLower);
  assert.equal(st.clusterRole, 'split_brain_conflict');
  assert.equal(st.maxKnownEpoch, 6, 'maxKnownEpoch must not drop below controlEpoch');
  assert.equal(st.fencedReason, '');
  assert.equal(st.conflict, null);
  assert.equal(st.fencedAt, null);

  // Same-epoch recovery to 'center' MUST reset maxKnownEpoch (not Math.max with old high value 10)
  st.clusterRole = 'fenced_standby';
  st.maxKnownEpoch = 10;
  st.fencedReason = 'HIGHER_EPOCH';
  st.conflict = { reason: 'HIGHER_EPOCH', localEpoch: 6, remoteEpoch: 10 };
  st.fencedAt = 1798626000000;
  const sameEpochRecovery = headersMod.validateStateHeaderPayload(
    { centerNodeId, controlEpoch: 6, clusterRole: 'center', maxKnownEpoch: 6, fencedReason: 'STALE', conflict: { reason: 'STALE' }, fencedAt: 999 },
    { cleanCenterNodeId: centerNodeId, currentControlEpoch: 6 }
  );
  headersMod.applyValidatedStateHeader(st, sameEpochRecovery);
  assert.equal(st.clusterRole, 'center');
  assert.equal(st.maxKnownEpoch, 6, 'same-epoch recovery must unlock maxKnownEpoch from old 10 back to 6');
  assert.equal(st.fencedReason, '');
  assert.equal(st.conflict, null);
  assert.equal(st.fencedAt, null);

  // Recovery with omitted maxKnownEpoch resets to srvEpoch
  st.clusterRole = 'fenced_standby';
  st.maxKnownEpoch = 12;
  const omittedMaxRecovery = headersMod.validateStateHeaderPayload(
    { centerNodeId, controlEpoch: 6, clusterRole: 'center' },
    { cleanCenterNodeId: centerNodeId, currentControlEpoch: 6 }
  );
  headersMod.applyValidatedStateHeader(st, omittedMaxRecovery);
  assert.equal(st.maxKnownEpoch, 6);

  // 8. validateHealthPayload must not project unauthenticated clusterRole/maxKnownEpoch/conflict/fencedAt
  const healthRes = headersMod.validateHealthPayload(
    { status: 200, body: { ok: true, centerNodeId, controlEpoch: 6, clusterRole: 'fenced_standby', maxKnownEpoch: 99, conflict: { reason: 'FAKE' }, fencedAt: 123 } },
    { cleanCenterNodeId: centerNodeId, currentControlEpoch: 6, activeEpoch: 6 }
  );
  assert.equal(healthRes.nextActiveEpoch, 6);
  assert.equal('clusterRole' in healthRes, false);

  // 9. consumeSseStream returns { needsResync, resyncData }
  const resyncStream = new PassThrough();
  const resyncPromise = stateMod.consumeSseStream({
    handle: { stream: resyncStream, destroy: () => resyncStream.destroy() },
    getControlEpoch: () => 5,
    isAlive: () => true,
    onSeq: () => {},
    onEvent: async () => {},
  });
  resyncStream.write('event: resync\ndata: {"reason":"control_fenced","latestSeq":7,"controlEpoch":5}\n\n');
  const resyncResult = await resyncPromise;
  assert.equal(resyncResult.needsResync, true);
  assert.deepEqual(resyncResult.resyncData, { reason: 'control_fenced', latestSeq: 7, controlEpoch: 5 });

  const cleanStream = new PassThrough();
  const cleanPromise = stateMod.consumeSseStream({
    handle: { stream: cleanStream, destroy: () => cleanStream.destroy() },
    getControlEpoch: () => 5,
    isAlive: () => true,
    onSeq: () => {},
    onEvent: async () => {},
  });
  cleanStream.end(': keepalive\n\n');
  const cleanResult = await cleanPromise;
  assert.equal(cleanResult.needsResync, false);
  assert.equal(cleanResult.resyncData ?? null, null);

  // 10. buildClientSnapshotState shallow-clones state.conflict
  const internalState = { ...headersMod.createInitialClientState(centerNodeId), conflict: { reason: 'HIGHER_EPOCH', remoteEpoch: 9 } };
  const snap = stateMod.buildClientSnapshotState({
    state: internalState,
    directory: stateMod.createInitialDirectoryState(),
    scope: null,
    activeScopeKey: '',
  });
  assert.notEqual(snap.conflict, internalState.conflict, 'snapshot conflict must be shallow-cloned');
  snap.conflict.reason = 'MUTATED';
  assert.equal(internalState.conflict.reason, 'HIGHER_EPOCH');
  void t;
});

test('issue #376 control-client: fenced resync backoff (SSE initial, mid-stream kick, poll), same-epoch recovery, guard invalidation transitions, enterOffline & stop cancellation', async (t) => {
  const mods = await loadClusterModules();
  const center = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-376-center-'));
  const client = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-376-client-'));
  const tlsCert = mods.identityMod.createSelfSignedTlsCert({
    privKeyPem: center.privKeyPem,
    pubKeyPem: center.pubKeyPem,
    nodeId: center.nodeId,
    extraIps: ['127.0.0.1'],
  });

  let serverGuard = {
    controlEpoch: 5,
    clusterRole: 'fenced_standby',
    maxKnownEpoch: 8,
    fencedReason: 'HIGHER_EPOCH',
    conflict: { reason: 'HIGHER_EPOCH', localEpoch: 5, remoteEpoch: 8, detectedAt: 1798626000000 },
    fencedAt: 1798626000000,
  };
  let heartbeatStatus = 200;
  let pollResyncPending = false;
  let openSseRes = null;
  let requestLog = [];
  const server = https.createServer({ key: center.privKeyPem, cert: tlsCert.certPem }, (req, res) => {
    const url = new URL(req.url, 'https://127.0.0.1');
    requestLog.push(`${req.method} ${url.pathname}${url.searchParams.get('mode') ? `?mode=${url.searchParams.get('mode')}` : ''}`);
    if (url.pathname === '/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, centerNodeId: center.nodeId, controlEpoch: serverGuard.controlEpoch }));
      return;
    }
    if (url.pathname === '/v1/clients/heartbeat') {
      res.writeHead(heartbeatStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(
        heartbeatStatus === 200
          ? { ok: true, proto: 1, runtime: { nodeId: client.nodeId, hostId: 'custom.376' } }
          : { ok: false, code: 'HEARTBEAT_FAILED', error: 'simulated heartbeat failure' }
      ));
      return;
    }
    if (url.pathname === '/v1/state') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        proto: 1,
        centerNodeId: center.nodeId,
        controlEpoch: serverGuard.controlEpoch,
        saltEpoch: 1,
        instanceBootId: 'boot-376',
        hostRuntimes: [],
        directoryHash: 'hash-376',
        configuredScopeKeys: [],
        repos: [],
        scope: null,
        clusterRole: serverGuard.clusterRole,
        maxKnownEpoch: serverGuard.maxKnownEpoch,
        fencedReason: serverGuard.fencedReason,
        conflict: serverGuard.conflict,
        fencedAt: serverGuard.fencedAt,
      }));
      return;
    }
    if (url.pathname === '/v1/events') {
      const mode = url.searchParams.get('mode');
      if (mode === 'poll') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (pollResyncPending) {
          pollResyncPending = false;
          res.end(JSON.stringify({ ok: true, resync: true, reason: serverGuard.clusterRole, latestSeq: 4, controlEpoch: serverGuard.controlEpoch, events: [] }));
        } else {
          res.end(JSON.stringify({ ok: true, resync: false, latestSeq: 4, events: [] }));
        }
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (serverGuard.clusterRole !== 'center') {
        res.write(`event: resync\ndata: ${JSON.stringify({ reason: serverGuard.clusterRole, latestSeq: 2, controlEpoch: serverGuard.controlEpoch })}\n\n`);
        res.end();
        return;
      }
      openSseRes = res;
      res.write(': ok\n\n');
      req.on('close', () => { if (openSseRes === res) openSseRes = null; });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const mockUrl = `https://127.0.0.1:${server.address().port}`;
  t.after(() => {
    openSseRes?.end?.();
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(() => resolve()));
  });

  // Scenario A: SSE initial fenced resync -> 1000 -> 2000 -> 5000 -> 15000 backoff, transition-only invalidation, conflict clone, same-epoch recovery
  const schedA = createFakeScheduler();
  const guardInvalidationsA = [];
  const resyncEventsA = [];
  const ccA = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp },
    hostAdapter: makeCustomHostAdapter('custom.376'),
    eventMode: 'sse',
    heartbeatIntervalMs: 30_000,
    scheduleFn: schedA.scheduleFn,
    clearScheduleFn: schedA.clearScheduleFn,
    randomFn: () => 0.5,
    onStateInvalidated: (evt) => {
      if (evt?.type === 'cluster_guard') guardInvalidationsA.push(evt);
    },
  });
  t.after(() => ccA.stop());
  ccA.subscribeEvents((evt) => { if (evt?.type === 'resync') resyncEventsA.push(evt); });

  const findPendingBackoff = (sched) => sched.timers.find((x) => !x.cancelled && !x.fired && x.delayMs < 30_000);
  await ccA.start();
  await waitForCondition(() => Boolean(findPendingBackoff(schedA)));
  assert.equal(ccA.getState().clusterRole, 'fenced_standby');
  assert.equal(ccA.getState().maxKnownEpoch, 8);
  assert.equal(ccA.getState().fencedReason, 'HIGHER_EPOCH');
  assert.equal(ccA.getState().fencedAt, 1798626000000);
  assert.equal(resyncEventsA.length, 0, 'fenced resync must NOT wake event listeners with resync');
  assert.equal(guardInvalidationsA.length, 1, 'center -> fenced_standby must emit 1 cluster_guard invalidation');
  assert.deepEqual(guardInvalidationsA[0], { type: 'cluster_guard', scopeKey: '' });

  // Mutating getState().conflict must not pollute internal state
  const snapA = ccA.getState();
  snapA.conflict.reason = 'MUTATED';
  assert.equal(ccA.getState().conflict.reason, 'HIGHER_EPOCH');

  const delaysSeen = [];
  const waitAndFlushBackoff = async (expectedDelay) => {
    const tmr = await waitForCondition(() => findPendingBackoff(schedA));
    assert.equal(tmr.delayMs, expectedDelay, `expected fenced backoff delay ${expectedDelay}ms`);
    delaysSeen.push(tmr.delayMs);
    requestLog = [];
    tmr.fired = true;
    await tmr.fn();
  };

  await waitAndFlushBackoff(1000);
  assert.equal(requestLog.includes('GET /v1/health'), true, 'waking from fenced backoff must verify /v1/health');
  assert.equal(requestLog.includes('GET /v1/state'), true, 'waking from fenced backoff must pull /v1/state');
  assert.equal(guardInvalidationsA.length, 1, 'identical fenced_standby pull must NOT spam cluster_guard invalidation');
  assert.equal(resyncEventsA.length, 0);

  // Switch to split_brain_conflict -> emits transition invalidation
  serverGuard = {
    controlEpoch: 5,
    clusterRole: 'split_brain_conflict',
    maxKnownEpoch: 9,
    fencedReason: 'SPLIT_BRAIN_CONFLICT',
    conflict: { reason: 'SPLIT_BRAIN_CONFLICT', localEpoch: 5, remoteEpoch: 5, detectedAt: 1798626001000 },
    fencedAt: 1798626001000,
  };
  await waitAndFlushBackoff(2000);
  assert.equal(ccA.getState().clusterRole, 'split_brain_conflict');
  assert.equal(guardInvalidationsA.length, 2, 'fenced_standby -> split_brain_conflict must emit cluster_guard invalidation');
  assert.equal(resyncEventsA.length, 0);

  await waitAndFlushBackoff(5000);
  assert.equal(resyncEventsA.length, 0);

  // Recover at the SAME controlEpoch=5 -> waking must call /v1/health + /v1/state and unlock maxKnownEpoch back to 5
  serverGuard = { controlEpoch: 5, clusterRole: 'center', maxKnownEpoch: 5, fencedReason: '', conflict: null, fencedAt: null };
  await waitAndFlushBackoff(15000);
  assert.deepEqual(delaysSeen, [1000, 2000, 5000, 15000]);
  await waitForCondition(() => ccA.getState().clusterRole === 'center' && resyncEventsA.length === 1);
  assert.equal(ccA.getState().maxKnownEpoch, 5);
  assert.equal(ccA.getState().fencedReason, '');
  assert.equal(ccA.getState().conflict, null);
  assert.equal(ccA.getState().fencedAt, null);
  assert.equal(guardInvalidationsA.length, 3, 'split_brain_conflict -> center must emit cluster_guard invalidation');

  // Scenario B: Mid-stream kick (`control_fenced`) resets backoff to 1000ms, enterOffline cancels timer and preserves 5 guard fields
  await waitForCondition(() => Boolean(openSseRes));
  serverGuard = {
    controlEpoch: 5,
    clusterRole: 'fenced_standby',
    maxKnownEpoch: 9,
    fencedReason: 'HIGHER_EPOCH',
    conflict: { reason: 'HIGHER_EPOCH', localEpoch: 5, remoteEpoch: 9, detectedAt: 1798626002000 },
    fencedAt: 1798626002000,
  };
  openSseRes.write(`event: resync\ndata: ${JSON.stringify({ reason: 'control_fenced', latestSeq: 3, controlEpoch: 5 })}\n\n`);
  openSseRes.end();
  const midBackoff = await waitForCondition(() => findPendingBackoff(schedA));
  assert.equal(midBackoff.delayMs, 1000, 'fencedBackoffAttempt must reset to 0 after recovery');
  assert.equal(ccA.getState().clusterRole, 'fenced_standby');
  assert.equal(ccA.getState().maxKnownEpoch, 9);
  assert.equal(resyncEventsA.length, 1, 'mid-stream control_fenced must NOT emit resync while fenced');

  // Trigger enterOffline via heartbeat failure while fenced backoff timer is pending
  heartbeatStatus = 500;
  const hbTimer = schedA.timers.find((x) => !x.cancelled && !x.fired && x.delayMs === 30_000);
  assert.ok(hbTimer, 'expected pending heartbeat timer');
  hbTimer.fired = true;
  await hbTimer.fn();
  assert.equal(midBackoff.cancelled, true, 'enterOffline must cancel pending fenced backoff timer');
  assert.equal(ccA.getState().connectionState, 'control_offline');
  assert.equal(ccA.getState().clusterRole, 'fenced_standby', 'enterOffline must preserve last-known clusterRole');
  assert.equal(ccA.getState().maxKnownEpoch, 9);
  assert.equal(ccA.getState().fencedReason, 'HIGHER_EPOCH');
  assert.equal(ccA.getState().fencedAt, 1798626002000);
  assert.ok(ccA.getState().conflict && ccA.getState().conflict.remoteEpoch === 9);
  ccA.stop();

  // Scenario C: Poll mode fenced resync + stop() cancellation
  heartbeatStatus = 200;
  serverGuard = {
    controlEpoch: 5,
    clusterRole: 'fenced_standby',
    maxKnownEpoch: 11,
    fencedReason: 'HIGHER_EPOCH',
    conflict: { reason: 'HIGHER_EPOCH', localEpoch: 5, remoteEpoch: 11 },
    fencedAt: 1798626003000,
  };
  pollResyncPending = true;
  const schedC = createFakeScheduler();
  const resyncEventsC = [];
  const ccC = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp },
    hostAdapter: makeCustomHostAdapter('custom.376'),
    eventMode: 'poll',
    pollTimeoutMs: 0,
    heartbeatIntervalMs: 30_000,
    scheduleFn: schedC.scheduleFn,
    clearScheduleFn: schedC.clearScheduleFn,
    randomFn: () => 0.5,
  });
  t.after(() => ccC.stop());
  ccC.subscribeEvents((evt) => { if (evt?.type === 'resync') resyncEventsC.push(evt); });

  await ccC.start();
  const pollBackoff = await waitForCondition(() => findPendingBackoff(schedC));
  assert.equal(pollBackoff.delayMs, 1000);
  assert.equal(ccC.getState().clusterRole, 'fenced_standby');
  assert.equal(ccC.getState().maxKnownEpoch, 11);
  assert.equal(resyncEventsC.length, 0);

  requestLog = [];
  ccC.stop();
  assert.equal(pollBackoff.cancelled, true, 'stop() must cancel pending fenced backoff timer');
  assert.equal(requestLog.length, 0);
});

test('issue #376 control-client rework: omitted clusterRole fenced resync avoids tight loop & Poll 409 CONTROL_FENCED/SPLIT_BRAIN_CONFLICT pull guard & backoff', async (t) => {
  const mods = await loadClusterModules();
  const center = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-376-rw-center-'));
  const client = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-376-rw-client-'));
  const tlsCert = mods.identityMod.createSelfSignedTlsCert({
    privKeyPem: center.privKeyPem,
    pubKeyPem: center.pubKeyPem,
    nodeId: center.nodeId,
    extraIps: ['127.0.0.1'],
  });

  let stateMode = 'omit_role';
  let serverGuard = { controlEpoch: 5, clusterRole: 'center', maxKnownEpoch: 5, fencedReason: '', conflict: null, fencedAt: null };
  let pollQueue = [];
  let pendingPollRes = null;
  let reqLog = [];

  const server = https.createServer({ key: center.privKeyPem, cert: tlsCert.certPem }, (req, res) => {
    const url = new URL(req.url, 'https://127.0.0.1');
    const tag = `${req.method} ${url.pathname}${url.searchParams.get('mode') ? `?mode=${url.searchParams.get('mode')}` : ''}`;
    reqLog.push(tag);
    if (url.pathname === '/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, centerNodeId: center.nodeId, controlEpoch: serverGuard.controlEpoch }));
      return;
    }
    if (url.pathname === '/v1/clients/heartbeat') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, runtime: { nodeId: client.nodeId, hostId: 'custom.376' } }));
      return;
    }
    if (url.pathname === '/v1/state') {
      const payload = {
        ok: true,
        proto: 1,
        centerNodeId: center.nodeId,
        controlEpoch: serverGuard.controlEpoch,
        saltEpoch: 1,
        instanceBootId: 'boot-376-rw',
        hostRuntimes: [],
        directoryHash: 'hash-376-rw',
        configuredScopeKeys: [],
        repos: [],
        scope: null,
      };
      if (stateMode === 'full') {
        Object.assign(payload, {
          clusterRole: serverGuard.clusterRole,
          maxKnownEpoch: serverGuard.maxKnownEpoch,
          fencedReason: serverGuard.fencedReason,
          conflict: serverGuard.conflict,
          fencedAt: serverGuard.fencedAt,
        });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
      return;
    }
    if (url.pathname === '/v1/events' && url.searchParams.get('mode') === 'poll') {
      if (pollQueue.length > 0) {
        const next = pollQueue.shift();
        res.writeHead(next.status || 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(next.body));
        return;
      }
      pendingPollRes = res;
      req.on('close', () => { if (pendingPollRes === res) pendingPollRes = null; });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const mockUrl = `https://127.0.0.1:${server.address().port}`;
  t.after(() => {
    pendingPollRes?.end?.();
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(() => resolve()));
  });

  const findPendingBackoff = (sched) => sched.timers.find((x) => !x.cancelled && !x.fired && x.delayMs < 30_000);

  // Case 1: Omitted clusterRole in /v1/state + 5 queued fenced_standby resync responses must NOT tight-loop
  for (let i = 0; i < 5; i++) {
    pollQueue.push({ status: 200, body: { ok: true, resync: true, reason: 'fenced_standby', latestSeq: i + 1, controlEpoch: 5, events: [] } });
  }
  const sched1 = createFakeScheduler();
  const resyncEvents1 = [];
  const cc1 = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp },
    hostAdapter: makeCustomHostAdapter('custom.376'),
    eventMode: 'poll',
    pollTimeoutMs: 5000,
    heartbeatIntervalMs: 30_000,
    scheduleFn: sched1.scheduleFn,
    clearScheduleFn: sched1.clearScheduleFn,
    randomFn: () => 0.5,
  });
  t.after(() => cc1.stop());
  cc1.subscribeEvents((evt) => { if (evt?.type === 'resync') resyncEvents1.push(evt); });

  await cc1.start();
  const tmr1 = await waitForCondition(() => findPendingBackoff(sched1));
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(tmr1.delayMs, 1000, 'omitted clusterRole after fenced resync must still enter 1000ms backoff');
  assert.equal(cc1.getState().clusterRole, 'center', 'omitted clusterRole must preserve existing 5 guard fields');
  assert.equal(cc1.getState().maxKnownEpoch, 0);
  assert.equal(resyncEvents1.length, 0, 'must NOT notify resync (or wake worker) before center is confirmed');
  assert.equal(reqLog.filter((r) => r === 'GET /v1/events?mode=poll').length, 1, 'must NOT tight-loop /v1/events');
  assert.equal(reqLog.filter((r) => r === 'GET /v1/state').length, 2, 'must only pull initial state + 1 resync state');

  // Wake at 1000ms while /v1/state STILL omits clusterRole -> must NOT treat as confirmed recovery; steps to 2000ms
  reqLog = [];
  tmr1.fired = true;
  await tmr1.fn();
  const tmr2 = await waitForCondition(() => findPendingBackoff(sched1));
  assert.equal(tmr2.delayMs, 2000);
  assert.equal(reqLog.includes('GET /v1/health'), true);
  assert.equal(reqLog.includes('GET /v1/state'), true);
  assert.equal(resyncEvents1.length, 0, 'still unconfirmed when clusterRole omitted');

  // Wake at 2000ms with explicit clusterRole: 'center' -> confirmed recovery emits resync; also test stop() cancellation on separate client
  stateMode = 'full';
  pollQueue = [];
  tmr2.fired = true;
  await tmr2.fn();
  await waitForCondition(() => resyncEvents1.length === 1);
  assert.equal(cc1.getState().clusterRole, 'center');
  cc1.stop();

  // Verify stop() cancels backoff while clusterRole is still omitted
  stateMode = 'omit_role';
  reqLog = [];
  pollQueue = [{ status: 200, body: { ok: true, resync: true, reason: 'split_brain_conflict', latestSeq: 9, controlEpoch: 5, events: [] } }];
  const sched1b = createFakeScheduler();
  const cc1b = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp },
    hostAdapter: makeCustomHostAdapter('custom.376'),
    eventMode: 'poll',
    pollTimeoutMs: 5000,
    heartbeatIntervalMs: 30_000,
    scheduleFn: sched1b.scheduleFn,
    clearScheduleFn: sched1b.clearScheduleFn,
    randomFn: () => 0.5,
  });
  t.after(() => cc1b.stop());
  await cc1b.start();
  const cancelTmr = await waitForCondition(() => findPendingBackoff(sched1b));
  reqLog = [];
  cc1b.stop();
  assert.equal(cancelTmr.cancelled, true, 'stop() must cancel omitted-role fenced backoff timer');
  assert.equal(reqLog.length, 0);

  // Case 2: Suspended Poll receives HTTP 409 CONTROL_FENCED -> immediate pull + backoff -> recovery; then 409 SPLIT_BRAIN_CONFLICT; then 403 PEER_REVOKED offline
  stateMode = 'full';
  pollQueue = [];
  pendingPollRes = null;
  serverGuard = { controlEpoch: 5, clusterRole: 'center', maxKnownEpoch: 5, fencedReason: '', conflict: null, fencedAt: null };
  const sched2 = createFakeScheduler();
  const resyncEvents2 = [];
  const guardInv2 = [];
  const cc2 = mods.clientMod.createControlClient({
    identity: client,
    centerNodeId: center.nodeId,
    expectedPubKeyFp: center.pubKeyFp,
    controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp },
    hostAdapter: makeCustomHostAdapter('custom.376'),
    eventMode: 'poll',
    pollTimeoutMs: 5000,
    heartbeatIntervalMs: 30_000,
    scheduleFn: sched2.scheduleFn,
    clearScheduleFn: sched2.clearScheduleFn,
    randomFn: () => 0.5,
    onStateInvalidated: (evt) => { if (evt?.type === 'cluster_guard') guardInv2.push(evt); },
  });
  t.after(() => cc2.stop());
  cc2.subscribeEvents((evt) => { if (evt?.type === 'resync') resyncEvents2.push(evt); });

  await cc2.start();
  await waitForCondition(() => Boolean(pendingPollRes));
  assert.equal(cc2.getState().clusterRole, 'center');

  // Kick suspended poll with 409 CONTROL_FENCED
  serverGuard = {
    controlEpoch: 5,
    clusterRole: 'fenced_standby',
    maxKnownEpoch: 6,
    fencedReason: 'HIGHER_EPOCH',
    conflict: { reason: 'HIGHER_EPOCH', localEpoch: 5, remoteEpoch: 6, detectedAt: 1798626010000 },
    fencedAt: 1798626010000,
  };
  pendingPollRes.writeHead(409, { 'Content-Type': 'application/json' });
  pendingPollRes.end(JSON.stringify({ ok: false, code: 'CONTROL_FENCED', error: 'Control node is fenced' }));
  pendingPollRes = null;

  const poll409Tmr1 = await waitForCondition(() => findPendingBackoff(sched2));
  assert.equal(poll409Tmr1.delayMs, 1000);
  assert.equal(cc2.getState().connectionState, 'online');
  assert.equal(cc2.getState().clusterRole, 'fenced_standby');
  assert.equal(cc2.getState().maxKnownEpoch, 6);
  assert.equal(guardInv2.length, 1);
  assert.equal(resyncEvents2.length, 0);

  // Recover Center -> wakeup clears guard and emits resync
  serverGuard = { controlEpoch: 6, clusterRole: 'center', maxKnownEpoch: 6, fencedReason: '', conflict: null, fencedAt: null };
  poll409Tmr1.fired = true;
  await poll409Tmr1.fn();
  await waitForCondition(() => cc2.getState().clusterRole === 'center' && resyncEvents2.length === 1);
  assert.equal(cc2.getState().maxKnownEpoch, 6);

  // Kick next suspended poll with 409 SPLIT_BRAIN_CONFLICT
  await waitForCondition(() => Boolean(pendingPollRes));
  serverGuard = {
    controlEpoch: 6,
    clusterRole: 'split_brain_conflict',
    maxKnownEpoch: 6,
    fencedReason: 'SPLIT_BRAIN_CONFLICT',
    conflict: { reason: 'SPLIT_BRAIN_CONFLICT', localEpoch: 6, remoteEpoch: 6, detectedAt: 1798626011000 },
    fencedAt: 1798626011000,
  };
  pendingPollRes.writeHead(409, { 'Content-Type': 'application/json' });
  pendingPollRes.end(JSON.stringify({ ok: false, code: 'SPLIT_BRAIN_CONFLICT', error: 'Control node is fenced' }));
  pendingPollRes = null;

  const poll409Tmr2 = await waitForCondition(() => findPendingBackoff(sched2));
  assert.equal(poll409Tmr2.delayMs, 1000);
  assert.equal(cc2.getState().connectionState, 'online');
  assert.equal(cc2.getState().clusterRole, 'split_brain_conflict');
  assert.equal(resyncEvents2.length, 1);

  serverGuard = { controlEpoch: 7, clusterRole: 'center', maxKnownEpoch: 7, fencedReason: '', conflict: null, fencedAt: null };
  poll409Tmr2.fired = true;
  await poll409Tmr2.fn();
  await waitForCondition(() => cc2.getState().clusterRole === 'center' && resyncEvents2.length === 2);

  // Non-guard error (403 PEER_REVOKED) must still enter control_offline
  await waitForCondition(() => Boolean(pendingPollRes));
  pendingPollRes.writeHead(403, { 'Content-Type': 'application/json' });
  pendingPollRes.end(JSON.stringify({ ok: false, code: 'PEER_REVOKED', error: 'Peer revoked' }));
  pendingPollRes = null;
  await waitForCondition(() => cc2.getState().connectionState === 'control_offline');
  assert.equal(cc2.getState().offlineReason, 'PEER_REVOKED');
});

test('issue #376 control-client rework: stale verifyHealthAndEpoch cannot overwrite activeEpoch across reconnect or stop/start (backoff wakeup, first resync, control & rollback)', async (t) => {
  const mods = await loadClusterModules();
  const center = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-376-epoch-center-'));
  const client = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-376-epoch-client-'));
  const tlsCert = mods.identityMod.createSelfSignedTlsCert({
    privKeyPem: center.privKeyPem,
    pubKeyPem: center.pubKeyPem,
    nodeId: center.nodeId,
    extraIps: ['127.0.0.1'],
  });

  const parseEnvelopeEpoch = (req) => {
    const raw = req.headers['x-gtd-envelope'];
    if (typeof raw !== 'string' || !raw) return null;
    try { return Number(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')).controlEpoch || 0); }
    catch { return null; }
  };

  let serverGuard = {
    controlEpoch: 5, clusterRole: 'fenced_standby', maxKnownEpoch: 8,
    fencedReason: 'HIGHER_EPOCH', conflict: { reason: 'HIGHER_EPOCH', localEpoch: 5, remoteEpoch: 8 }, fencedAt: 1798626000000,
  };
  let heartbeatStatus = 200;
  let holdNextHealth = false;
  let pendingHealthResolve = null;
  let pollQueue = [];
  let pendingPollRes = null;
  let hbEpochs = [];
  let stateCalls = 0;

  const server = https.createServer({ key: center.privKeyPem, cert: tlsCert.certPem }, (req, res) => {
    const url = new URL(req.url, 'https://127.0.0.1');
    if (url.pathname === '/v1/health') {
      const reply = (epochSnapshot) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, proto: 1, centerNodeId: center.nodeId, controlEpoch: epochSnapshot }));
      };
      if (holdNextHealth) {
        holdNextHealth = false;
        const capturedEpoch = serverGuard.controlEpoch;
        pendingHealthResolve = () => reply(capturedEpoch);
        return;
      }
      reply(serverGuard.controlEpoch);
      return;
    }
    const signedEpoch = parseEnvelopeEpoch(req);
    if (signedEpoch !== null && signedEpoch < serverGuard.controlEpoch) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'STALE_CONTROL_EPOCH', error: `stale epoch ${signedEpoch} < ${serverGuard.controlEpoch}` }));
      return;
    }
    if (url.pathname === '/v1/clients/heartbeat') {
      hbEpochs.push(signedEpoch);
      res.writeHead(heartbeatStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(
        heartbeatStatus === 200
          ? { ok: true, proto: 1, runtime: { nodeId: client.nodeId, hostId: 'custom.376' } }
          : { ok: false, code: 'HEARTBEAT_FAILED', error: 'simulated 503' }
      ));
      return;
    }
    if (url.pathname === '/v1/state') {
      stateCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, proto: 1, centerNodeId: center.nodeId, controlEpoch: serverGuard.controlEpoch,
        saltEpoch: 1, instanceBootId: 'boot-376-epoch', hostRuntimes: [], directoryHash: 'hash-376-epoch',
        configuredScopeKeys: [], repos: [], scope: null,
        clusterRole: serverGuard.clusterRole, maxKnownEpoch: serverGuard.maxKnownEpoch,
        fencedReason: serverGuard.fencedReason, conflict: serverGuard.conflict, fencedAt: serverGuard.fencedAt,
      }));
      return;
    }
    if (url.pathname === '/v1/events' && url.searchParams.get('mode') === 'poll') {
      if (pollQueue.length > 0) {
        const next = pollQueue.shift();
        res.writeHead(next.status || 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(next.body));
        return;
      }
      pendingPollRes = res;
      req.on('close', () => { if (pendingPollRes === res) pendingPollRes = null; });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const mockUrl = `https://127.0.0.1:${server.address().port}`;
  t.after(() => {
    pendingPollRes?.end?.();
    pendingHealthResolve?.();
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(() => resolve()));
  });

  const findPendingTimer = (sched, predicate) => sched.timers.find((x) => !x.cancelled && !x.fired && predicate(x));
  const makeClient = (sched, resyncOut) => {
    const cc = mods.clientMod.createControlClient({
      identity: client,
      centerNodeId: center.nodeId,
      expectedPubKeyFp: center.pubKeyFp,
      controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp },
      hostAdapter: makeCustomHostAdapter('custom.376'),
      eventMode: 'poll',
      pollTimeoutMs: 5000,
      heartbeatIntervalMs: 30_000,
      scheduleFn: sched.scheduleFn,
      clearScheduleFn: sched.clearScheduleFn,
      randomFn: () => 0.5,
    });
    cc.subscribeEvents((evt) => { if (evt?.type === 'resync') resyncOut.push(evt); });
    return cc;
  };
  const fireTimer = async (tmr) => { tmr.fired = true; return await tmr.fn(); };

  // 1. Backoff wakeup held /v1/health (epoch 5) released AFTER heartbeat 503 + reconnect to epoch 7
  pollQueue = [{ status: 200, body: { ok: true, resync: true, reason: 'fenced_standby', latestSeq: 1, controlEpoch: 5, events: [] } }];
  const sched1 = createFakeScheduler();
  const resync1 = [];
  const cc1 = makeClient(sched1, resync1);
  t.after(() => cc1.stop());
  await cc1.start();
  const backoff1 = await waitForCondition(() => findPendingTimer(sched1, (x) => x.delayMs < 30_000));
  assert.deepEqual(hbEpochs, [5]);

  holdNextHealth = true;
  const oldWakeupPromise1 = fireTimer(backoff1);
  await waitForCondition(() => typeof pendingHealthResolve === 'function');

  // Heartbeat 503 -> control_offline -> reconnect to center epoch 7
  heartbeatStatus = 503;
  const hb503 = findPendingTimer(sched1, (x) => x.delayMs === 30_000);
  await fireTimer(hb503);
  assert.equal(cc1.getState().connectionState, 'control_offline');

  heartbeatStatus = 200;
  serverGuard = { controlEpoch: 7, clusterRole: 'center', maxKnownEpoch: 7, fencedReason: '', conflict: null, fencedAt: null };
  const recon1 = await waitForCondition(() => findPendingTimer(sched1, (x) => x.delayMs < 30_000));
  await fireTimer(recon1);
  await waitForCondition(() => cc1.getState().connectionState === 'online' && cc1.getState().controlEpoch === 7);
  const hb7a = await waitForCondition(() => findPendingTimer(sched1, (x) => x.delayMs === 30_000));
  await fireTimer(hb7a);
  assert.equal(hbEpochs.at(-1), 7);

  // Release stale epoch-5 health response -> must NOT overwrite activeEpoch, pull state, or notify resync
  const stateCallsBefore1 = stateCalls;
  const releaseHealth1 = pendingHealthResolve;
  pendingHealthResolve = null;
  releaseHealth1();
  await oldWakeupPromise1;
  assert.equal(stateCalls, stateCallsBefore1, 'stale wakeup must not issue extra /v1/state pull');
  assert.equal(resync1.length, 0, 'stale wakeup must not emit resync');

  const hb7b = await waitForCondition(() => findPendingTimer(sched1, (x) => x.delayMs === 30_000));
  await fireTimer(hb7b);
  assert.deepEqual(hbEpochs, [5, 5, 7, 7, 7], 'next heartbeat on reconnected client must still sign epoch 7');
  assert.equal(cc1.getState().connectionState, 'online');
  assert.equal(cc1.getState().controlEpoch, 7);
  cc1.stop();

  // 2. Backoff wakeup held /v1/health (epoch 5) released AFTER stop() -> start() at epoch 7
  hbEpochs = [];
  serverGuard = {
    controlEpoch: 5, clusterRole: 'fenced_standby', maxKnownEpoch: 8,
    fencedReason: 'HIGHER_EPOCH', conflict: { reason: 'HIGHER_EPOCH', localEpoch: 5, remoteEpoch: 8 }, fencedAt: 1798626000000,
  };
  pollQueue = [{ status: 200, body: { ok: true, resync: true, reason: 'fenced_standby', latestSeq: 2, controlEpoch: 5, events: [] } }];
  const sched2 = createFakeScheduler();
  const resync2 = [];
  const cc2 = makeClient(sched2, resync2);
  t.after(() => cc2.stop());
  await cc2.start();
  const backoff2 = await waitForCondition(() => findPendingTimer(sched2, (x) => x.delayMs < 30_000));

  holdNextHealth = true;
  const oldWakeupPromise2 = fireTimer(backoff2);
  await waitForCondition(() => typeof pendingHealthResolve === 'function');

  cc2.stop();
  serverGuard = { controlEpoch: 7, clusterRole: 'center', maxKnownEpoch: 7, fencedReason: '', conflict: null, fencedAt: null };
  await cc2.start();
  assert.equal(cc2.getState().connectionState, 'online');
  assert.equal(cc2.getState().controlEpoch, 7);
  assert.deepEqual(hbEpochs, [5, 7]);

  const stateCallsBefore2 = stateCalls;
  const releaseHealth2 = pendingHealthResolve;
  pendingHealthResolve = null;
  releaseHealth2();
  await oldWakeupPromise2;
  assert.equal(stateCalls, stateCallsBefore2, 'stale pre-stop wakeup must not pull /v1/state');
  assert.equal(resync2.length, 0, 'stale pre-stop wakeup must not emit resync');

  const hb2 = await waitForCondition(() => findPendingTimer(sched2, (x) => x.delayMs === 30_000));
  await fireTimer(hb2);
  assert.deepEqual(hbEpochs, [5, 7, 7], 'next heartbeat after stop/start must sign epoch 7');
  assert.equal(cc2.getState().connectionState, 'online');
  cc2.stop();

  // 3. First resync (Poll 409 CONTROL_FENCED -> resyncAndPull) held /v1/health (epoch 5) released AFTER reconnect to epoch 7
  hbEpochs = [];
  pendingPollRes = null;
  serverGuard = { controlEpoch: 5, clusterRole: 'center', maxKnownEpoch: 5, fencedReason: '', conflict: null, fencedAt: null };
  const sched3 = createFakeScheduler();
  const resync3 = [];
  const cc3 = makeClient(sched3, resync3);
  t.after(() => cc3.stop());
  await cc3.start();
  await waitForCondition(() => Boolean(pendingPollRes));

  holdNextHealth = true;
  serverGuard = {
    controlEpoch: 5, clusterRole: 'fenced_standby', maxKnownEpoch: 8,
    fencedReason: 'HIGHER_EPOCH', conflict: { reason: 'HIGHER_EPOCH', localEpoch: 5, remoteEpoch: 8 }, fencedAt: 1798626000000,
  };
  pendingPollRes.writeHead(409, { 'Content-Type': 'application/json' });
  pendingPollRes.end(JSON.stringify({ ok: false, code: 'CONTROL_FENCED', error: 'Control node is fenced' }));
  pendingPollRes = null;
  await waitForCondition(() => typeof pendingHealthResolve === 'function');

  heartbeatStatus = 503;
  const hb3Fail = findPendingTimer(sched3, (x) => x.delayMs === 30_000);
  await fireTimer(hb3Fail);
  assert.equal(cc3.getState().connectionState, 'control_offline');

  heartbeatStatus = 200;
  serverGuard = { controlEpoch: 7, clusterRole: 'center', maxKnownEpoch: 7, fencedReason: '', conflict: null, fencedAt: null };
  const recon3 = await waitForCondition(() => findPendingTimer(sched3, (x) => x.delayMs < 30_000));
  await fireTimer(recon3);
  await waitForCondition(() => cc3.getState().connectionState === 'online' && cc3.getState().controlEpoch === 7);

  const stateCallsBefore3 = stateCalls;
  const releaseHealth3 = pendingHealthResolve;
  pendingHealthResolve = null;
  releaseHealth3();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(stateCalls, stateCallsBefore3, 'stale first-resync health must not issue /v1/state pull');
  assert.equal(resync3.length, 0, 'stale first-resync health must not emit resync');

  const hb3Ok = await waitForCondition(() => findPendingTimer(sched3, (x) => x.delayMs === 30_000));
  await fireTimer(hb3Ok);
  assert.deepEqual(hbEpochs, [5, 5, 7, 7]);
  assert.equal(cc3.getState().connectionState, 'online');
  cc3.stop();

  // 4. Control case: old /v1/health completes BEFORE enterOffline + reconnect -> stays online (5 -> 5 -> 7 -> 7)
  hbEpochs = [];
  serverGuard = {
    controlEpoch: 5, clusterRole: 'fenced_standby', maxKnownEpoch: 8,
    fencedReason: 'HIGHER_EPOCH', conflict: { reason: 'HIGHER_EPOCH', localEpoch: 5, remoteEpoch: 8 }, fencedAt: 1798626000000,
  };
  pollQueue = [{ status: 200, body: { ok: true, resync: true, reason: 'fenced_standby', latestSeq: 3, controlEpoch: 5, events: [] } }];
  const sched4 = createFakeScheduler();
  const cc4 = makeClient(sched4, []);
  t.after(() => cc4.stop());
  await cc4.start();
  const backoff4 = await waitForCondition(() => findPendingTimer(sched4, (x) => x.delayMs < 30_000));
  await fireTimer(backoff4);
  heartbeatStatus = 503;
  await fireTimer(findPendingTimer(sched4, (x) => x.delayMs === 30_000));
  heartbeatStatus = 200;
  serverGuard = { controlEpoch: 7, clusterRole: 'center', maxKnownEpoch: 7, fencedReason: '', conflict: null, fencedAt: null };
  const recon4 = await waitForCondition(() => findPendingTimer(sched4, (x) => x.delayMs < 30_000));
  await fireTimer(recon4);
  await waitForCondition(() => cc4.getState().connectionState === 'online' && cc4.getState().controlEpoch === 7);
  await fireTimer(await waitForCondition(() => findPendingTimer(sched4, (x) => x.delayMs === 30_000)));
  assert.deepEqual(hbEpochs, [5, 5, 7, 7]);
  assert.equal(cc4.getState().connectionState, 'online');

  // 5. Rollback guard preserved on live connection
  const headersMod = await import(urlFor('src/client/control-client-headers.mjs'));
  let committed = 7;
  await assert.rejects(
    () => headersMod.syncHealthWithEpochGuard({
      syncFn: async () => ({ body: { ok: true, controlEpoch: 5 }, nextActiveEpoch: 5 }),
      isGuardAlive: () => true,
      getControlEpoch: () => 7,
      commitActiveEpoch: (v) => { committed = v; },
    }),
    (err) => err?.code === 'CONTROL_EPOCH_ROLLBACK'
  );
  assert.equal(committed, 7);
});

test('issue #376 thin-client-runtime: buildOfflineCachedScopeState preserves newer baseState guard fields in both directions', async (t) => {
  const mods = await loadClusterModules();
  const runtimeMod = await import(urlFor('src/server/thin-client-runtime.mjs'));
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  const prevDisableRemote = process.env.GTD_DISABLE_REMOTE_DISPATCH;
  const dataDir = makeTmpDir(t, 'gtd-376-rt-data-');
  const center = mods.identityMod.loadOrCreateNodeIdentity(makeTmpDir(t, 'gtd-376-rt-center-'));
  const client = mods.identityMod.loadOrCreateNodeIdentity(dataDir);
  void client;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dataDir;
  process.env.GTD_DISABLE_REMOTE_DISPATCH = '1';
  t.after(async () => {
    await runtimeMod.detachActiveThinClient();
    runtimeMod.invalidateScopeSnapshotCache('');
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    if (prevDisableRemote === undefined) delete process.env.GTD_DISABLE_REMOTE_DISPATCH;
    else process.env.GTD_DISABLE_REMOTE_DISPATCH = prevDisableRemote;
  });

  const tlsCert = mods.identityMod.createSelfSignedTlsCert({
    privKeyPem: center.privKeyPem,
    pubKeyPem: center.pubKeyPem,
    nodeId: center.nodeId,
    extraIps: ['127.0.0.1'],
  });
  const SCOPE_A = 'github.com|default|acme/alpha';
  let baseGuard = {
    controlEpoch: 6,
    clusterRole: 'center',
    maxKnownEpoch: 6,
    fencedReason: '',
    conflict: null,
    fencedAt: null,
  };
  let openSseRes = null;
  const mockSrv = https.createServer({ key: center.privKeyPem, cert: tlsCert.certPem }, (req, res) => {
    const url = new URL(req.url, 'https://127.0.0.1');
    if (url.pathname === '/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, centerNodeId: center.nodeId, controlEpoch: baseGuard.controlEpoch }));
      return;
    }
    if (url.pathname === '/v1/clients/heartbeat') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proto: 1, runtime: { nodeId: 'node:peer', hostId: 'custom.376' } }));
      return;
    }
    if (url.pathname === '/v1/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      openSseRes = res;
      res.write(': ok\n\n');
      req.on('close', () => { if (openSseRes === res) openSseRes = null; });
      return;
    }
    if (url.pathname === '/v1/state') {
      if (url.searchParams.get('scopeKey')) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'STATE_SYNC_FAILED', error: 'forced scope failure' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        proto: 1,
        centerNodeId: center.nodeId,
        controlEpoch: baseGuard.controlEpoch,
        saltEpoch: 1,
        instanceBootId: 'boot-376-rt',
        hostRuntimes: [],
        directoryHash: 'dir-376',
        configuredScopeKeys: [SCOPE_A],
        repos: [{ id: 'ra', scopeKey: SCOPE_A, repo: 'acme/alpha', enabled: true }],
        scope: null,
        clusterRole: baseGuard.clusterRole,
        maxKnownEpoch: baseGuard.maxKnownEpoch,
        fencedReason: baseGuard.fencedReason,
        conflict: baseGuard.conflict,
        fencedAt: baseGuard.fencedAt,
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
  const mockUrl = `https://127.0.0.1:${mockSrv.address().port}`;
  t.after(() => {
    openSseRes?.end?.();
    mockSrv.closeAllConnections?.();
    return new Promise((resolve) => mockSrv.close(() => resolve()));
  });

  const cfg = {
    version: 3,
    controlClient: { discoveryMode: 'manual', manualUrl: mockUrl, expectedPubKeyFp: center.pubKeyFp },
  };
  const adapter = makeCustomHostAdapter('custom.376');

  // Initialize activeThinClient for cfg first so subsequent commitThinClientScopeSnapshot is not wiped by detachActiveThinClient().
  await runtimeMod.resolveThinClientState(cfg, { hostAdapter: adapter });
  await waitForCondition(() => Boolean(openSseRes));

  // Direction 1: fenced cache + recovered center baseState -> MUST NOT resurrect stale fenced guard fields
  runtimeMod.commitThinClientScopeSnapshot(SCOPE_A, {
    activeScopeKey: SCOPE_A,
    scopeKey: SCOPE_A,
    scope: { scopeKey: SCOPE_A, subscriptions: [], tasks: [{ number: 42 }] },
    tasks: [{ number: 42 }],
    lastSyncedAt: 1000,
    controlEpoch: 5,
    clusterRole: 'fenced_standby',
    maxKnownEpoch: 8,
    fencedReason: 'HIGHER_EPOCH',
    conflict: { reason: 'HIGHER_EPOCH', localEpoch: 5, remoteEpoch: 8 },
    fencedAt: 1798626000000,
  });
  const res1 = await runtimeMod.resolveThinClientState(cfg, { scopeKey: SCOPE_A, hostAdapter: adapter });
  assert.equal(res1.connectionState, 'control_offline');
  assert.deepEqual(res1.tasks, [{ number: 42 }], 'must still retain cached scope tasks');
  assert.equal(res1.controlEpoch, 6);
  assert.equal(res1.clusterRole, 'center', 'recovered baseState must override stale fenced cache');
  assert.equal(res1.maxKnownEpoch, 6);
  assert.equal(res1.fencedReason, '');
  assert.equal(res1.conflict, null);
  assert.equal(res1.fencedAt, null);

  // Direction 2: recovered center cache + newer fenced baseState -> MUST NOT mask new fenced guard fields
  baseGuard = {
    controlEpoch: 7,
    clusterRole: 'fenced_standby',
    maxKnownEpoch: 9,
    fencedReason: 'HIGHER_EPOCH',
    conflict: { reason: 'HIGHER_EPOCH', localEpoch: 7, remoteEpoch: 9 },
    fencedAt: 1798626111000,
  };
  openSseRes.write(`event: resync\ndata: ${JSON.stringify({ reason: 'control_fenced', latestSeq: 2, controlEpoch: 7 })}\n\n`);
  openSseRes.end();
  await waitForCondition(() => runtimeMod.getActiveThinClient()?.getState()?.clusterRole === 'fenced_standby');
  runtimeMod.commitThinClientScopeSnapshot(SCOPE_A, {
    activeScopeKey: SCOPE_A,
    scopeKey: SCOPE_A,
    scope: { scopeKey: SCOPE_A, subscriptions: [], tasks: [{ number: 77 }] },
    tasks: [{ number: 77 }],
    lastSyncedAt: 2000,
    controlEpoch: 6,
    clusterRole: 'center',
    maxKnownEpoch: 6,
    fencedReason: '',
    conflict: null,
    fencedAt: null,
  });
  const res2 = await runtimeMod.resolveThinClientState(cfg, { scopeKey: SCOPE_A, hostAdapter: adapter });
  assert.equal(res2.connectionState, 'control_offline');
  assert.deepEqual(res2.tasks, [{ number: 77 }]);
  assert.equal(res2.controlEpoch, 7);
  assert.equal(res2.clusterRole, 'fenced_standby', 'fenced baseState must override stale center cache');
  assert.equal(res2.maxKnownEpoch, 9);
  assert.equal(res2.fencedReason, 'HIGHER_EPOCH');
  assert.deepEqual(res2.conflict, { reason: 'HIGHER_EPOCH', localEpoch: 7, remoteEpoch: 9 });
  assert.equal(res2.fencedAt, 1798626111000);
});
