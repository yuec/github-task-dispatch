import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createControlEventBus } from '../src/control/events.mjs';
import { createControlServer } from '../src/control/server.mjs';
import {
  createSessionLivenessCache,
  isCenterOwnedOwner,
  resolveCenterOwnedConvScopes,
  sanitizeSessionLivenessEntries,
  selectCenterLocalConversations,
} from '../src/control/session-liveness.mjs';
import { pinnedHttpsRequest, pinnedHttpsStreamRequest } from '../src/control/tls-pin.mjs';
import { createControlHost } from '../src/sidecar/control-host.mjs';
import { signEnvelope } from '../src/shared/cluster/envelope.mjs';
import { loadOrCreateNodeIdentity } from '../src/shared/cluster/identity.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { codexAdapter } from '../src/shared/hosts/adapters/codex-adapter.mjs';

function makeTmpDir(t, prefix = 'gtd-liveness-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function signEnvelopeReq(method, reqPath, sender, center, rawBody = Buffer.alloc(0)) {
  return signEnvelope({
    senderNodeId: sender.nodeId,
    targetNodeId: center.nodeId,
    centerNodeId: center.nodeId,
    controlEpoch: 1,
    method,
    path: reqPath,
    rawBody,
    privKeyPem: sender.privKeyPem,
  });
}

function seedCluster(t) {
  const rootDir = makeTmpDir(t);
  const centerDir = path.join(rootDir, 'center');
  const clientDir = path.join(rootDir, 'client');
  const otherDir = path.join(rootDir, 'other');
  fs.mkdirSync(centerDir, { recursive: true });
  fs.mkdirSync(clientDir, { recursive: true });
  fs.mkdirSync(otherDir, { recursive: true });

  const center = loadOrCreateNodeIdentity(centerDir);
  const client = loadOrCreateNodeIdentity(clientDir);
  const other = loadOrCreateNodeIdentity(otherDir);
  const clusterId = 'cluster-liveness-test';
  const db = new DispatchDb(path.join(centerDir, 'dispatch.db'));
  t.after(() => db.close());

  db.initOrGetClusterState({ clusterId, centerNodeId: center.nodeId });
  const nowMs = Date.now();
  for (const [idx, peer] of [client, other].entries()) {
    db.conn
      .prepare(
        `INSERT INTO trusted_peers (node_id, pub_key_pem, pub_key_fp, display_name, cluster_id, locality, paired_at)
         VALUES (?, ?, ?, ?, ?, 'local', ?)`
      )
      .run(peer.nodeId, peer.pubKeyPem, peer.pubKeyFp, `Peer-${idx + 1}`, clusterId, nowMs + idx);
  }
  return { rootDir, centerDir, db, center, client, other, clusterId };
}

async function waitForCondition(pred, timeoutMs = 2500, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = pred();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return pred();
}

