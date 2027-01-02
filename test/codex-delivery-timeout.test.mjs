import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createRemoteDeliveryProbe,
  DEFAULT_PROBE_TTL_MS,
} from '../src/client/remote-delivery-probe.mjs';
import { createRemoteDispatchWorker } from '../src/client/remote-dispatch-worker.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import {
  claimPendingPaneDispatch,
  settlePendingPaneDispatch,
} from '../src/shared/db/pane-dispatch.mjs';
import {
  RECEIPT_TIMEOUT_MS,
  refreshHostDeliveries,
} from '../src/shared/host-delivery.mjs';
import { codexAdapter } from '../src/shared/hosts/adapters/codex-adapter.mjs';
import { withCodexStdio } from '../src/shared/hosts/adapters/codex-stdio.mjs';
import { antigravityAdapter } from '../src/shared/hosts/index.mjs';
import { isBindingTargetBusy } from '../src/shared/pending-rebinds-busy.mjs';
import { mockCodex } from './helpers/codex-stdio.mjs';

const FOREIGN_TIMEOUT_MS = 45 * 60_000;
const TWELVE_MINUTES_MS = 12 * 60_000;
const CENTER_NODE_ID = 'node:center-main';
const PEER_NODE_ID = 'node:peer-codex';
const THREAD_ID = '01a28cfe-0000-7000-8000-000000000001';
const nativeSetTimeout = globalThis.setTimeout;

function realDelay(ms) {
  return new Promise((resolve) => nativeSetTimeout(resolve, ms));
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function flushEventLoop(turns = 6) {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function waitForFile(filePath, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, 'utf8').trim();
      if (content) return content;
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`Timed out waiting for file ${filePath}`);
}

/**
 * Signal-driven fake Codex app-server CLI.
 * Keeps `turn/start` open indefinitely until the test sends SIGUSR1 (completed),
 * SIGUSR2 (interrupted), or exits via stdin EOF.
 */
function controllableCodexMain() {
  const fsMod = require('node:fs');
  const pathMod = require('node:path');
  const readlineMod = require('node:readline');

  const cfgPath = pathMod.join(__dirname, 'config.json');
  const pidPath = pathMod.join(__dirname, 'child.pid');
  const cfg = JSON.parse(fsMod.readFileSync(cfgPath, 'utf8'));
  fsMod.writeFileSync(pidPath, String(process.pid), 'utf8');

  const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
  let activeThreadId = '';
  let activeTurnId = '';

  const finishTurn = (status) => {
    if (!activeThreadId || !activeTurnId) return;
    send({
      method: 'turn/completed',
      params: {
        threadId: activeThreadId,
        turn: { id: activeTurnId, status },
      },
    });
  };

  process.on('SIGUSR1', () => finishTurn('completed'));
  process.on('SIGUSR2', () => finishTurn('interrupted'));

  const rl = readlineMod.createInterface({ input: process.stdin });
  rl.on('close', () => process.exit(0));
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    const { id, method, params } = msg;
    if (!method || method === 'initialized') return;
    if (method === 'initialize') {
      return send({ id, result: { userAgent: 'controllable-codex-fixture' } });
    }
    if (method === 'thread/resume') {
      return send({ id, result: { thread: { id: params.threadId } } });
    }
    if (method === 'turn/start') {
      if (cfg.badJsonSecret) {
        process.stdout.write(`${cfg.badJsonSecret}\n`);
        return;
      }
      activeThreadId = params.threadId;
      activeTurnId = 'turn-judge-1';
      return send({ id, result: { turn: { id: activeTurnId, status: 'inProgress' } } });
    }
    if (method === 'thread/turns/list') {
      return send({ id, result: { data: cfg.turns || [], nextCursor: null } });
    }
    return send({ id, error: { code: -32601, message: 'unsupported method' } });
  });
}

function createControllableCodex(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-codex-ctrl-'));
  const bin = path.join(root, 'codex.cjs');
  const pidFile = path.join(root, 'child.pid');
  const cfgFile = path.join(root, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify(options), 'utf8');
  fs.writeFileSync(bin, `#!${process.execPath}\n(${controllableCodexMain.toString()})();\n`, {
    mode: 0o755,
  });

  const killChild = () => {
    if (!fs.existsSync(pidFile)) return;
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    if (Number.isInteger(pid) && pid > 0 && isPidAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch (err) {
        if (err?.code !== 'ESRCH') throw err;
      }
    }
  };

  t.after(() => {
    killChild();
    fs.rmSync(root, { recursive: true, force: true });
  });

  return {
    bin,
    env: { GITHUB_TASK_DISPATCH_CODEX_BIN: bin },
    readPid: () => waitForFile(pidFile),
    signal: async (sig) => {
      const pid = Number(await waitForFile(pidFile));
      process.kill(pid, sig);
      return pid;
    },
    killChild,
  };
}

function seedDispatch(db, {
  eventKey,
  subscriptionId = 'sub:acme__app:judge',
  unit = 'Judge',
  status = 'started',
  deliveryId = 'pane-2972-1798800000000',
  targetNodeId = PEER_NODE_ID,
  targetHostId = 'codex',
  claimedNodeId = PEER_NODE_ID,
  claimedHostId = 'codex',
  targetConversationId = THREAD_ID,
  updatedAt,
}) {
  db.claimDispatchEvent({
    eventKey,
    subscriptionId,
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 479,
    unit,
    routeMode: 'per-role',
    targetNodeId,
    targetHostId,
    nowMs: updatedAt,
  });
  db.updateDispatchStatus(
    eventKey,
    status,
    { deliveryId, detail: status, targetConversationId },
    updatedAt
  );
  db.conn
    .prepare(
      'UPDATE dispatch_log SET claimed_node_id = ?, claimed_host_id = ?, updated_at = ? WHERE event_key = ?'
    )
    .run(claimedNodeId, claimedHostId, updatedAt, eventKey);
}

