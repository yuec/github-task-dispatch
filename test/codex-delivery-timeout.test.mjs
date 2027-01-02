import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createRemoteDeliveryProbe } from '../src/client/remote-delivery-probe.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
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
