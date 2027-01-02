import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DispatchDb } from '../src/shared/db.mjs';
import { executeDispatchTarget } from '../src/shared/dispatcher.mjs';
import { drainChannelInbox } from '../src/shared/channels/index.mjs';
import { buildChannelInboxSummary } from '../src/shared/operations.mjs';
import {
  DELIVERY_OUTCOMES,
  FOREIGN_RECEIPT_TIMEOUT_MS,
  RECEIPT_TIMEOUT_MS,
  classifyDeliveryError,
  classifyDeliveryResult,
  refreshHostDeliveries,
} from '../src/shared/host-delivery.mjs';
import { codexAdapter, antigravityAdapter, registerHostAdapter, validateHostAdapterContract } from '../src/shared/hosts/index.mjs';
import { mockCodex } from './helpers/codex-stdio.mjs';

function setup(t, mode) {
  const cli = mockCodex(t, { mode });
  const overrides = { GTD_HOST_ID: 'codex', ...cli.env };
  for (const [key, value] of Object.entries(overrides)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => old === undefined ? delete process.env[key] : process.env[key] = old);
  }
  const db = new DispatchDb(':memory:');
  t.after(() => db.close());
  const subscription = {
    id: 'sub-test', repo: 'acme/app', unit: 'Control', role: 'control', enabled: true,
    routeMode: 'per-role', conversationId: cli.id, cooldownSec: 0,
    humanChannel: { enabled: true, provider: 'slack', channelId: 'channel-test' },
  };
  const cfg = { dispatchEnabled: true, notifyDesktop: false, subscriptions: [subscription] };
  const enqueue = (key) => db.enqueueChannelInbox({
    eventKey: 'ch:' + key, subscriptionId: subscription.id, provider: 'slack',
    channelId: 'channel-test', messageId: key, prompt: 'prompt ' + key,
    textPreview: 'message ' + key, matchedReason: 'mention',
  }).row;
  const drain = () => drainChannelInbox(db, cfg, {
    fetchFn: async () => { throw new Error('Unexpected network call'); },
  });
  const deliver = (eventKey, force = false, trackOccupancy = false) => executeDispatchTarget(db, cfg, {
    subscription, target: { ...subscription, status: 'ready' }, force,
    item: { repo: subscription.repo, number: 7, title: 'test' },
    promptOverride: 'test', trackOccupancy, eventKey,
  });
  return { cli, db, subscription, enqueue, drain, deliver };
}

test('coalesced channel messages track one queue receipt and reconcile in a single CLI, with no idle polling', async t => {
  const { cli, db, enqueue, drain, subscription, deliver } = setup(t, 'busy');
  const first = enqueue('one');
  const last = enqueue('two');
  const result = await drain();
  assert.equal(result.lastDispatchResult.status, 'queued');
  assert.equal(cli.requests('thread/queue/add').length, 1);
  const deliveryId = result.lastDispatchResult.deliveryId;
  assert.equal(db.listPendingDeliveries().length, 1);
  assert.equal(db.resetChannelInboxForRetry({ id: first.id }), 0);
  assert.equal((await drain()).launchedCount, 0);
  assert.equal((await deliver(last.event_key, true)).status, 'already_processed');
  const summary = buildChannelInboxSummary(db, new Set([subscription.id]));
  assert.equal(summary.pendingCount, 2);
  for (const row of [first, last]) {
    assert.equal(db.getChannelInboxById(row.id).status, 'queued');
    assert.equal(db.getDispatchByEventKey(row.event_key).delivery_id, deliveryId);
  }
  const task = await deliver('other-task');
  assert.equal(cli.calls.length, 2);
  cli.configure({
    turns: [
      { status: 'completed', items: [{ type: 'userMessage', clientId: deliveryId }] },
      { status: 'failed', items: [{ type: 'userMessage', clientId: task.deliveryId }] },
    ],
  });
  await refreshHostDeliveries(db, codexAdapter);
  assert.equal(cli.calls.length, 3);
  assert.equal(cli.requests('thread/turns/list').length, 3);
  assert.equal(db.getDispatchByEventKey('other-task').status, 'failed');
  assert.equal(db.listPendingRetries().length, 0);
  for (const row of [first, last]) {
    assert.equal(db.getChannelInboxById(row.id).status, 'sent');
    assert.equal(db.getDispatchByEventKey(row.event_key).status, 'sent');
  }
  assert.deepEqual(db.listPendingDeliveries(), []);
  await refreshHostDeliveries(db, codexAdapter);
  assert.equal(cli.calls.length, 3);
});

