import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createControlClient } from '../src/client/control-client.mjs';
import { createControlServer } from '../src/control/server.mjs';
import { pinnedHttpsRequest } from '../src/control/tls-pin.mjs';
import { buildClientUiState } from '../src/server/client-state.mjs';
import { signEnvelope } from '../src/shared/cluster/envelope.mjs';
import { loadOrCreateNodeIdentity } from '../src/shared/cluster/identity.mjs';
import {
  createPairingVoucher,
  redeemPairingVoucher,
  signPairingProof,
} from '../src/shared/cluster/pairing.mjs';
import { createDefaultConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';

const SCOPE_A = 'github.com|default|acme/alpha';
const SCOPE_B = 'github.com|default|acme/beta';
const CONV_B_CLI = '11111111-1111-4111-8111-111111111111';
const CONV_B_PANE = '22222222-2222-4222-8222-222222222222';
const CONV_C_PULL = '33333333-3333-4333-8333-333333333333';
const CONV_D_REMOTE = '44444444-4444-4444-8444-444444444444';

function makeTmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeDynamicAdapter({
  id,
  name,
  dispatchTransport,
  uiSurface = 'mcp-apps-sidebar',
  sidecarControl = 'panel-managed',
}) {
  const calls = [];
  const adapter = {
    id,
    name,
    capabilities: {
      dispatchTransport,
      livenessProbe: 'none',
      uiSurface,
      lifecycleHooks: 'none',
      sidecarHost: 'managed-child',
      sidecarControl,
      receiptProbe: 'none',
      replyRelay: 'none',
      sessionCleanup: 'none',
    },
    getRuntimeStatus: () => ({ found: true, available: true, bin: id }),
  };
  if (dispatchTransport === 'cli-session') {
    adapter.createSession = async (args) => {
      calls.push({ op: 'createSession', ...args });
      return { status: 'sent', detail: `${id} created session` };
    };
    adapter.sendMessage = async (args) => {
      calls.push({ op: 'sendMessage', ...args });
      return { status: 'sent', detail: `${id} sent message` };
    };
  }
  return { adapter, calls };
}

function pairNode(db, clusterId, center, peer, displayName, locality = 'local') {
  const voucher = createPairingVoucher(db.conn, {
    clusterId,
    centerNodeId: center.nodeId,
    pubKeyFp: center.pubKeyFp,
    ttlMs: 60_000,
  });
  const tsMs = Date.now();
  const nonce = `pair-${peer.nodeId.slice(5)}-${tsMs}-${Math.random().toString(36).slice(2, 8)}`;
  const sig = signPairingProof({
    voucherId: voucher.voucherId,
    centerNodeId: center.nodeId,
    nodeId: peer.nodeId,
    pubKeyFp: peer.pubKeyFp,
    tsMs,
    nonce,
    privKeyPem: peer.privKeyPem,
  });
  return redeemPairingVoucher(db.conn, {
    voucherId: voucher.voucherId,
    pairingToken: voucher.pairingToken,
    nodeId: peer.nodeId,
    pubKeyPem: peer.pubKeyPem,
    displayName,
    locality,
    tsMs,
    nonce,
    signature: sig,
  });
}

function seedPendingDispatch(
  db,
  {
    eventKey,
    scopeKey = SCOPE_A,
    repo = 'acme/alpha',
    subscriptionId = 'sub:acme__alpha:worker',
    number = 1,
    unit = 'Worker',
    slot = 'default',
    routeMode = 'pool',
    targetNodeId,
    targetHostId,
    promptPreview = 'Run isolated task',
    preOccupy = false,
    nowMs = Date.now(),
  }
) {
  db.claimDispatchEvent({
    eventKey,
    subscriptionId,
    scopeKey,
    gitHost: 'github.com',
    accountId: 'default',
    repo,
    number,
    unit,
    slot,
    routeMode,
    targetNodeId,
    targetHostId,
    promptPreview,
    nowMs,
  });
  db.updateDispatchStatus(eventKey, 'pending_pane', { detail: 'queued' }, nowMs);
  if (preOccupy) {
    db.acquireOccupancy({
      memberId: subscriptionId,
      subscriptionId,
      scopeKey,
      gitHost: 'github.com',
      accountId: 'default',
      repo,
      number,
      slot,
      conversationId: '',
      deliveryId: '',
      unit,
      nowMs,
    });
  }
}

function assertZeroDbFiles(dir, label) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const dbFiles = entries.filter((e) => /\.db(-wal|-shm)?$/i.test(e.name));
  assert.equal(
    dbFiles.length,
    0,
    `${label} must not create or share any SQLite DB file, found: ${dbFiles.map((f) => f.name).join(', ')}`
  );
}

