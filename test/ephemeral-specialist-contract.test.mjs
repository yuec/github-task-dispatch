import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { prepareSubscriptionForSave } from '../src/control/mutation-helpers.mjs';
import { buildSanitizedScopeProjection } from '../src/control/state-projection.mjs';
import { createControlServer } from '../src/control/server.mjs';
import { pinnedHttpsRequest } from '../src/control/tls-pin.mjs';
import { cancelAllActiveHandshakeWaits } from '../src/server/actions/handshake-wait.mjs';
import { registerRoleActions } from '../src/server/actions/role.mjs';
import { createStateRuntime } from '../src/server/state.mjs';
import { signEnvelope } from '../src/shared/cluster/envelope.mjs';
import { loadOrCreateNodeIdentity } from '../src/shared/cluster/identity.mjs';
import {
  bindConversation,
  createDefaultConfig,
  loadConfig,
  normalizeConfig,
  normalizeSubscriptionConfig,
  saveConfig,
  upsertSubscription,
} from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import { opUpsertRole } from '../src/shared/operations/factory.mjs';
import { opBindConversation } from '../src/shared/operations/session.mjs';
import * as roleBindGuard from '../src/shared/role-bind-guard.mjs';
import { importFactoryConfig } from '../src/shared/workspace.mjs';
import {
  countFileLines,
  runStaticHygiene,
  scanSourceTokens,
} from '../scripts/static-hygiene.mjs';
import {
  createMockHostAdapter,
  installHostEnvIsolationHooks,
} from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.resolve(path.dirname(__filename), '..');
const SCOPE_ALPHA = 'github.com|default|acme/alpha';
const SCOPE_BETA = 'github.com|default|acme/beta';
const SECRET_CONV_ATTEMPT = 'conv-ephem-secret-attempt-987654';
const SECRET_CONV_RESIDENT = 'conv-resident-secret-keep-123456';
const SECRET_CONV_POOL = 'conv-pool-secret-displace-555555';
const CONFIG_MJS_BASELINE_LINES = 1414;
const CONFIG_MJS_MAX_NET_GROWTH = 15;
const CONFIG_MJS_CEILING = 1435;
const NEW_MODULE_MAX_LINES = 800;

const EXPECTED_ERROR_CODES = [
  'EPHEMERAL_BIND_FORBIDDEN',
  'EPHEMERAL_ROUTE_MODE_FORBIDDEN',
  'EPHEMERAL_DELETE_POLICY_FORBIDDEN',
  'EPHEMERAL_POOL_FORBIDDEN',
  'LIFECYCLE_IMMUTABLE',
];

async function loadSpecialistModule() {
  return import('../src/shared/ephemeral-specialist.mjs');
}

function makeTmpDir(t, prefix = 'gtd-ephem-spec-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function useIsolatedDataDir(t, dir) {
  const prev = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
  closeSharedDb();
  t.after(() => {
    cancelAllActiveHandshakeWaits('test-cleanup');
    closeSharedDb();
    if (prev === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prev;
  });
}

function makeFakeStateRuntime(hostAdapter) {
  const nowMs = Date.now();
  return createStateRuntime({
    hostAdapter,
    sidecarWatch: {
      health: () => ({
        running: true,
        status: 'ok',
        lastTickAt: nowMs,
        lastError: '',
        updatedAt: nowMs,
        stale: false,
      }),
      close: () => {},
    },
    slackOAuthManager: { getStatus: () => ({ active: false }) },
    server: {},
  });
}

function insertPeer(conn, peer, clusterId, displayName, nowMs = Date.now()) {
  conn
    .prepare(
      `INSERT INTO trusted_peers (node_id, pub_key_pem, pub_key_fp, display_name, cluster_id, locality, paired_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, 'local', ?, NULL)`
    )
    .run(peer.nodeId, peer.pubKeyPem, peer.pubKeyFp, displayName, clusterId, nowMs);
}

function signReq(method, reqPath, rawBody, sender, center, controlEpoch = 1) {
  return signEnvelope({
    senderNodeId: sender.nodeId,
    targetNodeId: center.nodeId,
    centerNodeId: center.nodeId,
    controlEpoch,
    method,
    path: reqPath,
    rawBody,
    privKeyPem: sender.privKeyPem,
  });
}

async function signedPost(srv, center, sender, reqPath, payload) {
  const rawBody = Buffer.from(JSON.stringify(payload), 'utf8');
  return pinnedHttpsRequest({
    url: srv.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'POST',
    path: reqPath,
    body: rawBody,
    envelope: signReq('POST', reqPath, rawBody, sender, center),
  });
}

function assertNoConvLeak(value, secrets) {
  const list = Array.isArray(secrets) ? secrets : [secrets];
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  for (const secret of list) {
    if (!secret) continue;
    assert.equal(
      serialized.includes(secret),
      false,
      `response or error must never leak raw conversationId (${secret})`
    );
  }
}

function assertErrorCode(fn, expectedCode, { status = null, secrets = [] } = {}) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `expected error with code ${expectedCode}`);
  assert.equal(caught.code, expectedCode, `expected code ${expectedCode}, got ${caught.code} (${caught.message})`);
  if (status !== null) {
    assert.equal(caught.status, status, `expected status ${status} for ${expectedCode}, got ${caught.status}`);
  }
  assertNoConvLeak(String(caught.message || ''), secrets);
  assertNoConvLeak(caught, secrets);
  return caught;
}

async function assertAsyncErrorCode(fn, expectedCode, { status = null, secrets = [] } = {}) {
  let caught = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `expected async error with code ${expectedCode}`);
  assert.equal(caught.code, expectedCode, `expected code ${expectedCode}, got ${caught.code} (${caught.message})`);
  if (status !== null) {
    assert.equal(caught.status, status, `expected status ${status} for ${expectedCode}, got ${caught.status}`);
  }
  assertNoConvLeak(String(caught.message || ''), secrets);
  assertNoConvLeak(caught, secrets);
  return caught;
}

function makeValidChallenger(overrides = {}) {
  return {
    id: 'sub:acme__alpha:challenger',
    scopeKey: SCOPE_ALPHA,
    repo: 'acme/alpha',
    name: 'Challenger',
    unit: 'Challenger',
    role: 'custom',
    enabled: false,
    routeMode: 'ephemeral',
    conversationId: '',
    model: 'pro',
    fallbackModels: [],
    poolMembers: [],
    lifecycle: 'ephemeral',
    specialist: {
      readOnly: true,
      triggerStage: 'stage:judge',
      cleanupPolicy: 'archive',
      maxRounds: 2,
      builtinTemplate: 'challenger',
    },
    ...overrides,
  };
}