test('a live direct turn is watched without querying again, and a late reaction cannot erase its failure', async t => {
  const { cli, db, enqueue, drain } = setup(t);
  cli.configure({ delay: 250, terminal: 'failed' });
  const row = enqueue('direct');
  const res = await drain();
  assert.equal(res.lastDispatchResult.status, 'started');
  assert.equal(db.getChannelInboxById(row.id).status, 'started');
  await refreshHostDeliveries(db, codexAdapter);
  assert.equal(cli.calls.length, 1);
  for (let i = 0; i < 100 && db.getChannelInboxById(row.id).status === 'started'; i++) await delay(20);
  db.markChannelAckReacted([row.id]);
  const changed = db.getChannelInboxById(row.id);
  assert.equal(changed.status, 'failed');
  assert.match(changed.last_error, /处理失败/);
  assert.equal(changed.ack_reacted, true);
  assert.equal(changed.next_retry_at, 0);
  assert.equal(db.getDispatchByEventKey(row.event_key).status, 'failed');
  assert.equal((await drain()).launchedCount, 0);
});

test('ambiguous acknowledgements and missing receipts surface for review without resubmission', async t => {
  const { cli, db, enqueue, drain, deliver } = setup(t, 'exitLate');
  const msg = enqueue('ambiguous');
  assert.equal((await drain()).failedCount, 1);
  assert.equal(db.getChannelInboxById(msg.id).status, 'unconfirmed');
  assert.equal(db.resetChannelInboxForRetry({ id: msg.id }), 0);
  assert.equal((await deliver(msg.event_key, true)).status, 'already_processed');
  assert.equal(cli.calls.length, 1);
  cli.configure({ mode: 'busy' });
  const next = enqueue('lost');
  const { lastDispatchResult } = await drain();
  await refreshHostDeliveries(db, codexAdapter, Date.now() + 601_000);
  const review = db.getChannelInboxById(next.id);
  assert.equal(review.status, 'unconfirmed');
  assert.match(review.last_error, /检查原对话/);
  db.settleDelivery(lastDispatchResult.deliveryId, 'sent', 'late');
  assert.equal(db.getDispatchByEventKey(next.event_key).status, 'unconfirmed');
  assert.equal(db.listDueChannelInbox({ nowMs: Date.now() + 999_000 }).length, 0);
  assert.equal(db.listPendingDeliveries().length, 0);
  assert.equal(cli.requests('thread/queue/add').length, 1);
});

test('a failed receipt releases only its slot and an explicit retry uses a fresh ID', async t => {
  const { db, cli, deliver } = setup(t, 'busy');
  const initial = await deliver('job', false, true);
  assert.equal(db.listActiveOccupancy()[0].delivery_id, initial.deliveryId);
  const turns = [{ status: 'failed', items: [{ type: 'userMessage', clientId: initial.deliveryId }] }];
  cli.configure({ mode: 'busy', turns });
  await refreshHostDeliveries(db, codexAdapter);
  assert.equal(db.listActiveOccupancy().length, 0);
  const retry = await deliver('job', true, true);
  assert.equal(retry.status, 'queued');
  assert.notEqual(retry.deliveryId, initial.deliveryId);
  const newer = await deliver('other-job', false, true);
  assert.equal(db.listActiveOccupancy().length, 1);
  db.settleDelivery(retry.deliveryId, 'failed', 'late failure');
  assert.equal(db.listActiveOccupancy()[0].delivery_id, newer.deliveryId);
});