function createManualScheduler() {
  let nextId = 1;
  const tasks = new Map();
  return {
    scheduleFn(fn, delayMs) {
      const id = nextId++;
      const entry = { id, fn, delayMs, unref() {} };
      tasks.set(id, entry);
      return entry;
    },
    clearScheduleFn(handle) {
      if (handle && typeof handle.id === 'number') {
        tasks.delete(handle.id);
      }
    },
    pendingCount() {
      return tasks.size;
    },
    async flushAll() {
      const batch = [...tasks.values()];
      tasks.clear();
      for (const item of batch) {
        await item.fn();
      }
    },
  };
}

async function waitForConnectionState(client, expected, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && client.getState().connectionState !== expected) {
    await new Promise((r) => setTimeout(r, 15));
  }
  return client.getState();
}

async function waitForCondition(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return false;
}

async function setupMultiHostCluster(t) {
  const controlDir = makeTmpDir(t, 'gtd-e2e-ctrl-');
  const clientBDir = makeTmpDir(t, 'gtd-e2e-client-b-');
  const clientCDir = makeTmpDir(t, 'gtd-e2e-client-c-');
  const clientDDir = makeTmpDir(t, 'gtd-e2e-client-d-');
  const rogueDir = makeTmpDir(t, 'gtd-e2e-rogue-');
  const revokedDir = makeTmpDir(t, 'gtd-e2e-revoked-');

  const dbPath = path.join(controlDir, 'dispatch.db');
  const configPath = path.join(controlDir, 'config.json');
  const db = new DispatchDb(dbPath);
  t.after(() => db.close());

  const cfg = createDefaultConfig();
  cfg.repos = [
    { id: 'repo-alpha', scopeKey: SCOPE_A, gitHost: 'github.com', accountId: 'default', repo: 'acme/alpha', alias: 'Alpha', localPath: '', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true },
    { id: 'repo-beta', scopeKey: SCOPE_B, gitHost: 'github.com', accountId: 'default', repo: 'acme/beta', alias: 'Beta', localPath: '', enabled: true, factoryConfigPath: '', allowSelfWakeMarkers: true },
  ];
  saveConfig(cfg, configPath);

  const center = loadOrCreateNodeIdentity(controlDir);
  const nodeB = loadOrCreateNodeIdentity(clientBDir);
  const nodeC = loadOrCreateNodeIdentity(clientCDir);
  const nodeD = loadOrCreateNodeIdentity(clientDDir);
  const rogue = loadOrCreateNodeIdentity(rogueDir);
  const revoked = loadOrCreateNodeIdentity(revokedDir);

  const clusterState = db.initOrGetClusterState({
    clusterId: 'cluster-e2e-232',
    centerNodeId: center.nodeId,
  });
  pairNode(db, clusterState.clusterId, center, nodeB, 'Local-CLI-B', 'local');
  pairNode(db, clusterState.clusterId, center, nodeC, 'Local-Pull-C', 'local');
  pairNode(db, clusterState.clusterId, center, nodeD, 'Remote-IDE-D', 'remote');
  pairNode(db, clusterState.clusterId, center, revoked, 'Revoked-Node', 'lan');
  db.revokePeerAndRotateSalt(revoked.nodeId);

  const server = await createControlServer({
    db,
    identity: center,
    clusterId: clusterState.clusterId,
    host: '127.0.0.1',
    port: 0,
    configPath,
  });
  t.after(() => server.close());

  const bHost = makeDynamicAdapter({
    id: 'cli-local',
    name: 'Local CLI Host',
    dispatchTransport: 'cli-session',
    uiSurface: 'mcp-apps-sidebar',
    sidecarControl: 'native',
  });
  const cHost = makeDynamicAdapter({
    id: 'pull-local',
    name: 'Local Pull Host',
    dispatchTransport: 'pull-only',
    uiSurface: 'mcp-apps-sidebar',
    sidecarControl: 'panel-managed',
  });
  const dHost = makeDynamicAdapter({
    id: 'remote-ide',
    name: 'Remote Dynamic IDE',
    dispatchTransport: 'cli-session',
    uiSurface: 'external-or-none',
    sidecarControl: 'external-managed',
  });

  const makeClient = (node, hostAdapter, extra = {}) =>
    createControlClient({
      identity: node,
      centerNodeId: center.nodeId,
      expectedPubKeyFp: server.pubKeyFp,
      controlClient: {
        discoveryMode: 'manual',
        manualUrl: server.url,
        expectedPubKeyFp: server.pubKeyFp,
      },
      hostAdapter,
      scopeKey: SCOPE_A,
      eventMode: 'poll',
      pollTimeoutMs: 250,
      heartbeatIntervalMs: 30_000,
      ...extra,
    });

  const schedB = createManualScheduler();
  const schedC = createManualScheduler();
  const schedD = createManualScheduler();

  const clientB = makeClient(nodeB, bHost.adapter, {
    scheduleFn: schedB.scheduleFn,
    clearScheduleFn: schedB.clearScheduleFn,
  });
  const clientC = makeClient(nodeC, cHost.adapter, {
    scheduleFn: schedC.scheduleFn,
    clearScheduleFn: schedC.clearScheduleFn,
  });
  const clientD = makeClient(nodeD, dHost.adapter, {
    scheduleFn: schedD.scheduleFn,
    clearScheduleFn: schedD.clearScheduleFn,
  });
  t.after(() => {
    clientB.stop();
    clientC.stop();
    clientD.stop();
  });

  return {
    controlDir,
    clientBDir,
    clientCDir,
    clientDDir,
    configPath,
    db,
    cfg,
    center,
    nodeB,
    nodeC,
    nodeD,
    rogue,
    revoked,
    server,
    bHost,
    cHost,
    dHost,
    clientB,
    clientC,
    clientD,
    schedB,
    schedC,
    schedD,
    makeClient,
  };
}