test('pure helpers: sanitizeSessionLivenessEntries, isCenterOwnedOwner, resolveCenterOwnedConvScopes, selectCenterLocalConversations', () => {
  const sanitized = sanitizeSessionLivenessEntries([
    {
      id: 'conv-valid-1',
      title: 'Secret Session Title',
      projectId: 'proj-secret',
      runState: 'RUN_STATE_RUNNING',
      updateTime: '2026-12-27T10:00:00Z',
      extraField: 'drop-me',
    },
    { id: 'conv-valid-1', runState: 'RUN_STATE_IDLE', updateTime: 'dup' },
    { id: 'invalid conv id with spaces', runState: 'RUN_STATE_RUNNING', title: 'Bad' },
    { conversationId: 'conv-valid-2', runState: 'RUN_STATE_IDLE', updateTime: 1700000000 },
  ]);
  assert.deepEqual(sanitized, [
    { id: 'conv-valid-1', runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-27T10:00:00Z' },
    { id: 'conv-valid-2', runState: 'RUN_STATE_IDLE', updateTime: 1700000000 },
  ]);
  assert.equal('title' in sanitized[0], false);
  assert.equal('projectId' in sanitized[0], false);

  const centerNodeId = 'node:1111222233334444';
  const remoteNodeId = 'node:aaaa222233334444';
  assert.equal(isCenterOwnedOwner('', centerNodeId), true);
  assert.equal(isCenterOwnedOwner(centerNodeId, centerNodeId), true);
  assert.equal(isCenterOwnedOwner(remoteNodeId, centerNodeId), false);
  assert.equal(isCenterOwnedOwner(remoteNodeId, ''), false);
  assert.equal(isCenterOwnedOwner('', ''), true);

  const scopeA = 'github.com|default|acme/alpha';
  const scopeB = 'github.com|default|acme/beta';
  const rawCfg = {
    subscriptions: [
      {
        id: 'sub:ctrl-legacy',
        scopeKey: scopeA,
        repo: 'acme/alpha',
        routeMode: 'per-role',
        nodeId: '',
        hostId: '',
        conversationId: 'conv-ctrl-legacy',
        enabled: true,
      },
      {
        id: 'sub:disabled',
        scopeKey: scopeA,
        repo: 'acme/alpha',
        routeMode: 'per-role',
        nodeId: centerNodeId,
        hostId: 'antigravity',
        conversationId: 'conv-disabled',
        enabled: false,
      },
      {
        id: 'sub:host-mismatch',
        scopeKey: scopeA,
        repo: 'acme/alpha',
        routeMode: 'per-role',
        nodeId: centerNodeId,
        hostId: 'codex',
        conversationId: 'conv-host-mismatch',
        enabled: true,
      },
      {
        id: 'sub:pool-a',
        scopeKey: scopeA,
        repo: 'acme/alpha',
        routeMode: 'pool',
        nodeId: '',
        hostId: 'codex',
        conversationId: 'conv-ignored-pool-parent',
        enabled: true,
        poolMembers: [
          { memberId: 'm-ok', unit: 'Worker-1', nodeId: centerNodeId, hostId: 'antigravity', conversationId: 'conv-pool-ok', enabled: true },
          { memberId: 'm-inh-bad', unit: 'Worker-2', nodeId: '', hostId: '', conversationId: 'conv-pool-inherited-codex', enabled: true },
          { memberId: 'm-dis', unit: 'Worker-3', nodeId: centerNodeId, hostId: 'antigravity', conversationId: 'conv-pool-disabled', enabled: false },
          { memberId: 'm-rem', unit: 'Worker-4', nodeId: remoteNodeId, hostId: 'antigravity', conversationId: 'conv-pool-remote', enabled: true },
        ],
      },
      {
        id: 'sub:pool-b',
        scopeKey: scopeB,
        repo: 'acme/beta',
        routeMode: 'pool',
        nodeId: '',
        hostId: '',
        enabled: true,
        poolMembers: [
          { memberId: 'mb-1', unit: 'Worker-B1', nodeId: '', hostId: '', conversationId: 'conv-b-bound', enabled: true },
          { memberId: 'mb-dis', unit: 'Worker-B2', nodeId: '', hostId: '', conversationId: 'conv-b-dis', enabled: false },
        ],
      },
    ],
  };

  const activeOccupancies = [
    // Pool occupancy matched by unit -> m-ok (center + antigravity)
    { scope_key: scopeA, subscription_id: 'sub:pool-a', member_id: '', unit: 'Worker-1', conversation_id: 'conv-occ-unit', target_node_id: '', target_host_id: '', status: 'busy' },
    // Pool occupancy whose member is disabled -> excluded
    { scope_key: scopeA, subscription_id: 'sub:pool-a', member_id: 'm-dis', unit: 'Worker-3', conversation_id: 'conv-occ-disabled-mem', target_node_id: '', target_host_id: '', status: 'busy' },
    // Disabled subscription occupancy -> excluded
    { scope_key: scopeA, subscription_id: 'sub:disabled', member_id: '', unit: 'Planner', conversation_id: 'conv-occ-disabled-sub', target_node_id: '', target_host_id: '', status: 'busy' },
    // Remote target_node_id overrides member -> excluded
    { scope_key: scopeA, subscription_id: 'sub:pool-a', member_id: 'm-ok', unit: 'Worker-1', conversation_id: 'conv-occ-remote-node', target_node_id: remoteNodeId, target_host_id: 'antigravity', status: 'busy' },
    // Host mismatch on target_host_id -> excluded
    { scope_key: scopeB, subscription_id: 'sub:pool-b', member_id: 'mb-1', unit: 'Worker-B1', conversation_id: 'conv-occ-host-bad', target_node_id: centerNodeId, target_host_id: 'codex', status: 'busy' },
    // Valid cross-repo occupancy in scopeB
    { scope_key: scopeB, subscription_id: 'sub:pool-b', member_id: '', unit: 'Worker-B1', conversation_id: 'conv-occ-b-ok', target_node_id: '', target_host_id: '', status: 'busy' },
    // Invalid conversation_id -> excluded
    { scope_key: scopeB, subscription_id: 'sub:pool-b', member_id: 'mb-1', unit: 'Worker-B1', conversation_id: 'bad conv id', target_node_id: '', target_host_id: '', status: 'busy' },
  ];

  const { convToScopes, allowedConvIds } = resolveCenterOwnedConvScopes(rawCfg, {
    centerNodeId,
    centerHostId: 'antigravity',
    activeOccupancies,
  });

  assert.deepEqual([...allowedConvIds].sort(), [
    'conv-b-bound',
    'conv-ctrl-legacy',
    'conv-occ-b-ok',
    'conv-occ-unit',
    'conv-pool-ok',
  ]);
  assert.deepEqual([...convToScopes.get('conv-ctrl-legacy')], [scopeA]);
  assert.deepEqual([...convToScopes.get('conv-occ-b-ok')], [scopeB]);
  assert.equal(allowedConvIds.has('conv-ignored-pool-parent'), false);
  assert.equal(allowedConvIds.has('conv-pool-inherited-codex'), false);
  assert.equal(allowedConvIds.has('conv-occ-disabled-mem'), false);
  assert.equal(allowedConvIds.has('conv-occ-disabled-sub'), false);

  const selected = selectCenterLocalConversations(
    [
      { id: 'conv-ctrl-legacy', title: 'Leak', projectId: 'p1', runState: 'RUN_STATE_RUNNING', updateTime: '1' },
      { id: 'conv-pool-remote', title: 'Remote', runState: 'RUN_STATE_RUNNING', updateTime: '2' },
    ],
    allowedConvIds
  );
  assert.deepEqual(selected, [{ id: 'conv-ctrl-legacy', runState: 'RUN_STATE_RUNNING', updateTime: '1' }]);
});

test('createSessionLivenessCache: short-circuit, single-flight, TTL, force refresh, timeout, maxStale, and codex background=true', async (t) => {
  const tmpDir = makeTmpDir(t);
  const cfgPath = path.join(tmpDir, 'config.json');
  const scopeA = 'github.com|default|acme/alpha';
  const scopeB = 'github.com|default|acme/beta';
  const centerNodeId = 'node:1111222233334444';
  const db = new DispatchDb(path.join(tmpDir, 'dispatch.db'));
  t.after(() => db.close());
  db.initOrGetClusterState({ clusterId: 'c1', centerNodeId });

  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      version: 3,
      repos: [
        { id: `repo:${scopeA}`, scopeKey: scopeA, repo: 'acme/alpha', enabled: true },
        { id: `repo:${scopeB}`, scopeKey: scopeB, repo: 'acme/beta', enabled: true },
      ],
      subscriptions: [
        { id: 'sub:a', scopeKey: scopeA, repo: 'acme/alpha', role: 'control', routeMode: 'per-role', nodeId: '', hostId: '', conversationId: 'conv-a', enabled: true },
        { id: 'sub:b', scopeKey: scopeB, repo: 'acme/beta', role: 'control', routeMode: 'per-role', nodeId: '', hostId: '', conversationId: 'conv-b', enabled: true },
        { id: 'sub:dis', scopeKey: scopeA, repo: 'acme/alpha', role: 'planner', routeMode: 'per-role', nodeId: '', hostId: '', conversationId: 'conv-dis', enabled: false },
      ],
    }),
    'utf8'
  );

  // 1. Short-circuit for none / DSH even if ANTIGRAVITY_LS_ADDRESS is set
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:9999';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  let dshCalls = 0;
  const dshCache = createSessionLivenessCache({
    hostAdapter: {
      id: 'deepseek-harness',
      capabilities: { livenessProbe: 'none' },
      listSessions: async () => { dshCalls += 1; return { available: true, sessions: [] }; },
    },
    configPath: cfgPath,
    db,
    centerNodeId,
    pollIntervalMs: 20,
  });
  t.after(() => dshCache.stop());
  assert.deepEqual(await dshCache.getSnapshot(), { livenessProbe: 'none', localConversations: [] });
  assert.deepEqual(dshCache.getCachedSnapshot(), { livenessProbe: 'none', localConversations: [] });
  assert.equal(dshCalls, 0);

  // Codex background=true returns available: false without spawning a child process
  const codexBgRes = await codexAdapter.listSessions({ background: true, pageSize: 100, timeoutMs: 200 });
  assert.deepEqual(codexBgRes, { available: false, sessions: [] });

  // 2. Single-flight, fixed options, TTL cache, force refresh, maxStaleMs, and slow/timeout late-return guard
  let now = 10_000;
  let listCalls = [];
  let mode = 'idle';
  let slowResolver = null;
  const transitions = [];
  const cache = createSessionLivenessCache({
    hostAdapter: {
      id: 'antigravity',
      capabilities: { livenessProbe: 'api' },
      listSessions: async (opts) => {
        listCalls.push(opts);
        if (mode === 'hang') {
          return new Promise((resolve) => { slowResolver = resolve; });
        }
        if (mode === 'throw') {
          throw new Error('LS unreachable');
        }
        if (mode === 'offline') {
          return { available: false, sessions: [] };
        }
        return {
          available: true,
          sessions: [
            { id: 'conv-a', title: 'Secret A', projectId: 'pA', runState: mode === 'busy-a' || mode === 'busy-ab' ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE', updateTime: '1' },
            { id: 'conv-b', title: 'Secret B', projectId: 'pB', runState: mode === 'busy-ab' ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE', updateTime: '2' },
            { id: 'conv-unrelated', runState: 'RUN_STATE_RUNNING', updateTime: '3' },
            { id: 'conv-dis', runState: 'RUN_STATE_RUNNING', updateTime: '4' },
          ],
        };
      },
    },
    configPath: cfgPath,
    db,
    centerNodeId,
    centerHostId: 'antigravity',
    ttlMs: 2500,
    timeoutMs: 60,
    maxStaleMs: 10_000,
    minPublishIntervalMs: 80,
    nowFn: () => now,
    onTransition: (evt) => transitions.push(evt),
  });
  t.after(() => cache.stop());

  assert.deepEqual(cache.getCachedSnapshot(), { livenessProbe: 'none', localConversations: [] });

  // Concurrent getSnapshot shares single-flight listSessions call
  const [s1, s2] = await Promise.all([cache.getSnapshot(), cache.getSnapshot()]);
  assert.equal(listCalls.length, 1);
  assert.equal(listCalls[0].background, true);
  assert.equal(listCalls[0].pageSize, 100);
  assert.equal(listCalls[0].timeoutMs, 60);
  assert.equal(s1.livenessProbe, 'api');
  assert.equal('title' in s1.localConversations[0], false);
  assert.equal('projectId' in s1.localConversations[0], false);
  assert.equal(s2.localConversations.length, 4);
  assert.equal(transitions.length, 0); // unrelated & disabled sessions do not emit

  // Within TTL (2500ms) -> cache hit
  now += 1000;
  mode = 'busy-a';
  const s3 = await cache.getSnapshot();
  assert.equal(listCalls.length, 1);
  assert.equal(s3.localConversations[0].runState, 'RUN_STATE_IDLE');

  // Force refresh bypasses TTL and detects idle -> busy transition immediately
  const s4 = await cache.refresh({ force: true });
  assert.equal(listCalls.length, 2);
  assert.equal(s4.localConversations.find((c) => c.id === 'conv-a').runState, 'RUN_STATE_RUNNING');
  assert.deepEqual(transitions, [{ scopeKeys: [scopeA], idleScopeKeys: [], cachedAvailable: true }]);

  // Cooldown window coalescing + jitter suppression:
  // Inside 80ms cooldown: scopeB becomes busy, then returns idle -> suppressed
  now += 20;
  mode = 'busy-ab';
  await cache.refresh({ force: true });
  mode = 'busy-a';
  await cache.refresh({ force: true });
  await new Promise((r) => setTimeout(r, 110));
  assert.equal(transitions.length, 1); // jitter suppressed!

  // Multi-repo simultaneous jump within cooldown coalesces into ONE sorted event at trailing edge
  now += 100;
  mode = 'busy-ab';
  await cache.refresh({ force: true }); // scopeB -> busy (immediate since >80ms elapsed)
  assert.equal(transitions.length, 2);
  assert.deepEqual(transitions[1], { scopeKeys: [scopeB], idleScopeKeys: [], cachedAvailable: true });

  now += 10;
  mode = 'idle';
  await cache.refresh({ force: true }); // scopeA & scopeB both busy -> idle inside cooldown
  assert.equal(transitions.length, 2); // still in cooldown
  await new Promise((r) => setTimeout(r, 110));
  assert.equal(transitions.length, 3);
  assert.deepEqual(transitions[2], { scopeKeys: [scopeA, scopeB], idleScopeKeys: [scopeA, scopeB], cachedAvailable: true });

  // Timeout fallback clears stale busy state & emits agent_liveness; late resolution does NOT overwrite
  now += 3000;
  mode = 'busy-a';
  await cache.refresh({ force: true }); // now conv-a is busy
  assert.equal(transitions.length, 4);
  now += 3000;
  mode = 'hang';
  let timedOutSnap;
  // Keep Node's event loop alive (especially on Node 22) while the cache's unref'd timeoutMs guard fires.
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    timedOutSnap = await cache.getSnapshot();
  } finally {
    clearTimeout(keepAlive);
  }
  assert.deepEqual(timedOutSnap, { livenessProbe: 'none', localConversations: [] });
  assert.equal(transitions.length, 5); // busy -> unknown triggered agent_liveness
  assert.deepEqual(transitions[4], { scopeKeys: [scopeA], idleScopeKeys: [], cachedAvailable: false });

  // Recover to idle while slowResolver from timed-out call resolves later with busy -> ignored
  now += 3000;
  mode = 'idle';
  const recoveredSnap = await cache.getSnapshot();
  assert.equal(recoveredSnap.livenessProbe, 'api');
  slowResolver?.({ available: true, sessions: [{ id: 'conv-a', runState: 'RUN_STATE_RUNNING', updateTime: 'stale' }] });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(cache.getCachedSnapshot().localConversations.find((c) => c.id === 'conv-a').runState, 'RUN_STATE_IDLE');

  // maxStaleMs (> 10_000ms) -> getCachedSnapshot returns none
  assert.equal(cache.getCachedSnapshot().livenessProbe, 'api');
  now += 10_001;
  assert.deepEqual(cache.getCachedSnapshot(), { livenessProbe: 'none', localConversations: [] });

  // Throw -> degrades safely
  now += 3000;
  mode = 'throw';
  assert.deepEqual(await cache.getSnapshot(), { livenessProbe: 'none', localConversations: [] });
});