test('receipt support is optional and existing dispatch history migrates in place', async t => {
  assert.throws(() => validateHostAdapterContract({ ...codexAdapter, checkDeliveries: true }), /checkDeliveries/);
  assert.throws(() => validateHostAdapterContract({ ...codexAdapter, checkDeliveries: undefined }), /checkDeliveries/);
  assert.equal(RECEIPT_TIMEOUT_MS, 10 * 60_000);
  await refreshHostDeliveries({ listPendingDeliveries() { return []; } }, antigravityAdapter);
  await refreshHostDeliveries(
    { listPendingDeliveries() { return []; } },
    {
      ...antigravityAdapter,
      capabilities: { ...antigravityAdapter.capabilities, receiptProbe: 'none' },
      checkDeliveries: async () => assert.fail('unexpected checkDeliveries call when receiptProbe is none'),
    }
  );
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-migrate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'db');
  const old = new DispatchDb(file);
  old.claimDispatchEvent({ eventKey: 'keep', subscriptionId: 'sub', scopeKey: 'github.com|default|acme/app', repo: 'acme/app', number: 1 });
  old.updateDispatchStatus('keep', 'sent', { detail: 'legacy' });
  old.conn.exec('DROP INDEX idx_dispatch_receipts; ALTER TABLE dispatch_log DROP COLUMN delivery_id; ALTER TABLE worker_occupancy DROP COLUMN delivery_id; PRAGMA user_version = 0');
  old.close();
  const migrated = new DispatchDb(file, {
    scopeMapping: {
      repos: { 'acme/app': 'github.com|default|acme/app' },
      subscriptions: { sub: 'github.com|default|acme/app' },
    },
  });
  t.after(() => migrated.close());
  const row = migrated.getDispatchByEventKey('keep');
  assert.equal(row.delivery_id, '');
  assert.equal(row.detail, 'legacy');
  assert.deepEqual(migrated.listPendingDeliveries(), []);
});