function seedBaseConfig({ centerNodeId = '' } = {}) {
  return normalizeConfig({
    version: 1,
    dispatchEnabled: true,
    repos: [
      { id: `repo:${SCOPE_ALPHA}`, scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', enabled: true },
    ],
    subscriptions: [
      {
        id: 'sub:acme__alpha:planner',
        scopeKey: SCOPE_ALPHA,
        repo: 'acme/alpha',
        name: 'Planner',
        unit: 'Planner',
        role: 'planner',
        routeMode: 'ephemeral',
        nodeId: centerNodeId,
        hostId: 'antigravity',
        model: 'gemini-2.5-pro',
        enabled: true,
      },
      {
        id: 'sub:acme__alpha:worker-pool',
        scopeKey: SCOPE_ALPHA,
        repo: 'acme/alpha',
        name: 'WorkerPool',
        unit: 'Worker',
        role: 'worker',
        routeMode: 'pool',
        enabled: true,
        poolMembers: [
          {
            memberId: 'worker-a',
            unit: 'Worker-A',
            windowMode: 'bound',
            nodeId: centerNodeId,
            hostId: 'codex',
            model: 'gpt-5.4',
            conversationId: SECRET_CONV_POOL,
            enabled: true,
          },
        ],
      },
      {
        id: 'sub:acme__alpha:judge',
        scopeKey: SCOPE_ALPHA,
        repo: 'acme/alpha',
        name: 'Judge',
        unit: 'Judge',
        role: 'judge',
        routeMode: 'per-role',
        nodeId: centerNodeId,
        hostId: 'antigravity',
        model: 'gemini-2.5-pro',
        conversationId: SECRET_CONV_RESIDENT,
        enabled: true,
      },
    ],
  });
}

function seedClusterFixture(t, { includeChallenger = false } = {}) {
  const rootDir = makeTmpDir(t, 'gtd-ephem-cluster-');
  const centerDir = path.join(rootDir, 'center');
  const nodeADir = path.join(rootDir, 'node-a');
  fs.mkdirSync(centerDir, { recursive: true });
  fs.mkdirSync(nodeADir, { recursive: true });

  const center = loadOrCreateNodeIdentity(centerDir);
  const nodeA = loadOrCreateNodeIdentity(nodeADir);
  const clusterId = 'cluster-ephemeral-specialist';
  const db = new DispatchDb(path.join(centerDir, 'dispatch.db'));
  t.after(() => db.close());
  db.initOrGetClusterState({ clusterId, centerNodeId: center.nodeId });
  insertPeer(db.conn, nodeA, clusterId, 'Node A');

  const cfgPath = path.join(centerDir, 'config.json');
  const baseCfg = seedBaseConfig({ centerNodeId: center.nodeId });
  if (includeChallenger) {
    baseCfg.subscriptions.push(makeValidChallenger());
  }
  fs.writeFileSync(cfgPath, JSON.stringify(baseCfg, null, 2), 'utf8');
  return { rootDir, centerDir, cfgPath, db, center, nodeA, clusterId };
}

test('contract: constants, normalizeLifecycle, isEphemeralSpecialist, and normalizeSpecialistConfig', async () => {
  const mod = await loadSpecialistModule();
  assert.deepEqual(Array.from(mod.LIFECYCLE_MODES), ['resident', 'ephemeral']);
  assert.deepEqual(Array.from(mod.SPECIALIST_CLEANUP_POLICIES), ['archive', 'keep']);
  assert.equal(mod.DEFAULT_SPECIALIST_MAX_ROUNDS, 2);

  assert.equal(mod.normalizeLifecycle(undefined), 'resident');
  assert.equal(mod.normalizeLifecycle(null), 'resident');
  assert.equal(mod.normalizeLifecycle(''), 'resident');
  assert.equal(mod.normalizeLifecycle('resident'), 'resident');
  assert.equal(mod.normalizeLifecycle('ephemeral'), 'ephemeral');
  assert.equal(mod.normalizeLifecycle('  EPHEMERAL  '), 'ephemeral');

  assert.equal(mod.isEphemeralSpecialist({ lifecycle: 'ephemeral' }), true);
  assert.equal(mod.isEphemeralSpecialist({ lifecycle: 'resident' }), false);
  assert.equal(mod.isEphemeralSpecialist({}), false);
  assert.equal(mod.isEphemeralSpecialist(null), false);
  assert.equal(mod.isEphemeralSpecialist(undefined), false);

  const def = mod.normalizeSpecialistConfig(undefined);
  assert.equal(def.readOnly, true);
  assert.equal(def.triggerStage, 'stage:judge');
  assert.equal(def.cleanupPolicy, 'archive');
  assert.equal(def.maxRounds, 2);
  assert.equal(def.builtinTemplate, '');

  const forced = mod.normalizeSpecialistConfig({
    readOnly: false,
    triggerStage: 'stage:work',
    cleanupPolicy: 'keep',
    maxRounds: 10,
    builtinTemplate: 'challenger',
  });
  assert.equal(forced.readOnly, true);
  assert.equal(forced.triggerStage, 'stage:judge');
  assert.equal(forced.cleanupPolicy, 'keep');
  assert.equal(forced.maxRounds, 10);
  assert.equal(forced.builtinTemplate, 'challenger');

  assert.equal(mod.normalizeSpecialistConfig({ maxRounds: 1 }).maxRounds, 1);
  assert.equal(mod.normalizeSpecialistConfig({ maxRounds: 2 }).maxRounds, 2);

  for (const outOfRange of [0, -1, 11, 99]) {
    let clampedOrRejected = false;
    try {
      const normalized = mod.normalizeSpecialistConfig({ maxRounds: outOfRange });
      assert.equal(Number.isInteger(normalized.maxRounds), true);
      assert.ok(
        normalized.maxRounds >= 1 && normalized.maxRounds <= 10,
        `maxRounds ${outOfRange} must clamp to 1..10 or throw, got ${normalized.maxRounds}`
      );
      clampedOrRejected = true;
    } catch (err) {
      assert.ok(err instanceof Error);
      clampedOrRejected = true;
    }
    assert.equal(clampedOrRejected, true);
  }

  for (const badPolicy of ['delete', ' DELETE ', 'delete']) {
    assertErrorCode(
      () => mod.normalizeSpecialistConfig({ cleanupPolicy: badPolicy }),
      'EPHEMERAL_DELETE_POLICY_FORBIDDEN'
    );
  }
});

test('contract: getBuiltinChallengerTemplate returns single-source read-only template persisted cleanly', async () => {
  const mod = await loadSpecialistModule();
  const tpl = mod.getBuiltinChallengerTemplate({ repo: 'acme/alpha', scopeKey: SCOPE_ALPHA });
  assert.equal(tpl.repo, 'acme/alpha');
  assert.equal(tpl.scopeKey, SCOPE_ALPHA);
  assert.equal(tpl.enabled, false);
  assert.equal(tpl.role, 'custom');
  assert.equal(tpl.unit, 'Challenger');
  assert.equal(tpl.name, 'Challenger');
  assert.equal(tpl.routeMode, 'ephemeral');
  assert.equal(tpl.conversationId, '');
  assert.equal(tpl.lifecycle, 'ephemeral');
  assert.equal(tpl.specialist.readOnly, true);
  assert.equal(tpl.specialist.triggerStage, 'stage:judge');
  assert.equal(tpl.specialist.cleanupPolicy, 'archive');
  assert.equal(tpl.specialist.maxRounds, 2);
  assert.equal(tpl.specialist.builtinTemplate, 'challenger');
  assert.deepEqual(tpl.poolMembers || [], []);

  const baseCfg = seedBaseConfig();
  const archived = upsertSubscription(baseCfg, tpl);
  assert.equal(archived.subscription.lifecycle, 'ephemeral');
  assert.equal(archived.subscription.specialist.cleanupPolicy, 'archive');

  const kept = upsertSubscription(archived.config, {
    ...tpl,
    id: archived.subscription.id,
    specialist: { ...tpl.specialist, cleanupPolicy: 'keep' },
  });
  assert.equal(kept.subscription.lifecycle, 'ephemeral');
  assert.equal(kept.subscription.specialist.cleanupPolicy, 'keep');
});

test('contract: evaluateHeterogeneityWarning detects same hostId+model against Worker/Planner', async () => {
  const mod = await loadSpecialistModule();
  const residentSubs = [
    {
      id: 'sub:acme__alpha:planner',
      scopeKey: SCOPE_ALPHA,
      repo: 'acme/alpha',
      unit: 'Planner',
      role: 'planner',
      routeMode: 'ephemeral',
      hostId: 'claude-code',
      model: 'sonnet',
      enabled: true,
    },
    {
      id: 'sub:acme__alpha:worker-pool',
      scopeKey: SCOPE_ALPHA,
      repo: 'acme/alpha',
      unit: 'Worker',
      role: 'worker',
      routeMode: 'pool',
      enabled: true,
      poolMembers: [
        { memberId: 'worker-a', unit: 'Worker-A', hostId: 'codex', model: 'gpt-5.4', enabled: true },
      ],
    },
    {
      id: 'sub:acme__beta:worker-pool',
      scopeKey: SCOPE_BETA,
      repo: 'acme/beta',
      unit: 'Worker',
      role: 'worker',
      routeMode: 'pool',
      enabled: true,
      poolMembers: [
        { memberId: 'worker-b', unit: 'Worker-B', hostId: 'antigravity', model: 'gemini-2.5-pro', enabled: true },
      ],
    },
  ];

  // Exact match with Worker pool member
  const sameWorker = mod.evaluateHeterogeneityWarning(
    makeValidChallenger({ hostId: 'codex', model: 'gpt-5.4' }),
    residentSubs,
    { centerHostId: 'antigravity' }
  );
  assert.equal(sameWorker.sameHostModel, true);
  assert.equal(typeof sameWorker.matchedUnit, 'string');
  assert.ok(sameWorker.matchedUnit.length > 0);
  assert.equal(sameWorker.hostId, 'codex');
  assert.equal(sameWorker.model, 'gpt-5.4');
  assert.equal(typeof sameWorker.message, 'string');
  assert.ok(sameWorker.message.length > 0);

  // centerHostId fallback when hostId is empty
  const centerFallbackSubs = [
    {
      id: 'sub:acme__alpha:worker-local',
      scopeKey: SCOPE_ALPHA,
      repo: 'acme/alpha',
      unit: 'Worker',
      role: 'worker',
      routeMode: 'per-role',
      hostId: '',
      model: 'pro',
      enabled: true,
    },
  ];
  const sameViaCenter = mod.evaluateHeterogeneityWarning(
    makeValidChallenger({ hostId: '', model: 'pro' }),
    centerFallbackSubs,
    { centerHostId: 'antigravity' }
  );
  assert.equal(sameViaCenter.sameHostModel, true);
  assert.equal(sameViaCenter.hostId, 'antigravity');
  assert.equal(sameViaCenter.model, 'pro');

  // Match with Planner
  const samePlanner = mod.evaluateHeterogeneityWarning(
    makeValidChallenger({ hostId: 'claude-code', model: 'sonnet' }),
    residentSubs,
    { centerHostId: 'antigravity' }
  );
  assert.equal(samePlanner.sameHostModel, true);

  // Mismatch by host, model, or both, or different scopeKey
  for (const candidate of [
    makeValidChallenger({ hostId: 'antigravity', model: 'gpt-5.4' }),
    makeValidChallenger({ hostId: 'codex', model: 'gemini-2.5-pro' }),
    makeValidChallenger({ hostId: 'antigravity', model: 'gemini-2.5-pro' }),
  ]) {
    const res = mod.evaluateHeterogeneityWarning(candidate, residentSubs, {
      centerHostId: 'antigravity',
    });
    assert.equal(res.sameHostModel, false);
  }
});

test('guard: role-bind-guard.mjs re-exports specialist guard symbols and guards enforce invariants', async () => {
  const mod = await loadSpecialistModule();
  assert.equal(roleBindGuard.assertEphemeralSpecialistBindForbidden, mod.assertEphemeralSpecialistBindForbidden);
  assert.equal(roleBindGuard.assertEphemeralSpecialistValid, mod.assertEphemeralSpecialistValid);
  assert.equal(roleBindGuard.assertEphemeralSpecialistTransition, mod.assertEphemeralSpecialistTransition);

  const valid = makeValidChallenger();
  assert.doesNotThrow(() => mod.assertEphemeralSpecialistValid(valid));

  assertErrorCode(
    () => mod.assertEphemeralSpecialistValid({ ...valid, conversationId: SECRET_CONV_ATTEMPT }),
    'EPHEMERAL_BIND_FORBIDDEN',
    { secrets: [SECRET_CONV_ATTEMPT] }
  );
  for (const routeMode of ['per-role', 'pool', 'active-pane', 'notify-only']) {
    assertErrorCode(
      () => mod.assertEphemeralSpecialistValid({ ...valid, routeMode }),
      'EPHEMERAL_ROUTE_MODE_FORBIDDEN'
    );
  }
  assertErrorCode(
    () => mod.assertEphemeralSpecialistValid({ ...valid, specialist: { ...valid.specialist, cleanupPolicy: 'delete' } }),
    'EPHEMERAL_DELETE_POLICY_FORBIDDEN'
  );
  assertErrorCode(
    () => mod.assertEphemeralSpecialistValid({ ...valid, poolMembers: [{ memberId: 'm1', unit: 'M1' }] }),
    'EPHEMERAL_POOL_FORBIDDEN'
  );

  // Transition guards
  assert.doesNotThrow(() =>
    mod.assertEphemeralSpecialistTransition(valid, { id: valid.id, model: 'flash' })
  );
  assertErrorCode(
    () => mod.assertEphemeralSpecialistTransition(valid, { ...valid, lifecycle: 'resident' }),
    'LIFECYCLE_IMMUTABLE',
    { status: 409 }
  );
  const resident = { id: 'sub:acme__alpha:judge', role: 'judge', conversationId: SECRET_CONV_RESIDENT };
  assertErrorCode(
    () => mod.assertEphemeralSpecialistTransition(resident, { ...resident, lifecycle: 'ephemeral' }),
    'LIFECYCLE_IMMUTABLE',
    { status: 409, secrets: [SECRET_CONV_RESIDENT] }
  );
  assertErrorCode(
    () =>
      mod.assertEphemeralSpecialistTransition(
        { ...resident, lifecycle: 'resident' },
        { ...resident, lifecycle: 'ephemeral' }
      ),
    'LIFECYCLE_IMMUTABLE',
    { status: 409, secrets: [SECRET_CONV_RESIDENT] }
  );

  // Bind-forbidden guards
  for (const opts of [
    { conversationId: SECRET_CONV_ATTEMPT, windowMode: 'bound' },
    { conversationId: SECRET_CONV_ATTEMPT, windowMode: '' },
    { conversationId: '', windowMode: 'ephemeral' },
    { conversationId: '', windowMode: 'unbind' },
  ]) {
    assertErrorCode(
      () => mod.assertEphemeralSpecialistBindForbidden(valid, opts),
      'EPHEMERAL_BIND_FORBIDDEN',
      { status: 409, secrets: [SECRET_CONV_ATTEMPT] }
    );
  }
  assert.doesNotThrow(() =>
    mod.assertEphemeralSpecialistBindForbidden(resident, { conversationId: SECRET_CONV_RESIDENT, windowMode: 'bound' })
  );
});

test('config: backward compatibility for resident subscriptions and fail-closed ephemeral validation', () => {
  const residentNorm = normalizeSubscriptionConfig({
    id: 'sub:acme__alpha:judge',
    scopeKey: SCOPE_ALPHA,
    repo: 'acme/alpha',
    unit: 'Judge',
    role: 'judge',
    routeMode: 'per-role',
    conversationId: SECRET_CONV_RESIDENT,
  });
  assert.equal(Object.prototype.hasOwnProperty.call(residentNorm, 'specialist'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(residentNorm, 'lifecycle'), false);

  const ephemNorm = normalizeSubscriptionConfig(makeValidChallenger());
  assert.equal(ephemNorm.lifecycle, 'ephemeral');
  assert.equal(ephemNorm.specialist.readOnly, true);
  assert.equal(ephemNorm.specialist.triggerStage, 'stage:judge');
  assert.equal(ephemNorm.specialist.cleanupPolicy, 'archive');
  assert.equal(ephemNorm.specialist.maxRounds, 2);

  const base = makeValidChallenger();
  assertErrorCode(
    () => normalizeSubscriptionConfig({ ...base, conversationId: SECRET_CONV_ATTEMPT }),
    'EPHEMERAL_BIND_FORBIDDEN',
    { secrets: [SECRET_CONV_ATTEMPT] }
  );
  assertErrorCode(
    () => normalizeSubscriptionConfig({ ...base, routeMode: 'per-role' }),
    'EPHEMERAL_ROUTE_MODE_FORBIDDEN'
  );
  assertErrorCode(
    () => normalizeSubscriptionConfig({ ...base, specialist: { ...base.specialist, cleanupPolicy: 'delete' } }),
    'EPHEMERAL_DELETE_POLICY_FORBIDDEN'
  );
  assertErrorCode(
    () => normalizeSubscriptionConfig({ ...base, poolMembers: [{ memberId: 'm1', unit: 'M1' }] }),
    'EPHEMERAL_POOL_FORBIDDEN'
  );
});

test('config: upsertSubscription inherits omitted lifecycle on mergeExisting=false and blocks bidirectional switch', () => {
  const baseCfg = seedBaseConfig();
  const created = upsertSubscription(baseCfg, makeValidChallenger());
  assert.equal(created.subscription.lifecycle, 'ephemeral');

  // Omitting lifecycle with mergeExisting: false must inherit 'ephemeral' (no silent downgrade)
  const { lifecycle: _omitted, ...updateWithoutLifecycle } = makeValidChallenger({
    model: 'flash',
    specialist: { cleanupPolicy: 'keep', maxRounds: 3 },
  });
  const updated = upsertSubscription(created.config, updateWithoutLifecycle, { mergeExisting: false });
  assert.equal(updated.subscription.lifecycle, 'ephemeral');
  assert.equal(updated.subscription.model, 'flash');
  assert.equal(updated.subscription.specialist.cleanupPolicy, 'keep');
  assert.equal(updated.subscription.specialist.maxRounds, 3);

  // Bidirectional lifecycle mutations must fail with 409 LIFECYCLE_IMMUTABLE
  assertErrorCode(
    () => upsertSubscription(updated.config, { ...makeValidChallenger(), lifecycle: 'resident' }),
    'LIFECYCLE_IMMUTABLE',
    { status: 409 }
  );
  assertErrorCode(
    () =>
      upsertSubscription(updated.config, {
        ...updated.config.subscriptions.find((s) => s.id === 'sub:acme__alpha:judge'),
        lifecycle: 'ephemeral',
      }),
    'LIFECYCLE_IMMUTABLE',
    { status: 409, secrets: [SECRET_CONV_RESIDENT] }
  );
});

test('config: bindConversation rejects ephemeral before pool branch and displaceConflictingBindings', () => {
  const cfgWithChallenger = upsertSubscription(seedBaseConfig(), makeValidChallenger()).config;

  for (const args of [
    { subscriptionId: 'sub:acme__alpha:challenger', conversationId: SECRET_CONV_POOL, windowMode: 'bound' },
    { subscriptionId: 'sub:acme__alpha:challenger', conversationId: SECRET_CONV_POOL, windowMode: '' },
    { subscriptionId: 'sub:acme__alpha:challenger', conversationId: SECRET_CONV_POOL, memberId: 'worker-a', windowMode: 'bound' },
    { subscriptionId: 'sub:acme__alpha:challenger', conversationId: '', windowMode: 'ephemeral' },
    { subscriptionId: 'sub:acme__alpha:challenger', conversationId: '', windowMode: 'unbind' },
  ]) {
    assertErrorCode(
      () => bindConversation(cfgWithChallenger, { ...args, hostId: 'codex' }),
      'EPHEMERAL_BIND_FORBIDDEN',
      { status: 409, secrets: [SECRET_CONV_POOL, SECRET_CONV_ATTEMPT] }
    );
  }

  // Zero displacement side effect: Worker-A keeps SECRET_CONV_POOL
  const poolSub = cfgWithChallenger.subscriptions.find((s) => s.id === 'sub:acme__alpha:worker-pool');
  const workerA = poolSub.poolMembers.find((m) => m.memberId === 'worker-a');
  assert.equal(workerA.conversationId, SECRET_CONV_POOL);
});

test('write paths: opUpsertRole, opBindConversation (window_handshake), and importFactoryConfig fail closed', async (t) => {
  const dir = makeTmpDir(t, 'gtd-ephem-ops-');
  useIsolatedDataDir(t, dir);
  const cfgPath = path.join(dir, 'config.json');
  const repoDir = path.join(dir, 'repo-alpha');
  fs.mkdirSync(path.join(repoDir, 'factory'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'factory', 'config.json'),
    JSON.stringify({ repo: 'acme/alpha', units: { control: { id: 'Control' }, workers: [{ id: 'Worker-A' }] } }),
    'utf8'
  );

  const db = new DispatchDb(path.join(dir, 'dispatch.db'));
  t.after(() => db.close());
  const initialCfg = upsertSubscription(seedBaseConfig(), makeValidChallenger()).config;
  saveConfig(initialCfg, cfgPath);

  // opUpsertRole rejects invalid ephemeral config and lifecycle switch
  assertErrorCode(
    () =>
      opUpsertRole(
        initialCfg,
        {
          id: 'sub:acme__alpha:challenger',
          repo: 'acme/alpha',
          unit: 'Challenger',
          conversationId: SECRET_CONV_ATTEMPT,
        },
        { configPath: cfgPath }
      ),
    'EPHEMERAL_BIND_FORBIDDEN',
    { secrets: [SECRET_CONV_ATTEMPT] }
  );
  assertErrorCode(
    () =>
      opUpsertRole(
        initialCfg,
        {
          id: 'sub:acme__alpha:challenger',
          repo: 'acme/alpha',
          unit: 'Challenger',
          lifecycle: 'resident',
        },
        { configPath: cfgPath }
      ),
    'LIFECYCLE_IMMUTABLE',
    { status: 409 }
  );

  // opBindConversation (used by window_handshake) rejects ephemeral bind with zero config mutation
  await assertAsyncErrorCode(
    () =>
      opBindConversation(db, initialCfg, {
        subscriptionId: 'sub:acme__alpha:challenger',
        conversationId: SECRET_CONV_POOL,
        windowMode: 'bound',
        host: 'codex',
        skipFsProbe: true,
        configPath: cfgPath,
      }),
    'EPHEMERAL_BIND_FORBIDDEN',
    { status: 409, secrets: [SECRET_CONV_POOL] }
  );
  const afterBind = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const afterChallenger = afterBind.subscriptions.find((s) => s.id === 'sub:acme__alpha:challenger');
  assert.equal(afterChallenger.conversationId, '');
  const afterWorkerA = afterBind.subscriptions
    .find((s) => s.id === 'sub:acme__alpha:worker-pool')
    .poolMembers.find((m) => m.memberId === 'worker-a');
  assert.equal(afterWorkerA.conversationId, SECRET_CONV_POOL);

  // importFactoryConfig preserves existing Challenger subscription and never downgrades existing ephemeral sub
  const imported = await importFactoryConfig(initialCfg, {
    localPath: repoDir,
    repo: 'acme/alpha',
    scopeKey: SCOPE_ALPHA,
    configPath: cfgPath,
  });
  const importedChallenger = imported.config.subscriptions.find((s) => s.id === 'sub:acme__alpha:challenger');
  assert.equal(importedChallenger?.lifecycle, 'ephemeral');
});

test('server actions: ui_save_subscription and ui_bind_conversation map all 5 error codes without leaking conversationId', async (t) => {
  const dir = makeTmpDir(t, 'gtd-ephem-ui-');
  useIsolatedDataDir(t, dir);
  const cfgPath = path.join(dir, 'config.json');
  const initialCfg = upsertSubscription(seedBaseConfig(), makeValidChallenger()).config;
  saveConfig(initialCfg, cfgPath);

  const hostAdapter = createMockHostAdapter({ id: 'antigravity' });
  const handlers = new Map();
  registerRoleActions((name, _def, handler) => handlers.set(name, handler), {
    hostAdapter,
    stateRuntime: makeFakeStateRuntime(hostAdapter),
  });

  const saveCases = [
    {
      label: 'bind forbidden on ephemeral',
      sub: makeValidChallenger({ conversationId: SECRET_CONV_ATTEMPT }),
      code: 'EPHEMERAL_BIND_FORBIDDEN',
    },
    {
      label: 'routeMode forbidden on ephemeral',
      sub: makeValidChallenger({ routeMode: 'per-role' }),
      code: 'EPHEMERAL_ROUTE_MODE_FORBIDDEN',
    },
    {
      label: 'delete cleanup forbidden on ephemeral',
      sub: makeValidChallenger({
        specialist: { readOnly: true, triggerStage: 'stage:judge', cleanupPolicy: 'delete', maxRounds: 2, builtinTemplate: 'challenger' },
      }),
      code: 'EPHEMERAL_DELETE_POLICY_FORBIDDEN',
    },
    {
      label: 'poolMembers forbidden on ephemeral',
      sub: makeValidChallenger({ poolMembers: [{ memberId: 'm1', unit: 'M1' }] }),
      code: 'EPHEMERAL_POOL_FORBIDDEN',
    },
    {
      label: 'ephemeral to resident immutable',
      sub: makeValidChallenger({ lifecycle: 'resident' }),
      code: 'LIFECYCLE_IMMUTABLE',
    },
    {
      label: 'resident to ephemeral immutable (no old convId leak)',
      sub: {
        id: 'sub:acme__alpha:judge',
        scopeKey: SCOPE_ALPHA,
        repo: 'acme/alpha',
        unit: 'Judge',
        role: 'judge',
        routeMode: 'ephemeral',
        lifecycle: 'ephemeral',
      },
      code: 'LIFECYCLE_IMMUTABLE',
    },
  ];

  for (const tc of saveCases) {
    const res = await handlers.get('ui_save_subscription')({ subscription: tc.sub, syncMissingLabels: false }, {});
    const payload = res?.structuredContent;
    assert.equal(payload?.ok, false, tc.label);
    assert.equal(payload?.code, tc.code, tc.label);
    assert.equal(payload?.errorCode, tc.code, tc.label);
    assert.equal(typeof payload?.error, 'string', tc.label);
    assert.ok(payload.error.length > 0, tc.label);
    assertNoConvLeak(res, [SECRET_CONV_ATTEMPT, SECRET_CONV_RESIDENT, SECRET_CONV_POOL]);
  }

  for (const bindArgs of [
    { subscriptionId: 'sub:acme__alpha:challenger', conversationId: SECRET_CONV_POOL, windowMode: 'bound' },
    { subscriptionId: 'sub:acme__alpha:challenger', windowMode: 'ephemeral' },
    { subscriptionId: 'sub:acme__alpha:challenger', windowMode: 'unbind' },
  ]) {
    const res = await handlers.get('ui_bind_conversation')(bindArgs, {});
    const payload = res?.structuredContent;
    assert.equal(payload?.ok, false);
    assert.equal(payload?.code, 'EPHEMERAL_BIND_FORBIDDEN');
    assert.equal(payload?.errorCode, 'EPHEMERAL_BIND_FORBIDDEN');
    assertNoConvLeak(res, [SECRET_CONV_POOL, SECRET_CONV_ATTEMPT]);
  }

  const diskCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const workerA = diskCfg.subscriptions
    .find((s) => s.id === 'sub:acme__alpha:worker-pool')
    .poolMembers.find((m) => m.memberId === 'worker-a');
  assert.equal(workerA.conversationId, SECRET_CONV_POOL);
});

test('control routes: prepareSubscriptionForSave, POST /v1/subscriptions/save, and POST /v1/roles/bind map exact codes with zero leak', async (t) => {
  const { cfgPath, db, center, nodeA, clusterId } = seedClusterFixture(t, { includeChallenger: false });
  const srv = await createControlServer({ db, identity: center, clusterId, port: 0, configPath: cfgPath });
  t.after(() => srv.close());

  // 1. Valid create via Control HTTP route
  const createRes = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: makeValidChallenger(),
  });
  assert.equal(createRes.status, 200);
  assert.equal(createRes.body.ok, true);
  assert.equal(createRes.body.subscription?.lifecycle, 'ephemeral');

  // 2. Omitting lifecycle on update inherits 'ephemeral'
  const { lifecycle: _omit, ...updatePayload } = makeValidChallenger({
    model: 'flash',
    specialist: { readOnly: true, triggerStage: 'stage:judge', cleanupPolicy: 'keep', maxRounds: 4, builtinTemplate: 'challenger' },
  });
  const updateRes = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
    subscription: updatePayload,
  });
  assert.equal(updateRes.status, 200);
  assert.equal(updateRes.body.subscription?.lifecycle, 'ephemeral');
  assert.equal(updateRes.body.subscription?.specialist?.cleanupPolicy, 'keep');

  // 3. prepareSubscriptionForSave rejects resident -> ephemeral and ephemeral -> resident without leaking old convId
  const curCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assertErrorCode(
    () =>
      prepareSubscriptionForSave(
        db.conn,
        curCfg,
        {
          id: 'sub:acme__alpha:judge',
          scopeKey: SCOPE_ALPHA,
          repo: 'acme/alpha',
          unit: 'Judge',
          role: 'judge',
          routeMode: 'ephemeral',
          lifecycle: 'ephemeral',
        },
        nodeA.nodeId,
        center.nodeId,
        'antigravity'
      ),
    'LIFECYCLE_IMMUTABLE',
    { status: 409, secrets: [SECRET_CONV_RESIDENT] }
  );

  // 4. All 5 error codes mapped cleanly to 400/409 (never generic SUBSCRIPTION_CONFLICT)
  const routeCases = [
    {
      sub: makeValidChallenger({ conversationId: SECRET_CONV_ATTEMPT }),
      code: 'EPHEMERAL_BIND_FORBIDDEN',
      statuses: [400, 409],
    },
    {
      sub: makeValidChallenger({ routeMode: 'per-role' }),
      code: 'EPHEMERAL_ROUTE_MODE_FORBIDDEN',
      statuses: [400, 409],
    },
    {
      sub: makeValidChallenger({
        specialist: { readOnly: true, triggerStage: 'stage:judge', cleanupPolicy: 'delete', maxRounds: 2, builtinTemplate: 'challenger' },
      }),
      code: 'EPHEMERAL_DELETE_POLICY_FORBIDDEN',
      statuses: [400, 409],
    },
    {
      sub: makeValidChallenger({ poolMembers: [{ memberId: 'm1', unit: 'M1' }] }),
      code: 'EPHEMERAL_POOL_FORBIDDEN',
      statuses: [400, 409],
    },
    {
      sub: makeValidChallenger({ lifecycle: 'resident' }),
      code: 'LIFECYCLE_IMMUTABLE',
      statuses: [409],
    },
    {
      sub: {
        id: 'sub:acme__alpha:judge',
        scopeKey: SCOPE_ALPHA,
        repo: 'acme/alpha',
        unit: 'Judge',
        role: 'judge',
        routeMode: 'ephemeral',
        lifecycle: 'ephemeral',
      },
      code: 'LIFECYCLE_IMMUTABLE',
      statuses: [409],
    },
  ];

  for (const tc of routeCases) {
    const res = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', { subscription: tc.sub });
    assert.ok(tc.statuses.includes(res.status), `${tc.code}: unexpected status ${res.status}`);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.code, tc.code);
    assert.equal(res.body.errorCode, tc.code);
    assert.notEqual(res.body.code, 'SUBSCRIPTION_CONFLICT');
    assertNoConvLeak(res.body, [SECRET_CONV_ATTEMPT, SECRET_CONV_RESIDENT, SECRET_CONV_POOL]);
  }

  // 5. POST /v1/roles/bind rejects ephemeral with 409 EPHEMERAL_BIND_FORBIDDEN and zero displacement
  const bindRes = await signedPost(srv, center, nodeA, '/v1/roles/bind', {
    nodeId: nodeA.nodeId,
    subscriptionId: 'sub:acme__alpha:challenger',
    conversationId: SECRET_CONV_POOL,
    windowMode: 'bound',
    hostId: 'codex',
  });
  assert.equal(bindRes.status, 409);
  assert.equal(bindRes.body.ok, false);
  assert.equal(bindRes.body.code, 'EPHEMERAL_BIND_FORBIDDEN');
  assert.equal(bindRes.body.errorCode, 'EPHEMERAL_BIND_FORBIDDEN');
  assertNoConvLeak(bindRes.body, [SECRET_CONV_POOL, SECRET_CONV_ATTEMPT]);

  const diskCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const workerA = diskCfg.subscriptions
    .find((s) => s.id === 'sub:acme__alpha:worker-pool')
    .poolMembers.find((m) => m.memberId === 'worker-a');
  assert.equal(workerA.conversationId, SECRET_CONV_POOL);
});

