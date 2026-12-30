import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { consumeSseStream } from '../src/client/control-client-state.mjs';
import { createControlServer } from '../src/control/server.mjs';
import { pinnedHttpsRequest, pinnedHttpsStreamRequest } from '../src/control/tls-pin.mjs';
import { signEnvelope } from '../src/shared/cluster/envelope.mjs';
import { loadOrCreateNodeIdentity } from '../src/shared/cluster/identity.mjs';
import { createPairingVoucher, signPairingProof } from '../src/shared/cluster/pairing.mjs';
import { normalizeConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { getPendingRebind, getPendingRebindsMap, PENDING_REBINDS_KV_KEY } from '../src/shared/pending-rebinds-store.mjs';

const WORKTREE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const PEER_REVOKE_URL = pathToFileURL(path.join(WORKTREE_ROOT, 'src/shared/cluster/peer-revoke.mjs')).href;
const CONTROL_ACTIONS_PATH = path.join(WORKTREE_ROOT, 'src/server/actions/control.mjs');
const SCOPE_ALPHA = 'github.com|default|acme/alpha';
const SCOPE_BETA = 'github.com|default|acme/beta';
const SELF_REVOKE_PATH = '/v1/peers/self-revoke';
const EXPECTED_RESPONSE_KEYS = [
  'affectedBoundCount',
  'affectedRoles',
  'nodeId',
  'ok',
  'promotedRebindCount',
  'reconciledDispatchCount',
  'revokedAt',
  'saltEpoch',
  'status',
];

function makeTmpDir(t, prefix = 'gtd-self-revoke-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedNodes(t, { clusterId = 'cluster-self-revoke-01', nowMs = Date.now() } = {}) {
  const rootDir = makeTmpDir(t);
  const centerDir = path.join(rootDir, 'center');
  const peerADir = path.join(rootDir, 'peer-a');
  const peerBDir = path.join(rootDir, 'peer-b');
  const peerCDir = path.join(rootDir, 'peer-c');
  const strangerDir = path.join(rootDir, 'stranger');
  for (const d of [centerDir, peerADir, peerBDir, peerCDir, strangerDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const db = new DispatchDb(path.join(centerDir, 'dispatch.db'));
  t.after(() => {
    try {
      db.close();
    } catch (err) {
      assert.match(String(err?.message || err), /not open|closed/i);
    }
  });
  const center = loadOrCreateNodeIdentity(centerDir);
  const peerA = loadOrCreateNodeIdentity(peerADir);
  const peerB = loadOrCreateNodeIdentity(peerBDir);
  const peerC = loadOrCreateNodeIdentity(peerCDir);
  const stranger = loadOrCreateNodeIdentity(strangerDir);
  const clusterState = db.initOrGetClusterState({ clusterId, centerNodeId: center.nodeId, nowMs });
  return { rootDir, centerDir, db, center, peerA, peerB, peerC, stranger, clusterId, clusterState };
}

function signFor({ method, reqPath, rawBody = Buffer.alloc(0), sender, center, controlEpoch = 1 }) {
  return signEnvelope({
    method,
    path: reqPath,
    rawBody,
    senderNodeId: sender.nodeId,
    targetNodeId: center.nodeId,
    centerNodeId: center.nodeId,
    controlEpoch,
    privKeyPem: sender.privKeyPem,
  });
}

async function signedJsonRequest({ srv, center, sender, method = 'POST', reqPath, payload = {}, controlEpoch = 1 }) {
  const rawBody = method === 'GET' ? Buffer.alloc(0) : Buffer.from(JSON.stringify(payload), 'utf8');
  return pinnedHttpsRequest({
    url: srv.url,
    expectedPubKeyFp: center.pubKeyFp,
    method,
    path: reqPath,
    body: method === 'GET' ? undefined : rawBody,
    envelope: signFor({ method, reqPath, rawBody, sender, center, controlEpoch }),
    timeoutMs: 4000,
  });
}

async function pairViaHttp(db, { srv, clusterId, center, peer, displayName = 'Thin Client' }) {
  const voucher = createPairingVoucher(db.conn, {
    clusterId,
    centerNodeId: center.nodeId,
    pubKeyFp: center.pubKeyFp,
    ttlMs: 60_000,
  });
  const tsMs = Date.now();
  const nonce = crypto.randomBytes(16).toString('hex');
  const signature = signPairingProof({
    voucherId: voucher.voucherId,
    centerNodeId: center.nodeId,
    nodeId: peer.nodeId,
    pubKeyFp: peer.pubKeyFp,
    tsMs,
    nonce,
    privKeyPem: peer.privKeyPem,
  });
  const payload = {
    voucherId: voucher.voucherId,
    pairingToken: voucher.pairingToken,
    nodeId: peer.nodeId,
    pubKeyPem: peer.pubKeyPem,
    displayName,
    locality: 'local',
    tsMs,
    nonce,
    signature,
  };
  const res = await pinnedHttpsRequest({
    url: srv.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'POST',
    path: '/v1/pair/accept',
    body: payload,
  });
  return { res, voucher, payload };
}

function writeTestConfig(rootDir, centerDir, { peerA, peerB }) {
  const cfgPath = path.join(centerDir, 'config.json');
  const cfg = normalizeConfig({
    version: 1,
    dispatchEnabled: true,
    repos: [
      { id: `repo:${SCOPE_ALPHA}`, scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', localPath: path.join(rootDir, 'repos/alpha'), enabled: true },
      { id: `repo:${SCOPE_BETA}`, scopeKey: SCOPE_BETA, repo: 'acme/beta', localPath: path.join(rootDir, 'repos/beta'), enabled: true },
    ],
    subscriptions: [
      {
        id: 'sub:alpha:worker',
        scopeKey: SCOPE_ALPHA,
        repo: 'acme/alpha',
        name: 'Alpha Worker',
        unit: 'Worker-A',
        role: 'worker',
        routeMode: 'per-role',
        nodeId: peerA.nodeId,
        hostId: 'codex',
        conversationId: 'conv-secret-a-worker',
        enabled: true,
      },
      {
        id: 'sub:alpha:pool',
        scopeKey: SCOPE_ALPHA,
        repo: 'acme/alpha',
        name: 'Alpha Pool',
        unit: 'Pool-A',
        role: 'worker',
        routeMode: 'pool',
        nodeId: peerB.nodeId,
        hostId: 'codex',
        enabled: true,
        poolMembers: [
          {
            memberId: 'w-a',
            unit: 'Pool-A',
            windowMode: 'bound',
            nodeId: peerA.nodeId,
            hostId: 'codex',
            conversationId: 'conv-secret-a-pool',
            enabled: true,
          },
          {
            memberId: 'w-b',
            unit: 'Pool-B',
            windowMode: 'bound',
            hostId: 'codex',
            conversationId: 'conv-b-pool',
            enabled: true,
          },
        ],
      },
      {
        id: 'sub:alpha:judge',
        scopeKey: SCOPE_ALPHA,
        repo: 'acme/alpha',
        name: 'Alpha Judge',
        unit: 'Judge-A',
        role: 'judge',
        routeMode: 'ephemeral',
        nodeId: peerA.nodeId,
        hostId: 'codex',
        conversationId: '',
        enabled: true,
      },
      {
        id: 'sub:alpha:planner',
        scopeKey: SCOPE_ALPHA,
        repo: 'acme/alpha',
        name: 'Alpha Planner',
        unit: 'Planner-A',
        role: 'planner',
        routeMode: 'per-role',
        nodeId: peerA.nodeId,
        hostId: 'codex',
        conversationId: '',
        enabled: true,
      },
      {
        id: 'sub:beta:sensor',
        scopeKey: SCOPE_BETA,
        repo: 'acme/beta',
        name: 'Beta Sensor',
        unit: 'Sensor-B',
        role: 'sensor',
        routeMode: 'per-role',
        nodeId: peerB.nodeId,
        hostId: 'codex',
        conversationId: 'conv-b-beta',
        enabled: true,
      },
    ],
  });
  saveConfig(cfg, cfgPath);
  return { cfgPath, cfg };
}

function seedDispatchRow(db, {
  eventKey,
  subId = 'sub:alpha:worker',
  scopeKey = SCOPE_ALPHA,
  repo = 'acme/alpha',
  number,
  unit = 'Worker-A',
  slot = 'default',
  routeMode = 'per-role',
  status,
  targetNodeId = '',
  claimedNodeId = '',
  claimedHostId = '',
  deliveryId = '',
  targetConvId = '',
  ts,
}) {
  db.claimDispatchEvent({
    eventKey,
    subscriptionId: subId,
    scopeKey,
    repo,
    number,
    unit,
    slot,
    routeMode,
    targetNodeId,
    targetHostId: 'codex',
    nowMs: ts,
  });
  db.updateDispatchStatus(eventKey, status, { deliveryId, detail: status, targetConversationId: targetConvId }, ts);
  if (claimedNodeId || claimedHostId) {
    db.conn
      .prepare('UPDATE dispatch_log SET claimed_node_id = ?, claimed_host_id = ? WHERE event_key = ?')
      .run(claimedNodeId, claimedHostId, eventKey);
  }
}

function parseSseFrames(text) {
  const frames = [];
  for (const block of String(text || '').split(/\r?\n\r?\n/)) {
    if (!block) continue;
    let event = 'message';
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length > 0 || event !== 'message') {
      const raw = dataLines.join('\n');
      let data = raw;
      try {
        data = JSON.parse(raw);
      } catch (err) {
        data = { __rawText: raw, __parseError: String(err?.message || err) };
      }
      frames.push({ event, data });
    }
  }
  return frames;
}

function readSseUntil(handle, predicate, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    let text = '';
    let ended = false;
    let closed = false;
    let settled = false;
    const snap = () => ({ text, frames: parseSseFrames(text), ended, closed });
    const cleanup = () => {
      clearTimeout(timer);
      handle.stream.off('data', onData);
      handle.stream.off('end', onEnd);
      handle.stream.off('close', onClose);
      handle.stream.off('error', onErr);
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(snap());
    };
    const check = () => {
      if (predicate(snap())) finish();
    };
    const onData = (c) => {
      text += c.toString('utf8');
      check();
    };
    const onEnd = () => {
      ended = true;
      check();
    };
    const onClose = () => {
      closed = true;
      check();
    };
    const onErr = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(snap());
    }, timeoutMs);
    timer.unref?.();
    handle.stream.on('data', onData);
    handle.stream.on('end', onEnd);
    handle.stream.on('close', onClose);
    handle.stream.on('error', onErr);
  });
}

