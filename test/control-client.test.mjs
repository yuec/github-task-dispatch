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

const WORKTREE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const urlFor = (rel) => pathToFileURL(path.join(WORKTREE_ROOT, rel)).href;

const CONTROL_CLIENT_PATH = path.join(WORKTREE_ROOT, 'src/client/control-client.mjs');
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
    env: {
      ...process.env,
      GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
      GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN: '1',
      GITHUB_TASK_DISPATCH_DISABLE_OSASCRIPT: '1',
      GTD_NO_SIDECAR_AUTOSTART: '1',
      ...extraEnv,
    },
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
  assert.equal(fs.existsSync(CLIENT_STATE_PATH), true, 'src/server/client-state.mjs must exist');

  const clientSrc = fs.readFileSync(CONTROL_CLIENT_PATH, 'utf8');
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
  assert.equal(clientStateSrc.includes(MIDDLE_DOT), false, 'client-state.mjs contains U+00B7');

  // File-size limits and 3 prod deps ratchet.
  assert.ok(lineCount('src/server/state.mjs') <= 800, `state.mjs=${lineCount('src/server/state.mjs')} > 800`);
  assert.ok(
    lineCount('src/shared/db/migration-v8.mjs') <= 800,
    `migration-v8.mjs=${lineCount('src/shared/db/migration-v8.mjs')} > 800`
  );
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
    const flushed = await scheduler.flushNext();
    if (!flushed) break;
    await new Promise((r) => setTimeout(r, 30));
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
  const allowedSet = new Set(ALLOWED_OFFLINE_ACTIONS);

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

  const saveRes = parseToolPayload(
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
  assert.notEqual(saveRes.raw?.isError, true);
  assert.notEqual(saveRes.body?.state?.controlMode, 'thin-client');
  assert.equal(saveRes.body?.state?.config?.dispatchEnabled, true);
  assert.equal(saveRes.body?.state?.config?.controlClient?.manualUrl, '');
  assert.equal(saveRes.body?.state?.config?.controlClient?.expectedPubKeyFp, '');
  assert.equal(fs.existsSync(path.join(dataDir, 'dispatch.db')), true, 'Standalone state must initialize dispatch.db');

  const writes = fs.readFileSync(renameLogPath, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(writes.length, 1, `Expected config.json to be written exactly ONCE when switching back to standalone, got ${writes.length}`);
});