test('createSessionLivenessCache: watcher gating, CONFIG_READ_ERROR resilience, and stop() in-flight guard', async (t) => {
  const tmpDir = makeTmpDir(t);
  const cfgPath = path.join(tmpDir, 'config.json');
  const scopeA = 'github.com|default|acme/alpha';
  const centerNodeId = 'node:1111222233334444';
  const db = new DispatchDb(path.join(tmpDir, 'dispatch.db'));
  t.after(() => db.close());
  db.initOrGetClusterState({ clusterId: 'c2', centerNodeId });
  fs.writeFileSync(cfgPath, '{CORRUPT_JSON', 'utf8');

  let allowPoll = false;
  let calls = 0;
  let releaseHang = null;
  let hangNext = false;
  const events = [];
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...args) => warns.push(args.join(' '));
  t.after(() => { console.warn = origWarn; });

  const cache = createSessionLivenessCache({
    hostAdapter: {
      id: 'antigravity',
      capabilities: { livenessProbe: 'api' },
      listSessions: async () => {
        calls += 1;
        if (hangNext) {
          return new Promise((resolve) => { releaseHang = resolve; });
        }
        return {
          available: true,
          sessions: [{ id: 'conv-a', runState: 'RUN_STATE_RUNNING', updateTime: '1' }],
        };
      },
    },
    configPath: cfgPath,
    db,
    centerNodeId,
    pollIntervalMs: 25,
    timeoutMs: 2000,
    minPublishIntervalMs: 0,
    shouldPollFn: () => allowPoll,
    onTransition: (e) => events.push(e),
  });
  t.after(() => cache.stop());

  // shouldPollFn() === false -> skips polling
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(calls, 0);

  // Enable polling while config is corrupt -> rate-limited console.warn, zero crash
  allowPoll = true;
  await waitForCondition(() => calls >= 2);
  assert.equal(warns.some((w) => w.includes('config read error')), true);
  assert.equal(events.length, 0);

  // Fix config -> emits transition on next poll
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      version: 3,
      repos: [{ id: `repo:${scopeA}`, scopeKey: scopeA, repo: 'acme/alpha', enabled: true }],
      subscriptions: [
        { id: 'sub:a', scopeKey: scopeA, repo: 'acme/alpha', role: 'control', routeMode: 'per-role', nodeId: '', hostId: '', conversationId: 'conv-a', enabled: true },
      ],
    }),
    'utf8'
  );
  await waitForCondition(() => events.length >= 1);
  assert.deepEqual(events[0], { scopeKeys: [scopeA], idleScopeKeys: [], cachedAvailable: true });

  // stop() while a refresh is in flight prevents late return from emitting events
  allowPoll = false;
  hangNext = true;
  const inflight = cache.refresh({ force: true });
  await waitForCondition(() => typeof releaseHang === 'function');
  cache.stop();
  const stoppedRes = await inflight;
  assert.deepEqual(stoppedRes, { livenessProbe: 'none', localConversations: [] });
  const eventsBeforeLate = events.length;
  releaseHang({ available: true, sessions: [] });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(events.length, eventsBeforeLate);
});