test('architecture & hygiene: pure module constraints, no factory-init pre-seed, and file-size ceilings', async () => {
  const specialistPath = path.join(PROJECT_ROOT, 'src', 'shared', 'ephemeral-specialist.mjs');
  assert.equal(fs.existsSync(specialistPath), true, 'src/shared/ephemeral-specialist.mjs must exist');
  const specialistSrc = fs.readFileSync(specialistPath, 'utf8');
  assert.ok(
    countFileLines(specialistSrc) <= NEW_MODULE_MAX_LINES,
    `ephemeral-specialist.mjs exceeds ${NEW_MODULE_MAX_LINES} lines`
  );
  assert.equal(specialistSrc.includes('\u00b7'), false, 'must not contain U+00B7');
  assert.equal(/node:fs|node:sqlite|better-sqlite3|\/db\.mjs|\/paths\.mjs/.test(specialistSrc), false, 'must be pure without DB/IO imports');

  // Ensure no hardcoded host IDs appear outside comments
  const parsed = scanSourceTokens(specialistSrc);
  const codeWithoutComments = parsed.comments.reduce((acc, c) => acc.replace(c.text, ''), specialistSrc);
  assert.equal(
    /['"`](?:antigravity|codex|claude-code|deepseek-harness)['"`]/.test(codeWithoutComments),
    false,
    'ephemeral-specialist.mjs must not hardcode host IDs'
  );

  // Confirm expected error codes are referenced in the contract module
  for (const code of EXPECTED_ERROR_CODES) {
    assert.equal(specialistSrc.includes(code), true, `ephemeral-specialist.mjs must define ${code}`);
  }

  // File-size limits
  const configLines = countFileLines(fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'shared', 'config.mjs'), 'utf8'));
  assert.ok(configLines <= CONFIG_MJS_CEILING, `config.mjs (${configLines}) exceeds ${CONFIG_MJS_CEILING}`);
  assert.ok(
    configLines - CONFIG_MJS_BASELINE_LINES <= CONFIG_MJS_MAX_NET_GROWTH,
    `config.mjs net growth (${configLines - CONFIG_MJS_BASELINE_LINES}) exceeds +${CONFIG_MJS_MAX_NET_GROWTH}`
  );

  const mutationsLines = countFileLines(
    fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'control', 'mutations.mjs'), 'utf8')
  );
  assert.ok(mutationsLines <= NEW_MODULE_MAX_LINES, `mutations.mjs (${mutationsLines}) exceeds ${NEW_MODULE_MAX_LINES}`);

  // Non-goal: factory-init.mjs must not pre-seed Challenger (single source of truth)
  const factoryInitSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'shared', 'factory-init.mjs'), 'utf8');
  assert.equal(factoryInitSrc.includes('getBuiltinChallengerTemplate'), false);
  assert.equal(/builtinTemplate\s*:\s*['"]challenger['"]/.test(factoryInitSrc), false);

  const hygiene = runStaticHygiene({
    rootDir: PROJECT_ROOT,
    files: [
      'src/shared/ephemeral-specialist.mjs',
      'src/shared/config.mjs',
      'src/shared/factory-protocol.mjs',
      'src/shared/role-bind-guard.mjs',
      'src/server/actions/role.mjs',
      'src/control/mutation-helpers.mjs',
      'src/control/mutations.mjs',
      'src/control/state-projection.mjs',
      'test/ephemeral-specialist-contract.test.mjs',
    ],
    includeDist: false,
    checkGitFactory: false,
  });
  assert.equal(hygiene.ok, true, hygiene.violations.join('\n'));
});