test('generic delivery classification contract protects unconfirmed results/errors without deliveryId across dispatcher and channel-engine', async t => {
  // 1. Direct contract classification tests
  assert.equal(classifyDeliveryResult({ status: 'unconfirmed' }).outcome, DELIVERY_OUTCOMES.UNCONFIRMED);
  assert.equal(classifyDeliveryResult({ ambiguous: true }).outcome, DELIVERY_OUTCOMES.UNCONFIRMED);
  assert.equal(classifyDeliveryResult({ stdout: 'ok' }).outcome, DELIVERY_OUTCOMES.ACCEPTED);

  const ambErr = classifyDeliveryError(
    Object.assign(new Error('429 RESOURCE_EXHAUSTED mid-stream'), { ambiguous: true })
  );
  assert.equal(ambErr.outcome, DELIVERY_OUTCOMES.UNCONFIRMED);
  assert.equal(ambErr.allowModelFallback, false);
  assert.equal(ambErr.retryable, false);

  const offlineErr = classifyDeliveryError(
    Object.assign(new Error('service unavailable'), { rejected: true, offline: true, allowModelFallback: false })
  );
  assert.equal(offlineErr.outcome, DELIVERY_OUTCOMES.REJECTED);
  assert.equal(offlineErr.allowModelFallback, false);

  const quotaErr = classifyDeliveryError(new Error('429 RESOURCE_EXHAUSTED'));
  assert.equal(quotaErr.outcome, DELIVERY_OUTCOMES.REJECTED);
  assert.equal(quotaErr.allowModelFallback, true);

  // 2. End-to-end with a cli-session host returning unconfirmed (no deliveryId) through channel-engine
  let cliCalls = 0;
  registerHostAdapter({
    ...antigravityAdapter,
    id: 'test-ch-unconfirmed',
    name: 'Test Channel Unconfirmed Host',
    sendMessage: async () => {
      cliCalls++;
      return { status: 'unconfirmed', detail: 'Host CLI timed out / killed (SIGTERM)' };
    },
  });
  const prevHost = process.env.GTD_HOST_ID;
  process.env.GTD_HOST_ID = 'test-ch-unconfirmed';
  t.after(() => {
    if (prevHost === undefined) delete process.env.GTD_HOST_ID;
    else process.env.GTD_HOST_ID = prevHost;
  });

  const db = new DispatchDb(':memory:');
  t.after(() => db.close());
  const subscription = {
    id: 'sub-ch-unconfirmed', repo: 'acme/app', unit: 'Control', role: 'control', enabled: true,
    routeMode: 'per-role', conversationId: 'ses_ch_ctrl_1', cooldownSec: 0,
    model: 'pro', fallbackModels: ['flash'],
    humanChannel: { enabled: true, provider: 'slack', channelId: 'channel-test' },
  };
  const cfg = { dispatchEnabled: true, notifyDesktop: false, subscriptions: [subscription] };
  const row = db.enqueueChannelInbox({
    eventKey: 'ch:unconfirmed-timeout-1', subscriptionId: subscription.id, provider: 'slack',
    channelId: 'channel-test', messageId: 'm1', prompt: 'prompt m1',
    textPreview: 'message m1', matchedReason: 'mention',
  }).row;

  const drainRes = await drainChannelInbox(db, cfg, {
    fetchFn: async () => { throw new Error('Unexpected network call'); },
  });

  assert.equal(cliCalls, 1); // single sendMessage attempt, NO fallbackModels retry
  assert.equal(drainRes.failedCount, 1);
  assert.equal(drainRes.retriedCount, 0);
  assert.equal(drainRes.lastDispatchResult.status, 'unconfirmed');

  const inboxAfter = db.getChannelInboxById(row.id);
  assert.equal(inboxAfter.status, 'unconfirmed');
  assert.equal(inboxAfter.next_retry_at, 0);
  assert.match(inboxAfter.last_error, /检查原对话/);

  const logAfter = db.getDispatchByEventKey(row.event_key);
  assert.equal(logAfter.status, 'unconfirmed');
  assert.equal(logAfter.next_retry_at, 0);
  assert.equal(db.listDueChannelInbox({ nowMs: Date.now() + 999_000 }).length, 0);
  assert.equal(db.resetChannelInboxForRetry({ id: row.id }), 0);

  const secondDrain = await drainChannelInbox(db, cfg, {
    fetchFn: async () => { throw new Error('Unexpected network call'); },
    execFn: async () => { throw new Error('Must not resend unconfirmed channel message'); },
  });
  assert.equal(secondDrain.launchedCount, 0);
});