async function signedRequest(server, db, center, node, method, reqPath, bodyObj = undefined) {
  const rawBody =
    bodyObj === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(bodyObj), 'utf8');
  const envelope = signEnvelope({
    method,
    path: reqPath,
    rawBody,
    senderNodeId: node.nodeId,
    targetNodeId: center.nodeId,
    centerNodeId: center.nodeId,
    controlEpoch: db.getClusterState().controlEpoch,
    privKeyPem: node.privKeyPem,
  });
  return pinnedHttpsRequest({
    url: server.url,
    expectedPubKeyFp: server.pubKeyFp,
    method,
    path: reqPath,
    body: rawBody.length > 0 ? rawBody : undefined,
    envelope,
    timeoutMs: 3000,
  });
}

test('E2E: 1 Control + 3 zero-shared-DB Thin Clients collaborate with precise routing, zero cross-host/scope theft, and secret redaction', async (t) => {
  const ctx = await setupMultiHostCluster(t);
  const {
    controlDir,
    clientBDir,
    clientCDir,
    clientDDir,
    db,
    cfg,
    nodeB,
    nodeC,
    nodeD,
    bHost,
    cHost,
    dHost,
    clientB,
    clientC,
    clientD,
  } = ctx;

  const [stateB, stateC, stateD] = await Promise.all([
    clientB.start(),
    clientC.start(),
    clientD.start(),
  ]);

  assert.equal(stateB.connectionState, 'online');
  assert.equal(stateC.connectionState, 'online');
  assert.equal(stateD.connectionState, 'online');
  assert.equal(stateB.readonlySnapshot, false);
  assert.equal(stateC.readonlySnapshot, false);
  assert.equal(stateD.readonlySnapshot, false);

  // Thin Clients operate with zero shared SQLite DB files on disk.
  assertZeroDbFiles(clientBDir, 'Client B (cli-session)');
  assertZeroDbFiles(clientCDir, 'Client C (pull-only)');
  assertZeroDbFiles(clientDDir, 'Client D (remote dynamic)');

  // All 3 dynamic host runtimes appear online in Control's runtime registry and UI projection.
  const runtimesOnControl = db.listHostRuntimes({ onlineOnly: true });
  const runtimeKeys = new Set(runtimesOnControl.map((r) => `${r.nodeId}::${r.hostId}`));
  assert.ok(runtimeKeys.has(`${nodeB.nodeId}::cli-local`));
  assert.ok(runtimeKeys.has(`${nodeC.nodeId}::pull-local`));
  assert.ok(runtimeKeys.has(`${nodeD.nodeId}::remote-ide`));

  await waitForCondition(() => clientC.getState().hostRuntimes.length >= 3);
  const uiStateC = buildClientUiState({
    clientState: clientC.getState(),
    cfg,
    hostAdapter: cHost.adapter,
    currentConversationId: CONV_C_PULL,
  });
  assert.equal(uiStateC.controlMode, 'thin-client');
  assert.equal(uiStateC.controlOnline, true);
  assert.equal(uiStateC.localNodeId, nodeC.nodeId);
  assert.equal(uiStateC.connectionState, 'online');
  assert.equal(uiStateC.readonlySnapshot, false);
  assert.equal(uiStateC.config.repos.length, 2);
  assert.deepEqual(uiStateC.configuredScopeKeys.sort(), [SCOPE_A, SCOPE_B].sort());
  assert.ok(Array.isArray(uiStateC.hostRuntimes) && uiStateC.hostRuntimes.length >= 3);
  assert.ok(Array.isArray(uiStateC.availableHostAdapters));

  // Register active panes on C for SCOPE_A.
  await clientC.heartbeat({
    activePanes: [{ scopeKey: SCOPE_A, paneId: `conversation:${CONV_C_PULL}`, conversationId: CONV_C_PULL }],
  });

  // Seed 4 dispatches including fake secrets & Control local paths to confirm redaction.
  const sensitivePrompt = [
    `Inspect ${controlDir}/secret.env`,
    'api_key=FAKE_TEST_API_KEY_NOT_REAL',
    'download_url=https://files.example.invalid/private/report.pdf',
  ].join('\n');

  seedPendingDispatch(db, {
    eventKey: 'evt:b-pool',
    number: 101,
    routeMode: 'pool',
    targetNodeId: nodeB.nodeId,
    targetHostId: 'cli-local',
    promptPreview: sensitivePrompt,
    preOccupy: true,
  });
  seedPendingDispatch(db, {
    eventKey: 'evt:b-pane',
    number: 102,
    routeMode: 'active-pane',
    targetNodeId: nodeB.nodeId,
    targetHostId: 'cli-local',
    promptPreview: 'Active pane ping for B',
  });
  seedPendingDispatch(db, {
    eventKey: 'evt:c-pull',
    number: 103,
    routeMode: 'active-pane',
    targetNodeId: nodeC.nodeId,
    targetHostId: 'pull-local',
    promptPreview: sensitivePrompt,
  });
  seedPendingDispatch(db, {
    eventKey: 'evt:d-ephem',
    number: 104,
    routeMode: 'ephemeral',
    targetNodeId: nodeD.nodeId,
    targetHostId: 'remote-ide',
    promptPreview: sensitivePrompt,
  });
  seedPendingDispatch(db, {
    eventKey: 'evt:beta-scope',
    scopeKey: SCOPE_B,
    repo: 'acme/beta',
    subscriptionId: 'sub:acme__beta:worker',
    number: 201,
    routeMode: 'pool',
    targetNodeId: nodeB.nodeId,
    targetHostId: 'cli-local',
    promptPreview: 'Beta scope task',
  });

  // 1) Cross-host & cross-scope negative claims must return empty.
  const wrongHostOnC = await clientC.claimPendingDispatch({
    scopeKey: SCOPE_A,
    hostId: 'pull-local',
    conversationId: CONV_C_PULL,
    routeModes: ['pool', 'per-role', 'ephemeral'],
  });
  assert.equal(wrongHostOnC.dispatches.length, 0, 'Client C must not claim B or D CLI tasks');

  const wrongScopeOnB = await clientB.claimPendingDispatch({
    scopeKey: SCOPE_B,
    hostId: 'cli-local',
    conversationId: CONV_B_CLI,
    routeModes: ['active-pane'],
  });
  assert.equal(wrongScopeOnB.dispatches.length, 0, 'SCOPE_B active-pane claim must not steal SCOPE_A');

  // 2) Client B active-pane sidebar claim only gets evt:b-pane, never evt:b-pool.
  const bSidebarClaim = await clientB.claimPendingDispatch({
    scopeKey: SCOPE_A,
    hostId: 'cli-local',
    conversationId: CONV_B_PANE,
    routeModes: ['active-pane'],
  });
  assert.equal(bSidebarClaim.dispatches.length, 1);
  assert.equal(bSidebarClaim.dispatches[0].eventKey, 'evt:b-pane');
  const bPaneAck = await clientB.ackPendingDispatch({
    eventKey: bSidebarClaim.dispatches[0].eventKey,
    deliveryId: bSidebarClaim.dispatches[0].deliveryId,
    conversationId: CONV_B_PANE,
    hostId: 'cli-local',
    status: 'sent',
    success: true,
    detail: 'Injected into active pane',
  });
  assert.equal(bPaneAck.ok, true);

  // 3) Client B runCliDispatchOnce claims evt:b-pool, redacts secrets/paths, and updates occupancy.
  const bCliAck = await clientB.runCliDispatchOnce({
    scopeKey: SCOPE_A,
    conversationId: CONV_B_CLI,
  });
  assert.equal(bCliAck.ok, true);
  assert.equal(bCliAck.status, 'sent');
  assert.equal(bHost.calls.length, 1);
  assert.equal(bHost.calls[0].op, 'sendMessage');
  assert.equal(bHost.calls[0].prompt.includes('FAKE_TEST_API_KEY_NOT_REAL'), false);
  assert.equal(bHost.calls[0].prompt.includes(controlDir), false);
  assert.equal(bHost.calls[0].prompt.includes('files.example.invalid'), false);
  assert.ok(bHost.calls[0].prompt.includes('[REDACTED_TOKEN]'));
  assert.ok(bHost.calls[0].prompt.includes('[REDACTED_PATH]'));
  assert.ok(bHost.calls[0].prompt.includes('[REDACTED_URL]'));

  const occAfterB = db.listActiveOccupancy().find((o) => o.number === 101);
  assert.equal(occAfterB?.conversation_id, CONV_B_CLI);
  assert.ok(occAfterB?.delivery_id);

  // 4) Client C pull-only claims evt:c-pull with redacted prompt and acks with matching deliveryId.
  const cClaim = await clientC.claimPendingDispatch({
    scopeKey: SCOPE_A,
    hostId: 'pull-local',
    conversationId: CONV_C_PULL,
  });
  assert.equal(cClaim.dispatches.length, 1);
  assert.equal(cClaim.dispatches[0].eventKey, 'evt:c-pull');
  assert.equal(cClaim.dispatches[0].prompt.includes('FAKE_TEST_API_KEY_NOT_REAL'), false);
  assert.equal(cClaim.dispatches[0].prompt.includes(controlDir), false);
  const cAck = await clientC.ackPendingDispatch({
    eventKey: cClaim.dispatches[0].eventKey,
    deliveryId: cClaim.dispatches[0].deliveryId,
    conversationId: CONV_C_PULL,
    hostId: 'pull-local',
    status: 'sent',
    success: true,
    detail: 'Injected into pull-only pane',
  });
  assert.equal(cAck.ok, true);

  // 5) Client D remote dynamic host claims evt:d-ephem via createSession and acks.
  const dAck = await clientD.runCliDispatchOnce({
    scopeKey: SCOPE_A,
    conversationId: CONV_D_REMOTE,
  });
  assert.equal(dAck.ok, true);
  assert.equal(dHost.calls.length, 1);
  assert.equal(dHost.calls[0].op, 'createSession');
  assert.equal(dHost.calls[0].prompt.includes('FAKE_TEST_API_KEY_NOT_REAL'), false);

  // 6) Unstolen SCOPE_B dispatch remains pending_pane on Control.
  const betaRow = db.getDispatchByEventKey('evt:beta-scope');
  assert.equal(betaRow?.status, 'pending_pane');

  // Verify no raw clusterSalt leaks into Thin Client state snapshots.
  const clusterSalt = db.getClusterState().clusterSalt;
  assert.equal(JSON.stringify(clientB.getState()).includes(clusterSalt), false);
  assert.equal(JSON.stringify(clientC.getState()).includes(clusterSalt), false);
  assert.equal(JSON.stringify(clientD.getState()).includes(clusterSalt), false);
});