test('rework regressions: omitted-ID CLI/upsert guards, factory customRoles, pre-sanitize convId, projection allowlist, and heterogeneity scope', async (t) => {
  const mod = await loadSpecialistModule();
  const dir = makeTmpDir(t, 'gtd-ephem-rework-');
  useIsolatedDataDir(t, dir);
  const cfgPath = path.join(dir, 'config.json');
  const cliPath = path.join(PROJECT_ROOT, 'bin', 'dispatch.mjs');
  const runCliExpectFail = (args) => {
    let failed = null;
    try {
      execFileSync(process.execPath, [cliPath, ...args], {
        cwd: PROJECT_ROOT,
        env: { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: dir },
        encoding: 'utf8',
      });
    } catch (err) {
      failed = err;
    }
    assert.ok(failed, `expected CLI failure for: ${args.join(' ')}`);
    assert.notEqual(failed.status, 0);
    return `${failed.stdout || ''}\n${failed.stderr || ''}`;
  };

  // 1. Omitted ID on upsertSubscription / real CLI cannot overwrite saved Challenger or flip Judge <-> Challenger, while ensureUniqueId keeps new-create semantics
  const tpl = mod.getBuiltinChallengerTemplate({ repo: 'acme/alpha' });
  const seeded = upsertSubscription(seedBaseConfig(), tpl);
  const judgeCanonical = upsertSubscription(seeded.config, {
    repo: 'acme/alpha',
    unit: 'Judge',
    role: 'judge',
    routeMode: 'per-role',
    conversationId: SECRET_CONV_RESIDENT,
  });
  saveConfig(judgeCanonical.config, cfgPath);
  const beforeCliRaw = fs.readFileSync(cfgPath, 'utf8');

  const cliOut1 = runCliExpectFail([
    'role', 'upsert', '--repo', 'acme/alpha', '--unit', 'Challenger',
    '--route-mode', 'per-role', '--conversation', SECRET_CONV_ATTEMPT, '--no-sync-labels',
  ]);
  assert.ok(cliOut1.includes('EPHEMERAL_BIND_FORBIDDEN') || cliOut1.includes('cannot bind'));
  assertNoConvLeak(cliOut1, [SECRET_CONV_ATTEMPT]);
  assert.equal(fs.readFileSync(cfgPath, 'utf8'), beforeCliRaw);

  assertErrorCode(
    () => upsertSubscription(judgeCanonical.config, { repo: 'acme/alpha', unit: 'Challenger', lifecycle: 'resident' }),
    'LIFECYCLE_IMMUTABLE',
    { status: 409 }
  );
  assertErrorCode(
    () => upsertSubscription(judgeCanonical.config, { repo: 'acme/alpha', unit: 'Judge', role: 'judge', lifecycle: 'ephemeral' }),
    'LIFECYCLE_IMMUTABLE',
    { status: 409, secrets: [SECRET_CONV_RESIDENT] }
  );
  assert.equal(fs.readFileSync(cfgPath, 'utf8'), beforeCliRaw);

  const uniqueNew = upsertSubscription(
    judgeCanonical.config,
    { repo: 'acme/alpha', unit: 'Challenger', role: 'custom', routeMode: 'per-role', conversationId: SECRET_CONV_RESIDENT },
    { ensureUniqueId: true }
  );
  assert.notEqual(uniqueNew.subscription.id, tpl.id);
  assert.equal(uniqueNew.config.subscriptions.find((s) => s.id === tpl.id)?.lifecycle, 'ephemeral');

  // 3. Non-empty conversationId with spaces or >128 chars rejected BEFORE normalizeConversationId clears it
  const spaceConv = 'conv with spaces';
  const longConv = 'c'.repeat(129);
  for (const badConv of [spaceConv, longConv]) {
    assertErrorCode(
      () => normalizeSubscriptionConfig({ ...tpl, conversationId: badConv }),
      'EPHEMERAL_BIND_FORBIDDEN',
      { secrets: [badConv] }
    );
    assertErrorCode(
      () => upsertSubscription(judgeCanonical.config, { repo: 'acme/alpha', unit: 'Challenger', conversationId: badConv }),
      'EPHEMERAL_BIND_FORBIDDEN',
      { secrets: [badConv] }
    );
    const cliOutBad = runCliExpectFail([
      'role', 'upsert', '--no-sync-labels', '--json',
      JSON.stringify({ repo: 'acme/alpha', unit: 'Challenger', lifecycle: 'ephemeral', conversationId: badConv }),
    ]);
    assertNoConvLeak(cliOutBad, [badConv]);
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), beforeCliRaw);
  }

  // 2. importFactoryConfig preserves valid Challenger customRoles and fails closed with zero disk writes on invalid customRoles
  const repoDir = path.join(dir, 'repo-factory-custom');
  const factoryFile = path.join(repoDir, 'factory', 'config.json');
  fs.mkdirSync(path.dirname(factoryFile), { recursive: true });
  const keepTpl = mod.getBuiltinChallengerTemplate({ repo: 'acme/alpha', specialist: { cleanupPolicy: 'keep', maxRounds: 4 } });
  fs.writeFileSync(factoryFile, JSON.stringify({ repo: 'acme/alpha', customRoles: [keepTpl] }), 'utf8');
  const freshCfgPath = path.join(dir, 'fresh-import-config.json');
  const importedValid = await importFactoryConfig(normalizeConfig({}), {
    localPath: repoDir,
    repo: 'acme/alpha',
    configPath: freshCfgPath,
  });
  const importedChallenger = importedValid.config.subscriptions.find((s) => s.id === keepTpl.id);
  assert.equal(importedChallenger?.lifecycle, 'ephemeral');
  assert.equal(importedChallenger?.specialist?.cleanupPolicy, 'keep');
  assert.equal(importedChallenger?.specialist?.maxRounds, 4);

  const invalidImportCfgPath = path.join(dir, 'invalid-import-config.json');
  for (const tc of [
    { item: { ...keepTpl, specialist: { ...keepTpl.specialist, cleanupPolicy: 'delete' } }, code: 'EPHEMERAL_DELETE_POLICY_FORBIDDEN' },
    { item: { ...keepTpl, conversationId: SECRET_CONV_ATTEMPT }, code: 'EPHEMERAL_BIND_FORBIDDEN' },
    { item: { ...keepTpl, routeMode: 'per-role' }, code: 'EPHEMERAL_ROUTE_MODE_FORBIDDEN' },
    { item: { ...keepTpl, poolMembers: [{ memberId: 'm1', unit: 'M1' }] }, code: 'EPHEMERAL_POOL_FORBIDDEN' },
  ]) {
    fs.writeFileSync(factoryFile, JSON.stringify({ repo: 'acme/alpha', customRoles: [tc.item] }), 'utf8');
    await assertAsyncErrorCode(
      () => importFactoryConfig(normalizeConfig({}), { localPath: repoDir, repo: 'acme/alpha', configPath: invalidImportCfgPath }),
      tc.code,
      { secrets: [SECRET_CONV_ATTEMPT] }
    );
    assert.equal(fs.existsSync(invalidImportCfgPath), false);
  }

  // 4. buildSanitizedScopeProjection projects only the 5 canonical specialist fields (strips unknown/legacy fields)
  const clusterFixture = seedClusterFixture(t, { includeChallenger: false });
  const manualCfg = JSON.parse(fs.readFileSync(clusterFixture.cfgPath, 'utf8'));
  manualCfg.subscriptions.push({
    ...makeValidChallenger({ hostId: 'codex' }),
    specialist: {
      readOnly: false,
      triggerStage: 'stage:work',
      cleanupPolicy: 'keep',
      maxRounds: 99,
      builtinTemplate: 'challenger',
      conversationId: SECRET_CONV_ATTEMPT,
      extraNote: 'synthetic-unknown-marker',
    },
  });
  fs.writeFileSync(clusterFixture.cfgPath, JSON.stringify(manualCfg, null, 2), 'utf8');
  const scopeProj = buildSanitizedScopeProjection(clusterFixture.db, clusterFixture.cfgPath, SCOPE_ALPHA, Date.now(), {
    senderNodeId: clusterFixture.nodeA.nodeId,
    centerNodeId: clusterFixture.center.nodeId,
    centerHostId: 'antigravity',
  });
  const projChallenger = scopeProj.subscriptions.find((s) => s.id === 'sub:acme__alpha:challenger');
  assert.deepEqual(projChallenger?.specialist, {
    readOnly: true,
    triggerStage: 'stage:judge',
    cleanupPolicy: 'keep',
    maxRounds: 10,
    builtinTemplate: 'challenger',
  });
  assertNoConvLeak(projChallenger, [SECRET_CONV_ATTEMPT, 'synthetic-unknown-marker']);

  manualCfg.subscriptions[manualCfg.subscriptions.length - 1].specialist = { cleanupPolicy: 'delete', extraNote: 'legacy-delete' };
  fs.writeFileSync(clusterFixture.cfgPath, JSON.stringify(manualCfg, null, 2), 'utf8');
  const legacyProj = buildSanitizedScopeProjection(clusterFixture.db, clusterFixture.cfgPath, SCOPE_ALPHA, Date.now(), {
    senderNodeId: clusterFixture.nodeA.nodeId,
    centerNodeId: clusterFixture.center.nodeId,
    centerHostId: 'antigravity',
  });
  const legacyChallenger = legacyProj.subscriptions.find((s) => s.id === 'sub:acme__alpha:challenger');
  assert.deepEqual(legacyChallenger?.specialist, {
    readOnly: true,
    triggerStage: 'stage:judge',
    cleanupPolicy: 'archive',
    maxRounds: 2,
    builtinTemplate: '',
  });
  assertNoConvLeak(legacyChallenger, ['legacy-delete']);

  // 5. evaluateHeterogeneityWarning resolves scope from repo/account/gitHost when explicit scopeKey is absent
  const alphaTplNoScopeKey = {
    repo: 'acme/alpha',
    unit: 'Challenger',
    role: 'custom',
    hostId: 'codex',
    model: 'gpt-5.4',
    lifecycle: 'ephemeral',
  };
  const crossRepoWorker = { repo: 'acme/beta', unit: 'Worker', role: 'worker', hostId: 'codex', model: 'gpt-5.4', enabled: true };
  const otherAcctWorker = { repo: 'acme/alpha', githubAccountId: 'ghacct:other', unit: 'Worker', role: 'worker', hostId: 'codex', model: 'gpt-5.4', enabled: true };
  const sameScopeWorker = { repo: 'acme/alpha', unit: 'Worker', role: 'worker', hostId: 'codex', model: 'gpt-5.4', enabled: true };
  assert.equal(mod.evaluateHeterogeneityWarning(alphaTplNoScopeKey, [crossRepoWorker]).sameHostModel, false);
  assert.equal(mod.evaluateHeterogeneityWarning(alphaTplNoScopeKey, [otherAcctWorker]).sameHostModel, false);
  assert.equal(mod.evaluateHeterogeneityWarning(alphaTplNoScopeKey, [crossRepoWorker, otherAcctWorker, sameScopeWorker]).sameHostModel, true);
});