test('AC-3: refreshHostDeliveries reconciles expired remote & non-api queued/started rows without probing remote deliveries locally', async t => {
  const db = new DispatchDb(':memory:');
  t.after(() => db.close());
  const centerNodeId = 'node:center-main';
  const peerNodeId = 'node:peer-codex';
  db.initOrGetClusterState({ clusterId: 'cluster-311', centerNodeId });

  const baseMs = 1_760_000_000_000;
  const seed = (eventKey, { status, deliveryId, targetNodeId = '', targetHostId = 'codex', claimedNodeId = '', claimedHostId = '', updatedAt }) => {
    db.claimDispatchEvent({
      eventKey,
      subscriptionId: 'sub:acme__app:worker',
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number: 311,
      unit: 'Worker-A',
      routeMode: 'per-role',
      targetNodeId,
      targetHostId,
      nowMs: updatedAt,
    });
    db.updateDispatchStatus(eventKey, status, { deliveryId, detail: status, targetConversationId: '11111111-1111-4222-8333-444444444444' }, updatedAt);
    if (claimedNodeId || claimedHostId) {
      db.conn.prepare('UPDATE dispatch_log SET claimed_node_id = ?, claimed_host_id = ? WHERE event_key = ?')
        .run(claimedNodeId, claimedHostId, eventKey);
    }
  };

  // Seed 1 fresh local, 1 expired remote queued, 1 expired remote started (with channel_inbox), and 1 fresh remote queued
  seed('evt:local-fresh', { status: 'queued', deliveryId: 'deliv-local-1', targetNodeId: centerNodeId, targetHostId: 'codex', updatedAt: baseMs - 60_000 });
  seed('evt:remote-expired-q', { status: 'queued', deliveryId: 'deliv-rem-exp-q', targetNodeId: peerNodeId, targetHostId: 'codex', claimedNodeId: peerNodeId, claimedHostId: 'codex', updatedAt: baseMs - FOREIGN_RECEIPT_TIMEOUT_MS });
  seed('evt:remote-expired-s', { status: 'started', deliveryId: 'deliv-rem-exp-s', targetNodeId: peerNodeId, targetHostId: 'codex', claimedNodeId: peerNodeId, claimedHostId: 'codex', updatedAt: baseMs - FOREIGN_RECEIPT_TIMEOUT_MS - 5000 });
  seed('evt:remote-fresh-q', { status: 'queued', deliveryId: 'deliv-rem-fresh', targetNodeId: peerNodeId, targetHostId: 'codex', claimedNodeId: peerNodeId, claimedHostId: 'codex', updatedAt: baseMs - FOREIGN_RECEIPT_TIMEOUT_MS + 1 });

  db.enqueueChannelInbox({
    eventKey: 'evt:remote-expired-s',
    subscriptionId: 'sub:acme__app:worker',
    scopeKey: 'github.com|default|acme/app',
    provider: 'slack',
    channelId: 'C1',
    messageId: 'm1',
    prompt: 'hi',
    status: 'started',
  }, baseMs - FOREIGN_RECEIPT_TIMEOUT_MS - 5000);

  // 1) Local api-probe adapter MUST ONLY receive local pending delivery, never remote deliveries
  const probedIds = [];
  const localApiAdapter = {
    ...codexAdapter,
    async checkDeliveries(items) {
      for (const item of items) probedIds.push(item.deliveryId);
      // Even if a buggy probe returns a status for a remote ID, host-delivery must ignore it
      return new Map([['deliv-rem-fresh', 'failed']]);
    },
  };
  await refreshHostDeliveries(db, localApiAdapter, baseMs);
  assert.deepEqual(probedIds, ['deliv-local-1']);
  assert.equal(db.getDispatchByEventKey('evt:local-fresh').status, 'queued');
  assert.equal(db.getDispatchByEventKey('evt:remote-fresh-q').status, 'queued');
  assert.equal(db.getDispatchByEventKey('evt:remote-expired-q').status, 'unconfirmed');
  assert.equal(db.getDispatchByEventKey('evt:remote-expired-s').status, 'unconfirmed');
  assert.equal(db.getChannelInboxByEventKey('evt:remote-expired-s').status, 'unconfirmed');

  // 2) Non-api adapter (receiptProbe='none') still reconciles expired rows once fresh remote row times out
  let nonApiCheckCalled = false;
  const nonApiAdapter = {
    ...antigravityAdapter,
    id: 'codex',
    checkDeliveries: async () => { nonApiCheckCalled = true; return new Map(); },
  };
  await refreshHostDeliveries(db, nonApiAdapter, baseMs + 1);
  assert.equal(nonApiCheckCalled, false);
  assert.equal(db.getDispatchByEventKey('evt:remote-fresh-q').status, 'unconfirmed');
  assert.equal(db.getDispatchByEventKey('evt:local-fresh').status, 'queued');

  await refreshHostDeliveries(db, nonApiAdapter, baseMs + RECEIPT_TIMEOUT_MS);
  assert.equal(db.getDispatchByEventKey('evt:local-fresh').status, 'unconfirmed');
  assert.deepEqual(db.listPendingDeliveries(), []);
});