test('events.hasSubscribers & createControlServer: GET /v1/state projection, SSE agent_liveness, mutations cache, and fail-closed errors', async (t) => {
  const { centerDir, db, center, client, other, clusterId } = seedCluster(t);
  const scopeA = 'github.com|default|acme/alpha';
  const scopeB = 'github.com|default|acme/beta';
  const cfgPath = path.join(centerDir, 'config.json');

  const writeCfg = (ctrlConv = 'conv-center-ctrl') => {
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 3,
        repos: [
          { id: `repo:${scopeA}`, scopeKey: scopeA, repo: 'acme/alpha', enabled: true },
          { id: `repo:${scopeB}`, scopeKey: scopeB, repo: 'acme/beta', enabled: true },
        ],
        subscriptions: [
          {
            id: 'sub:alpha:control',
            scopeKey: scopeA,
            repo: 'acme/alpha',
            unit: 'Control',
            role: 'control',
            routeMode: 'per-role',
            nodeId: '',
            hostId: '',
            conversationId: ctrlConv,
            enabled: true,
          },
          {
            id: 'sub:alpha:judge',
            scopeKey: scopeA,
            repo: 'acme/alpha',
            unit: 'Judge',
            role: 'judge',
            routeMode: 'per-role',
            nodeId: other.nodeId,
            hostId: 'antigravity',
            conversationId: 'conv-remote-collision',
            enabled: true,
          },
          {
            id: 'sub:alpha:worker',
            scopeKey: scopeA,
            repo: 'acme/alpha',
            unit: 'Worker',
            role: 'worker',
            routeMode: 'pool',
            enabled: true,
            poolMembers: [
              { memberId: 'wc-1', unit: 'Worker-1', windowMode: 'bound', nodeId: '', hostId: '', conversationId: 'conv-pool-center', enabled: true },
              { memberId: 'wc-codex', unit: 'Worker-2', windowMode: 'bound', nodeId: center.nodeId, hostId: 'codex', conversationId: 'conv-pool-codex', enabled: true },
            ],
          },
          {
            id: 'sub:beta:control',
            scopeKey: scopeB,
            repo: 'acme/beta',
            unit: 'Control',
            role: 'control',
            routeMode: 'per-role',
            nodeId: center.nodeId,
            hostId: 'antigravity',
            conversationId: 'conv-beta-ctrl',
            enabled: true,
          },
        ],
      }),
      'utf8'
    );
  };
  writeCfg();

  // Verify events.hasSubscribers directly
  const bus = createControlEventBus({ centerNodeId: center.nodeId });
  assert.equal(bus.hasSubscribers(), false);
  const unsub = bus.subscribe(() => {});
  assert.equal(bus.hasSubscribers(), true);
  unsub();
  assert.equal(bus.hasSubscribers(), false);
  const unreg = bus.registerPeerSession(client.nodeId, () => {});
  assert.equal(bus.hasSubscribers(), true);
  unreg();
  assert.equal(bus.hasSubscribers(), false);

  let sessionMode = 'running';
  let probeCount = 0;
  const mockAdapter = {
    id: 'antigravity',
    capabilities: { livenessProbe: 'api' },
    listSessions: async (opts) => {
      probeCount += 1;
      assert.equal(opts.background, true);
      assert.equal(opts.pageSize, 100);
      if (sessionMode === 'offline') return { available: false, sessions: [] };
      return {
        available: true,
        sessions: [
          {
            id: 'conv-center-ctrl',
            title: 'SECRET_CTRL_TITLE',
            projectId: 'SECRET_PROJ_ID',
            runState: sessionMode === 'running' ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE',
            updateTime: '2026-12-27T12:00:00Z',
          },
          {
            id: 'conv-pool-center',
            title: 'SECRET_POOL_TITLE',
            runState: sessionMode === 'running' ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE',
            updateTime: '2026-12-27T12:00:00Z',
          },
          // Should be ignored due to non-center owner or non-center hostId
          { id: 'conv-remote-collision', runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-27T12:00:00Z' },
          { id: 'conv-pool-codex', runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-27T12:00:00Z' },
          { id: 'conv-unrelated-chat', title: 'SECRET_USER_CHAT', runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-27T12:00:00Z' },
        ],
      };
    },
  };

  // Use a controllable liveness instance with short intervals for SSE integration
  const sseServer = await createControlServer({
    db,
    identity: center,
    clusterId,
    port: 0,
    configPath: cfgPath,
    centerHostId: 'antigravity',
    hostAdapter: mockAdapter,
    livenessPollIntervalMs: 35,
  });
  t.after(() => sseServer.close());

  // 1. Bare GET /v1/state does NOT trigger listSessions
  const bareRes = await pinnedHttpsRequest({
    url: sseServer.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
    path: '/v1/state',
    envelope: signEnvelopeReq('GET', '/v1/state', client, center),
  });
  assert.equal(bareRes.status, 200);
  assert.equal(probeCount, 0);

  // 2. Scoped GET /v1/state?scopeKey=alpha reflects RUN_STATE_RUNNING for Center Control & Pool Member without leaking secrets
  const alphaPath = `/v1/state?scopeKey=${encodeURIComponent(scopeA)}`;
  const runningRes = await pinnedHttpsRequest({
    url: sseServer.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
    path: alphaPath,
    envelope: signEnvelopeReq('GET', alphaPath, client, center),
  });
  assert.equal(runningRes.status, 200);
  assert.equal(probeCount, 1);
  const agents = runningRes.body.scope.agentStates[scopeA];
  const ctrlAgent = agents.find((a) => a.subscriptionId === 'sub:alpha:control');
  assert.equal(ctrlAgent.status, 'busy');
  assert.equal(ctrlAgent.isConversationActive, true);
  assert.equal(ctrlAgent.conversationRunState, 'RUN_STATE_RUNNING');
  assert.equal(ctrlAgent.conversationId, '');

  const poolAgent = agents.find((a) => a.subscriptionId === 'sub:alpha:worker');
  assert.equal(poolAgent.status, 'busy');
  assert.equal(poolAgent.busyCount, 1);
  assert.equal(poolAgent.conversationRunState, '');
  assert.equal(poolAgent.isConversationActive, false);
  const poolCenterMem = poolAgent.memberStates.find((m) => m.memberId === 'wc-1');
  const poolCodexMem = poolAgent.memberStates.find((m) => m.memberId === 'wc-codex');
  assert.equal(poolCenterMem.status, 'busy');
  assert.equal(poolCenterMem.conversationRunState, 'RUN_STATE_RUNNING');
  assert.equal(poolCenterMem.conversationId, '');
  assert.equal(poolCodexMem.status, 'idle'); // hostId: 'codex' excluded

  const judgeAgent = agents.find((a) => a.subscriptionId === 'sub:alpha:judge');
  assert.equal(judgeAgent.status, 'idle'); // remote colliding convId excluded

  // Center-owned worker_occupancy also activates evaluateOccupancyLiveness when livenessProbe === 'api'
  db.conn
    .prepare(
      `INSERT INTO worker_occupancy (scope_key, subscription_id, member_id, unit, repo, number, slot, conversation_id, target_node_id, target_host_id, status, acquired_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'busy', ?, ?)`
    )
    .run(scopeA, 'sub:alpha:worker', 'wc-1', 'Worker-1', 'acme/alpha', 101, 'default', 'conv-pool-center', '', '', Date.now() - 1000, Date.now() + 60_000);
  const occRes = await pinnedHttpsRequest({
    url: sseServer.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
    path: alphaPath,
    envelope: signEnvelopeReq('GET', alphaPath, client, center),
  });
  assert.equal(occRes.status, 200);
  const occMem = occRes.body.scope.agentStates[scopeA].find((a) => a.subscriptionId === 'sub:alpha:worker').memberStates.find((m) => m.memberId === 'wc-1');
  assert.equal(occMem.activeTasks[0].liveness, 'running');
  assert.equal(occMem.activeTasks[0].isStalled, false);
  assert.equal(occMem.activeTasks[0].conversationId, '');

  const serializedRunning = JSON.stringify(runningRes.body);
  for (const forbidden of [
    'localConversations',
    'SECRET_CTRL_TITLE',
    'SECRET_PROJ_ID',
    'SECRET_POOL_TITLE',
    'SECRET_USER_CHAT',
    'conv-center-ctrl',
    'conv-pool-center',
  ]) {
    assert.equal(serializedRunning.includes(forbidden), false, `leaked ${forbidden}`);
  }

  // 3. Mutation write-back uses synchronous getCachedSnapshot() so Control does NOT flicker to idle
  const saveBody = Buffer.from(
    JSON.stringify({
      subscription: {
        id: 'sub:alpha:control',
        scopeKey: scopeA,
        repo: 'acme/alpha',
        unit: 'Control',
        role: 'control',
        routeMode: 'per-role',
        enabled: true,
        rules: { itemKinds: ['issue'], allLabels: ['stage:spec'] },
      },
    })
  );
  const saveRes = await pinnedHttpsRequest({
    url: sseServer.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'POST',
    path: '/v1/subscriptions/save',
    body: saveBody,
    headers: { 'Content-Type': 'application/json' },
    envelope: signEnvelopeReq('POST', '/v1/subscriptions/save', client, center, saveBody),
  });
  assert.equal(saveRes.status, 200);
  const savedCtrl = saveRes.body.scope.agentStates[scopeA].find((a) => a.subscriptionId === 'sub:alpha:control');
  assert.equal(savedCtrl.status, 'busy');
  assert.equal(savedCtrl.isConversationActive, true);

  // 4. SSE subscriber receives agent_liveness on busy -> idle and idle -> offline transitions with minimal payload
  const eventsPath = '/v1/events?mode=sse&sinceSeq=0';
  const sseConn = await pinnedHttpsStreamRequest({
    url: sseServer.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
    path: eventsPath,
    envelope: signEnvelopeReq('GET', eventsPath, client, center),
  });
  t.after(() => sseConn.destroy());

  const receivedSse = [];
  let buf = '';
  sseConn.stream.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    const blocks = buf.split('\n\n');
    buf = blocks.pop() || '';
    for (const blk of blocks) {
      const lines = blk.split('\n');
      const evtLine = lines.find((l) => l.startsWith('event: '));
      const dataLine = lines.find((l) => l.startsWith('data: '));
      if (evtLine && dataLine && evtLine.slice(7).trim() === 'agent_liveness') {
        receivedSse.push(JSON.parse(dataLine.slice(6)));
      }
    }
  });

  // Wait for watcher to run at least once while running, then transition to idle
  await waitForCondition(() => receivedSse.length >= 1, 2000);
  sessionMode = 'idle';
  await waitForCondition(() => receivedSse.length >= 2, 3500);
  assert.deepEqual(Object.keys(receivedSse[0]).sort(), ['scopeKeys', 'seq', 'tsMs', 'type']);
  assert.deepEqual(receivedSse[0].scopeKeys, [scopeA]);
  assert.equal(receivedSse[0].type, 'agent_liveness');
  assert.deepEqual(receivedSse[1].scopeKeys, [scopeA]);

  // Verify idle state on GET /v1/state after TTL expires (wait or force via new server)
  // Now test busy -> offline via SSE
  await new Promise((r) => setTimeout(r, 2100)); // clear 2000ms publish cooldown
  sessionMode = 'running';
  await waitForCondition(() => receivedSse.length >= 3, 2500);
  await new Promise((r) => setTimeout(r, 2100));
  sessionMode = 'offline';
  await waitForCondition(() => receivedSse.length >= 4, 2500);
  assert.deepEqual(receivedSse[3].scopeKeys, [scopeA]);

  // Corrupt config.json -> GET /v1/state still fails closed with 500 CONFIG_READ_ERROR
  fs.writeFileSync(cfgPath, '[]', 'utf8');
  const errRes = await pinnedHttpsRequest({
    url: sseServer.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
    path: alphaPath,
    envelope: signEnvelopeReq('GET', alphaPath, client, center),
  });
  assert.equal(errRes.status, 500);
  assert.equal(errRes.body.code, 'CONFIG_READ_ERROR');
});