test('E2E: unpaired and revoked nodes are rejected with 401/403 across all Control endpoints', async (t) => {
  const ctx = await setupMultiHostCluster(t);
  const { server, db, center, rogue, revoked } = ctx;

  // Missing envelope -> 401.
  const unauthState = await pinnedHttpsRequest({
    url: server.url,
    expectedPubKeyFp: server.pubKeyFp,
    method: 'GET',
    path: '/v1/state',
    timeoutMs: 3000,
  });
  assert.equal(unauthState.status, 401);

  const checks = [
    ['GET', `/v1/state?scopeKey=${encodeURIComponent(SCOPE_A)}`, undefined],
    [
      'POST',
      '/v1/clients/heartbeat',
      {
        nodeId: rogue.nodeId,
        hostId: 'rogue-host',
        displayName: 'Rogue',
        dispatchTransport: 'pull-only',
        uiSurface: 'external-or-none',
        sidecarControl: 'external-managed',
        runtimeAvailable: true,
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
        status: 'online',
      },
    ],
    [
      'POST',
      '/v1/dispatches/claim',
      { scopeKey: SCOPE_A, hostId: 'rogue-host', conversationId: CONV_B_CLI },
    ],
    [
      'POST',
      '/v1/dispatches/ack',
      {
        eventKey: 'evt:none',
        deliveryId: 'deliv-none',
        hostId: 'rogue-host',
        conversationId: CONV_B_CLI,
        success: true,
      },
    ],
  ];

  for (const [method, reqPath, body] of checks) {
    const rogueRes = await signedRequest(server, db, center, rogue, method, reqPath, body);
    assert.ok(
      rogueRes.status === 401 || rogueRes.status === 403,
      `Unpaired node must be rejected on ${method} ${reqPath}, got ${rogueRes.status}`
    );
    const revokedBody =
      body && typeof body === 'object' && 'nodeId' in body ? { ...body, nodeId: revoked.nodeId } : body;
    const revokedRes = await signedRequest(server, db, center, revoked, method, reqPath, revokedBody);
    assert.ok(
      revokedRes.status === 401 || revokedRes.status === 403,
      `Revoked node must be rejected on ${method} ${reqPath}, got ${revokedRes.status}`
    );
  }
});