test('rework regressions 2: omitted vs explicit blank/invalid routeMode on normalize, upsert, save/load roundtrip, and no-disk-mutation', async (t) => {
  const mod = await loadSpecialistModule();
  const dir = makeTmpDir(t, 'gtd-ephem-routemode-');
  useIsolatedDataDir(t, dir);

  // 1. Omitted routeMode defaults cleanly to 'ephemeral' across normalize, upsert, and save/load roundtrip
  const { routeMode: _omittedRouteMode, ...omittedRouteTpl } = mod.getBuiltinChallengerTemplate({ repo: 'acme/alpha' });
  assert.doesNotThrow(() => mod.assertEphemeralSpecialistValid(omittedRouteTpl));
  const normOmitted = normalizeSubscriptionConfig(omittedRouteTpl);
  assert.equal(normOmitted.lifecycle, 'ephemeral');
  assert.equal(normOmitted.routeMode, 'ephemeral');

  const cfg0 = createDefaultConfig();
  const upsertedOmitted = upsertSubscription(cfg0, omittedRouteTpl);
  assert.equal(upsertedOmitted.subscription.lifecycle, 'ephemeral');
  assert.equal(upsertedOmitted.subscription.routeMode, 'ephemeral');

  const roundtripPath = path.join(dir, 'roundtrip-config.json');
  saveConfig(upsertedOmitted.config, roundtripPath);
  const reloaded = loadConfig(roundtripPath);
  const reloadedSub = reloaded.subscriptions.find((s) => s.id === omittedRouteTpl.id);
  assert.equal(reloadedSub?.lifecycle, 'ephemeral');
  assert.equal(reloadedSub?.routeMode, 'ephemeral');
  assert.equal(reloadedSub?.conversationId, '');
  assert.equal(reloadedSub?.specialist?.cleanupPolicy, 'archive');
  const beforeRoundtripRaw = fs.readFileSync(roundtripPath, 'utf8');

  // Updating an existing ephemeral subscription with omitted routeMode (mergeExisting: false) still succeeds
  const { routeMode: _omitUpdate, ...patchWithoutRoute } = mod.getBuiltinChallengerTemplate({
    repo: 'acme/alpha',
    model: 'flash',
    specialist: { cleanupPolicy: 'keep', maxRounds: 3 },
  });
  const updatedOmitted = upsertSubscription(reloaded, patchWithoutRoute, { mergeExisting: false });
  assert.equal(updatedOmitted.subscription.lifecycle, 'ephemeral');
  assert.equal(updatedOmitted.subscription.routeMode, 'ephemeral');
  assert.equal(updatedOmitted.subscription.specialist.cleanupPolicy, 'keep');

  // 2. Explicit blank / whitespace / empty-array / null / non-string routeMode must fail closed everywhere
  const invalidRouteModes = ['   ', '\t', '', [], null, ['ephemeral'], 'per-role', 'pool'];
  const freshSavePath = path.join(dir, 'never-created-config.json');
  const tpl = mod.getBuiltinChallengerTemplate({ repo: 'acme/alpha' });

  for (const badRouteMode of invalidRouteModes) {
    const badSub = { ...tpl, routeMode: badRouteMode };
    assertErrorCode(
      () => mod.assertEphemeralSpecialistValid(badSub),
      'EPHEMERAL_ROUTE_MODE_FORBIDDEN',
      { status: 400 }
    );
    assertErrorCode(
      () => normalizeSubscriptionConfig(badSub),
      'EPHEMERAL_ROUTE_MODE_FORBIDDEN',
      { status: 400 }
    );
    assertErrorCode(
      () => upsertSubscription(createDefaultConfig(), badSub),
      'EPHEMERAL_ROUTE_MODE_FORBIDDEN',
      { status: 400 }
    );
    assertErrorCode(
      () => upsertSubscription(reloaded, badSub, { mergeExisting: true }),
      'EPHEMERAL_ROUTE_MODE_FORBIDDEN',
      { status: 400 }
    );
    assertErrorCode(
      () => upsertSubscription(reloaded, badSub, { mergeExisting: false }),
      'EPHEMERAL_ROUTE_MODE_FORBIDDEN',
      { status: 400 }
    );
    // saveConfig rejects before touching disk (neither creates fresh file nor mutates existing file)
    assertErrorCode(
      () => saveConfig({ ...createDefaultConfig(), subscriptions: [badSub] }, freshSavePath),
      'EPHEMERAL_ROUTE_MODE_FORBIDDEN',
      { status: 400 }
    );
    assert.equal(fs.existsSync(freshSavePath), false);
    assertErrorCode(
      () => saveConfig({ ...reloaded, subscriptions: [badSub] }, roundtripPath),
      'EPHEMERAL_ROUTE_MODE_FORBIDDEN',
      { status: 400 }
    );
    assert.equal(fs.readFileSync(roundtripPath, 'utf8'), beforeRoundtripRaw);
    assert.doesNotThrow(() => loadConfig(roundtripPath));
  }

  // 3. UI & Control HTTP save paths also reject blank/array routeMode with zero disk mutation
  const { cfgPath, db, center, nodeA, clusterId } = seedClusterFixture(t, { includeChallenger: true });
  const beforeClusterRaw = fs.readFileSync(cfgPath, 'utf8');
  const srv = await createControlServer({ db, identity: center, clusterId, port: 0, configPath: cfgPath });
  t.after(() => srv.close());

  for (const badRouteMode of ['   ', '\t', '', [], null]) {
    const res = await signedPost(srv, center, nodeA, '/v1/subscriptions/save', {
      subscription: makeValidChallenger({ routeMode: badRouteMode }),
    });
    assert.equal(res.status, 400);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.code, 'EPHEMERAL_ROUTE_MODE_FORBIDDEN');
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), beforeClusterRaw);
  }

  const hostAdapter = createMockHostAdapter({ id: 'antigravity' });
  const handlers = new Map();
  registerRoleActions((name, _def, handler) => handlers.set(name, handler), {
    hostAdapter,
    stateRuntime: makeFakeStateRuntime(hostAdapter),
  });
  saveConfig(reloaded, path.join(dir, 'config.json'));
  const beforeUiRaw = fs.readFileSync(path.join(dir, 'config.json'), 'utf8');
  for (const badRouteMode of ['   ', '\t', '', [], null]) {
    const res = await handlers.get('ui_save_subscription')(
      { subscription: makeValidChallenger({ routeMode: badRouteMode }), syncMissingLabels: false },
      {}
    );
    assert.equal(res?.structuredContent?.ok, false);
    assert.equal(res?.structuredContent?.code, 'EPHEMERAL_ROUTE_MODE_FORBIDDEN');
    assert.equal(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'), beforeUiRaw);
  }

  // 4. Raw pre-sanitization conversationId check remains enforced alongside routeMode fix
  assertErrorCode(
    () => normalizeSubscriptionConfig({ ...omittedRouteTpl, conversationId: 'conv with spaces' }),
    'EPHEMERAL_BIND_FORBIDDEN',
    { secrets: ['conv with spaces'] }
  );
});
