import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ChannelSocketManager,
  SlackSocketClient,
  pollControlChannels,
  setChannelSecret,
  slackAdapter,
} from '../src/shared/channels/index.mjs';
import { createDefaultConfig, upsertChannelAccount } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

function encodeWsFrame(opcode, payloadBuf = Buffer.alloc(0)) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function createLoopbackWsServer() {
  const connections = [];
  const server = http.createServer((_req, res) => {
    res.writeHead(426);
    res.end('Upgrade required');
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n')
    );

    const conn = {
      id: connections.length + 1,
      socket,
      receivedTexts: [],
      closed: false,
      sendJson(obj) {
        if (this.closed || socket.destroyed) return;
        const buf = Buffer.from(JSON.stringify(obj), 'utf8');
        socket.write(encodeWsFrame(0x1, buf));
      },
      close(code = 1000) {
        if (this.closed || socket.destroyed) return;
        this.closed = true;
        const buf = Buffer.alloc(2);
        buf.writeUInt16BE(code, 0);
        try {
          socket.write(encodeWsFrame(0x8, buf));
          socket.end();
        } catch {
          // ignore
        }
      },
    };
    connections.push(conn);

    let recvBuf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      recvBuf = Buffer.concat([recvBuf, chunk]);
      while (recvBuf.length >= 2) {
        const first = recvBuf[0];
        const second = recvBuf[1];
        const opcode = first & 0x0f;
        const masked = (second & 0x80) !== 0;
        let payloadLen = second & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (recvBuf.length < 4) break;
          payloadLen = recvBuf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (recvBuf.length < 10) break;
          payloadLen = Number(recvBuf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (recvBuf.length < offset + maskLen + payloadLen) break;

        let payload = recvBuf.subarray(offset + maskLen, offset + maskLen + payloadLen);
        if (masked) {
          const maskKey = recvBuf.subarray(offset, offset + 4);
          const unmasked = Buffer.alloc(payloadLen);
          for (let i = 0; i < payloadLen; i++) {
            unmasked[i] = payload[i] ^ maskKey[i % 4];
          }
          payload = unmasked;
        }
        recvBuf = recvBuf.subarray(offset + maskLen + payloadLen);

        if (opcode === 0x1) {
          conn.receivedTexts.push(payload.toString('utf8'));
        } else if (opcode === 0x8) {
          conn.closed = true;
          try {
            socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
            socket.end();
          } catch {
            // ignore
          }
        } else if (opcode === 0x9) {
          socket.write(encodeWsFrame(0xA, payload));
        }
      }
    });

    socket.on('close', () => {
      conn.closed = true;
    });
    socket.on('error', () => {
      conn.closed = true;
    });
  });

  return {
    connections,
    async start() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      return `ws://127.0.0.1:${addr.port}/ws`;
    },
    async stop() {
      for (const c of connections) {
        c.socket.destroy();
      }
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function waitFor(predicate, { timeoutMs = 4000, intervalMs = 15 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('Timed out waiting for condition');
}

function makeSocketEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-socket-test-'));
  const db = new DispatchDb(path.join(dir, 'dispatch.db'));
  const secretsPath = path.join(dir, 'channel-secrets.json');
  return {
    dir,
    db,
    secretsPath,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('R3: slackAdapter.openSocketConnection calls apps.connections.open and maps auth errors', async () => {
  const okRes = await slackAdapter.openSocketConnection(
    { appToken: 'xapp-mock-open-1111' },
    {
      fetchFn: async (url, init) => {
        assert.equal(String(url), 'https://slack.com/api/apps.connections.open');
        assert.equal(init.method, 'POST');
        assert.equal(init.headers.Authorization, 'Bearer xapp-mock-open-1111');
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({ ok: true, url: 'wss://wss-primary.slack.com/link/?ticket=abc' }),
        };
      },
    }
  );
  assert.equal(okRes.url, 'wss://wss-primary.slack.com/link/?ticket=abc');

  await assert.rejects(
    () =>
      slackAdapter.openSocketConnection(
        { appToken: 'xapp-mock-bad-1111' },
        {
          fetchFn: async () => ({
            ok: true,
            status: 200,
            headers: new Map(),
            json: async () => ({ ok: false, error: 'invalid_auth' }),
          }),
        }
      ),
    /认证失败|invalid_auth/
  );
});

test('R3: SlackSocketClient handles RFC 6455 native WebSocket ACK, hello, disconnect floor, hello timeout, and backoff', async () => {
  const wsServer = createLoopbackWsServer();
  const wsUrl = await wsServer.start();
  let client;

  try {
    let openAttempts = 0;
    const statuses = [];
    let helloCount = 0;

    client = new SlackSocketClient({
      accountId: 'acct-sock-1',
      credentials: { appToken: 'xapp-mock-ws-1234', botToken: 'xoxb-mock-ws-1234' },
      helloTimeoutMs: 180,
      minDisconnectDelayMs: 140,
      retryDelaysMs: [40, 80, 160],
      jitterFn: (ms) => ms,
      openConnectionFn: async () => {
        openAttempts++;
        if (openAttempts === 3) {
          throw new Error('temporary open failure');
        }
        return { url: wsUrl };
      },
      onHello: () => {
        helloCount++;
      },
      onStatusChange: (s) => {
        statuses.push(s.status);
      },
    });

    client.start();

    // Connection #1: verify hello transitions to connected & ACKs immediately
    await waitFor(() => wsServer.connections.length === 1);
    const conn1 = wsServer.connections[0];
    conn1.sendJson({ type: 'hello', num_connections: 1, connection_info: { app_id: 'A1' } });
    await waitFor(() => client.status === 'connected' && helloCount === 1);

    conn1.sendJson({
      envelope_id: 'env-101',
      type: 'events_api',
      payload: { event: { type: 'message', channel: 'C1', ts: '1700000001.000100', user: 'U1', text: 'hi' } },
    });
    await waitFor(() => conn1.receivedTexts.length >= 1);
    assert.deepEqual(JSON.parse(conn1.receivedTexts[0]), { envelope_id: 'env-101' });

    // Send disconnect frame -> must wait at least minDisconnectDelayMs before reconnecting
    const disconnectSentAt = Date.now();
    conn1.sendJson({ type: 'disconnect', reason: 'refresh_requested' });
    await waitFor(() => wsServer.connections.length === 2);
    const elapsed = Date.now() - disconnectSentAt;
    assert.equal(elapsed >= 120, true, `Expected disconnect delay floor, got ${elapsed}ms`);

    // Connection #2: withhold hello -> must trigger helloTimeoutMs and reconnect after backoff (attempt #3 throws, #4 opens)
    await waitFor(() => openAttempts >= 4 && wsServer.connections.length === 3);
    const conn3 = wsServer.connections[2];
    conn3.sendJson({ type: 'hello', num_connections: 1 });
    await waitFor(() => client.status === 'connected' && helloCount === 2);
    assert.equal(statuses.includes('reconnecting'), true);
    assert.equal(statuses.includes('error'), true);
  } finally {
    client?.stop();
    await wsServer.stop();
  }
});

test('R3: ChannelSocketManager uses single socket per accountId, fans out, filters subtypes, dedups, catches up without cursor race, and falls back on outage', async () => {
  const wsServer = createLoopbackWsServer();
  const wsUrl = await wsServer.start();
  const env = makeSocketEnv();
  let manager;

  try {
    setChannelSecret(
      'acct-socket',
      { botToken: 'xoxb-mock-mgr-1111', appToken: 'xapp-mock-mgr-1111' },
      env.secretsPath
    );

    let cfg = createDefaultConfig();
    cfg.dispatchEnabled = true;
    cfg.repos.push(
      { repo: 'acme/app-a', alias: 'app-a', enabled: true },
      { repo: 'acme/app-b', alias: 'app-b', enabled: true }
    );
    cfg = upsertChannelAccount(cfg, {
      id: 'acct-socket',
      provider: 'slack',
      label: 'Acme Socket Slack',
      accountId: 'U_BOT',
      botId: 'B_BOT',
      accountName: 'control-bot',
      tokenMask: 'xoxb-***1111',
      hasAppToken: true,
      appTokenMask: 'xapp-***1111',
      transportMode: 'socket',
    }).config;

    cfg.subscriptions.push(
      {
        id: 'sub:acme__app-a:control',
        repo: 'acme/app-a',
        name: 'Control A',
        unit: 'Control',
        role: 'control',
        enabled: true,
        routeMode: 'per-role',
        conversationId: 'conv-ctrl-a',
        maxConcurrent: 1,
        humanChannel: {
          enabled: true,
          provider: 'slack',
          accountId: 'acct-socket',
          channelId: 'C_SHARED',
          channelName: 'shared-ops',
          triggerMode: 'mention',
        },
      },
      {
        id: 'sub:acme__app-b:control',
        repo: 'acme/app-b',
        name: 'Control B',
        unit: 'Control',
        role: 'control',
        enabled: true,
        routeMode: 'per-role',
        conversationId: 'conv-ctrl-b',
        maxConcurrent: 1,
        humanChannel: {
          enabled: true,
          provider: 'slack',
          accountId: 'acct-socket',
          channelId: 'C_SHARED',
          channelName: 'shared-ops',
          triggerMode: 'mention',
        },
      }
    );

    // Seed pre-existing cursors so reconnect hello triggers catch-up mode
    env.db.upsertChannelCursor('sub:acme__app-a:control', 'slack', 'C_SHARED', {
      cursor: '1700000010.000000',
      lastPollAt: 1000,
    });
    env.db.upsertChannelCursor('sub:acme__app-b:control', 'slack', 'C_SHARED', {
      cursor: '1700000010.000000',
      lastPollAt: 1000,
    });

    const dispatchedCalls = [];
    const catchUpCallbacks = [];
    let allowSocketOpen = true;
    let httpPollHistoryMsgs = [
      { ts: '1700000015.000000', user: 'U_HUMAN', text: '@Control missed gap message' },
    ];

    const mockFetch = async (url) => {
      const u = String(url);
      if (u.includes('apps.connections.open')) {
        if (!allowSocketOpen) {
          return {
            ok: false,
            status: 503,
            headers: new Map(),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({ ok: true, url: wsUrl }),
        };
      }
      if (u.includes('users.info')) {
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({ ok: true, user: { id: 'U_HUMAN', profile: { display_name: 'Alice' } } }),
        };
      }
      if (u.includes('conversations.history')) {
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({ ok: true, messages: httpPollHistoryMsgs }),
        };
      }
      throw new Error(`Unexpected fetch: ${u}`);
    };

    const mockExec = async (_bin, args) => {
      dispatchedCalls.push({ convId: args[args.indexOf('send') + 1] || args[1], prompt: args[args.length - 1] });
      return { stdout: 'ok', stderr: '' };
    };

    manager = new ChannelSocketManager({
      db: env.db,
      loadConfigFn: () => cfg,
      secretsPath: env.secretsPath,
      fetchFn: mockFetch,
      execFn: mockExec,
      helloTimeoutMs: 500,
      minDisconnectDelayMs: 60,
      retryDelaysMs: [60, 120],
      jitterFn: (ms) => ms,
      onNeedCatchUp: (subIds) => {
        catchUpCallbacks.push(subIds);
      },
    });

    manager.reconcile(cfg);

    // Exactly ONE socket opened for acct-socket even though 2 subscriptions bind to it
    await waitFor(() => wsServer.connections.length === 1);
    assert.equal(manager.clients.size, 1);

    const conn1 = wsServer.connections[0];
    conn1.sendJson({ type: 'hello', num_connections: 1 });
    await waitFor(() => catchUpCallbacks.length === 1);
    assert.deepEqual(catchUpCallbacks[0].sort(), ['sub:acme__app-a:control', 'sub:acme__app-b:control']);
    assert.equal(manager.needsCatchUp('sub:acme__app-a:control'), true);
    assert.equal(manager.isSubscriptionSocketActive('sub:acme__app-a:control'), false);

    // 1. Live Socket event during catch-up: dispatches to BOTH subs, persists attachment, does NOT advance cursor yet!
    conn1.sendJson({
      envelope_id: 'env-live-1',
      type: 'events_api',
      payload: {
        event: {
          type: 'message',
          subtype: 'file_share',
          channel: 'C_SHARED',
          ts: '1700000020.000100',
          user: 'U_HUMAN',
          text: '@Control inspect screenshot',
          files: [
            {
              id: 'F_SOCK_1',
              name: 'sock.png',
              mimetype: 'image/png',
              size: 555,
              url_private: 'https://files.slack.com/files-pri/T1-F_SOCK_1/sock.png',
            },
          ],
        },
      },
    });
    // Duplicate app_mention for the exact same (channel, ts) must be deduplicated!
    conn1.sendJson({
      envelope_id: 'env-live-dup',
      type: 'events_api',
      payload: {
        event: {
          type: 'app_mention',
          channel: 'C_SHARED',
          ts: '1700000020.000100',
          user: 'U_HUMAN',
          text: '@Control inspect screenshot',
        },
      },
    });
    // Ignored subtypes must NOT dispatch
    conn1.sendJson({
      envelope_id: 'env-ignored-replied',
      type: 'events_api',
      payload: {
        event: {
          type: 'message',
          subtype: 'message_replied',
          channel: 'C_SHARED',
          ts: '1700000021.000100',
          user: 'U_HUMAN',
          text: '@Control ignored reply',
        },
      },
    });
    conn1.sendJson({
      envelope_id: 'env-ignored-perms',
      type: 'events_api',
      payload: {
        event: {
          type: 'message',
          subtype: 'channel_posting_permissions',
          channel: 'C_SHARED',
          ts: '1700000022.000100',
          user: 'U_HUMAN',
          text: '@Control ignored perms',
        },
      },
    });

    await waitFor(() => dispatchedCalls.length === 2);
    // Give any duplicate event time to settle if it were erroneously processed
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(dispatchedCalls.length, 2);
    assert.match(dispatchedCalls[0].prompt, /file_id=F_SOCK_1/);
    assert.match(dispatchedCalls[1].prompt, /file_id=F_SOCK_1/);

    // Cursor MUST remain at pre-connect 1700000010.000000 while needsCatchUp is true
    assert.equal(
      env.db.getChannelCursor('sub:acme__app-a:control', 'slack', 'C_SHARED').cursor,
      '1700000010.000000'
    );

    // 2. Run one-shot HTTP catch-up poll: fetches missed 1700000015 AND clears needsCatchUp
    const catchUpPoll = await pollControlChannels(env.db, cfg, {
      nowMs: 2_000_000,
      fetchFn: mockFetch,
      execFn: mockExec,
      secretsPath: env.secretsPath,
      shouldSkipSubscriptionPoll: (sub, cursorRow) =>
        Boolean(cursorRow?.cursor) && manager.isSubscriptionSocketActive(sub.id),
      onSubscriptionPolled: (sub, res) => {
        if (!res?.error && !res?.skipped) manager.markCatchUpDone(sub.id);
      },
    });
    assert.equal(catchUpPoll.length, 2);
    assert.equal(catchUpPoll[0].dispatchedCount, 1);
    assert.equal(catchUpPoll[1].dispatchedCount, 1);
    assert.equal(dispatchedCalls.length, 4);
    assert.equal(manager.needsCatchUp('sub:acme__app-a:control'), false);
    assert.equal(manager.isSubscriptionSocketActive('sub:acme__app-a:control'), true);

    // 3. Routine poll while Socket Mode is healthy MUST skip HTTP polling
    const skippedPoll = await pollControlChannels(env.db, cfg, {
      nowMs: 2_005_000,
      fetchFn: () => {
        throw new Error('Should not poll HTTP when Socket Mode is connected and caught up');
      },
      execFn: mockExec,
      secretsPath: env.secretsPath,
      shouldSkipSubscriptionPoll: (sub, cursorRow) =>
        Boolean(cursorRow?.cursor) && manager.isSubscriptionSocketActive(sub.id),
    });
    assert.equal(skippedPoll[0].skipped, true);
    assert.equal(skippedPoll[0].reason, 'socket_active');

    // 4. Live event after catch-up DOES advance cursor (and dispatch_log dedup prevents duplicate if polled later)
    conn1.sendJson({
      envelope_id: 'env-live-2',
      type: 'events_api',
      payload: {
        event: {
          type: 'message',
          subtype: 'thread_broadcast',
          channel: 'C_SHARED',
          ts: '1700000030.000100',
          thread_ts: '1700000015.000000',
          user: 'U_HUMAN',
          text: '@Control thread broadcast update',
        },
      },
    });
    await waitFor(() => dispatchedCalls.length === 6);
    assert.equal(
      env.db.getChannelCursor('sub:acme__app-a:control', 'slack', 'C_SHARED').cursor,
      '1700000030.000100'
    );

    // 5. Outage fallback: drop socket while open fails -> manager enters reconnecting/error -> pollControlChannels falls back to HTTP
    allowSocketOpen = false;
    conn1.close(1011);
    await waitFor(() => manager.getClient('acct-socket')?.status === 'reconnecting');
    assert.equal(manager.isSubscriptionSocketActive('sub:acme__app-a:control'), false);

    httpPollHistoryMsgs = [
      { ts: '1700000035.000000', user: 'U_HUMAN', text: '@Control fallback http poll message' },
    ];
    const fallbackPoll = await pollControlChannels(env.db, cfg, {
      nowMs: 2_020_000,
      fetchFn: mockFetch,
      execFn: mockExec,
      secretsPath: env.secretsPath,
      shouldSkipSubscriptionPoll: (sub, cursorRow) =>
        Boolean(cursorRow?.cursor) && manager.isSubscriptionSocketActive(sub.id),
    });
    assert.equal(fallbackPoll[0].skipped, undefined);
    assert.equal(fallbackPoll[0].dispatchedCount, 1);
    assert.equal(dispatchedCalls.length, 8);

    const runtimeStatus = manager.getRuntimeStatus();
    assert.ok(runtimeStatus['acct-socket']);
    assert.equal(runtimeStatus['acct-socket'].transportMode, 'socket');
  } finally {
    manager?.stop();
    await wsServer.stop();
    env.cleanup();
  }
});