test('Issue #316/#323 AC-2/AC-3: refreshHostDeliveries reconciles pre- and post-revocation revoked peer orphans without touching active or re-paired peers', async (t) => {
  const db = new DispatchDb(':memory:');
  t.after(() => db.close());
  const baseMs = 1_760_000_000_000;
  const revokedAt = baseMs + 10_000;
  const scopeKey = 'github.com|default|acme/app';
  const revokedPeer = 'node:1111222233334444';
  const activePeer = 'node:5555666677778888';
  const repairedPeer = 'node:9999aaaabbbbcccc';

  db.initOrGetClusterState({ clusterId: 'cluster-316-hd', centerNodeId: 'node:0000000000000001', nowMs: baseMs });
  db.conn
    .prepare(
      `INSERT INTO trusted_peers (node_id, pub_key_pem, pub_key_fp, display_name, cluster_id, locality, paired_at, revoked_at)
       VALUES (?, 'p1', 'fp1', 'Revoked', 'cluster-316-hd', 'remote', ?, ?),
              (?, 'p2', 'fp2', 'Active', 'cluster-316-hd', 'lan', ?, NULL),
              (?, 'p3', 'fp3', 'Repaired', 'cluster-316-hd', 'lan', ?, NULL)`
    )
    .run(revokedPeer, baseMs, revokedAt, activePeer, baseMs, repairedPeer, revokedAt + 1000);

  const seed = (eventKey, { number, status, targetNodeId, claimedNodeId = '', deliveryId = '', targetConvId = '', createdAt }) => {
    db.claimDispatchEvent({
      eventKey,
      subscriptionId: 'sub:acme__app:judge',
      scopeKey,
      repo: 'acme/app',
      number,
      unit: 'Judge',
      routeMode: 'per-role',
      targetNodeId,
      targetHostId: 'codex',
      nowMs: createdAt,
    });
    db.updateDispatchStatus(eventKey, status, { deliveryId, detail: status, targetConversationId: targetConvId }, createdAt);
    if (claimedNodeId) {
      db.conn
        .prepare('UPDATE dispatch_log SET claimed_node_id = ?, claimed_host_id = ? WHERE event_key = ?')
        .run(claimedNodeId, 'codex', eventKey);
    }
  };

  // Pre-revocation orphans on already-revoked peer (created_at <= revoked_at), with NO healthy pending deliveries
  seed('evt:316-hd:pend', { number: 298, status: 'pending_pane', targetNodeId: revokedPeer, targetConvId: 'conv-j', createdAt: revokedAt - 5000 });
  db.acquireOccupancy({
    memberId: 'sub:acme__app:judge',
    subscriptionId: 'sub:acme__app:judge',
    scopeKey,
    repo: 'acme/app',
    number: 298,
    slot: 'default',
    conversationId: 'conv-j',
    deliveryId: '',
    unit: 'Judge',
    targetNodeId: revokedPeer,
    targetHostId: 'codex',
    nowMs: revokedAt - 5000,
  });
  seed('evt:316-hd:claim', { number: 302, status: 'pane_claimed', targetNodeId: revokedPeer, claimedNodeId: revokedPeer, deliveryId: 'pane-302', targetConvId: 'conv-j', createdAt: revokedAt - 3000 });
  seed('evt:316-hd:started', { number: 303, status: 'started', targetNodeId: revokedPeer, claimedNodeId: revokedPeer, deliveryId: '', createdAt: revokedAt });
  db.enqueueChannelInbox({
    eventKey: 'evt:316-hd:started',
    subscriptionId: 'sub:acme__app:judge',
    scopeKey,
    provider: 'slack',
    channelId: 'C1',
    messageId: 'm-hd-s',
    prompt: 'hi',
    status: 'started',
  }, revokedAt);

  // Post-revocation orphans on currently-revoked peer (Issue #323: e.g. #2192/#2197 with created_at > revoked_at) MUST also reconcile
  seed('evt:316-hd:after-revoke', { number: 304, status: 'pending_pane', targetNodeId: revokedPeer, targetConvId: 'conv-j', createdAt: revokedAt + 1 });
  db.acquireOccupancy({
    memberId: 'sub:acme__app:judge',
    subscriptionId: 'sub:acme__app:judge',
    scopeKey,
    repo: 'acme/app',
    number: 304,
    slot: 'default',
    conversationId: 'conv-j',
    deliveryId: '',
    unit: 'Judge',
    targetNodeId: revokedPeer,
    targetHostId: 'codex',
    nowMs: revokedAt + 1,
  });
  seed('evt:316-hd:after-revoke-queued', { number: 307, status: 'queued', targetNodeId: revokedPeer, claimedNodeId: revokedPeer, deliveryId: '', createdAt: revokedAt + 50 });

  // Active & re-paired peers (revoked_at IS NULL) MUST NOT be reconciled regardless of timestamp
  seed('evt:316-hd:active-peer', { number: 305, status: 'pending_pane', targetNodeId: activePeer, createdAt: revokedAt - 1000 });
  seed('evt:316-hd:repaired-peer', { number: 306, status: 'pending_pane', targetNodeId: repairedPeer, createdAt: revokedAt - 1000 });
  seed('evt:316-hd:repaired-peer-new', { number: 308, status: 'pending_pane', targetNodeId: repairedPeer, createdAt: revokedAt + 2000 });

  await refreshHostDeliveries(db, antigravityAdapter, revokedAt + 20_000);

  assert.equal(db.getDispatchByEventKey('evt:316-hd:pend').status, 'failed');
  assert.equal(db.getDispatchByEventKey('evt:316-hd:pend').detail, 'target_node_revoked');
  assert.equal(db.getDispatchByEventKey('evt:316-hd:claim').status, 'failed');
  assert.equal(db.getDispatchByEventKey('evt:316-hd:claim').detail, 'target_node_revoked');
  assert.equal(db.getDispatchByEventKey('evt:316-hd:started').status, 'unconfirmed');
  assert.equal(db.getChannelInboxByEventKey('evt:316-hd:started').status, 'unconfirmed');
  assert.equal(db.listActiveOccupancy({ scopeKey, number: 298, nowMs: revokedAt + 20_000 }).length, 0);

  assert.equal(db.getDispatchByEventKey('evt:316-hd:after-revoke').status, 'failed');
  assert.equal(db.getDispatchByEventKey('evt:316-hd:after-revoke').detail, 'target_node_revoked');
  assert.equal(db.listActiveOccupancy({ scopeKey, number: 304, nowMs: revokedAt + 20_000 }).length, 0);
  assert.equal(db.getDispatchByEventKey('evt:316-hd:after-revoke-queued').status, 'unconfirmed');
  assert.equal(db.getDispatchByEventKey('evt:316-hd:after-revoke-queued').detail, 'target_node_revoked');

  assert.equal(db.getDispatchByEventKey('evt:316-hd:active-peer').status, 'pending_pane');
  assert.equal(db.getDispatchByEventKey('evt:316-hd:repaired-peer').status, 'pending_pane');
  assert.equal(db.getDispatchByEventKey('evt:316-hd:repaired-peer-new').status, 'pending_pane');

  // Steady-state tick with no matching revoked-peer orphans must NOT enter BEGIN IMMEDIATE write tx
  const origExec = db.conn.exec.bind(db.conn);
  let immediateCount = 0;
  db.conn.exec = (sql, ...rest) => {
    if (typeof sql === 'string' && sql.toUpperCase().includes('BEGIN IMMEDIATE')) {
      immediateCount += 1;
    }
    return origExec(sql, ...rest);
  };
  await refreshHostDeliveries(db, antigravityAdapter, revokedAt + 30_000);
  db.conn.exec = origExec;
  assert.equal(immediateCount, 0, 'steady-state refreshHostDeliveries must skip write transaction when no revoked-peer orphans match');
});