test('E2E: control_offline enters readonly snapshot mode and automatically recovers when Control restarts', async (t) => {
  const ctx = await setupMultiHostCluster(t);
  const { db, center, server, clientC, schedC, cfg, cHost, configPath } = ctx;
  const originalPort = server.port;

  const initial = await clientC.start();
  assert.equal(initial.connectionState, 'online');
  const firstSyncedAt = initial.lastSyncedAt;
  assert.ok(firstSyncedAt > 0);
  const onlineRuntimesCount = initial.hostRuntimes.length;
  assert.ok(onlineRuntimesCount >= 1);

  // Stop Control server and drive heartbeat failure into control_offline.
  await server.close();
  await schedC.flushAll();
  const offlineState = await waitForConnectionState(clientC, 'control_offline');
  assert.equal(offlineState.connectionState, 'control_offline');
  assert.equal(offlineState.readonlySnapshot, true);
  assert.equal(offlineState.lastSyncedAt, firstSyncedAt, 'Last synced timestamp must be preserved');
  assert.equal(
    offlineState.hostRuntimes.length,
    onlineRuntimesCount,
    'Readonly snapshot must preserve last known hostRuntimes while offline'
  );

  const uiOffline = buildClientUiState({
    clientState: offlineState,
    cfg: { ...cfg, repos: [{ scopeKey: 'github.com|default|stale/local', repo: 'stale/local', enabled: true }], dispatchEnabled: true },
    hostAdapter: cHost.adapter,
    currentConversationId: CONV_C_PULL,
  });
  assert.equal(uiOffline.connectionState, 'control_offline');
  assert.equal(uiOffline.controlOnline, false);
  assert.equal(uiOffline.readonlySnapshot, true);
  assert.equal(uiOffline.lastSyncedAt, firstSyncedAt);
  assert.equal(uiOffline.config.repos.some((r) => r.repo === 'stale/local'), false);
  assert.equal(uiOffline.config.repos.length, 2);

  // Restart Control server on the same host/port/DB/identity and flush reconnect timer.
  const restartedServer = await createControlServer({
    db,
    identity: center,
    clusterId: db.getClusterState().clusterId,
    host: '127.0.0.1',
    port: originalPort,
    configPath,
  });
  t.after(() => restartedServer.close());

  await schedC.flushAll();
  const recovered = await waitForConnectionState(clientC, 'online');
  assert.equal(recovered.connectionState, 'online');
  assert.equal(recovered.readonlySnapshot, false);
  assert.ok(recovered.lastSyncedAt >= firstSyncedAt);
  assert.equal(recovered.offlineReason, '');
});