test('Issue #479 AC-1a: codex-stdio waitForTurn does not self-timeout at 10m during a 12m review turn and resolves sent on completion', async (t) => {
  const cli = createControllableCodex(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let res;
  try {
    res = await codexAdapter.sendMessage({
      conversationId: THREAD_ID,
      prompt: 'Review PR #479',
      eventKey: 'evt:479-12m-review',
      env: cli.env,
    });
    assert.equal(res.status, 'started');
    assert.ok(res.deliveryId, 'sendMessage must return adapter deliveryId');
    assert.equal(typeof res.completion?.then, 'function');

    let settledAt12m = null;
    res.completion.then((value) => {
      settledAt12m = value;
    });

    // Advance past the legacy 10m timeout to 12m while turn is still active
    t.mock.timers.tick(TWELVE_MINUTES_MS);
    await realDelay(80);
    assert.equal(settledAt12m, null, '12m Codex Judge turn must not self-timeout as unconfirmed at 10m');

    const pid = await cli.signal('SIGUSR1');
    assert.ok(pid > 0);
    const terminal = await res.completion;
    assert.equal(terminal, 'sent');
  } finally {
    t.mock.timers.reset();
    cli.killChild();
    if (res?.completion) await res.completion;
  }
});

test('Issue #479 AC-1b: host-delivery does not force-mark cross-host codex started/queued deliveries unconfirmed at 12m while keeping local 10m contract', async (t) => {
  const db = new DispatchDb(':memory:');
  t.after(() => db.close());
  db.initOrGetClusterState({ clusterId: 'cluster-479', centerNodeId: CENTER_NODE_ID });

  const baseMs = 1_798_800_000_000;
  // Cross-host codex delivery tracked by Antigravity Center Sidecar (hostId mismatch)
  seedDispatch(db, {
    eventKey: 'evt:479-ag-codex-started-12m',
    deliveryId: 'pane-2972-1798800000000',
    status: 'started',
    targetNodeId: CENTER_NODE_ID,
    targetHostId: 'codex',
    claimedNodeId: CENTER_NODE_ID,
    claimedHostId: 'codex',
    updatedAt: baseMs - TWELVE_MINUTES_MS,
  });
  seedDispatch(db, {
    eventKey: 'evt:479-ag-codex-queued-12m',
    deliveryId: 'pane-2973-1798800000000',
    status: 'queued',
    targetNodeId: CENTER_NODE_ID,
    targetHostId: 'codex',
    claimedNodeId: CENTER_NODE_ID,
    claimedHostId: 'codex',
    updatedAt: baseMs - TWELVE_MINUTES_MS,
  });
  // Remote peer codex delivery (nodeId mismatch)
  seedDispatch(db, {
    eventKey: 'evt:479-peer-codex-started-12m',
    deliveryId: 'pane-2907-1798800000000',
    status: 'started',
    targetNodeId: PEER_NODE_ID,
    targetHostId: 'codex',
    claimedNodeId: PEER_NODE_ID,
    claimedHostId: 'codex',
    updatedAt: baseMs - TWELVE_MINUTES_MS,
  });
  // Local Center-owned delivery (matching nodeId and hostId) must still expire at RECEIPT_TIMEOUT_MS
  seedDispatch(db, {
    eventKey: 'evt:479-local-codex-started-10m',
    deliveryId: 'gtd-local-479',
    status: 'started',
    targetNodeId: CENTER_NODE_ID,
    targetHostId: 'codex',
    claimedNodeId: CENTER_NODE_ID,
    claimedHostId: 'codex',
    updatedAt: baseMs - RECEIPT_TIMEOUT_MS,
  });

  await refreshHostDeliveries(db, antigravityAdapter, baseMs, { centerNodeId: CENTER_NODE_ID });
  assert.equal(db.getDispatchByEventKey('evt:479-ag-codex-started-12m').status, 'started');
  assert.equal(db.getDispatchByEventKey('evt:479-ag-codex-queued-12m').status, 'queued');
  assert.equal(db.getDispatchByEventKey('evt:479-peer-codex-started-12m').status, 'started');

  const probedIds = [];
  const localCodexProbeAdapter = {
    ...codexAdapter,
    async checkDeliveries(items) {
      for (const item of items) probedIds.push(item.deliveryId);
      return new Map();
    },
  };
  await refreshHostDeliveries(db, localCodexProbeAdapter, baseMs, { centerNodeId: CENTER_NODE_ID });
  assert.deepEqual(probedIds, ['gtd-local-479']);
  assert.equal(db.getDispatchByEventKey('evt:479-local-codex-started-10m').status, 'unconfirmed');
  assert.equal(db.getDispatchByEventKey('evt:479-peer-codex-started-12m').status, 'started');

  // Late completion settles the 12m Judge delivery to sent
  db.settleDelivery('pane-2972-1798800000000', 'sent', 'completed', baseMs + 11_000);
  assert.equal(db.getDispatchByEventKey('evt:479-ag-codex-started-12m').status, 'sent');
});

test('Issue #479 AC-1c: pending-rebinds-busy blocks rebind during a 12m cross-host Codex Judge review and releases at 45m', (t) => {
  const db = new DispatchDb(':memory:');
  t.after(() => db.close());

  const baseMs = 1_798_800_000_000;
  const subscription = {
    id: 'sub:acme__app:judge',
    role: 'judge',
    routeMode: 'per-role',
    hostId: 'codex',
    nodeId: PEER_NODE_ID,
    conversationId: THREAD_ID,
  };

  for (const status of ['started', 'queued']) {
    const eventKey = `evt:479-busy-${status}`;
    seedDispatch(db, {
      eventKey,
      subscriptionId: subscription.id,
      status,
      deliveryId: `pane-479-${status}`,
      updatedAt: baseMs - TWELVE_MINUTES_MS,
    });
    assert.equal(
      isBindingTargetBusy({
        conn: db.conn,
        subscription,
        centerNodeId: CENTER_NODE_ID,
        nowMs: baseMs,
      }),
      true,
      `12m cross-host Codex Judge ${status} delivery must keep binding target busy`
    );

    db.conn
      .prepare('UPDATE dispatch_log SET updated_at = ? WHERE event_key = ?')
      .run(baseMs - FOREIGN_TIMEOUT_MS + 1, eventKey);
    assert.equal(
      isBindingTargetBusy({
        conn: db.conn,
        subscription,
        centerNodeId: CENTER_NODE_ID,
        nowMs: baseMs,
      }),
      true,
      `cross-host Codex Judge ${status} delivery just before 45m must remain busy`
    );

    db.conn
      .prepare('UPDATE dispatch_log SET updated_at = ? WHERE event_key = ?')
      .run(baseMs - FOREIGN_TIMEOUT_MS, eventKey);
    assert.equal(
      isBindingTargetBusy({
        conn: db.conn,
        subscription,
        centerNodeId: CENTER_NODE_ID,
        nowMs: baseMs,
      }),
      false,
      `cross-host Codex Judge ${status} delivery at 45m must release busy protection`
    );

    db.conn.prepare('UPDATE dispatch_log SET status = ? WHERE event_key = ?').run('sent', eventKey);
  }
});

test('Issue #479 AC-2 & boundary: remote-delivery-probe enqueues started pane-* items, deduplicates started, converges via adapterDeliveryId, and preserves bounds', async (t) => {
  let virtualNow = 1_798_800_000_000;
  const origDateNow = Date.now;
  Date.now = () => virtualNow;
  t.after(() => { Date.now = origDateNow; });

  let online = true;
  const probedBatches = [];
  const acks = [];
  const statusesByAdapterId = new Map();
  let customProbeImpl = null;

  const fakeAdapter = {
    capabilities: { receiptProbe: 'api' },
    async checkDeliveries(items) {
      probedBatches.push(items.map((item) => ({ ...item })));
      if (customProbeImpl) return customProbeImpl(items);
      const out = new Map();
      for (const item of items) {
        const st = statusesByAdapterId.get(item.deliveryId);
        if (st) out.set(item.deliveryId, st);
      }
      return out;
    },
  };

  const probe = createRemoteDeliveryProbe({
    hostAdapter: fakeAdapter,
    isOnline: () => online,
    sendAck: async (payload) => {
      acks.push(payload);
      return 'ok';
    },
    probeIntervalMs: 30_000,
    ttlMs: 12 * 60_000,
    maxEntries: 2,
  });

  // Non-eligible terminal/ambiguous statuses must not enqueue
  for (const rejectedStatus of ['sent', 'failed', 'unconfirmed', '']) {
    const ok = probe.enqueue({
      ackBase: { eventKey: `evt:skip-${rejectedStatus}`, deliveryId: `pane-skip-${rejectedStatus}` },
      adapterDeliveryId: `gtd-skip-${rejectedStatus}`,
      probeConvId: THREAD_ID,
      status: rejectedStatus,
    });
    assert.equal(ok, false, `status=${rejectedStatus} must not enqueue`);
  }
  assert.equal(probe.getCount(), 0);

  // Enqueue running started pane-* task mapped to in-memory adapterDeliveryId
  const enqueued = probe.enqueue({
    ackBase: { eventKey: 'evt:pane-2972', deliveryId: 'pane-2972-1798800000000', hostId: 'codex' },
    adapterDeliveryId: 'gtd-2972-adapter',
    probeConvId: THREAD_ID,
    status: 'started',
  });
  assert.equal(enqueued, true, 'status=started must enqueue into remote-delivery-probe');
  assert.equal(probe.getCount(), 1);

  // Repeated started observation must not emit duplicate started ack
  statusesByAdapterId.set('gtd-2972-adapter', 'started');
  virtualNow += 30_000;
  await probe.probeDue();
  assert.equal(probedBatches.length, 1);
  assert.equal(probedBatches[0][0].deliveryId, 'gtd-2972-adapter');
  assert.equal(probedBatches[0][0].conversationId, THREAD_ID);
  assert.equal(acks.length, 0, 'repeated started status must not emit duplicate started ack');

  // Transition started -> sent acks with Center pane-* deliveryId and removes entry
  statusesByAdapterId.set('gtd-2972-adapter', 'sent');
  virtualNow += 30_000;
  await probe.probeDue();
  assert.equal(acks.length, 1);
  assert.equal(acks[0].deliveryId, 'pane-2972-1798800000000');
  assert.equal(acks[0].status, 'sent');
  assert.equal(acks[0].success, true);
  assert.equal(probe.getCount(), 0);

  // Transition started -> failed acks with success=false and removes entry
  assert.equal(
    probe.enqueue({
      ackBase: { eventKey: 'evt:pane-fail', deliveryId: 'pane-2974-1798800000000', hostId: 'codex' },
      adapterDeliveryId: 'gtd-2974-adapter',
      probeConvId: THREAD_ID,
      status: 'started',
    }),
    true
  );
  statusesByAdapterId.set('gtd-2974-adapter', 'failed');
  virtualNow += 30_000;
  await probe.probeDue();
  assert.equal(acks.length, 2);
  assert.equal(acks[1].deliveryId, 'pane-2974-1798800000000');
  assert.equal(acks[1].status, 'failed');
  assert.equal(acks[1].success, false);
  assert.equal(probe.getCount(), 0);

  // maxEntries=2 evicts oldest item (FIFO) across mixed queued/started entries
  assert.equal(probe.enqueue({ ackBase: { eventKey: 'e1', deliveryId: 'pane-1' }, adapterDeliveryId: 'gtd-1', probeConvId: THREAD_ID, status: 'queued' }), true);
  assert.equal(probe.enqueue({ ackBase: { eventKey: 'e2', deliveryId: 'pane-2' }, adapterDeliveryId: 'gtd-2', probeConvId: THREAD_ID, status: 'started' }), true);
  assert.equal(probe.enqueue({ ackBase: { eventKey: 'e3', deliveryId: 'pane-3' }, adapterDeliveryId: 'gtd-3', probeConvId: THREAD_ID, status: 'started' }), true);
  assert.equal(probe.getCount(), 2);

  statusesByAdapterId.clear();
  virtualNow += 30_000;
  await probe.probeDue();
  assert.deepEqual(probedBatches.at(-1).map((item) => item.deliveryId), ['gtd-2', 'gtd-3']);

  // Offline skips probing
  online = false;
  const batchesBeforeOffline = probedBatches.length;
  virtualNow += 30_000;
  await probe.probeDue();
  assert.equal(probedBatches.length, batchesBeforeOffline);
  online = true;

  // TTL eviction clears expired entries without calling checkDeliveries
  virtualNow += 12 * 60_000;
  await probe.probeDue();
  assert.equal(probe.getCount(), 0);
  assert.equal(probedBatches.length, batchesBeforeOffline);

  // stop() invalidates in-flight probe generation
  let resolveInFlight;
  customProbeImpl = () => new Promise((resolve) => { resolveInFlight = resolve; });
  assert.equal(probe.enqueue({ ackBase: { eventKey: 'e-stop', deliveryId: 'pane-stop' }, adapterDeliveryId: 'gtd-stop', probeConvId: THREAD_ID, status: 'started' }), true);
  virtualNow += 30_000;
  const inflight = probe.probeDue();
  await flushEventLoop();
  probe.stop();
  resolveInFlight(new Map([['gtd-stop', 'failed']]));
  await inflight;
  assert.equal(acks.some((item) => item.eventKey === 'e-stop'), false);
});

test('Issue #479 AC-3 & reverse AC-3: codex-adapter preserves sanitized detail on non-rejected unconfirmed errors while rethrowing rejected errors', async (t) => {
  const cli = mockCodex(t, { mode: 'exitLate' });
  const exitLateRes = await codexAdapter.sendMessage({
    conversationId: THREAD_ID,
    prompt: 'hello',
    eventKey: 'evt:479-exit-late',
    env: cli.env,
  });
  assert.equal(exitLateRes.status, 'unconfirmed');
  assert.equal(typeof exitLateRes.detail, 'string');
  assert.ok(exitLateRes.detail.trim().length > 0, 'exitLate unconfirmed result must keep sanitized detail');

  cli.configure({ mode: 'busy', queueExit: true });
  const queueExitRes = await codexAdapter.sendMessage({
    conversationId: THREAD_ID,
    prompt: 'hello',
    eventKey: 'evt:479-queue-exit',
    env: cli.env,
  });
  assert.equal(queueExitRes.status, 'unconfirmed');
  assert.equal(typeof queueExitRes.detail, 'string');
  assert.ok(queueExitRes.detail.trim().length > 0, 'queueExit unconfirmed result must keep sanitized detail');

  const secretCanary = 'fake-secret-canary-999';
  const privatePath = '/Users/alice/private/secret.env';
  const badJsonCli = createControllableCodex(t, {
    badJsonSecret: `Bearer ${secretCanary} ${privatePath}`,
  });
  const badJsonRes = await codexAdapter.sendMessage({
    conversationId: THREAD_ID,
    prompt: 'hello',
    eventKey: 'evt:479-bad-json',
    env: badJsonCli.env,
  });
  assert.equal(badJsonRes.status, 'unconfirmed');
  assert.equal(typeof badJsonRes.detail, 'string');
  assert.ok(badJsonRes.detail.trim().length > 0, 'badJSON unconfirmed result must keep sanitized detail');
  assert.equal(badJsonRes.detail.includes(secretCanary), false, 'detail must not leak bearer token');
  assert.equal(badJsonRes.detail.includes(privatePath), false, 'detail must not leak private path');

  // err.rejected === true must still throw for retry/fallback chain
  cli.configure({ mode: 'default' });
  await assert.rejects(
    codexAdapter.sendMessage({
      conversationId: THREAD_ID,
      prompt: 'hello',
      eventKey: 'evt:479-rejected',
      model: 'gpt-bad',
      env: cli.env,
    }),
    (err) => {
      assert.equal(err.rejected, true);
      assert.match(err.message, /quota/);
      assert.equal(err.message.includes('secret-canary'), false);
      return true;
    }
  );
});

test('Issue #479 reverse AC-1a: explicit short turnTimeoutMs fails-closed to unconfirmed via sendMessage and withCodexStdio', async (t) => {
  const shortCli = createControllableCodex(t);
  let shortRes;
  let shortOutcome;
  try {
    shortRes = await codexAdapter.sendMessage({
      conversationId: THREAD_ID,
      prompt: 'short timeout test',
      eventKey: 'evt:479-short-turn-timeout',
      turnTimeoutMs: 120,
      env: shortCli.env,
    });
    assert.equal(shortRes.status, 'started');
    shortOutcome = await Promise.race([
      shortRes.completion,
      delay(1500, 'timed-out-waiting-for-short-turn-timeout'),
    ]);
  } finally {
    shortCli.killChild();
    if (shortRes?.completion) await shortRes.completion;
  }
  assert.equal(shortOutcome, 'unconfirmed', 'sendMessage must forward turnTimeoutMs to waitForTurn');

  const directCli = createControllableCodex(t);
  let directPromise;
  let directOutcome;
  try {
    directPromise = withCodexStdio(
      { bin: directCli.bin, env: directCli.env, turnTimeoutMs: 120 },
      async ({ request, waitForTurn }) => {
        await request('thread/resume', { threadId: THREAD_ID, excludeTurns: true });
        const { turn } = await request('turn/start', {
          threadId: THREAD_ID,
          clientUserMessageId: 'gtd-direct-timeout',
          input: [{ type: 'text', text: 'hi' }],
        });
        return waitForTurn(THREAD_ID, turn.id);
      }
    );
    directOutcome = await Promise.race([
      directPromise,
      delay(1500, 'timed-out-waiting-for-direct-turn-timeout'),
    ]);
  } finally {
    directCli.killChild();
    if (directPromise) await directPromise;
  }
  assert.equal(directOutcome, 'unconfirmed', 'withCodexStdio must honor turnTimeoutMs in waitForTurn');
});

test('Issue #479 reverse AC-1b: default waitForTurn timeout ceiling stays pending at 44m and fails-closed to unconfirmed at 45m', async (t) => {
  const capCli = createControllableCodex(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let capRes;
  try {
    capRes = await codexAdapter.sendMessage({
      conversationId: THREAD_ID,
      prompt: '45m ceiling test',
      eventKey: 'evt:479-45m-ceiling',
      env: capCli.env,
    });
    assert.equal(capRes.status, 'started');
    let settledAt44m = null;
    capRes.completion.then((value) => {
      settledAt44m = value;
    });

    t.mock.timers.tick(44 * 60_000);
    await realDelay(80);
    assert.equal(settledAt44m, null, 'default waitForTurn timeout must stay pending at 44m');

    t.mock.timers.tick(1 * 60_000);
    await realDelay(80);
    assert.equal(await capRes.completion, 'unconfirmed', 'default waitForTurn must fail-closed at 45m');
  } finally {
    t.mock.timers.reset();
    capCli.killChild();
    if (capRes?.completion) await capRes.completion;
  }
});

test('Issue #479 reverse AC-1c: host-delivery foreign receipt timeout ceiling stays started before 45m and settles unconfirmed at 45m', async (t) => {
  const db = new DispatchDb(':memory:');
  t.after(() => db.close());
  db.initOrGetClusterState({ clusterId: 'cluster-479-cap', centerNodeId: CENTER_NODE_ID });
  const baseMs = 1_798_800_000_000;
  seedDispatch(db, {
    eventKey: 'evt:479-foreign-44m59',
    deliveryId: 'pane-479-before-cap',
    status: 'started',
    updatedAt: baseMs - FOREIGN_TIMEOUT_MS + 1,
  });
  seedDispatch(db, {
    eventKey: 'evt:479-foreign-45m',
    deliveryId: 'pane-479-at-cap',
    status: 'started',
    updatedAt: baseMs - FOREIGN_TIMEOUT_MS,
  });
  await refreshHostDeliveries(db, antigravityAdapter, baseMs, { centerNodeId: CENTER_NODE_ID });
  assert.equal(db.getDispatchByEventKey('evt:479-foreign-44m59').status, 'started');
  assert.equal(db.getDispatchByEventKey('evt:479-foreign-45m').status, 'unconfirmed');
});

test('Issue #479 reverse AC-2: interrupted mapping distinction remains intact (direct stream -> failed, cross-process turns/list -> started)', async (t) => {
  const directCli = createControllableCodex(t);
  const directRes = await codexAdapter.sendMessage({
    conversationId: THREAD_ID,
    prompt: 'interrupt direct',
    eventKey: 'evt:479-int-direct',
    env: directCli.env,
  });
  assert.equal(directRes.status, 'started');
  await directCli.signal('SIGUSR2');
  assert.equal(await directRes.completion, 'failed', 'direct waitForTurn interrupted status must remain failed');

  const listCli = createControllableCodex(t, {
    turns: [
      { status: 'interrupted', items: [{ type: 'userMessage', clientId: 'gtd-int-cross-proc' }] },
    ],
  });
  const receipts = await codexAdapter.checkDeliveries(
    [{ conversationId: THREAD_ID, deliveryId: 'gtd-int-cross-proc' }],
    { env: listCli.env }
  );
  assert.equal(
    receipts.get('gtd-int-cross-proc'),
    'started',
    'cross-process thread/turns/list interrupted status must remain started'
  );
});

function createVirtualClock(t, initialMs = 1_798_800_000_000) {
  let virtualNow = initialMs;
  const origDateNow = Date.now;
  Date.now = () => virtualNow;
  t.after(() => { Date.now = origDateNow; });
  let nextId = 1;
  const timers = [];
  const scheduleFn = (fn, delayMs) => {
    const entry = {
      id: nextId++,
      fn,
      delayMs: Number(delayMs) || 0,
      dueAt: virtualNow + Math.max(0, Number(delayMs) || 0),
      cleared: false,
      fired: false,
    };
    timers.push(entry);
    return entry;
  };
  const clearScheduleFn = (handle) => {
    if (handle) handle.cleared = true;
  };
  const fireDue = async (deltaMs = 0) => {
    virtualNow += deltaMs;
    const due = timers
      .filter((item) => !item.cleared && !item.fired && item.dueAt <= virtualNow)
      .sort((a, b) => a.dueAt - b.dueAt);
    for (const item of due) {
      if (item.cleared || item.fired) continue;
      item.fired = true;
      item.fn();
    }
    await flushEventLoop(8);
  };
  return {
    get now() { return virtualNow; },
    scheduleFn,
    clearScheduleFn,
    fireDue,
  };
}

function computeAdapterDeliveryId(conversationId, eventKey) {
  return 'gtd-' + createHash('sha256')
    .update(JSON.stringify([conversationId, eventKey]))
    .digest('hex')
    .slice(0, 32);
}

test('Issue #479 Judge regression: default remote-delivery-probe window covers 720s, 731s, 44m59s, and queued->started while preserving explicit short TTL', async (t) => {
  const clock = createVirtualClock(t);
  const statuses = new Map();
  const probedBatches = [];
  const acks = [];
  const fakeAdapter = {
    capabilities: { receiptProbe: 'api' },
    async checkDeliveries(items) {
      probedBatches.push(items.map((item) => ({ ...item })));
      const out = new Map();
      for (const item of items) {
        const st = statuses.get(item.deliveryId);
        if (st) out.set(item.deliveryId, st);
      }
      return out;
    },
  };

  // Default ttlMs (no override)
  const probe = createRemoteDeliveryProbe({
    hostAdapter: fakeAdapter,
    isOnline: () => true,
    sendAck: async (payload) => {
      acks.push(payload);
      return 'ok';
    },
  });

  assert.ok(DEFAULT_PROBE_TTL_MS > FOREIGN_TIMEOUT_MS, 'default probe TTL must exceed 45m foreign timeout');
  assert.equal(
    probe.enqueue({
      ackBase: { eventKey: 'evt:def-started', deliveryId: 'pane-def-started', hostId: 'codex' },
      adapterDeliveryId: 'gtd-def-started',
      probeConvId: THREAD_ID,
      status: 'started',
    }),
    true
  );
  assert.equal(
    probe.enqueue({
      ackBase: { eventKey: 'evt:def-queued', deliveryId: 'pane-def-queued', hostId: 'codex' },
      adapterDeliveryId: 'gtd-def-queued',
      probeConvId: THREAD_ID,
      status: 'queued',
    }),
    true
  );

  // At 30s: queued -> started emits one started ACK; started is deduplicated
  statuses.set('gtd-def-started', 'started');
  statuses.set('gtd-def-queued', 'started');
  await clock.fireDue(30_000);
  await probe.probeDue();
  assert.equal(acks.filter((a) => a.eventKey === 'evt:def-queued' && a.status === 'started').length, 1);
  assert.equal(acks.filter((a) => a.eventKey === 'evt:def-started' && a.status === 'started').length, 0);

  // At 720s (12m): entries MUST remain alive (must not prune at legacy 12m mark)
  await clock.fireDue(11 * 60_000 + 30_000);
  await probe.probeDue();
  assert.equal(probe.getCount(), 2, 'default probe entries must stay alive at 720s');

  // Turn completes at 731s -> probed at 750s -> started entry settles sent
  await clock.fireDue(11_000);
  statuses.set('gtd-def-started', 'sent');
  await clock.fireDue(19_000);
  await probe.probeDue();
  assert.equal(acks.filter((a) => a.eventKey === 'evt:def-started' && a.status === 'sent').length, 1);
  assert.equal(probe.getCount(), 1);

  // Queued->started entry stays alive through 44m59s and settles sent at 45m30s
  await clock.fireDue(32 * 60_000 + 29_000);
  await probe.probeDue();
  assert.equal(probe.getCount(), 1, 'queued->started probe entry must stay alive at 44m59s');
  statuses.set('gtd-def-queued', 'sent');
  await clock.fireDue(31_000);
  await probe.probeDue();
  assert.equal(acks.filter((a) => a.eventKey === 'evt:def-queued' && a.status === 'sent').length, 1);
  assert.equal(probe.getCount(), 0);

  // Truly lost entry under default TTL survives 44m59s and expires cleanly at DEFAULT_PROBE_TTL_MS
  assert.equal(
    probe.enqueue({
      ackBase: { eventKey: 'evt:def-lost', deliveryId: 'pane-def-lost', hostId: 'codex' },
      adapterDeliveryId: 'gtd-def-lost',
      probeConvId: THREAD_ID,
      status: 'started',
    }),
    true
  );
  await clock.fireDue(44 * 60_000 + 59_000);
  await probe.probeDue();
  assert.equal(probe.getCount(), 1);
  const batchesBeforeEvict = probedBatches.length;
  await clock.fireDue(DEFAULT_PROBE_TTL_MS - (44 * 60_000 + 59_000));
  await probe.probeDue();
  assert.equal(probe.getCount(), 0, 'truly lost entry must evict at DEFAULT_PROBE_TTL_MS');
  assert.equal(probedBatches.length, batchesBeforeEvict);

  // Explicit short ttlMs still evicts at the explicit short TTL even after queued->started
  const shortProbe = createRemoteDeliveryProbe({
    hostAdapter: fakeAdapter,
    isOnline: () => true,
    sendAck: async () => 'ok',
    ttlMs: 12 * 60_000,
  });
  statuses.set('gtd-short', 'started');
  assert.equal(
    shortProbe.enqueue({
      ackBase: { eventKey: 'evt:short', deliveryId: 'pane-short', hostId: 'codex' },
      adapterDeliveryId: 'gtd-short',
      probeConvId: THREAD_ID,
      status: 'queued',
    }),
    true
  );
  await clock.fireDue(30_000);
  await shortProbe.probeDue();
  assert.equal(shortProbe.getCount(), 1);
  await clock.fireDue(11 * 60_000 + 30_000);
  await shortProbe.probeDue();
  assert.equal(shortProbe.getCount(), 0, 'explicit short ttlMs must still evict at 12m');
});

test('Issue #479 Judge E2E: real RemoteDispatchWorker (default TTL) + real codexAdapter + DispatchDb converges past 720s/731s and fails-closed on disconnect', async (t) => {
  // Note: waitForCondition compares Date.now() against deadline; compute deadline with native Date or keep timeouts short
  const origDateNow = Date.now;
  const clock = createVirtualClock(t);
  const waitReal = async (predicate, timeoutMs = 8000) => {
    const startWall = process.hrtime.bigint();
    const limitNs = BigInt(timeoutMs) * 1_000_000n;
    while (!predicate()) {
      if (process.hrtime.bigint() - startWall > limitNs) {
        throw new Error('Timed out waiting for async worker step');
      }
      await realDelay(15);
    }
  };
  assert.equal(typeof origDateNow, 'function');

  const db = new DispatchDb(':memory:');
  t.after(() => db.close());
  db.initOrGetClusterState({ clusterId: 'cluster-479-e2e', centerNodeId: CENTER_NODE_ID, nowMs: clock.now });

  const cli = mockCodex(t, { mode: 'busy', queue: [], turns: [] });
  let listener = null;
  const ackHistory = [];
  const claimQueue = [];
  let probeSettledCount = 0;
  let probeBatchCount = 0;

  const instrumentedCodexAdapter = {
    ...codexAdapter,
    async checkDeliveries(items, opts) {
      probeBatchCount += 1;
      try {
        return await codexAdapter.checkDeliveries(items, opts);
      } finally {
        probeSettledCount += 1;
      }
    },
  };

  const fakeClient = {
    getState: () => ({
      connectionState: 'online',
      localNodeId: PEER_NODE_ID,
      configuredScopeKeys: ['github.com|default|acme/app'],
    }),
    subscribeEvents: (fn) => {
      listener = fn;
      return () => { listener = null; };
    },
    async claimPendingDispatch() {
      const next = claimQueue.shift() || null;
      return { dispatch: next, dispatches: next ? [next] : [] };
    },
    async ackPendingDispatch(payload) {
      ackHistory.push({ ...payload, atMs: clock.now });
      const settled = settlePendingPaneDispatch(db.conn, {
        ...payload,
        nodeId: PEER_NODE_ID,
        hostId: 'codex',
        requireDeliveryId: true,
        nowMs: clock.now,
      });
      if (!settled) {
        throw Object.assign(new Error('ACK_REJECTED'), { status: 409, code: 'ACK_REJECTED' });
      }
      return { ok: true, status: settled.status };
    },
  };

  const worker = createRemoteDispatchWorker({
    client: fakeClient,
    hostAdapter: instrumentedCodexAdapter,
    identity: { nodeId: PEER_NODE_ID },
    env: cli.env,
    scheduleFn: clock.scheduleFn,
    clearScheduleFn: clock.clearScheduleFn,
  });
  t.after(() => worker.stop());

  const seedAndClaimPane = (eventKey, subId = 'sub:acme__app:judge') => {
    db.claimDispatchEvent({
      eventKey,
      subscriptionId: subId,
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number: 479,
      unit: 'Judge',
      routeMode: 'per-role',
      targetNodeId: PEER_NODE_ID,
      targetHostId: 'codex',
      targetConversationId: THREAD_ID,
      nowMs: clock.now,
    });
    db.updateDispatchStatus(eventKey, 'pending_pane', { targetConversationId: THREAD_ID }, clock.now);
    const claimed = claimPendingPaneDispatch(db.conn, {
      scopeKey: 'github.com|default|acme/app',
      targetNodeId: PEER_NODE_ID,
      targetHostId: 'codex',
      paneId: 'pane-codex-1',
      conversationId: THREAD_ID,
      nowMs: clock.now,
    });
    assert.ok(claimed && claimed.delivery_id.startsWith('pane-'), 'must claim pane-* deliveryId');
    claimQueue.push({
      eventKey,
      deliveryId: claimed.delivery_id,
      scopeKey: 'github.com|default|acme/app',
      routeMode: 'per-role',
      targetConversationId: THREAD_ID,
      retryCount: 0,
      prompt: 'Review PR #479',
      modelRequested: 'inherit',
    });
    return claimed.delivery_id;
  };

  worker.start();

  // Case A: busy/recovering resumes existing inProgress turn -> started without completion
  const evtStarted = 'evt:e2e-started-731s';
  const adapterStartedId = computeAdapterDeliveryId(THREAD_ID, evtStarted);
  cli.configure({
    mode: 'busy',
    queue: [],
    turns: [{ status: 'inProgress', items: [{ type: 'userMessage', clientId: adapterStartedId }] }],
  });
  const paneStartedId = seedAndClaimPane(evtStarted);
  listener({
    type: 'dispatch_queued',
    data: { scopeKey: 'github.com|default|acme/app', targetNodeId: PEER_NODE_ID, targetHostId: 'codex', routeMode: 'per-role' },
  });
  await waitReal(() => db.getDispatchByEventKey(evtStarted)?.status === 'started');

  // Tick 30s * 24 = 720s (12m): still started, no duplicate started ACK, Center keeps started
  for (let i = 1; i <= 24; i += 1) {
    const targetSettled = probeSettledCount + 1;
    await clock.fireDue(30_000);
    await waitReal(() => probeSettledCount >= targetSettled);
    await refreshHostDeliveries(db, antigravityAdapter, clock.now, { centerNodeId: CENTER_NODE_ID });
    assert.equal(db.getDispatchByEventKey(evtStarted).status, 'started', `must remain started at tick ${i * 30}s`);
  }
  assert.equal(
    ackHistory.filter((a) => a.eventKey === evtStarted && a.status === 'started').length,
    1,
    'must emit only the initial started ACK across 720s'
  );

  // Turn completes at 731s -> probed at 750s -> converges to sent
  await clock.fireDue(11_000);
  cli.configure({
    mode: 'busy',
    queue: [],
    turns: [{ status: 'completed', items: [{ type: 'userMessage', clientId: adapterStartedId }] }],
  });
  const settledBefore750 = probeSettledCount;
  await clock.fireDue(19_000);
  await waitReal(() => probeSettledCount >= settledBefore750 + 1);
  await waitReal(() => db.getDispatchByEventKey(evtStarted)?.status === 'sent');
  assert.equal(
    ackHistory.filter((a) => a.eventKey === evtStarted && a.status === 'sent' && a.deliveryId === paneStartedId).length,
    1
  );
  await refreshHostDeliveries(db, antigravityAdapter, clock.now + 34 * 60_000, { centerNodeId: CENTER_NODE_ID });
  assert.equal(db.getDispatchByEventKey(evtStarted).status, 'sent');

  // Case B: queued without completion -> queued->started at 30s -> completes at 731s -> sent at 750s
  const evtQueued = 'evt:e2e-queued-731s';
  const adapterQueuedId = computeAdapterDeliveryId(THREAD_ID, evtQueued);
  cli.configure({ mode: 'busy', queue: [], turns: [] });
  const paneQueuedId = seedAndClaimPane(evtQueued);
  listener({
    type: 'dispatch_queued',
    data: { scopeKey: 'github.com|default|acme/app', targetNodeId: PEER_NODE_ID, targetHostId: 'codex', routeMode: 'per-role' },
  });
  await waitReal(() => db.getDispatchByEventKey(evtQueued)?.status === 'queued');

  // At 30s: turn starts in Codex -> probe emits one started ACK
  cli.configure({
    mode: 'busy',
    queue: [],
    turns: [{ status: 'inProgress', items: [{ type: 'userMessage', clientId: adapterQueuedId }] }],
  });
  let targetSettled = probeSettledCount + 1;
  await clock.fireDue(30_000);
  await waitReal(() => probeSettledCount >= targetSettled);
  await waitReal(() => db.getDispatchByEventKey(evtQueued)?.status === 'started');

  // Remaining 23 ticks to 720s: stays started without duplicate started ACK
  for (let i = 2; i <= 24; i += 1) {
    targetSettled = probeSettledCount + 1;
    await clock.fireDue(30_000);
    await waitReal(() => probeSettledCount >= targetSettled);
    await refreshHostDeliveries(db, antigravityAdapter, clock.now, { centerNodeId: CENTER_NODE_ID });
    assert.equal(db.getDispatchByEventKey(evtQueued).status, 'started');
  }
  assert.equal(ackHistory.filter((a) => a.eventKey === evtQueued && a.status === 'started').length, 1);

  // Completes at 731s -> probed at 750s -> sent
  await clock.fireDue(11_000);
  cli.configure({
    mode: 'busy',
    queue: [],
    turns: [{ status: 'completed', items: [{ type: 'userMessage', clientId: adapterQueuedId }] }],
  });
  targetSettled = probeSettledCount + 1;
  await clock.fireDue(19_000);
  await waitReal(() => probeSettledCount >= targetSettled);
  await waitReal(() => db.getDispatchByEventKey(evtQueued)?.status === 'sent');
  assert.equal(
    ackHistory.filter((a) => a.eventKey === evtQueued && a.status === 'sent' && a.deliveryId === paneQueuedId).length,
    1
  );

  // Case C: truly disconnected turn (never completes) -> Center unconfirmed at 45m, probe evicts at DEFAULT_PROBE_TTL_MS
  const evtLost = 'evt:e2e-true-disconnect';
  const adapterLostId = computeAdapterDeliveryId(THREAD_ID, evtLost);
  cli.configure({
    mode: 'busy',
    queue: [],
    turns: [{ status: 'inProgress', items: [{ type: 'userMessage', clientId: adapterLostId }] }],
  });
  seedAndClaimPane(evtLost);
  listener({
    type: 'dispatch_queued',
    data: { scopeKey: 'github.com|default|acme/app', targetNodeId: PEER_NODE_ID, targetHostId: 'codex', routeMode: 'per-role' },
  });
  await waitReal(() => db.getDispatchByEventKey(evtLost)?.status === 'started');

  // At +44m30s: still started and still actively probed
  for (let i = 1; i <= 89; i += 1) {
    targetSettled = probeSettledCount + 1;
    await clock.fireDue(30_000);
    await waitReal(() => probeSettledCount >= targetSettled);
  }
  await refreshHostDeliveries(db, antigravityAdapter, clock.now, { centerNodeId: CENTER_NODE_ID });
  assert.equal(db.getDispatchByEventKey(evtLost).status, 'started');

  // At +45m: Center settles unconfirmed
  targetSettled = probeSettledCount + 1;
  await clock.fireDue(30_000);
  await waitReal(() => probeSettledCount >= targetSettled);
  await refreshHostDeliveries(db, antigravityAdapter, clock.now, { centerNodeId: CENTER_NODE_ID });
  assert.equal(db.getDispatchByEventKey(evtLost).status, 'unconfirmed');

  // Advance past DEFAULT_PROBE_TTL_MS (47m): probe stops calling checkDeliveries
  for (let i = 1; i <= 4; i += 1) {
    await clock.fireDue(30_000);
    await realDelay(20);
  }
  const batchesAtEvict = probeBatchCount;
  await clock.fireDue(30_000);
  await realDelay(40);
  assert.equal(probeBatchCount, batchesAtEvict, 'truly lost entry must stop probing after DEFAULT_PROBE_TTL_MS');
});

test('Issue #479 Judge boundary: isBindingTargetBusy matches host-delivery ownership across explicit centerHostId and omitted fallback', (t) => {
  const db = new DispatchDb(':memory:');
  t.after(() => db.close());
  const baseMs = 1_798_800_000_000;
  const sub = {
    id: 'sub:acme__app:judge',
    role: 'judge',
    routeMode: 'per-role',
    hostId: 'codex',
    nodeId: CENTER_NODE_ID,
    conversationId: THREAD_ID,
  };

  // Same-node non-pane rows (12m old) follow centerHostId when provided and fallback to codex-protected when omitted
  seedDispatch(db, {
    eventKey: 'evt:bound-codex-nonpane',
    deliveryId: 'gtd-bound-codex',
    targetNodeId: CENTER_NODE_ID,
    targetHostId: 'codex',
    claimedNodeId: CENTER_NODE_ID,
    claimedHostId: 'codex',
    updatedAt: baseMs - TWELVE_MINUTES_MS,
  });
  assert.equal(
    isBindingTargetBusy({ conn: db.conn, subscription: sub, centerNodeId: CENTER_NODE_ID, centerHostId: 'antigravity', nowMs: baseMs }),
    true
  );
  assert.equal(
    isBindingTargetBusy({ conn: db.conn, subscription: sub, centerNodeId: CENTER_NODE_ID, centerHostId: 'codex', nowMs: baseMs }),
    false
  );
  assert.equal(
    isBindingTargetBusy({ conn: db.conn, subscription: sub, centerNodeId: CENTER_NODE_ID, nowMs: baseMs }),
    true
  );

  db.conn.prepare('UPDATE dispatch_log SET status = ? WHERE event_key = ?').run('sent', 'evt:bound-codex-nonpane');

  seedDispatch(db, {
    eventKey: 'evt:bound-ag-nonpane',
    deliveryId: 'gtd-bound-ag',
    targetNodeId: CENTER_NODE_ID,
    targetHostId: 'antigravity',
    claimedNodeId: CENTER_NODE_ID,
    claimedHostId: 'antigravity',
    updatedAt: baseMs - TWELVE_MINUTES_MS,
  });
  assert.equal(
    isBindingTargetBusy({ conn: db.conn, subscription: sub, centerNodeId: CENTER_NODE_ID, centerHostId: 'codex', nowMs: baseMs }),
    true
  );
  assert.equal(
    isBindingTargetBusy({ conn: db.conn, subscription: sub, centerNodeId: CENTER_NODE_ID, centerHostId: 'antigravity', nowMs: baseMs }),
    false
  );
  assert.equal(
    isBindingTargetBusy({ conn: db.conn, subscription: sub, centerNodeId: CENTER_NODE_ID, nowMs: baseMs }),
    false
  );

  db.conn.prepare('UPDATE dispatch_log SET status = ? WHERE event_key = ?').run('sent', 'evt:bound-ag-nonpane');

  // Same-node pane-* rows always stay busy at 12m regardless of centerHostId
  for (const hostId of ['codex', 'antigravity']) {
    const key = `evt:bound-pane-${hostId}`;
    seedDispatch(db, {
      eventKey: key,
      deliveryId: `pane-99-${hostId}`,
      targetNodeId: CENTER_NODE_ID,
      targetHostId: hostId,
      claimedNodeId: CENTER_NODE_ID,
      claimedHostId: hostId,
      updatedAt: baseMs - TWELVE_MINUTES_MS,
    });
    for (const centerHostId of ['codex', 'antigravity', '']) {
      assert.equal(
        isBindingTargetBusy({ conn: db.conn, subscription: sub, centerNodeId: CENTER_NODE_ID, centerHostId, nowMs: baseMs }),
        true,
        `pane-* row (${hostId}) must stay busy at 12m for centerHostId=${centerHostId || 'omitted'}`
      );
    }
    db.conn.prepare('UPDATE dispatch_log SET status = ? WHERE event_key = ?').run('sent', key);
  }
});

test('Issue #479 Judge R2: remote-delivery-probe aligns default TTL once on queued->started, ignores repeated started, drops on rejected, and bounds disconnected entries', async (t) => {
  const clock = createVirtualClock(t);
  const statuses = new Map();
  const probedBatches = [];
  const acks = [];
  let ackImpl = async (payload) => {
    acks.push(payload);
    return 'ok';
  };

  const fakeAdapter = {
    capabilities: { receiptProbe: 'api' },
    async checkDeliveries(items) {
      probedBatches.push(items.map((item) => ({ ...item })));
      const out = new Map();
      for (const item of items) {
        const st = statuses.get(item.deliveryId);
        if (st) out.set(item.deliveryId, st);
      }
      return out;
    },
  };

  const probe = createRemoteDeliveryProbe({
    hostAdapter: fakeAdapter,
    isOnline: () => true,
    sendAck: (payload) => ackImpl(payload),
  });

  // Case 1: 35m queued -> started at 2100s -> repeated started -> sent at 2831s (probed at 2850s > 47m from enqueue)
  assert.equal(
    probe.enqueue({
      ackBase: { eventKey: 'evt:r2-longq-ok', deliveryId: 'pane-r2-longq-ok', hostId: 'codex' },
      adapterDeliveryId: 'gtd-r2-longq-ok',
      probeConvId: THREAD_ID,
      status: 'queued',
    }),
    true
  );

  // Stay queued for 34m30s (no status change yet)
  for (let i = 0; i < 69; i += 1) {
    await clock.fireDue(30_000);
    await probe.probeDue();
  }
  assert.equal(probe.getCount(), 1);
  assert.equal(acks.length, 0);

  // At 35m (2100s): queued -> started emits 1 started ACK and aligns TTL anchor to 2100s
  statuses.set('gtd-r2-longq-ok', 'started');
  await clock.fireDue(30_000);
  await probe.probeDue();
  assert.equal(acks.filter((a) => a.eventKey === 'evt:r2-longq-ok' && a.status === 'started').length, 1);

  // Repeated started through 47m from enqueue (2820s) keeps entry alive without duplicate started ACKs
  for (let i = 0; i < 24; i += 1) {
    await clock.fireDue(30_000);
    await probe.probeDue();
  }
  assert.equal(probe.getCount(), 1, 'queued->started entry must not evict at 47m from enqueue');
  assert.equal(acks.filter((a) => a.eventKey === 'evt:r2-longq-ok' && a.status === 'started').length, 1);

  // Turn completes at 2831s (12m11s after started) -> probed at 2850s -> single terminal sent ACK with pane-* ID
  await clock.fireDue(11_000);
  statuses.set('gtd-r2-longq-ok', 'sent');
  await clock.fireDue(19_000);
  await probe.probeDue();
  assert.equal(probe.getCount(), 0);
  const sentAcks = acks.filter((a) => a.eventKey === 'evt:r2-longq-ok' && a.status === 'sent');
  assert.equal(sentAcks.length, 1);
  assert.equal(sentAcks[0].deliveryId, 'pane-r2-longq-ok');

  // Case 2: Repeated started must NOT extend TTL indefinitely past startedAt + DEFAULT_PROBE_TTL_MS
  assert.equal(
    probe.enqueue({
      ackBase: { eventKey: 'evt:r2-lost', deliveryId: 'pane-r2-lost', hostId: 'codex' },
      adapterDeliveryId: 'gtd-r2-lost',
      probeConvId: THREAD_ID,
      status: 'queued',
    }),
    true
  );
  // Transition queued -> started at +35m
  await clock.fireDue(35 * 60_000);
  statuses.set('gtd-r2-lost', 'started');
  await probe.probeDue();
  assert.equal(acks.filter((a) => a.eventKey === 'evt:r2-lost' && a.status === 'started').length, 1);

  // Repeated started probes at +44m59s and +46m59s from startedAt stay alive without duplicate ACK
  await clock.fireDue(44 * 60_000 + 59_000);
  await probe.probeDue();
  assert.equal(probe.getCount(), 1);
  await clock.fireDue(2 * 60_000);
  await probe.probeDue();
  assert.equal(probe.getCount(), 1);
  assert.equal(acks.filter((a) => a.eventKey === 'evt:r2-lost' && a.status === 'started').length, 1);

  // At +47m (DEFAULT_PROBE_TTL_MS) from first queued->started transition, repeated started no longer keeps it alive
  const batchesBeforeLostEvict = probedBatches.length;
  await clock.fireDue(1000);
  await probe.probeDue();
  assert.equal(probe.getCount(), 0, 'repeated started must not extend TTL past startedAt + DEFAULT_PROBE_TTL_MS');
  assert.equal(probedBatches.length, batchesBeforeLostEvict);
  assert.equal(acks.some((a) => a.eventKey === 'evt:r2-lost' && (a.status === 'sent' || a.status === 'failed')), false);

  // Case 3: queued -> started rejected by Center immediately drops probe entry
  ackImpl = async () => 'rejected';
  assert.equal(
    probe.enqueue({
      ackBase: { eventKey: 'evt:r2-rej', deliveryId: 'pane-r2-rej', hostId: 'codex' },
      adapterDeliveryId: 'gtd-r2-rej',
      probeConvId: THREAD_ID,
      status: 'queued',
    }),
    true
  );
  statuses.set('gtd-r2-rej', 'started');
  await clock.fireDue(30_000);
  await probe.probeDue();
  assert.equal(probe.getCount(), 0, 'rejected queued->started ack must drop probe entry immediately');
});

test('Issue #479 Judge R2 E2E: long queue (35m+12m11s and 10m+40m) converges to sent via original pane-* ID while disconnected repeated-started fails-closed', async (t) => {
  const clock = createVirtualClock(t);
  const waitReal = async (predicate, timeoutMs = 8000) => {
    const startWall = process.hrtime.bigint();
    const limitNs = BigInt(timeoutMs) * 1_000_000n;
    while (!predicate()) {
      if (process.hrtime.bigint() - startWall > limitNs) {
        throw new Error('Timed out waiting for async R2 E2E step');
      }
      await realDelay(15);
    }
  };

  const db = new DispatchDb(':memory:');
  t.after(() => db.close());
  db.initOrGetClusterState({ clusterId: 'cluster-479-r2-e2e', centerNodeId: CENTER_NODE_ID, nowMs: clock.now });

  const cli = mockCodex(t, { mode: 'busy', queue: [], turns: [] });
  let listener = null;
  const ackHistory = [];
  const claimQueue = [];
  let probeSettledCount = 0;
  let probeBatchCount = 0;

  const instrumentedCodexAdapter = {
    ...codexAdapter,
    async checkDeliveries(items, opts) {
      probeBatchCount += 1;
      try {
        return await codexAdapter.checkDeliveries(items, opts);
      } finally {
        probeSettledCount += 1;
      }
    },
  };

  const fakeClient = {
    getState: () => ({
      connectionState: 'online',
      localNodeId: PEER_NODE_ID,
      configuredScopeKeys: ['github.com|default|acme/app'],
    }),
    subscribeEvents: (fn) => {
      listener = fn;
      return () => { listener = null; };
    },
    async claimPendingDispatch() {
      const next = claimQueue.shift() || null;
      return { dispatch: next, dispatches: next ? [next] : [] };
    },
    async ackPendingDispatch(payload) {
      ackHistory.push({ ...payload, atMs: clock.now });
      const settled = settlePendingPaneDispatch(db.conn, {
        ...payload,
        nodeId: PEER_NODE_ID,
        hostId: 'codex',
        requireDeliveryId: true,
        nowMs: clock.now,
      });
      if (!settled) {
        throw Object.assign(new Error('ACK_REJECTED'), { status: 409, code: 'ACK_REJECTED' });
      }
      return { ok: true, status: settled.status };
    },
  };

  const worker = createRemoteDispatchWorker({
    client: fakeClient,
    hostAdapter: instrumentedCodexAdapter,
    identity: { nodeId: PEER_NODE_ID },
    env: cli.env,
    scheduleFn: clock.scheduleFn,
    clearScheduleFn: clock.clearScheduleFn,
  });
  t.after(() => worker.stop());

  const seedAndClaimPane = (eventKey, subId = 'sub:acme__app:judge') => {
    db.claimDispatchEvent({
      eventKey,
      subscriptionId: subId,
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number: 479,
      unit: 'Judge',
      routeMode: 'per-role',
      targetNodeId: PEER_NODE_ID,
      targetHostId: 'codex',
      targetConversationId: THREAD_ID,
      nowMs: clock.now,
    });
    db.updateDispatchStatus(eventKey, 'pending_pane', { targetConversationId: THREAD_ID }, clock.now);
    const claimed = claimPendingPaneDispatch(db.conn, {
      scopeKey: 'github.com|default|acme/app',
      targetNodeId: PEER_NODE_ID,
      targetHostId: 'codex',
      paneId: 'pane-codex-r2',
      conversationId: THREAD_ID,
      nowMs: clock.now,
    });
    assert.ok(claimed && claimed.delivery_id.startsWith('pane-'), 'must claim pane-* deliveryId');
    claimQueue.push({
      eventKey,
      deliveryId: claimed.delivery_id,
      scopeKey: 'github.com|default|acme/app',
      routeMode: 'per-role',
      targetConversationId: THREAD_ID,
      retryCount: 0,
      prompt: 'Review PR #479 R2',
      modelRequested: 'inherit',
    });
    return claimed.delivery_id;
  };

  worker.start();

  // Scenario A: 35m queue (2100s) -> started@2100s -> completes 12m11s later (2831s) -> probed@2850s -> Center sent
  const evtQueue35 = 'evt:r2-queue35-run12m11';
  const adapterQueue35Id = computeAdapterDeliveryId(THREAD_ID, evtQueue35);
  cli.configure({ mode: 'busy', queue: [], turns: [] });
  const paneQueue35Id = seedAndClaimPane(evtQueue35);
  listener({
    type: 'dispatch_queued',
    data: { scopeKey: 'github.com|default|acme/app', targetNodeId: PEER_NODE_ID, targetHostId: 'codex', routeMode: 'per-role' },
  });
  await waitReal(() => db.getDispatchByEventKey(evtQueue35)?.status === 'queued');

  // Tick 30s * 69 = 2070s (34m30s) while still queued
  for (let i = 1; i <= 69; i += 1) {
    const targetSettled = probeSettledCount + 1;
    await clock.fireDue(30_000);
    await waitReal(() => probeSettledCount >= targetSettled);
    await refreshHostDeliveries(db, antigravityAdapter, clock.now, { centerNodeId: CENTER_NODE_ID });
    assert.equal(db.getDispatchByEventKey(evtQueue35).status, 'queued');
  }

  // At 35m (2100s): turn starts -> probe emits one started ACK
  cli.configure({
    mode: 'busy',
    queue: [],
    turns: [{ status: 'inProgress', items: [{ type: 'userMessage', clientId: adapterQueue35Id }] }],
  });
  let targetSettled = probeSettledCount + 1;
  await clock.fireDue(30_000);
  await waitReal(() => probeSettledCount >= targetSettled);
  await waitReal(() => db.getDispatchByEventKey(evtQueue35)?.status === 'started');

  // Tick 30s * 24 -> reaches 2820s (47m from enqueue, 12m since started): must stay started, no duplicate started ACK
  for (let i = 1; i <= 24; i += 1) {
    targetSettled = probeSettledCount + 1;
    await clock.fireDue(30_000);
    await waitReal(() => probeSettledCount >= targetSettled);
    await refreshHostDeliveries(db, antigravityAdapter, clock.now, { centerNodeId: CENTER_NODE_ID });
    assert.equal(db.getDispatchByEventKey(evtQueue35).status, 'started');
  }
  assert.equal(ackHistory.filter((a) => a.eventKey === evtQueue35 && a.status === 'started').length, 1);

  // Completes at 2831s (+11s) -> probed at 2850s (+19s) -> Center settles sent with original pane-* ID
  await clock.fireDue(11_000);
  cli.configure({
    mode: 'busy',
    queue: [],
    turns: [{ status: 'completed', items: [{ type: 'userMessage', clientId: adapterQueue35Id }] }],
  });
  targetSettled = probeSettledCount + 1;
  await clock.fireDue(19_000);
  await waitReal(() => probeSettledCount >= targetSettled);
  await waitReal(() => db.getDispatchByEventKey(evtQueue35)?.status === 'sent');
  const queue35Terminal = ackHistory.filter(
    (a) => a.eventKey === evtQueue35 && (a.status === 'sent' || a.status === 'failed' || a.status === 'unconfirmed')
  );
  assert.equal(queue35Terminal.length, 1);
  assert.equal(queue35Terminal[0].status, 'sent');
  assert.equal(queue35Terminal[0].deliveryId, paneQueue35Id);

  // Scenario B: 10m queue (600s) + 40m execution (completes at 3000s, past 47m from enqueue) -> sent
  const evtQueue10 = 'evt:r2-queue10-run40m';
  const adapterQueue10Id = computeAdapterDeliveryId(THREAD_ID, evtQueue10);
  cli.configure({ mode: 'busy', queue: [], turns: [] });
  const paneQueue10Id = seedAndClaimPane(evtQueue10);
  listener({
    type: 'dispatch_queued',
    data: { scopeKey: 'github.com|default|acme/app', targetNodeId: PEER_NODE_ID, targetHostId: 'codex', routeMode: 'per-role' },
  });
  await waitReal(() => db.getDispatchByEventKey(evtQueue10)?.status === 'queued');

  for (let i = 1; i <= 19; i += 1) {
    targetSettled = probeSettledCount + 1;
    await clock.fireDue(30_000);
    await waitReal(() => probeSettledCount >= targetSettled);
  }
  cli.configure({
    mode: 'busy',
    queue: [],
    turns: [{ status: 'inProgress', items: [{ type: 'userMessage', clientId: adapterQueue10Id }] }],
  });
  targetSettled = probeSettledCount + 1;
  await clock.fireDue(30_000);
  await waitReal(() => probeSettledCount >= targetSettled);
  await waitReal(() => db.getDispatchByEventKey(evtQueue10)?.status === 'started');

  // Run for 39m30s (79 ticks -> 49m30s from enqueue, past 47m from enqueue)
  for (let i = 1; i <= 79; i += 1) {
    targetSettled = probeSettledCount + 1;
    await clock.fireDue(30_000);
    await waitReal(() => probeSettledCount >= targetSettled);
  }
  await refreshHostDeliveries(db, antigravityAdapter, clock.now, { centerNodeId: CENTER_NODE_ID });
  assert.equal(db.getDispatchByEventKey(evtQueue10).status, 'started');
  assert.equal(ackHistory.filter((a) => a.eventKey === evtQueue10 && a.status === 'started').length, 1);

  // Completes at 40m execution -> probed -> converges to sent with single terminal ACK
  cli.configure({
    mode: 'busy',
    queue: [],
    turns: [{ status: 'completed', items: [{ type: 'userMessage', clientId: adapterQueue10Id }] }],
  });
  targetSettled = probeSettledCount + 1;
  await clock.fireDue(30_000);
  await waitReal(() => probeSettledCount >= targetSettled);
  await waitReal(() => db.getDispatchByEventKey(evtQueue10)?.status === 'sent');
  const queue10Terminal = ackHistory.filter(
    (a) => a.eventKey === evtQueue10 && (a.status === 'sent' || a.status === 'failed' || a.status === 'unconfirmed')
  );
  assert.equal(queue10Terminal.length, 1);
  assert.equal(queue10Terminal[0].status, 'sent');
  assert.equal(queue10Terminal[0].deliveryId, paneQueue10Id);

  // Scenario C: 35m queue -> started -> truly disconnected with repeated started -> Center unconfirmed at +45m, probe evicts at +47m
  const evtLost = 'evt:r2-queue35-lost';
  const adapterLostId = computeAdapterDeliveryId(THREAD_ID, evtLost);
  cli.configure({ mode: 'busy', queue: [], turns: [] });
  seedAndClaimPane(evtLost);
  listener({
    type: 'dispatch_queued',
    data: { scopeKey: 'github.com|default|acme/app', targetNodeId: PEER_NODE_ID, targetHostId: 'codex', routeMode: 'per-role' },
  });
  await waitReal(() => db.getDispatchByEventKey(evtLost)?.status === 'queued');

  for (let i = 1; i <= 69; i += 1) {
    targetSettled = probeSettledCount + 1;
    await clock.fireDue(30_000);
    await waitReal(() => probeSettledCount >= targetSettled);
  }
  cli.configure({
    mode: 'busy',
    queue: [],
    turns: [{ status: 'inProgress', items: [{ type: 'userMessage', clientId: adapterLostId }] }],
  });
  targetSettled = probeSettledCount + 1;
  await clock.fireDue(30_000);
  await waitReal(() => probeSettledCount >= targetSettled);
  await waitReal(() => db.getDispatchByEventKey(evtLost)?.status === 'started');

  // 89 ticks = 44m30s since started: still started, only 1 started ACK
  for (let i = 1; i <= 89; i += 1) {
    targetSettled = probeSettledCount + 1;
    await clock.fireDue(30_000);
    await waitReal(() => probeSettledCount >= targetSettled);
  }
  await refreshHostDeliveries(db, antigravityAdapter, clock.now, { centerNodeId: CENTER_NODE_ID });
  assert.equal(db.getDispatchByEventKey(evtLost).status, 'started');
  assert.equal(ackHistory.filter((a) => a.eventKey === evtLost && a.status === 'started').length, 1);

  // At +45m since started: Center settles unconfirmed
  targetSettled = probeSettledCount + 1;
  await clock.fireDue(30_000);
  await waitReal(() => probeSettledCount >= targetSettled);
  await refreshHostDeliveries(db, antigravityAdapter, clock.now, { centerNodeId: CENTER_NODE_ID });
  assert.equal(db.getDispatchByEventKey(evtLost).status, 'unconfirmed');

  // At +47m since started: repeated started has not extended TTL, probe evicts and stops calling checkDeliveries
  for (let i = 1; i <= 4; i += 1) {
    await clock.fireDue(30_000);
    await realDelay(20);
  }
  const batchesAtEvict = probeBatchCount;
  await clock.fireDue(30_000);
  await realDelay(40);
  assert.equal(probeBatchCount, batchesAtEvict, 'disconnected repeated-started entry must stop probing after startedAt + DEFAULT_PROBE_TTL_MS');
  assert.equal(
    ackHistory.some((a) => a.eventKey === evtLost && (a.status === 'sent' || a.status === 'failed')),
    false
  );
});