test('peer-revoke.mjs exports sanitized collectBoundRolesForNode and control.mjs reuses it without duplication', async () => {
  const peerRevokeMod = await import(PEER_REVOKE_URL);
  assert.equal(typeof peerRevokeMod.collectBoundRolesForNode, 'function');

  const nodeA = 'node:aaaa1111bbbb2222';
  const nodeB = 'node:cccc3333dddd4444';
  const cfg = {
    subscriptions: [
      {
        id: 'sub:a:worker',
        repo: 'acme/alpha',
        unit: 'Worker-A',
        role: 'worker',
        routeMode: 'per-role',
        nodeId: nodeA,
        conversationId: 'conv-secret-1',
      },
      {
        id: 'sub:a:pool',
        repo: 'acme/alpha',
        unit: 'Pool',
        role: 'worker',
        routeMode: 'pool',
        nodeId: nodeA,
        poolMembers: [
          { memberId: 'm-inherit', unit: 'Pool-Inherit', windowMode: 'bound', conversationId: 'conv-secret-2' },
          { memberId: 'm-override-b', unit: 'Pool-B', windowMode: 'bound', nodeId: nodeB, conversationId: 'conv-b' },
          { memberId: 'm-eph', unit: 'Pool-Eph', windowMode: 'ephemeral', conversationId: 'conv-secret-3' },
          { memberId: 'm-empty', unit: 'Pool-Empty', windowMode: 'bound', conversationId: '' },
        ],
      },
      {
        id: 'sub:b:pool',
        repo: 'acme/beta',
        unit: 'Beta-Pool',
        role: 'judge',
        routeMode: 'pool',
        nodeId: nodeB,
        poolMembers: [
          { memberId: 'm-override-a', unit: 'Beta-A', windowMode: 'bound', nodeId: nodeA, conversationId: 'conv-secret-4' },
        ],
      },
      {
        id: 'sub:a:eph',
        repo: 'acme/alpha',
        unit: 'Judge-A',
        role: 'judge',
        routeMode: 'ephemeral',
        nodeId: nodeA,
        conversationId: 'conv-secret-5',
      },
      {
        id: 'sub:a:unbound',
        repo: 'acme/alpha',
        unit: 'Planner-A',
        role: 'planner',
        routeMode: 'per-role',
        nodeId: nodeA,
        conversationId: 'not valid space',
      },
    ],
  };

  assert.deepEqual(peerRevokeMod.collectBoundRolesForNode(cfg, ''), []);
  const roles = peerRevokeMod.collectBoundRolesForNode(cfg, nodeA);
  assert.deepEqual(roles, [
    { repo: 'acme/alpha', unit: 'Worker-A', role: 'worker' },
    { repo: 'acme/alpha', unit: 'Pool-Inherit', role: 'worker', memberId: 'm-inherit' },
    { repo: 'acme/beta', unit: 'Beta-A', role: 'judge', memberId: 'm-override-a' },
  ]);
  const serialized = JSON.stringify(roles);
  assert.equal(serialized.includes('conversationId'), false);
  assert.equal(serialized.includes('conv-secret'), false);
  assert.equal(serialized.includes(nodeA), false);

  const controlActionsSrc = fs.readFileSync(CONTROL_ACTIONS_PATH, 'utf8');
  assert.match(controlActionsSrc, /import\s*\{[^}]*\bcollectBoundRolesForNode\b[^}]*\}\s*from\s*['"]\.\.\/\.\.\/shared\/cluster\/peer-revoke\.mjs['"]/);
  assert.doesNotMatch(controlActionsSrc, /function\s+collectBoundRolesForNode\s*\(/);

  // Synthetic absolute paths, embedded paths, and secrets must be redacted while preserving normal values and counts
  const syntheticPosixPerRole = '/synthetic/center/local/per-role-unit';
  const syntheticUsersPool = '/Users/synthetic-admin/private/pool-unit';
  const syntheticEmbedded = 'Worker /synthetic/embedded/abs-path';
  const syntheticWin = 'C:\\Users\\synthetic\\secret-member';
  const syntheticFileUri = 'file:///var/run/secret-unit';
  const syntheticToken = 'ghp_abcdefghijklmnopqrstuvwxyz123456';
  const dirtyCfg = {
    repos: [{ localPath: '/synthetic/repo/workspace-root' }],
    subscriptions: [
      {
        id: 'sub:dirty:per-role',
        repo: 'acme/alpha',
        unit: syntheticPosixPerRole,
        role: 'worker',
        routeMode: 'per-role',
        nodeId: nodeA,
        conversationId: 'conv-dirty-1',
      },
      {
        id: 'sub:dirty:pool',
        repo: 'acme/alpha',
        unit: 'Pool',
        role: 'worker',
        routeMode: 'pool',
        nodeId: nodeA,
        poolMembers: [
          {
            memberId: 'm-users-path',
            unit: syntheticUsersPool,
            windowMode: 'bound',
            conversationId: 'conv-dirty-2',
          },
          {
            memberId: syntheticWin,
            unit: syntheticEmbedded,
            windowMode: 'bound',
            conversationId: 'conv-dirty-3',
          },
          {
            memberId: 'm-token',
            unit: `${syntheticFileUri} ${syntheticToken}`,
            windowMode: 'bound',
            conversationId: 'conv-dirty-4',
          },
          {
            memberId: 'm-embedded-file-uri',
            unit: `Worker ${syntheticFileUri}`,
            windowMode: 'bound',
            conversationId: 'conv-dirty-4b',
          },
        ],
      },
      {
        id: 'sub:dirty:normal',
        repo: 'acme/beta',
        unit: 'Judge-Normal',
        role: 'judge',
        routeMode: 'per-role',
        nodeId: nodeA,
        conversationId: 'conv-dirty-5',
      },
    ],
  };

  const sanitizedRoles = peerRevokeMod.collectBoundRolesForNode(dirtyCfg, nodeA);
  assert.equal(sanitizedRoles.length, 6);
  assert.deepEqual(sanitizedRoles[0], { repo: 'acme/alpha', unit: '[REDACTED_PATH]', role: 'worker' });
  assert.deepEqual(sanitizedRoles[1], {
    repo: 'acme/alpha',
    unit: '[REDACTED_PATH]',
    role: 'worker',
    memberId: 'm-users-path',
  });
  assert.deepEqual(sanitizedRoles[2], {
    repo: 'acme/alpha',
    unit: 'Worker [REDACTED_PATH]',
    role: 'worker',
    memberId: '[REDACTED_PATH]',
  });
  assert.deepEqual(sanitizedRoles[3], {
    repo: 'acme/alpha',
    unit: '[REDACTED_PATH]',
    role: 'worker',
    memberId: 'm-token',
  });
  assert.deepEqual(sanitizedRoles[4], {
    repo: 'acme/alpha',
    unit: 'Worker [REDACTED_PATH]',
    role: 'worker',
    memberId: 'm-embedded-file-uri',
  });
  assert.deepEqual(sanitizedRoles[5], { repo: 'acme/beta', unit: 'Judge-Normal', role: 'judge' });
  const sanitizedJson = JSON.stringify(sanitizedRoles);
  for (const forbidden of [
    syntheticPosixPerRole,
    syntheticUsersPool,
    '/synthetic/embedded/abs-path',
    'secret-member',
    'secret-unit',
    syntheticToken,
    'conv-dirty',
    nodeA,
  ]) {
    assert.equal(sanitizedJson.includes(forbidden), false, `shared projection leaked: ${forbidden}`);
  }

  // Round 2 boundary: Chinese punctuation, paths with spaces (quoted/parenthesized/unquoted), and normal names
  const cjkSpaceCfg = {
    subscriptions: [
      {
        id: 'sub:cjk:1',
        repo: 'acme/alpha',
        unit: '开发（/Users/demo/Projects/widget）',
        role: 'worker',
        routeMode: 'per-role',
        nodeId: nodeA,
        conversationId: 'conv-cjk-1',
      },
      {
        id: 'sub:cjk:2',
        repo: 'acme/alpha',
        unit: '工作目录：/opt/work/testing',
        role: 'worker',
        routeMode: 'per-role',
        nodeId: nodeA,
        conversationId: 'conv-cjk-2',
      },
      {
        id: 'sub:cjk:pool',
        repo: 'acme/alpha',
        unit: 'Pool',
        role: 'worker',
        routeMode: 'pool',
        nodeId: nodeA,
        poolMembers: [
          {
            memberId: 'm-space-quoted',
            unit: 'Worker ("/Users/demo/Application Support/Widget")',
            windowMode: 'bound',
            conversationId: 'conv-cjk-3',
          },
          {
            memberId: 'm-space-paren',
            unit: '开发（/Users/demo/Application Support/Widget）',
            windowMode: 'bound',
            conversationId: 'conv-cjk-4',
          },
          {
            memberId: 'm-space-win',
            unit: 'Worker "C:\\Program Files\\Workspace\\Fixture"',
            windowMode: 'bound',
            conversationId: 'conv-cjk-5',
          },
          {
            memberId: 'm-space-unquoted',
            unit: '工作目录：/opt/Files/Workspace/Fixture',
            windowMode: 'bound',
            conversationId: 'conv-cjk-6',
          },
          {
            memberId: 'm-space-ambiguous',
            unit: 'Worker /Users/demo/Application Support/Widget',
            windowMode: 'bound',
            conversationId: 'conv-cjk-7',
          },
          {
            memberId: 'm-normal-cjk',
            unit: '设计 / 验收',
            windowMode: 'bound',
            conversationId: 'conv-cjk-8',
          },
          {
            memberId: 'm-normal-sub',
            unit: 'Worker (dev/qa)',
            windowMode: 'bound',
            conversationId: 'conv-cjk-9',
          },
        ],
      },
    ],
  };
  const cjkSpaceRoles = peerRevokeMod.collectBoundRolesForNode(cjkSpaceCfg, nodeA);
  assert.equal(cjkSpaceRoles.length, 9);
  assert.deepEqual(cjkSpaceRoles[0], { repo: 'acme/alpha', unit: '开发（[REDACTED_PATH]）', role: 'worker' });
  assert.deepEqual(cjkSpaceRoles[1], { repo: 'acme/alpha', unit: '工作目录：[REDACTED_PATH]', role: 'worker' });
  assert.deepEqual(cjkSpaceRoles[2], {
    repo: 'acme/alpha',
    unit: 'Worker ("[REDACTED_PATH]")',
    role: 'worker',
    memberId: 'm-space-quoted',
  });
  assert.deepEqual(cjkSpaceRoles[3], {
    repo: 'acme/alpha',
    unit: '开发（[REDACTED_PATH]）',
    role: 'worker',
    memberId: 'm-space-paren',
  });
  assert.deepEqual(cjkSpaceRoles[4], {
    repo: 'acme/alpha',
    unit: 'Worker "[REDACTED_PATH]"',
    role: 'worker',
    memberId: 'm-space-win',
  });
  assert.deepEqual(cjkSpaceRoles[5], {
    repo: 'acme/alpha',
    unit: '工作目录：[REDACTED_PATH]',
    role: 'worker',
    memberId: 'm-space-unquoted',
  });
  assert.deepEqual(cjkSpaceRoles[6], {
    repo: 'acme/alpha',
    unit: '[REDACTED_PATH]',
    role: 'worker',
    memberId: 'm-space-ambiguous',
  });
  assert.deepEqual(cjkSpaceRoles[7], {
    repo: 'acme/alpha',
    unit: '设计 / 验收',
    role: 'worker',
    memberId: 'm-normal-cjk',
  });
  assert.deepEqual(cjkSpaceRoles[8], {
    repo: 'acme/alpha',
    unit: 'Worker (dev/qa)',
    role: 'worker',
    memberId: 'm-normal-sub',
  });
  const cjkSpaceJson = JSON.stringify(cjkSpaceRoles);
  for (const forbidden of [
    '/Users/demo',
    'Projects/widget',
    '/opt/work/testing',
    'work/testing',
    'Application Support',
    'Support/Widget',
    'Program Files',
    'Files/Workspace/Fixture',
    'Workspace/Fixture',
  ]) {
    assert.equal(cjkSpaceJson.includes(forbidden), false, `shared CJK/space projection leaked: ${forbidden}`);
  }
});

test('POST /v1/peers/self-revoke: atomic revoke, salt rotation, dispatch/rebind convergence, peer-only cut, and sanitized allowlist', async (t) => {
  const { rootDir, centerDir, db, center, peerA, peerB, peerC, clusterId, clusterState } = seedNodes(t);
  const initialSalt = clusterState.clusterSalt;
  const { cfgPath } = writeTestConfig(rootDir, centerDir, { peerA, peerB });
  const srv = await createControlServer({ db, identity: center, clusterId, configPath: cfgPath, port: 0, keepaliveIntervalMs: 120 });
  t.after(() => srv.close());

  assert.equal((await pairViaHttp(db, { srv, clusterId, center, peer: peerA, displayName: 'Peer A' })).res.status, 200);
  assert.equal((await pairViaHttp(db, { srv, clusterId, center, peer: peerB, displayName: 'Peer B' })).res.status, 200);
  assert.equal((await pairViaHttp(db, { srv, clusterId, center, peer: peerC, displayName: 'Peer C' })).res.status, 200);

  const t0 = Date.now() - 10_000;
  // Seed peerA's 4 in-flight statuses + occupancy + channel_inbox
  seedDispatchRow(db, { eventKey: 'evt:sr:pend-a', number: 1, status: 'pending_pane', targetNodeId: peerA.nodeId, targetConvId: 'conv-secret-a-worker', ts: t0 });
  db.acquireOccupancy({ memberId: 'sub:alpha:worker', subscriptionId: 'sub:alpha:worker', scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', number: 1, slot: 'default', conversationId: 'conv-secret-a-worker', deliveryId: '', unit: 'Worker-A', targetNodeId: peerA.nodeId, targetHostId: 'codex', nowMs: t0 });
  seedDispatchRow(db, { eventKey: 'evt:sr:claim-a', number: 2, status: 'pane_claimed', targetNodeId: peerA.nodeId, claimedNodeId: peerA.nodeId, claimedHostId: 'codex', deliveryId: 'deliv-claim-a', targetConvId: 'conv-secret-a-worker', ts: t0 + 100 });
  db.acquireOccupancy({ memberId: 'sub:alpha:worker', subscriptionId: 'sub:alpha:worker', scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', number: 2, slot: 'default', conversationId: 'conv-secret-a-worker', deliveryId: 'deliv-claim-a', unit: 'Worker-A', targetNodeId: peerA.nodeId, targetHostId: 'codex', nowMs: t0 + 100 });
  seedDispatchRow(db, { eventKey: 'evt:sr:q-a', number: 3, status: 'queued', targetNodeId: peerA.nodeId, claimedNodeId: peerA.nodeId, claimedHostId: 'codex', deliveryId: 'deliv-q-a', targetConvId: 'conv-secret-a-worker', ts: t0 + 200 });
  db.enqueueChannelInbox({ eventKey: 'evt:sr:q-a', subscriptionId: 'sub:alpha:worker', scopeKey: SCOPE_ALPHA, provider: 'slack', channelId: 'C1', messageId: 'm-q-a', prompt: 'q', status: 'queued' }, t0 + 200);
  seedDispatchRow(db, { eventKey: 'evt:sr:s-a', number: 4, status: 'started', targetNodeId: peerA.nodeId, claimedNodeId: peerA.nodeId, claimedHostId: 'codex', deliveryId: 'deliv-s-a', targetConvId: 'conv-secret-a-worker', ts: t0 + 300 });
  db.enqueueChannelInbox({ eventKey: 'evt:sr:s-a', subscriptionId: 'sub:alpha:worker', scopeKey: SCOPE_ALPHA, provider: 'slack', channelId: 'C1', messageId: 'm-s-a', prompt: 's', status: 'started' }, t0 + 300);

  // Healthy peerB rows must remain untouched
  seedDispatchRow(db, { eventKey: 'evt:sr:pend-b', subId: 'sub:beta:sensor', scopeKey: SCOPE_BETA, repo: 'acme/beta', number: 10, unit: 'Sensor-B', status: 'pending_pane', targetNodeId: peerB.nodeId, targetConvId: 'conv-b-beta', ts: t0 + 400 });
  db.acquireOccupancy({ memberId: 'sub:beta:sensor', subscriptionId: 'sub:beta:sensor', scopeKey: SCOPE_BETA, repo: 'acme/beta', number: 10, slot: 'default', conversationId: 'conv-b-beta', deliveryId: '', unit: 'Sensor-B', targetNodeId: peerB.nodeId, targetHostId: 'codex', nowMs: t0 + 400 });

  // Pending rebinds:
  // 1) matches peerA via targetNodeId -> pruned as target_node_revoked
  // 2) matches peerA ONLY via current cfg binding on sub:alpha:worker -> promoted to ephemeral
  // 3) unrelated idle entry on acme/beta -> must NOT be swept or promoted
  db.setKv(PENDING_REBINDS_KV_KEY, {
    'sub:alpha:pool:w-a': {
      subscriptionId: 'sub:alpha:pool',
      memberId: 'w-a',
      scopeKey: SCOPE_ALPHA,
      targetNodeId: peerA.nodeId,
      targetHostId: 'codex',
      targetConversationId: 'conv-new-on-revoked-a',
      windowMode: 'bound',
      requestedByNodeId: peerB.nodeId,
      requestedByHostId: 'codex',
      requestedAtMs: t0 + 500,
      revision: 1,
      reason: 'rebind-to-a',
    },
    'sub:alpha:worker:': {
      subscriptionId: 'sub:alpha:worker',
      memberId: '',
      scopeKey: SCOPE_ALPHA,
      targetNodeId: center.nodeId,
      targetHostId: 'codex',
      targetConversationId: '',
      windowMode: 'unbind',
      requestedByNodeId: peerB.nodeId,
      requestedByHostId: 'codex',
      requestedAtMs: t0 + 510,
      revision: 1,
      reason: 'cfg-owned-by-a',
    },
    'sub:beta:sensor:': {
      subscriptionId: 'sub:beta:sensor',
      memberId: '',
      scopeKey: SCOPE_BETA,
      targetNodeId: center.nodeId,
      targetHostId: 'codex',
      targetConversationId: '',
      windowMode: 'ephemeral',
      requestedByNodeId: peerB.nodeId,
      requestedByHostId: 'codex',
      requestedAtMs: t0 + 520,
      revision: 1,
      reason: 'unrelated-beta',
    },
  }, t0 + 520);

  const seqBefore = srv.events.getLatestSeq();
  const ssePath = `/v1/events?bootId=${encodeURIComponent(srv.instanceBootId)}&mode=sse&sinceSeq=${seqBefore}&saltEpoch=1`;
  const sseA = await pinnedHttpsStreamRequest({
    url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'GET', path: ssePath,
    envelope: signFor({ method: 'GET', reqPath: ssePath, sender: peerA, center }),
  });
  const sseB = await pinnedHttpsStreamRequest({
    url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'GET', path: ssePath,
    envelope: signFor({ method: 'GET', reqPath: ssePath, sender: peerB, center }),
  });
  t.after(() => { sseA.destroy(); sseB.destroy(); });

  const sseACut = readSseUntil(sseA, ({ ended, closed }) => ended || closed, 2000);
  const sseBResync = readSseUntil(sseB, ({ frames }) => frames.some((f) => f.event === 'resync'), 2000);
  const pollPath = `/v1/events?bootId=${encodeURIComponent(srv.instanceBootId)}&mode=poll&sinceSeq=${seqBefore}&saltEpoch=1&timeoutMs=5000`;
  const pollA = signedJsonRequest({ srv, center, sender: peerA, method: 'GET', reqPath: pollPath });
  const pollB = signedJsonRequest({ srv, center, sender: peerB, method: 'GET', reqPath: pollPath });
  await new Promise((r) => setTimeout(r, 60));

  const res = await signedJsonRequest({ srv, center, sender: peerA, reqPath: SELF_REVOKE_PATH, payload: {} });
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.body).sort(), EXPECTED_RESPONSE_KEYS);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.status, 'revoked');
  assert.equal(res.body.nodeId, peerA.nodeId);
  assert.ok(Number.isFinite(res.body.revokedAt));
  assert.equal(res.body.saltEpoch, 2);
  assert.equal(res.body.reconciledDispatchCount, 4);
  assert.equal(res.body.promotedRebindCount, 1);
  assert.equal(res.body.affectedBoundCount, 2);
  assert.deepEqual(
    [...res.body.affectedRoles].sort((a, b) => a.unit.localeCompare(b.unit)),
    [
      { repo: 'acme/alpha', unit: 'Pool-A', role: 'worker', memberId: 'w-a' },
      { repo: 'acme/alpha', unit: 'Worker-A', role: 'worker' },
    ]
  );

  // Strict zero-secret / zero-path / zero-conversationId check
  const nextState = db.getClusterState();
  assert.equal(nextState.saltEpoch, 2);
  assert.notEqual(nextState.clusterSalt, initialSalt);
  const bodyText = JSON.stringify(res.body);
  for (const forbidden of [
    'conversationId', 'conv-secret-a-worker', 'conv-secret-a-pool',
    'clusterSalt', initialSalt, nextState.clusterSalt, cfgPath, rootDir, 'PRIVATE KEY',
  ]) {
    assert.equal(bodyText.includes(forbidden), false, `response leaked forbidden value: ${forbidden}`);
  }

  // DB peer + dispatch + inbox + occupancy convergence
  assert.ok(db.getTrustedPeer(peerA.nodeId)?.revokedAt);
  assert.equal(db.getTrustedPeer(peerB.nodeId)?.revokedAt ?? null, null);
  const statuses = new Map(
    db.conn.prepare('SELECT event_key, status FROM dispatch_log').all().map((r) => [r.event_key, r.status])
  );
  assert.equal(statuses.get('evt:sr:pend-a'), 'failed');
  assert.equal(statuses.get('evt:sr:claim-a'), 'failed');
  assert.equal(statuses.get('evt:sr:q-a'), 'unconfirmed');
  assert.equal(statuses.get('evt:sr:s-a'), 'unconfirmed');
  assert.equal(statuses.get('evt:sr:pend-b'), 'pending_pane');
  const inboxStatuses = new Map(
    db.conn.prepare('SELECT event_key, status FROM channel_inbox').all().map((r) => [r.event_key, r.status])
  );
  assert.equal(inboxStatuses.get('evt:sr:q-a'), 'unconfirmed');
  assert.equal(inboxStatuses.get('evt:sr:s-a'), 'unconfirmed');
  const activeOccSubs = db.conn.prepare('SELECT subscription_id FROM worker_occupancy').all().map((r) => r.subscription_id);
  assert.deepEqual(activeOccSubs, ['sub:beta:sensor']);

  // Pending rebind convergence + cross-repo isolation
  assert.equal(getPendingRebind(db, { subscriptionId: 'sub:alpha:pool', memberId: 'w-a' }), null);
  assert.equal(getPendingRebind(db, { subscriptionId: 'sub:alpha:worker' }), null);
  assert.ok(getPendingRebind(db, { subscriptionId: 'sub:beta:sensor' }), 'unrelated repo pending rebind must stay untouched');
  const diskCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.equal(diskCfg.subscriptions.find((s) => s.id === 'sub:alpha:worker')?.routeMode, 'ephemeral');

  // Event bus & streams: peerA cut immediately; peerB gets salt_epoch_changed resync; no global resync event in ring buffer
  const cutA = await sseACut;
  assert.equal(cutA.ended || cutA.closed, true);
  assert.equal(cutA.frames.some((f) => f.event === 'resync'), false);
  const resyncB = (await sseBResync).frames.find((f) => f.event === 'resync');
  assert.equal(resyncB?.data?.reason, 'salt_epoch_changed');
  assert.equal(resyncB?.data?.saltEpoch, 2);

  const [pollARes, pollBRes] = await Promise.all([pollA, pollB]);
  assert.equal(pollARes.status, 403);
  assert.equal(pollARes.body?.code, 'PEER_REVOKED');
  assert.equal(pollBRes.status, 200);
  assert.equal(pollBRes.body?.resync, true);
  assert.equal(pollBRes.body?.reason, 'salt_epoch_changed');
  assert.equal(pollBRes.body?.saltEpoch, 2);

  const ring = srv.events.getEventsSince({ bootId: srv.instanceBootId, sinceSeq: seqBefore });
  assert.equal(ring.events.some((e) => e.type === 'resync'), false, 'must NOT publish type: resync into ring buffer');
  const revokedEvt = ring.events.find((e) => e.type === 'peer_revoked');
  assert.equal(revokedEvt?.data?.nodeId, peerA.nodeId);
  assert.equal(revokedEvt?.data?.saltEpoch, 2);

  // Newly connecting healthy peerC at saltEpoch=2 reads historical peer_revoked via consumeSseStream without forced disconnect
  const syncPath = `/v1/events?bootId=${encodeURIComponent(srv.instanceBootId)}&mode=sse&sinceSeq=0&saltEpoch=2`;
  const sseC = await pinnedHttpsStreamRequest({
    url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'GET', path: syncPath,
    envelope: signFor({ method: 'GET', reqPath: syncPath, sender: peerC, center }),
  });
  const received = [];
  const consumePromise = consumeSseStream({
    handle: sseC,
    getControlEpoch: () => 1,
    isAlive: () => true,
    onSeq: () => {},
    onEvent: async (evtName, data) => {
      received.push({ evtName, data });
      if (evtName === 'host_runtime') sseC.destroy();
    },
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(
    (await signedJsonRequest({
      srv,
      center,
      sender: peerB,
      reqPath: '/v1/clients/heartbeat',
      payload: {
        hostId: 'codex',
        displayName: 'Healthy-B',
        capabilities: {
          dispatchTransport: 'cli-session',
          livenessProbe: 'none',
          uiSurface: 'external-or-none',
          lifecycleHooks: 'none',
          sidecarHost: 'managed-child',
          sidecarControl: 'external-managed',
          receiptProbe: 'none',
          replyRelay: 'none',
          sessionCleanup: 'none',
        },
      },
    })).status,
    200
  );
  const consumeRes = await consumePromise;
  assert.equal(consumeRes.needsResync, false, 'healthy peerC must NOT be force-disconnected by historical peer_revoked');
  assert.ok(received.some((e) => e.evtName === 'peer_revoked'));
  assert.ok(received.some((e) => e.evtName === 'host_runtime'));
});

test('POST /v1/peers/self-revoke: negative guards (mismatch, self-center, fenced/split-brain, double-revoke DoS, bad payload/auth)', async (t) => {
  const { rootDir, centerDir, db, center, peerA, peerB, stranger, clusterId, clusterState } = seedNodes(t);
  const initialSalt = clusterState.clusterSalt;
  const { cfgPath } = writeTestConfig(rootDir, centerDir, { peerA, peerB });
  const srv = await createControlServer({ db, identity: center, clusterId, configPath: cfgPath, port: 0 });
  t.after(() => srv.close());

  assert.equal((await pairViaHttp(db, { srv, clusterId, center, peer: peerA })).res.status, 200);
  assert.equal((await pairViaHttp(db, { srv, clusterId, center, peer: peerB })).res.status, 200);

  // 1. Body nodeId / node_id mismatch rejected with 403 NODE_ID_MISMATCH
  for (const badBody of [{ nodeId: peerB.nodeId }, { node_id: peerB.nodeId }, { nodeId: 123 }]) {
    const r = await signedJsonRequest({ srv, center, sender: peerA, reqPath: SELF_REVOKE_PATH, payload: badBody });
    assert.equal(r.status, 403);
    assert.equal(r.body?.code, 'NODE_ID_MISMATCH');
  }
  assert.equal(db.getTrustedPeer(peerA.nodeId)?.revokedAt ?? null, null);
  assert.equal(db.getTrustedPeer(peerB.nodeId)?.revokedAt ?? null, null);
  assert.equal(db.getClusterState().saltEpoch, 1);

  // 2. Non-plain-object JSON body rejected with 400 INVALID_SELF_REVOKE_PAYLOAD
  for (const badBody of [[], 'text', 42, true, null]) {
    const r = await signedJsonRequest({ srv, center, sender: peerA, reqPath: SELF_REVOKE_PATH, payload: badBody });
    assert.equal(r.status, 400);
    assert.equal(r.body?.code, 'INVALID_SELF_REVOKE_PAYLOAD');
  }

  // 3. Unsigned, wrong signature, stale epoch, and untrusted peer rejected before handler
  const unsigned = await pinnedHttpsRequest({
    url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'POST', path: SELF_REVOKE_PATH, body: Buffer.from('{}'),
  });
  assert.equal(unsigned.status, 401);
  assert.equal(unsigned.body?.code, 'MISSING_ENVELOPE');

  const wrongSigBody = Buffer.from('{}');
  const forgedEnv = signFor({ method: 'POST', reqPath: SELF_REVOKE_PATH, rawBody: Buffer.from('{"x":1}'), sender: peerA, center });
  const badSig = await pinnedHttpsRequest({
    url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'POST', path: SELF_REVOKE_PATH, body: wrongSigBody, envelope: forgedEnv,
  });
  assert.equal(badSig.status, 401);

  const untrusted = await signedJsonRequest({ srv, center, sender: stranger, reqPath: SELF_REVOKE_PATH, payload: {} });
  assert.equal(untrusted.status, 403);
  assert.equal(untrusted.body?.code, 'UNTRUSTED_PEER');

  // 4. Center self-revoke forbidden even when center is manually inserted in trusted_peers
  db.conn.prepare(
    `INSERT INTO trusted_peers (node_id, pub_key_pem, pub_key_fp, display_name, cluster_id, locality, paired_at, revoked_at)
     VALUES (?, ?, ?, 'Center Self', ?, 'local', ?, NULL)`
  ).run(center.nodeId, center.pubKeyPem, center.pubKeyFp, clusterId, Date.now());
  const centerRes = await signedJsonRequest({ srv, center, sender: center, reqPath: SELF_REVOKE_PATH, payload: {} });
  assert.equal(centerRes.status, 403);
  assert.equal(centerRes.body?.code, 'SELF_REVOKE_FORBIDDEN');
  assert.equal(db.getTrustedPeer(center.nodeId)?.revokedAt ?? null, null);
  assert.equal(db.getClusterState().saltEpoch, 1);
  assert.equal(db.getClusterState().clusterSalt, initialSalt);

  // Stale/higher epoch rejected with 409 before handler (placed before fenced checks because higher epoch auto-fences)
  const staleEpoch = await signedJsonRequest({ srv, center, sender: peerA, reqPath: SELF_REVOKE_PATH, payload: {}, controlEpoch: 99 });
  assert.equal(staleEpoch.status, 409);

  // 5. Fenced / split-brain states blocked with 409 before handler
  for (const [role, expectedCode] of [['fenced_standby', 'CONTROL_FENCED'], ['split_brain_conflict', 'SPLIT_BRAIN_CONFLICT']]) {
    db.conn.prepare('UPDATE cluster_state SET cluster_role = ? WHERE id = 1').run(role);
    const fencedRes = await signedJsonRequest({ srv, center, sender: peerA, reqPath: SELF_REVOKE_PATH, payload: {} });
    assert.equal(fencedRes.status, 409);
    assert.equal(fencedRes.body?.code, expectedCode);
    assert.equal(db.getTrustedPeer(peerA.nodeId)?.revokedAt ?? null, null);
    assert.equal(db.getClusterState().saltEpoch, 1);
  }
  db.conn.prepare("UPDATE cluster_state SET cluster_role = 'center' WHERE id = 1").run();

  // 6. Double self-revoke and post-revoke access return 403 PEER_REVOKED with no second saltEpoch rotation
  const first = await signedJsonRequest({ srv, center, sender: peerA, reqPath: SELF_REVOKE_PATH, payload: { nodeId: peerA.nodeId } });
  assert.equal(first.status, 200);
  const saltAfterFirst = db.getClusterState().clusterSalt;
  assert.equal(db.getClusterState().saltEpoch, 2);

  const replay = await signedJsonRequest({ srv, center, sender: peerA, reqPath: SELF_REVOKE_PATH, payload: {} });
  assert.equal(replay.status, 403);
  assert.equal(replay.body?.code, 'PEER_REVOKED');
  assert.equal(db.getClusterState().saltEpoch, 2);
  assert.equal(db.getClusterState().clusterSalt, saltAfterFirst);

  const afterState = await signedJsonRequest({ srv, center, sender: peerA, method: 'GET', reqPath: '/v1/state' });
  assert.equal(afterState.status, 403);
  assert.equal(afterState.body?.code, 'PEER_REVOKED');
});

test('boundary: pairing.mjs active hard-reject (409) preserved and full revoke -> new voucher re-pair loop restores access', async (t) => {
  const { db, center, peerA, clusterId } = seedNodes(t);
  const srv = await createControlServer({ db, identity: center, clusterId, port: 0 });
  t.after(() => srv.close());

  const initialPair = await pairViaHttp(db, { srv, clusterId, center, peer: peerA, displayName: 'Peer A' });
  assert.equal(initialPair.res.status, 200);

  // Active peer attempting repeat pairing with a fresh voucher must still get 409
  const dupPair = await pairViaHttp(db, { srv, clusterId, center, peer: peerA, displayName: 'Peer A Dup' });
  assert.equal(dupPair.res.status, 409);

  // Self-revoke succeeds
  assert.equal((await signedJsonRequest({ srv, center, sender: peerA, reqPath: SELF_REVOKE_PATH, payload: {} })).status, 200);
  assert.equal((await signedJsonRequest({ srv, center, sender: peerA, method: 'GET', reqPath: '/v1/state' })).status, 403);

  // Re-using consumed voucher cannot re-pair
  const replayVoucher = await pinnedHttpsRequest({
    url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'POST', path: '/v1/pair/accept', body: initialPair.payload,
  });
  assert.equal(replayVoucher.status, 409);

  // Fresh one-time voucher issued by Center restores access at rotated saltEpoch
  const rePair = await pairViaHttp(db, { srv, clusterId, center, peer: peerA, displayName: 'Peer A Reborn' });
  assert.equal(rePair.res.status, 200);
  assert.equal(rePair.res.body.saltEpoch, 2);
  const restored = await signedJsonRequest({ srv, center, sender: peerA, method: 'GET', reqPath: '/v1/state' });
  assert.equal(restored.status, 200);
  assert.equal(restored.body.saltEpoch, 2);
});

async function captureWarnings(fn) {
  const origWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => {
    warnings.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };
  try {
    const result = await fn();
    return { result, warnings };
  } finally {
    console.warn = origWarn;
  }
}

const isConfigUnavailableWarning = (line) => line.includes('[control-peer-routes] config_unavailable:');
const isEventCallbackWarning = (line) => line.includes('[control-peer-routes] event_callback_failed:');
const isAutoPromoterWarning = (line) => line.includes('[control-peer-routes] autoPromoter failed after self-revoke:');

test('boundary: POST /v1/peers/self-revoke redacts synthetic local paths from affectedRoles on per-role and pool members', async (t) => {
  const { rootDir, centerDir, db, center, peerA, clusterId } = seedNodes(t, {
    clusterId: 'cluster-sr-sanitize-http',
  });
  const syntheticPerRoleUnit = '/synthetic/center/per-role/secret-worker';
  const syntheticPoolMemberUnit = '/Users/synthetic-center/private/pool-member';
  const cjkPerRoleUnit = '开发（/Users/demo/Projects/widget）';
  const cjkColonPerRoleUnit = '工作目录：/opt/work/testing';
  const spacedPoolQuotedUnit = 'Worker ("/Users/demo/Application Support/Widget")';
  const spacedPoolWinUnit = 'Worker (C:\\Program Files\\Workspace\\Fixture)';
  const cfgPath = path.join(centerDir, 'config.json');
  const cfg = normalizeConfig({
    version: 1,
    dispatchEnabled: true,
    repos: [
      { id: `repo:${SCOPE_ALPHA}`, scopeKey: SCOPE_ALPHA, repo: 'acme/alpha', localPath: path.join(rootDir, 'repos/alpha'), enabled: true },
      { id: `repo:${SCOPE_BETA}`, scopeKey: SCOPE_BETA, repo: 'acme/beta', localPath: path.join(rootDir, 'repos/beta'), enabled: true },
    ],
    subscriptions: [
      {
        id: 'sub:alpha:per-role-path',
        scopeKey: SCOPE_ALPHA,
        repo: 'acme/alpha',
        name: 'Per-Role Path',
        unit: syntheticPerRoleUnit,
        role: 'worker',
        routeMode: 'per-role',
        nodeId: peerA.nodeId,
        hostId: 'codex',
        conversationId: 'conv-secret-per-role',
        enabled: true,
      },
      {
        id: 'sub:alpha:per-role-cjk',
        scopeKey: SCOPE_ALPHA,
        repo: 'acme/alpha',
        name: 'Per-Role CJK Path',
        unit: cjkPerRoleUnit,
        role: 'worker',
        routeMode: 'per-role',
        nodeId: peerA.nodeId,
        hostId: 'codex',
        conversationId: 'conv-secret-cjk-1',
        enabled: true,
      },
      {
        id: 'sub:alpha:per-role-colon',
        scopeKey: SCOPE_ALPHA,
        repo: 'acme/alpha',
        name: 'Per-Role CJK Colon Path',
        unit: cjkColonPerRoleUnit,
        role: 'worker',
        routeMode: 'per-role',
        nodeId: peerA.nodeId,
        hostId: 'codex',
        conversationId: 'conv-secret-cjk-2',
        enabled: true,
      },
      {
        id: 'sub:alpha:pool-path',
        scopeKey: SCOPE_ALPHA,
        repo: 'acme/alpha',
        name: 'Pool Path',
        unit: 'Pool-Parent',
        role: 'worker',
        routeMode: 'pool',
        nodeId: peerA.nodeId,
        hostId: 'codex',
        enabled: true,
        poolMembers: [
          {
            memberId: 'w-path',
            unit: syntheticPoolMemberUnit,
            windowMode: 'bound',
            nodeId: peerA.nodeId,
            hostId: 'codex',
            conversationId: 'conv-secret-pool-member',
            enabled: true,
          },
          {
            memberId: 'w-spaced-quoted',
            unit: spacedPoolQuotedUnit,
            windowMode: 'bound',
            nodeId: peerA.nodeId,
            hostId: 'codex',
            conversationId: 'conv-secret-pool-spaced-1',
            enabled: true,
          },
          {
            memberId: 'w-spaced-win',
            unit: spacedPoolWinUnit,
            windowMode: 'bound',
            nodeId: peerA.nodeId,
            hostId: 'codex',
            conversationId: 'conv-secret-pool-spaced-2',
            enabled: true,
          },
          {
            memberId: 'w-normal-cjk',
            unit: '设计 / 验收',
            windowMode: 'bound',
            nodeId: peerA.nodeId,
            hostId: 'codex',
            conversationId: 'conv-secret-pool-normal-cjk',
            enabled: true,
          },
        ],
      },
      {
        id: 'sub:beta:normal',
        scopeKey: SCOPE_BETA,
        repo: 'acme/beta',
        name: 'Normal Judge',
        unit: 'Judge-Normal',
        role: 'judge',
        routeMode: 'per-role',
        nodeId: peerA.nodeId,
        hostId: 'codex',
        conversationId: 'conv-secret-normal',
        enabled: true,
      },
    ],
  });
  saveConfig(cfg, cfgPath);

  const srv = await createControlServer({ db, identity: center, clusterId, configPath: cfgPath, port: 0 });
  t.after(() => srv.close());
  assert.equal((await pairViaHttp(db, { srv, clusterId, center, peer: peerA })).res.status, 200);

  const res = await signedJsonRequest({ srv, center, sender: peerA, reqPath: SELF_REVOKE_PATH, payload: {} });
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.body).sort(), EXPECTED_RESPONSE_KEYS);
  assert.equal(res.body.affectedBoundCount, 8);
  assert.deepEqual(res.body.affectedRoles, [
    { repo: 'acme/alpha', unit: '[REDACTED_PATH]', role: 'worker' },
    { repo: 'acme/alpha', unit: '开发（[REDACTED_PATH]）', role: 'worker' },
    { repo: 'acme/alpha', unit: '工作目录：[REDACTED_PATH]', role: 'worker' },
    { repo: 'acme/alpha', unit: '[REDACTED_PATH]', role: 'worker', memberId: 'w-path' },
    { repo: 'acme/alpha', unit: 'Worker ("[REDACTED_PATH]")', role: 'worker', memberId: 'w-spaced-quoted' },
    { repo: 'acme/alpha', unit: 'Worker ([REDACTED_PATH])', role: 'worker', memberId: 'w-spaced-win' },
    { repo: 'acme/alpha', unit: '设计 / 验收', role: 'worker', memberId: 'w-normal-cjk' },
    { repo: 'acme/beta', unit: 'Judge-Normal', role: 'judge' },
  ]);

  const serialized = JSON.stringify(res.body);
  for (const forbidden of [
    syntheticPerRoleUnit,
    syntheticPoolMemberUnit,
    cjkPerRoleUnit,
    cjkColonPerRoleUnit,
    spacedPoolQuotedUnit,
    spacedPoolWinUnit,
    '/synthetic/center',
    '/Users/synthetic-center',
    '/Users/demo',
    'Projects/widget',
    '/opt/work/testing',
    'work/testing',
    'Application Support',
    'Support/Widget',
    'Program Files',
    'Files\\Workspace\\Fixture',
    'Files/Workspace/Fixture',
    'Workspace\\Fixture',
    'Workspace/Fixture',
    cfgPath,
    rootDir,
    'conv-secret-',
  ]) {
    assert.equal(serialized.includes(forbidden), false, `HTTP response leaked forbidden text: ${forbidden}`);
  }
});

test('boundary: defensive post-commit handling (empty/missing/corrupt config, closePeer throw, autoPromoter throw)', async (t) => {
  // Subcase 1: empty configPath emits recognizable config warning with zero paths/credentials
  {
    const { rootDir, db, center, peerA, clusterId } = seedNodes(t, { clusterId: 'cluster-sr-empty-cfg' });
    const srv = await createControlServer({ db, identity: center, clusterId, configPath: '', port: 0 });
    t.after(() => srv.close());
    assert.equal((await pairViaHttp(db, { srv, clusterId, center, peer: peerA })).res.status, 200);
    const { result: res, warnings } = await captureWarnings(() =>
      signedJsonRequest({ srv, center, sender: peerA, reqPath: SELF_REVOKE_PATH, payload: {} })
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.affectedBoundCount, 0);
    assert.deepEqual(res.body.affectedRoles, []);
    assert.equal(res.body.promotedRebindCount, 0);
    assert.equal(db.getClusterState().saltEpoch, 2);
    const cfgWarnings = warnings.filter(isConfigUnavailableWarning);
    const evtWarnings = warnings.filter(isEventCallbackWarning);
    assert.equal(cfgWarnings.length, 1);
    assert.equal(evtWarnings.length, 0);
    assert.match(cfgWarnings[0], /empty configPath/i);
    assert.equal(cfgWarnings[0].includes(rootDir), false);
    assert.equal(cfgWarnings[0].includes('PRIVATE KEY'), false);
  }

  // Subcase 2: missing configPath (ENOENT) emits recognizable config warning without leaking path or credentials
  {
    const { rootDir, db, center, peerA, clusterId } = seedNodes(t, { clusterId: 'cluster-sr-missing-cfg' });
    const missingCfg = path.join(rootDir, 'does-not-exist.json');
    const srv = await createControlServer({ db, identity: center, clusterId, configPath: missingCfg, port: 0 });
    t.after(() => srv.close());
    assert.equal((await pairViaHttp(db, { srv, clusterId, center, peer: peerA })).res.status, 200);
    const { result: res, warnings } = await captureWarnings(() =>
      signedJsonRequest({ srv, center, sender: peerA, reqPath: SELF_REVOKE_PATH, payload: {} })
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.affectedBoundCount, 0);
    assert.deepEqual(res.body.affectedRoles, []);
    assert.equal(res.body.promotedRebindCount, 0);
    assert.equal(db.getClusterState().saltEpoch, 2);
    const cfgWarnings = warnings.filter(isConfigUnavailableWarning);
    const evtWarnings = warnings.filter(isEventCallbackWarning);
    assert.equal(cfgWarnings.length, 1);
    assert.equal(evtWarnings.length, 0);
    assert.match(cfgWarnings[0], /missing/i);
    assert.equal(cfgWarnings[0].includes(missingCfg), false);
    assert.equal(cfgWarnings[0].includes(rootDir), false);
    assert.equal(cfgWarnings[0].includes('PRIVATE KEY'), false);
  }

  // Subcase 3: corrupt JSON configPath degrades cleanly to 200 and emits 1 config warning without leaking path
  {
    const { centerDir, db, center, peerA, clusterId } = seedNodes(t, { clusterId: 'cluster-sr-corrupt-cfg' });
    const badCfg = path.join(centerDir, 'corrupt-config.json');
    fs.writeFileSync(badCfg, '{invalid-json', 'utf8');
    const srv = await createControlServer({ db, identity: center, clusterId, configPath: badCfg, port: 0 });
    t.after(() => srv.close());
    assert.equal((await pairViaHttp(db, { srv, clusterId, center, peer: peerA })).res.status, 200);
    const { result: res, warnings } = await captureWarnings(() =>
      signedJsonRequest({ srv, center, sender: peerA, reqPath: SELF_REVOKE_PATH, payload: {} })
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.affectedBoundCount, 0);
    assert.deepEqual(res.body.affectedRoles, []);
    assert.equal(res.body.promotedRebindCount, 0);
    assert.equal(db.getClusterState().saltEpoch, 2);
    assert.ok(db.getTrustedPeer(peerA.nodeId)?.revokedAt);
    const cfgWarnings = warnings.filter(isConfigUnavailableWarning);
    const evtWarnings = warnings.filter(isEventCallbackWarning);
    assert.equal(cfgWarnings.length, 1);
    assert.equal(evtWarnings.length, 0);
    assert.match(cfgWarnings[0], /readControlConfig failed/i);
    assert.equal(cfgWarnings[0].includes(badCfg), false);
    assert.equal(cfgWarnings[0].includes(centerDir), false);
    assert.equal(cfgWarnings[0].includes('PRIVATE KEY'), false);
  }

  // Subcase 4: closePeer throwing via onPeerRevoked logs event callback warning (distinct from config warning) and still publishes peer_revoked
  {
    const { rootDir, centerDir, db, center, peerA, peerB, clusterId } = seedNodes(t, { clusterId: 'cluster-sr-close-err' });
    const { cfgPath } = writeTestConfig(rootDir, centerDir, { peerA, peerB });
    const srv = await createControlServer({
      db, identity: center, clusterId, configPath: cfgPath, port: 0, keepaliveIntervalMs: 120,
      onPeerRevoked: () => { throw new Error(`boom-on-peer-revoked at ${cfgPath} token=ghp_12345678`); },
    });
    t.after(() => srv.close());
    assert.equal((await pairViaHttp(db, { srv, clusterId, center, peer: peerA })).res.status, 200);
    assert.equal((await pairViaHttp(db, { srv, clusterId, center, peer: peerB })).res.status, 200);

    const seqBefore = srv.events.getLatestSeq();
    const ssePath = `/v1/events?bootId=${encodeURIComponent(srv.instanceBootId)}&mode=sse&sinceSeq=${seqBefore}&saltEpoch=1`;
    const sseB = await pinnedHttpsStreamRequest({
      url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'GET', path: ssePath,
      envelope: signFor({ method: 'GET', reqPath: ssePath, sender: peerB, center }),
    });
    t.after(() => sseB.destroy());
    const sseBResync = readSseUntil(sseB, ({ frames }) => frames.some((f) => f.event === 'resync'), 2000);
    await new Promise((r) => setTimeout(r, 40));

    const { result: res, warnings } = await captureWarnings(() =>
      signedJsonRequest({ srv, center, sender: peerA, reqPath: SELF_REVOKE_PATH, payload: {} })
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.affectedBoundCount, 2);
    assert.equal(db.getClusterState().saltEpoch, 2);
    const ring = srv.events.getEventsSince({ bootId: srv.instanceBootId, sinceSeq: seqBefore });
    assert.ok(ring.events.some((e) => e.type === 'peer_revoked' && e.data?.nodeId === peerA.nodeId));
    assert.equal((await sseBResync).frames.find((f) => f.event === 'resync')?.data?.reason, 'salt_epoch_changed');
    const cfgWarnings = warnings.filter(isConfigUnavailableWarning);
    const evtWarnings = warnings.filter(isEventCallbackWarning);
    assert.equal(cfgWarnings.length, 0);
    assert.equal(evtWarnings.length, 1);
    assert.equal(evtWarnings[0].includes(cfgPath), false);
    assert.equal(evtWarnings[0].includes('ghp_12345678'), false);
  }

  // Subcase 5: autoPromoter.promote() throwing (via failing live sessionLiveness.getSnapshot) still returns 200
  {
    const { rootDir, centerDir, db, center, peerA, peerB, clusterId } = seedNodes(t, { clusterId: 'cluster-sr-promo-err' });
    const { cfgPath } = writeTestConfig(rootDir, centerDir, { peerA, peerB });
    db.setKv(PENDING_REBINDS_KV_KEY, {
      'sub:alpha:worker:': {
        subscriptionId: 'sub:alpha:worker',
        memberId: '',
        scopeKey: SCOPE_ALPHA,
        targetNodeId: peerA.nodeId,
        targetHostId: 'codex',
        targetConversationId: '',
        windowMode: 'ephemeral',
        requestedByNodeId: peerA.nodeId,
        requestedByHostId: 'codex',
        requestedAtMs: Date.now(),
        revision: 1,
        reason: 'trigger-promoter-throw',
      },
    });
    const srv = await createControlServer({
      db, identity: center, clusterId, configPath: cfgPath, port: 0,
      hostAdapter: { id: 'antigravity', capabilities: { livenessProbe: 'api' } },
      sessionLiveness: { getSnapshot: async () => { throw new Error('boom-liveness'); } },
    });
    t.after(() => srv.close());
    assert.equal((await pairViaHttp(db, { srv, clusterId, center, peer: peerA })).res.status, 200);
    const { result: res, warnings } = await captureWarnings(() =>
      signedJsonRequest({ srv, center, sender: peerA, reqPath: SELF_REVOKE_PATH, payload: {} })
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.promotedRebindCount, 0);
    assert.ok(db.getTrustedPeer(peerA.nodeId)?.revokedAt);
    assert.equal(db.getClusterState().saltEpoch, 2);
    assert.equal(warnings.filter(isConfigUnavailableWarning).length, 0);
    assert.equal(warnings.filter(isEventCallbackWarning).length, 0);
    assert.equal(warnings.filter(isAutoPromoterWarning).length, 1);
  }

  // Subcase 6: onPeerRevoked throwing a null-prototype error record ({ code: 'FIXTURE_FAILED' }) still returns 200 and publishes peer_revoked
  {
    const { rootDir, centerDir, db, center, peerA, peerB, clusterId } = seedNodes(t, { clusterId: 'cluster-sr-nullproto-err' });
    const { cfgPath } = writeTestConfig(rootDir, centerDir, { peerA, peerB });
    const srv = await createControlServer({
      db, identity: center, clusterId, configPath: cfgPath, port: 0, keepaliveIntervalMs: 120,
      onPeerRevoked: () => {
        throw Object.assign(Object.create(null), { code: 'FIXTURE_FAILED' });
      },
    });
    t.after(() => srv.close());
    assert.equal((await pairViaHttp(db, { srv, clusterId, center, peer: peerA })).res.status, 200);
    assert.equal((await pairViaHttp(db, { srv, clusterId, center, peer: peerB })).res.status, 200);

    const seqBefore = srv.events.getLatestSeq();
    const ssePath = `/v1/events?bootId=${encodeURIComponent(srv.instanceBootId)}&mode=sse&sinceSeq=${seqBefore}&saltEpoch=1`;
    const sseB = await pinnedHttpsStreamRequest({
      url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'GET', path: ssePath,
      envelope: signFor({ method: 'GET', reqPath: ssePath, sender: peerB, center }),
    });
    t.after(() => sseB.destroy());
    const sseBResync = readSseUntil(sseB, ({ frames }) => frames.some((f) => f.event === 'resync'), 2000);
    await new Promise((r) => setTimeout(r, 40));

    const { result: res, warnings } = await captureWarnings(() =>
      signedJsonRequest({ srv, center, sender: peerA, reqPath: SELF_REVOKE_PATH, payload: {} })
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.status, 'revoked');
    assert.equal(res.body.saltEpoch, 2);
    assert.ok(db.getTrustedPeer(peerA.nodeId)?.revokedAt);
    assert.equal(db.getClusterState().saltEpoch, 2);
    const ring = srv.events.getEventsSince({ bootId: srv.instanceBootId, sinceSeq: seqBefore });
    assert.ok(ring.events.some((e) => e.type === 'peer_revoked' && e.data?.nodeId === peerA.nodeId));
    assert.equal((await sseBResync).frames.find((f) => f.event === 'resync')?.data?.reason, 'salt_epoch_changed');
    const evtWarnings = warnings.filter(isEventCallbackWarning);
    assert.equal(evtWarnings.length, 1);
    assert.match(evtWarnings[0], /FIXTURE_FAILED/);
    assert.equal(evtWarnings[0].includes(cfgPath), false);
    assert.equal(evtWarnings[0].includes('PRIVATE KEY'), false);
  }

  // Subcase 7: abnormal JSON field localPath: {"toString": null} does not crash prefix collection or return 500
  {
    const { rootDir, centerDir, db, center, peerA, peerB, clusterId } = seedNodes(t, { clusterId: 'cluster-sr-bad-localpath' });
    const { cfgPath, cfg } = writeTestConfig(rootDir, centerDir, { peerA, peerB });
    const brokenCfg = {
      ...cfg,
      repos: [
        { ...cfg.repos[0], localPath: { toString: null } },
        cfg.repos[1],
      ],
    };
    fs.writeFileSync(cfgPath, JSON.stringify(brokenCfg), 'utf8');

    const srv = await createControlServer({ db, identity: center, clusterId, configPath: cfgPath, port: 0 });
    t.after(() => srv.close());
    assert.equal((await pairViaHttp(db, { srv, clusterId, center, peer: peerA })).res.status, 200);

    const seqBefore = srv.events.getLatestSeq();
    const { result: res, warnings } = await captureWarnings(() =>
      signedJsonRequest({ srv, center, sender: peerA, reqPath: SELF_REVOKE_PATH, payload: {} })
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.status, 'revoked');
    assert.equal(res.body.saltEpoch, 2);
    assert.equal(res.body.affectedBoundCount, 2);
    assert.ok(db.getTrustedPeer(peerA.nodeId)?.revokedAt);
    assert.equal(db.getClusterState().saltEpoch, 2);
    const ring = srv.events.getEventsSince({ bootId: srv.instanceBootId, sinceSeq: seqBefore });
    assert.ok(ring.events.some((e) => e.type === 'peer_revoked' && e.data?.nodeId === peerA.nodeId));
    assert.equal(
      warnings.some((w) => w.includes('[control-peer-routes] config_prefix_unavailable:')),
      true
    );
    for (const w of warnings) {
      assert.equal(w.includes(cfgPath), false);
      assert.equal(w.includes(rootDir), false);
      assert.equal(w.includes('PRIVATE KEY'), false);
    }
  }
});

test('boundary: pending_rebinds filters by requestedByNodeId and falls back to scopeKeys: null when a matched entry has empty scopeKey', async (t) => {
  // Case 1: matched solely by requestedByNodeId (neither targetNodeId nor cfg binding points to peerA)
  {
    const { rootDir, centerDir, db, center, peerA, peerB, clusterId } = seedNodes(t, { clusterId: 'cluster-sr-reqby' });
    const { cfgPath } = writeTestConfig(rootDir, centerDir, { peerA, peerB });
    const nowMs = Date.now();
    db.setKv(PENDING_REBINDS_KV_KEY, {
      'sub:alpha:pool:w-b': {
        subscriptionId: 'sub:alpha:pool',
        memberId: 'w-b',
        scopeKey: SCOPE_ALPHA,
        targetNodeId: center.nodeId,
        targetHostId: 'codex',
        targetConversationId: '',
        windowMode: 'ephemeral',
        requestedByNodeId: peerA.nodeId,
        requestedByHostId: 'codex',
        requestedAtMs: nowMs,
        revision: 1,
        reason: 'requested-by-a-only',
      },
      'sub:beta:sensor:': {
        subscriptionId: 'sub:beta:sensor',
        memberId: '',
        scopeKey: SCOPE_BETA,
        targetNodeId: center.nodeId,
        targetHostId: 'codex',
        targetConversationId: '',
        windowMode: 'ephemeral',
        requestedByNodeId: peerB.nodeId,
        requestedByHostId: 'codex',
        requestedAtMs: nowMs + 1,
        revision: 1,
        reason: 'unrelated-beta',
      },
    }, nowMs);
    const srv = await createControlServer({ db, identity: center, clusterId, configPath: cfgPath, port: 0 });
    t.after(() => srv.close());
    assert.equal((await pairViaHttp(db, { srv, clusterId, center, peer: peerA })).res.status, 200);
    const res = await signedJsonRequest({ srv, center, sender: peerA, reqPath: SELF_REVOKE_PATH, payload: {} });
    assert.equal(res.status, 200);
    assert.equal(res.body.promotedRebindCount, 1);
    assert.equal(getPendingRebind(db, { subscriptionId: 'sub:alpha:pool', memberId: 'w-b' }), null);
    assert.ok(getPendingRebind(db, { subscriptionId: 'sub:beta:sensor' }), 'unrelated beta entry must remain untouched');
  }

  // Case 2: matched entry with empty scopeKey passes scopeKeys: null (promoting ready entries without filtering them out)
  {
    const { rootDir, centerDir, db, center, peerA, peerB, clusterId } = seedNodes(t, { clusterId: 'cluster-sr-empty-scope' });
    const { cfgPath } = writeTestConfig(rootDir, centerDir, { peerA, peerB });
    const nowMs = Date.now();
    db.setKv(PENDING_REBINDS_KV_KEY, {
      'sub:alpha:pool:w-a': {
        subscriptionId: 'sub:alpha:pool',
        memberId: 'w-a',
        scopeKey: '',
        targetNodeId: peerA.nodeId,
        targetHostId: 'codex',
        targetConversationId: 'conv-empty-scope',
        windowMode: 'bound',
        requestedByNodeId: peerB.nodeId,
        requestedByHostId: 'codex',
        requestedAtMs: nowMs,
        revision: 1,
        reason: 'empty-scope-matched',
      },
      'sub:beta:sensor:': {
        subscriptionId: 'sub:beta:sensor',
        memberId: '',
        scopeKey: SCOPE_BETA,
        targetNodeId: center.nodeId,
        targetHostId: 'codex',
        targetConversationId: '',
        windowMode: 'unbind',
        requestedByNodeId: peerB.nodeId,
        requestedByHostId: 'codex',
        requestedAtMs: nowMs + 1,
        revision: 1,
        reason: 'seen-when-scopeKeys-null',
      },
    }, nowMs);
    const srv = await createControlServer({ db, identity: center, clusterId, configPath: cfgPath, port: 0 });
    t.after(() => srv.close());
    assert.equal((await pairViaHttp(db, { srv, clusterId, center, peer: peerA })).res.status, 200);
    const res = await signedJsonRequest({ srv, center, sender: peerA, reqPath: SELF_REVOKE_PATH, payload: {} });
    assert.equal(res.status, 200);
    assert.equal(res.body.promotedRebindCount, 1);
    assert.deepEqual(Object.keys(getPendingRebindsMap(db)), []);
  }
});