test('E2E: Thin Client online ui_save_config updates controlClient without creating dispatch.db and preserves thin-client UI state', async (t) => {
  const ctx = await setupMultiHostCluster(t);
  const { server, center, nodeC } = ctx;

  const thinDir = makeTmpDir(t, 'gtd-thin-save-');
  const idDir = path.join(thinDir, 'identity');
  fs.mkdirSync(idDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(idDir, 'node.key'), nodeC.privKeyPem, { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(path.join(idDir, 'node.pub'), nodeC.pubKeyPem, { encoding: 'utf8', mode: 0o644 });
  const thinCfg = createDefaultConfig();
  thinCfg.controlClient = {
    discoveryMode: 'manual',
    manualUrl: server.url,
    expectedPubKeyFp: center.pubKeyFp,
    registryUrl: '',
  };
  saveConfig(thinCfg, path.join(thinDir, 'config.json'));

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve('src/server/mcp-server.mjs')],
    env: {
      ...process.env,
      GITHUB_TASK_DISPATCH_DATA_DIR: thinDir,
      GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN: '1',
      GITHUB_TASK_DISPATCH_DISABLE_OSASCRIPT: '1',
      GTD_NO_SIDECAR_AUTOSTART: '1',
    },
    stderr: 'pipe',
  });
  const mcp = new Client({ name: 'thin-save-e2e', version: '1.0.0' }, { capabilities: {} });
  await mcp.connect(transport);
  t.after(() => mcp.close().catch(() => {}));

  const saveRes = await mcp.callTool({
    name: 'ui_action',
    arguments: {
      action: 'ui_save_config',
      params: {
        controlClient: {
          discoveryMode: 'manual',
          manualUrl: `${server.url}/`,
          expectedPubKeyFp: center.pubKeyFp,
        },
      },
    },
  });
  const payload = saveRes?.structuredContent || {};
  assert.equal(payload.ok, true);
  assert.equal(payload.state?.controlMode, 'thin-client');
  assert.equal(payload.state?.connectionState, 'online');
  assert.equal(payload.state?.readonlySnapshot, false);
  assert.ok(Array.isArray(payload.state?.hostRuntimes));
  assert.equal(
    fs.existsSync(path.join(thinDir, 'dispatch.db')),
    false,
    'Thin Client ui_save_config must NEVER create local dispatch.db'
  );
  const reloaded = JSON.parse(fs.readFileSync(path.join(thinDir, 'config.json'), 'utf8'));
  assert.equal(reloaded.controlClient?.manualUrl, server.url);
});