test('createControlHost wires hostAdapter and livenessPollIntervalMs into createControlServer', async (t) => {
  const { centerDir, db, client } = seedCluster(t);
  const scopeA = 'github.com|default|acme/alpha';
  const cfgPath = path.join(centerDir, 'config.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      version: 3,
      controlServer: { enabled: true, host: '127.0.0.1', port: 0 },
      controlClient: { discoveryMode: 'disabled' },
      repos: [{ id: `repo:${scopeA}`, scopeKey: scopeA, repo: 'acme/alpha', enabled: true }],
      subscriptions: [
        { id: 'sub:ctrl', scopeKey: scopeA, repo: 'acme/alpha', role: 'control', routeMode: 'per-role', nodeId: '', hostId: '', conversationId: 'conv-host-ctrl', enabled: true },
      ],
    }),
    'utf8'
  );

  const host = createControlHost({
    getDbFn: () => db,
    getDataDirFn: () => centerDir,
    configPath: cfgPath,
    hostAdapter: {
      id: 'antigravity',
      name: 'Antigravity',
      capabilities: { livenessProbe: 'api' },
      listSessions: async () => ({
        available: true,
        sessions: [{ id: 'conv-host-ctrl', title: 'Hidden', runState: 'RUN_STATE_RUNNING', updateTime: '1' }],
      }),
    },
  });
  t.after(() => host.stop());
  const started = await host.start();
  assert.equal(started.started, true);

  const centerIdentity = loadOrCreateNodeIdentity(centerDir);
  const alphaPath = `/v1/state?scopeKey=${encodeURIComponent(scopeA)}`;
  const stateRes = await pinnedHttpsRequest({
    url: started.runtime.url,
    expectedPubKeyFp: started.runtime.pubKeyFp,
    method: 'GET',
    path: alphaPath,
    envelope: signEnvelopeReq('GET', alphaPath, client, centerIdentity),
  });
  assert.equal(stateRes.status, 200);
  const ctrl = stateRes.body.scope.agentStates[scopeA].find((a) => a.subscriptionId === 'sub:ctrl');
  assert.equal(ctrl.status, 'busy');
  assert.equal(ctrl.isConversationActive, true);
  assert.equal(ctrl.conversationId, '');
});

test('regression: cache-hit new occupancy & sync write-back emit busy-end agent_liveness while preserving throttle & jitter suppression', async (t) => {
  const tmpDir = makeTmpDir(t);
  const cfgPath = path.join(tmpDir, 'config.json');
  const scopeA = 'github.com|default|acme/alpha';
  const scopeB = 'github.com|default|acme/beta';
  const centerNodeId = 'node:1111222233334444';
  const db = new DispatchDb(path.join(tmpDir, 'dispatch.db'));
  t.after(() => db.close());
  db.initOrGetClusterState({ clusterId: 'c-reg', centerNodeId });

  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      version: 3,
      repos: [
        { id: `repo:${scopeA}`, scopeKey: scopeA, repo: 'acme/alpha', enabled: true },
        { id: `repo:${scopeB}`, scopeKey: scopeB, repo: 'acme/beta', enabled: true },
      ],
      subscriptions: [
        {
          id: 'sub:a:worker',
          scopeKey: scopeA,
          repo: 'acme/alpha',
          role: 'worker',
          routeMode: 'pool',
          enabled: true,
          poolMembers: [{ memberId: 'm-a', unit: 'Worker-A', nodeId: centerNodeId, hostId: 'antigravity', enabled: true }],
        },
        {
          id: 'sub:b:worker',
          scopeKey: scopeB,
          repo: 'acme/beta',
          role: 'worker',
          routeMode: 'pool',
          enabled: true,
          poolMembers: [{ memberId: 'm-b', unit: 'Worker-B', nodeId: centerNodeId, hostId: 'antigravity', enabled: true }],
        },
      ],
    }),
    'utf8'
  );

  let now = 20_000;
  let calls = 0;
  let convARunning = true;
  const transitions = [];
  const cache = createSessionLivenessCache({
    hostAdapter: {
      id: 'antigravity',
      capabilities: { livenessProbe: 'api' },
      listSessions: async () => {
        calls += 1;
        return {
          available: true,
          sessions: [
            { id: 'conv-occ-a', runState: convARunning ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE', updateTime: '1' },
            { id: 'conv-occ-b', runState: 'RUN_STATE_RUNNING', updateTime: '2' },
          ],
        };
      },
    },
    configPath: cfgPath,
    db,
    centerNodeId,
    centerHostId: 'antigravity',
    ttlMs: 2500,
    minPublishIntervalMs: 80,
    nowFn: () => now,
    onTransition: (evt) => transitions.push(evt),
  });
  t.after(() => cache.stop());

  // 1. Initial probe: neither conversation has an active occupancy -> 0 events
  await cache.getSnapshot();
  assert.equal(calls, 1);
  assert.equal(transitions.length, 0);

  // 2. Insert Center occupancy for scopeA within TTL -> cache-hit getSnapshot updates baseline & emits busy start
  now += 500;
  db.conn
    .prepare(
      `INSERT INTO worker_occupancy (scope_key, subscription_id, member_id, unit, repo, number, slot, conversation_id, target_node_id, target_host_id, status, acquired_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'busy', ?, ?)`
    )
    .run(scopeA, 'sub:a:worker', 'm-a', 'Worker-A', 'acme/alpha', 1, 'default', 'conv-occ-a', centerNodeId, 'antigravity', 1000, 999_999);
  const hitSnap = await cache.getSnapshot();
  assert.equal(calls, 1);
  assert.equal(hitSnap.livenessProbe, 'api');
  assert.deepEqual(transitions, [{ scopeKeys: [scopeA], idleScopeKeys: [], cachedAvailable: true }]);

  // 3. Within 80ms cooldown: insert & immediately delete scopeB occupancy via getCachedSnapshot -> jitter suppressed
  now += 20;
  db.conn
    .prepare(
      `INSERT INTO worker_occupancy (scope_key, subscription_id, member_id, unit, repo, number, slot, conversation_id, target_node_id, target_host_id, status, acquired_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'busy', ?, ?)`
    )
    .run(scopeB, 'sub:b:worker', 'm-b', 'Worker-B', 'acme/beta', 2, 'default', 'conv-occ-b', centerNodeId, 'antigravity', 1000, 999_999);
  assert.equal(cache.getCachedSnapshot().livenessProbe, 'api');
  db.conn.prepare(`DELETE FROM worker_occupancy WHERE scope_key = ?`).run(scopeB);
  assert.equal(cache.getCachedSnapshot().livenessProbe, 'api');
  await new Promise((r) => setTimeout(r, 110));
  assert.equal(transitions.length, 1);

  // 4. Advance past TTL (2650ms) and refresh to IDLE -> emits busy-end agent_liveness for scopeA
  now += 2650;
  convARunning = false;
  await cache.getSnapshot();
  assert.equal(calls, 2);
  assert.deepEqual(transitions, [
    { scopeKeys: [scopeA], idleScopeKeys: [], cachedAvailable: true },
    { scopeKeys: [scopeA], idleScopeKeys: [scopeA], cachedAvailable: true },
  ]);
});

test('regression: cache-hit new Control binding (scoped GET & POST /v1/roles/bind) emits agent_liveness on IDLE and available=false', async (t) => {
  for (const scenario of ['idle-after-get-cache-hit', 'offline-after-bind-writeback']) {
    await t.test(scenario, async (st) => {
      const { centerDir, db, center, client, clusterId } = seedCluster(st);
      const scopeA = 'github.com|default|acme/alpha';
      const cfgPath = path.join(centerDir, 'config.json');
      const convId = 'conv-late-bind';

      const writeSubCfg = (boundConvId = '') => {
        fs.writeFileSync(
          cfgPath,
          JSON.stringify({
            version: 3,
            repos: [{ id: `repo:${scopeA}`, scopeKey: scopeA, repo: 'acme/alpha', enabled: true }],
            subscriptions: [
              {
                id: 'sub:alpha:control',
                scopeKey: scopeA,
                repo: 'acme/alpha',
                unit: 'Control',
                role: 'control',
                routeMode: 'per-role',
                nodeId: boundConvId ? center.nodeId : '',
                hostId: boundConvId ? 'antigravity' : '',
                conversationId: boundConvId,
                enabled: true,
              },
            ],
          }),
          'utf8'
        );
      };
      writeSubCfg('');

      let probeMode = 'running';
      let probeCount = 0;
      const server = await createControlServer({
        db,
        identity: center,
        clusterId,
        port: 0,
        configPath: cfgPath,
        centerHostId: 'antigravity',
        hostAdapter: {
          id: 'antigravity',
          capabilities: { livenessProbe: 'api' },
          listSessions: async () => {
            probeCount += 1;
            if (probeMode === 'offline') return { available: false, sessions: [] };
            return {
              available: true,
              sessions: [
                {
                  id: convId,
                  runState: probeMode === 'running' ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE',
                  updateTime: '2026-12-28T00:00:00Z',
                },
              ],
            };
          },
        },
      });
      st.after(() => server.close());

      const alphaPath = `/v1/state?scopeKey=${encodeURIComponent(scopeA)}`;
      // 1. Initial Control unbound -> probes RUNNING session, 0 agent_liveness events
      const r1 = await pinnedHttpsRequest({
        url: server.url,
        expectedPubKeyFp: center.pubKeyFp,
        method: 'GET',
        path: alphaPath,
        envelope: signEnvelopeReq('GET', alphaPath, client, center),
      });
      assert.equal(r1.status, 200);
      assert.equal(probeCount, 1);
      assert.equal(r1.body.scope.agentStates[scopeA][0].status, 'unbound');
      assert.equal(
        server.events.getEventsSince({ sinceSeq: 0 }).events.filter((e) => e.type === 'agent_liveness').length,
        0
      );

      // 2. Bind within 2500ms TTL via config+GET cache hit or POST /v1/roles/bind synchronous write-back
      if (scenario === 'idle-after-get-cache-hit') {
        writeSubCfg(convId);
      } else {
        db.conn
          .prepare(
            `INSERT INTO trusted_peers (node_id, pub_key_pem, pub_key_fp, display_name, cluster_id, locality, paired_at)
             VALUES (?, ?, ?, 'Center Self', ?, 'local', ?)`
          )
          .run(center.nodeId, center.pubKeyPem, center.pubKeyFp, clusterId, Date.now());
        const bindBody = Buffer.from(
          JSON.stringify({
            subscriptionId: 'sub:alpha:control',
            nodeId: center.nodeId,
            hostId: 'antigravity',
            conversationId: convId,
            windowMode: 'bound',
          })
        );
        const bindRes = await pinnedHttpsRequest({
          url: server.url,
          expectedPubKeyFp: center.pubKeyFp,
          method: 'POST',
          path: '/v1/roles/bind',
          body: bindBody,
          headers: { 'Content-Type': 'application/json' },
          envelope: signEnvelopeReq('POST', '/v1/roles/bind', center, center, bindBody),
        });
        assert.equal(bindRes.status, 200);
        assert.equal(bindRes.body.scope.agentStates[scopeA][0].status, 'busy');
        assert.equal(probeCount, 1);
      }

      const r2 = await pinnedHttpsRequest({
        url: server.url,
        expectedPubKeyFp: center.pubKeyFp,
        method: 'GET',
        path: alphaPath,
        envelope: signEnvelopeReq('GET', alphaPath, client, center),
      });
      assert.equal(r2.status, 200);
      assert.equal(probeCount, 1);
      assert.equal(r2.body.scope.agentStates[scopeA][0].status, 'busy');

      const seqBeforeStep3 = server.events.getLatestSeq();

      // 3. Wait 2650ms (past TTL & cooldown), then refresh to IDLE or available=false
      await new Promise((r) => setTimeout(r, 2650));
      probeMode = scenario === 'idle-after-get-cache-hit' ? 'idle' : 'offline';
      const r3 = await pinnedHttpsRequest({
        url: server.url,
        expectedPubKeyFp: center.pubKeyFp,
        method: 'GET',
        path: alphaPath,
        envelope: signEnvelopeReq('GET', alphaPath, client, center),
      });
      assert.equal(r3.status, 200);
      assert.equal(probeCount, 2);
      assert.equal(r3.body.scope.agentStates[scopeA][0].status, 'idle');

      const newLivenessEvents = server.events
        .getEventsSince({ sinceSeq: seqBeforeStep3 })
        .events.filter((e) => e.type === 'agent_liveness');
      assert.equal(newLivenessEvents.length, 1);
      assert.deepEqual(Object.keys(newLivenessEvents[0].data).sort(), ['scopeKeys']);
      assert.deepEqual(newLivenessEvents[0].data.scopeKeys, [scopeA]);
    });
  }
});

test('regression: scoped GET /v1/state projects consistent directory, directoryHash, and scope across in-flight listSessions config changes', async (t) => {
  const { centerDir, db, center, client, clusterId } = seedCluster(t);
  const scopeA = 'github.com|default|acme/alpha';
  const cfgPath = path.join(centerDir, 'config.json');

  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      version: 3,
      repos: [{ id: `repo:${scopeA}`, scopeKey: scopeA, repo: 'acme/alpha', enabled: true }],
      subscriptions: [
        {
          id: 'sub:alpha:control',
          scopeKey: scopeA,
          repo: 'acme/alpha',
          unit: 'Control',
          role: 'control',
          routeMode: 'per-role',
          nodeId: '',
          hostId: '',
          conversationId: 'conv-in-flight',
          enabled: true,
        },
      ],
    }),
    'utf8'
  );

  let probeCount = 0;
  let markEntered = null;
  let releaseProbe = null;
  const probeEntered = new Promise((resolve) => { markEntered = resolve; });
  const server = await createControlServer({
    db,
    identity: center,
    clusterId,
    port: 0,
    configPath: cfgPath,
    centerHostId: 'antigravity',
    hostAdapter: {
      id: 'antigravity',
      capabilities: { livenessProbe: 'api' },
      listSessions: async () => {
        probeCount += 1;
        if (probeCount === 1) {
          markEntered();
          return new Promise((resolve) => { releaseProbe = resolve; });
        }
        return { available: true, sessions: [] };
      },
    },
  });
  t.after(() => server.close());

  // Bare GET /v1/state before mutation triggers 0 probes
  const bareBefore = await pinnedHttpsRequest({
    url: server.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
    path: '/v1/state',
    envelope: signEnvelopeReq('GET', '/v1/state', client, center),
  });
  assert.equal(bareBefore.status, 200);
  assert.equal(probeCount, 0);
  assert.deepEqual(bareBefore.body.configuredScopeKeys, [scopeA]);

  // Start scoped GET and mutate config.json to remove repo & subscription while listSessions is in-flight
  const alphaPath = `/v1/state?scopeKey=${encodeURIComponent(scopeA)}`;
  const scopedReqPromise = pinnedHttpsRequest({
    url: server.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
    path: alphaPath,
    envelope: signEnvelopeReq('GET', alphaPath, client, center),
  });

  await probeEntered;
  fs.writeFileSync(cfgPath, JSON.stringify({ version: 3, repos: [], subscriptions: [] }), 'utf8');
  releaseProbe({
    available: true,
    sessions: [{ id: 'conv-in-flight', runState: 'RUN_STATE_RUNNING', updateTime: '1' }],
  });

  const scopedRes = await scopedReqPromise;
  assert.equal(scopedRes.status, 200);
  assert.equal(probeCount, 1);
  assert.deepEqual(scopedRes.body.configuredScopeKeys, []);
  assert.deepEqual(scopedRes.body.repos, []);
  assert.deepEqual(scopedRes.body.scope.subscriptions, []);
  assert.deepEqual(scopedRes.body.scope.agentStates[scopeA], []);

  // Bare GET after removal triggers 0 probes and shares identical directoryHash
  const bareAfter = await pinnedHttpsRequest({
    url: server.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
    path: '/v1/state',
    envelope: signEnvelopeReq('GET', '/v1/state', client, center),
  });
  assert.equal(bareAfter.status, 200);
  assert.equal(probeCount, 1);
  assert.equal(scopedRes.body.directoryHash, bareAfter.body.directoryHash);

  // Corrupt config still fails closed with 500 CONFIG_READ_ERROR
  fs.writeFileSync(cfgPath, '[]', 'utf8');
  const corruptRes = await pinnedHttpsRequest({
    url: server.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
    path: alphaPath,
    envelope: signEnvelopeReq('GET', alphaPath, client, center),
  });
  assert.equal(corruptRes.status, 500);
  assert.equal(corruptRes.body.code, 'CONFIG_READ_ERROR');
});
