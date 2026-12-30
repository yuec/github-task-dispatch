import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CHANNEL_INBOX_RETRY_DELAYS_MS,
  ChannelSocketManager,
  SLACK_BOT_SCOPES,
  drainChannelInbox,
  pollControlChannels,
  setChannelSecret,
  slackAdapter,
} from '../src/shared/channels/index.mjs';
import {
  bindConversation,
  createDefaultConfig,
  loadConfig,
  saveConfig,
  upsertChannelAccount,
} from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { setGhAuthCacheEntry } from '../src/shared/github-sync.mjs';
import { createSidecarRunner } from '../src/sidecar/daemon.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function makeTempEnv(prefix = 'gtd-rel-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const cfgPath = path.join(dir, 'config.json');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const db = new DispatchDb(dbPath);
  return {
    dir,
    db,
    dbPath,
    cfgPath,
    secretsPath,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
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

function makeControlConfig({
  accountId = 'acct-rel',
  scopes = [],
  conversationId = 'conv-ctrl-1',
  transportMode = 'polling',
  ackReaction = true,
} = {}) {
  let cfg = createDefaultConfig();
  cfg.dispatchEnabled = true;
  cfg.repos.push({ repo: 'acme/app', alias: 'app', enabled: true });
  cfg = upsertChannelAccount(cfg, {
    id: accountId,
    provider: 'slack',
    label: 'Acme Slack',
    accountId: 'U_BOT',
    botId: 'B_BOT',
    accountName: 'control-bot',
    scopes,
    tokenMask: 'xoxb-***1111',
    transportMode,
    hasAppToken: transportMode === 'socket',
    appTokenMask: transportMode === 'socket' ? 'xapp-***1111' : '',
  }).config;
  cfg.subscriptions.push({
    id: 'sub:acme__app:control',
    repo: 'acme/app',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    routeMode: 'per-role',
    conversationId,
    maxConcurrent: 1,
    humanChannel: {
      enabled: true,
      provider: 'slack',
      accountId,
      channelId: 'C_REL',
      channelName: 'release-ops',
      triggerMode: 'mention',
      ackReaction,
    },
  });
  return cfg;
}

function startMcpStdioClient({ dataDir }) {
  const serverPath = path.join(PROJECT_ROOT, 'src', 'server', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  const pending = new Map();

  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`RPC timeout for ${method}`)), 8000);
      pending.set(id, (msg) => {
        clearTimeout(t);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  return {
    rpc,
    async init() {
      const initRes = await rpc(1, 'initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'rel-mcp-harness', version: '1.0.0' },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      return initRes;
    },
    async close() {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        child.once('exit', resolve);
        setTimeout(resolve, 1000);
      });
    },
  };
}

test('Reliability 1: pure HTTP polling catches replies in older threads even when parent ts <= oldestCursor and recovers after failed replies fetch', async () => {
  const env = makeTempEnv('gtd-rel-thread-');
  try {
    setChannelSecret('acct-rel', { botToken: 'xoxb-mock-rel-1111' }, env.secretsPath);
    const cfg = makeControlConfig();
    saveConfig(cfg, env.cfgPath);

    let historyQueryUrls = [];
    let replyCalls = 0;
    let failRepliesOnce = false;
    let historyMessages = [
      {
        ts: '1700000005.000100',
        user: 'U_HUMAN',
        text: 'Older parent post',
        reply_count: 1,
        latest_reply: '1700000006.000100',
      },
      {
        ts: '1700000010.000100',
        user: 'U_HUMAN',
        text: 'Recent parent post',
      },
    ];
    let repliesByParent = {
      '1700000005.000100': [
        { ts: '1700000005.000100', user: 'U_HUMAN', text: 'Older parent post' },
        {
          ts: '1700000006.000100',
          thread_ts: '1700000005.000100',
          user: 'U_HUMAN',
          text: '@Control old pre-setup reply',
        },
      ],
    };

    const fetchFn = async (url) => {
      const u = String(url);
      if (u.includes('conversations.history')) {
        historyQueryUrls.push(u);
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({ ok: true, messages: historyMessages }),
        };
      }
      if (u.includes('conversations.replies')) {
        replyCalls++;
        if (failRepliesOnce) {
          failRepliesOnce = false;
          throw new Error('Transient replies timeout');
        }
        const tsParam = new URL(u).searchParams.get('ts');
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({ ok: true, messages: repliesByParent[tsParam] || [] }),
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
      throw new Error(`Unexpected fetch: ${u}`);
    };

    const dispatched = [];
    const execFn = async (_bin, args) => {
      dispatched.push(args[args.length - 1]);
      return { stdout: 'delivered', stderr: '' };
    };

    // 1. Cold start seeds cursor + thread_watermarks without replaying old thread
    const p1 = await pollControlChannels(env.db, cfg, {
      nowMs: 1_000_000,
      fetchFn,
      execFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(p1[0].coldStartSeeded, true);
    assert.equal(dispatched.length, 0);
    assert.equal(replyCalls, 0);

    // 2. User replies inside old thread (parent ts 1700000005 <= oldestCursor 1700000010!)
    historyMessages[0] = {
      ...historyMessages[0],
      reply_count: 2,
      latest_reply: '1700000020.000200',
    };
    repliesByParent['1700000005.000100'].push({
      ts: '1700000020.000200',
      thread_ts: '1700000005.000100',
      user: 'U_HUMAN',
      text: '@Control please investigate old thread bug',
    });

    const p2 = await pollControlChannels(env.db, cfg, {
      nowMs: 1_005_000,
      fetchFn,
      execFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(p2[0].dispatchedCount, 1);
    assert.equal(dispatched.length, 1);
    assert.match(dispatched[0], /please investigate old thread bug/);
    // Verify conversations.history did NOT pass oldest (so old parents with fresh latest_reply remain visible)
    assert.equal(historyQueryUrls[1].includes('oldest='), false);

    // 3. Re-poll with no new thread activity skips conversations.replies
    const repliesAfterP2 = replyCalls;
    const p3 = await pollControlChannels(env.db, cfg, {
      nowMs: 1_010_000,
      fetchFn,
      execFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(p3[0].dispatchedCount, 0);
    assert.equal(replyCalls, repliesAfterP2);

    // 4. Transient conversations.replies failure when main top-level cursor moves ahead at 1700000050
    // New reply arrives at 1700000030 while top-level non-mention advances cursor to 1700000050
    failRepliesOnce = true;
    historyMessages[0] = {
      ...historyMessages[0],
      reply_count: 3,
      latest_reply: '1700000030.000300',
    };
    repliesByParent['1700000005.000100'].push({
      ts: '1700000030.000300',
      thread_ts: '1700000005.000100',
      user: 'U_HUMAN',
      text: '@Control recovered lagged reply',
    });
    historyMessages.unshift({
      ts: '1700000050.000500',
      user: 'U_HUMAN',
      text: 'unrelated top-level chatter',
    });

    const p4 = await pollControlChannels(env.db, cfg, {
      nowMs: 1_015_000,
      fetchFn,
      execFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(p4[0].dispatchedCount, 0);
    // Main cursor advanced to 1700000050, yet thread watermark stayed at 1700000020!
    const cursorAfterP4 = env.db.getChannelCursor(cfg.subscriptions[0].id, 'slack', 'C_REL');
    assert.equal(cursorAfterP4.cursor, '1700000050.000500');
    assert.equal(cursorAfterP4.thread_watermarks['1700000005.000100'], '1700000020.000200');

    // 5. Next poll retries conversations.replies and recovers reply 1700000030 even though 1700000030 < cursor(1700000050)!
    const p5 = await pollControlChannels(env.db, cfg, {
      nowMs: 1_020_000,
      fetchFn,
      execFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(p5[0].dispatchedCount, 1);
    assert.equal(dispatched.length, 2);
    assert.match(dispatched[1], /recovered lagged reply/);
  } finally {
    env.cleanup();
  }
});

test('Reliability 2: slackAdapter.fetchMessages paginates across next_cursor pages and marks truncated when hitting maxPages', async () => {
  const seenCursors = [];
  const pages = {
    '': {
      messages: [
        { ts: '1700000060.000100', user: 'U1', text: 'msg 60' },
        { ts: '1700000050.000100', user: 'U1', text: 'msg 50' },
      ],
      response_metadata: { next_cursor: 'cur_p2' },
    },
    cur_p2: {
      messages: [
        { ts: '1700000040.000100', user: 'U1', text: 'msg 40' },
        { ts: '1700000030.000100', user: 'U1', text: 'msg 30' },
      ],
      response_metadata: { next_cursor: 'cur_p3' },
    },
    cur_p3: {
      messages: [
        { ts: '1700000020.000100', user: 'U1', text: 'msg 20' },
        { ts: '1700000010.000100', user: 'U1', text: 'msg 10 (at cursor)' },
      ],
      response_metadata: { next_cursor: 'cur_p4_unneeded' },
    },
  };

  const fetchFn = async (url) => {
    const u = String(url);
    if (u.includes('conversations.history')) {
      const c = new URL(u).searchParams.get('cursor') || '';
      seenCursors.push(c);
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        json: async () => ({ ok: true, ...(pages[c] || { messages: [] }) }),
      };
    }
    if (u.includes('users.info')) {
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        json: async () => ({ ok: true, user: { id: 'U1', profile: { display_name: 'Alice' } } }),
      };
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  // Stops early once minPageTs <= oldestCursor (1700000010 <= 1700000010)
  const full = await slackAdapter.fetchMessages(
    { botToken: 'xoxb-mock-page-1111' },
    { channelId: 'C_REL', oldestCursor: '1700000010.000100', maxPages: 5, fetchFn }
  );
  assert.deepEqual(seenCursors, ['', 'cur_p2', 'cur_p3']);
  assert.equal(full.truncated, false);
  assert.deepEqual(
    full.messages.map((m) => m.messageId),
    [
      '1700000020.000100',
      '1700000030.000100',
      '1700000040.000100',
      '1700000050.000100',
      '1700000060.000100',
    ]
  );

  // Hitting maxPages=2 before reaching oldestCursor reports truncated=true
  seenCursors.length = 0;
  const capped = await slackAdapter.fetchMessages(
    { botToken: 'xoxb-mock-page-1111' },
    { channelId: 'C_REL', oldestCursor: '1700000010.000100', maxPages: 2, fetchFn }
  );
  assert.deepEqual(seenCursors, ['', 'cur_p2']);
  assert.equal(capped.truncated, true);
  assert.equal(capped.messages.length, 4);
});

test('Reliability 3: persistent channel_inbox holds waiting_target while unbound, delivers upon bind, and coalesces burst messages per thread', async () => {
  const env = makeTempEnv('gtd-rel-inbox-');
  try {
    setChannelSecret('acct-rel', { botToken: 'xoxb-mock-inbox-1111' }, env.secretsPath);
    let cfg = makeControlConfig({ conversationId: '' }); // unbound!
    saveConfig(cfg, env.cfgPath);

    env.db.upsertChannelCursor(cfg.subscriptions[0].id, 'slack', 'C_REL', {
      cursor: '1700000001.000000',
      seededCursor: '1700000001.000000',
      nowMs: 1_000_000,
    });

    const historyMsgs = [
      {
        ts: '1700000010.000100',
        user: 'U_HUMAN',
        text: '@Control first screenshot',
        files: [{ id: 'F_COALESCE_1', name: 'shot1.png', mimetype: 'image/png', size: 100 }],
      },
      {
        ts: '1700000011.000100',
        user: 'U_HUMAN',
        text: '@Control second detail in same channel',
      },
      {
        ts: '1700000012.000100',
        thread_ts: '1700000005.000000',
        user: 'U_HUMAN',
        text: '@Control reply in separate thread',
      },
    ];

    const fetchFn = async (url) => {
      const u = String(url);
      if (u.includes('conversations.history')) {
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({ ok: true, messages: historyMsgs }),
        };
      }
      if (u.includes('users.info')) {
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({ ok: true, user: { id: 'U_HUMAN', profile: { display_name: 'Bob' } } }),
        };
      }
      throw new Error(`Unexpected fetch: ${u}`);
    };

    const deliveredPrompts = [];
    const execFn = async (_bin, args) => {
      deliveredPrompts.push(args[args.length - 1]);
      return { stdout: 'delivered', stderr: '' };
    };

    // 1. Poll while Control window is unbound -> persisted in channel_inbox as waiting_target
    const p1 = await pollControlChannels(env.db, cfg, {
      nowMs: 1_005_000,
      fetchFn,
      execFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(p1[0].enqueuedCount, 3);
    assert.equal(p1[0].dispatchedCount, 0);
    assert.equal(deliveredPrompts.length, 0);

    const waitingItems = env.db.listChannelInboxItems({ statuses: ['waiting_target'] });
    assert.equal(waitingItems.length, 3);

    // 2. Bind Control window -> drainChannelInbox delivers immediately AND coalesces per thread (2 wakeups for 3 messages)
    cfg = bindConversation(cfg, {
      subscriptionId: cfg.subscriptions[0].id,
      conversationId: 'conv-bound-now',
      windowMode: 'bound',
    }).config;

    const drainRes = await drainChannelInbox(env.db, cfg, {
      subscriptionId: cfg.subscriptions[0].id,
      nowMs: 1_010_000,
      execFn,
      secretsPath: env.secretsPath,
    });
    assert.equal(drainRes.dispatchedCount, 2); // 1 coalesced root group (2 msgs) + 1 separate thread group
    assert.equal(drainRes.deliveredMessageCount, 3);
    assert.equal(deliveredPrompts.length, 2);

    const rootPrompt = deliveredPrompts.find((p) => p.includes('[1] ') && p.includes('[2] '));
    assert.ok(rootPrompt, 'Expected top-level burst messages to coalesce');
    assert.match(rootPrompt, /first screenshot/);
    assert.match(rootPrompt, /second detail in same channel/);
    assert.match(rootPrompt, /file_id=F_COALESCE_1/);

    const threadPrompt = deliveredPrompts.find((p) => p.includes('reply in separate thread'));
    assert.ok(threadPrompt, 'Expected separate thread reply to stay in its own thread prompt');
    assert.match(threadPrompt, /th: 1700000005\.000000 \| msg: 1700000012\.000100/);

    assert.equal(env.db.listChannelInboxItems({ statuses: ['sent'] }).length, 3);
    assert.equal(
      env.db.getDispatchByEventKey('ch:slack:sub:acme__app:control:C_REL:1700000010.000100')?.status,
      'sent'
    );
  } finally {
    env.cleanup();
  }
});

test('Reliability 4: inbox exponential backoff retries, stale claim recovery, dead-letter state, and manual reset', async () => {
  const env = makeTempEnv('gtd-rel-retry-');
  try {
    const cfg = makeControlConfig();
    const sub = cfg.subscriptions[0];

    env.db.enqueueChannelInbox(
      {
        eventKey: 'ch:slack:sub:acme__app:control:C_REL:1700000100.000100',
        subscriptionId: sub.id,
        provider: 'slack',
        channelId: 'C_REL',
        messageId: '1700000100.000100',
        senderName: 'Alice',
        textPreview: '@Control retry me',
        matchedReason: 'mention',
        prompt: 'prompt 100',
        status: 'pending',
        maxRetries: 3,
      },
      1_000_000
    );

    let failMode = true;
    const attempts = [];
    const execFn = async () => {
      attempts.push(Date.now());
      if (failMode) {
        throw new Error('CLI transient timeout');
      }
      return { stdout: 'ok', stderr: '' };
    };

    const noopFetch = async () => ({ ok: true, status: 200, headers: new Map(), json: async () => ({ ok: true }) });

    // Attempt 1 fails -> retry_count=1, next_retry_at = now + 5000ms
    const d1 = await drainChannelInbox(env.db, cfg, {
      nowMs: 1_000_000,
      secretsPath: env.secretsPath,
      fetchFn: noopFetch,
      execFn,
    });
    assert.equal(d1.retriedCount, 1);
    let row = env.db.getChannelInboxByEventKey('ch:slack:sub:acme__app:control:C_REL:1700000100.000100');
    assert.equal(row.status, 'pending');
    assert.equal(row.retry_count, 1);
    assert.equal(row.next_retry_at, 1_000_000 + CHANNEL_INBOX_RETRY_DELAYS_MS[0]);

    // Before backoff expires -> skipped
    const tooEarly = await drainChannelInbox(env.db, cfg, {
      nowMs: 1_002_000,
      secretsPath: env.secretsPath,
      fetchFn: noopFetch,
      execFn,
    });
    assert.equal(tooEarly.dispatchedCount, 0);
    assert.equal(attempts.length, 1);

    // Push through remaining retries until exhausted -> status becomes 'failed' (dead letter)
    await drainChannelInbox(env.db, cfg, { nowMs: 1_006_000, secretsPath: env.secretsPath, fetchFn: noopFetch, execFn }); // retry 2 -> +15s (1_021_000)
    await drainChannelInbox(env.db, cfg, { nowMs: 1_022_000, secretsPath: env.secretsPath, fetchFn: noopFetch, execFn }); // retry 3 -> +45s (1_067_000)
    const d4 = await drainChannelInbox(env.db, cfg, {
      nowMs: 1_068_000,
      secretsPath: env.secretsPath,
      fetchFn: noopFetch,
      execFn,
    }); // retry 4 > maxRetries(3)
    assert.equal(d4.failedCount, 1);
    row = env.db.getChannelInboxByEventKey('ch:slack:sub:acme__app:control:C_REL:1700000100.000100');
    assert.equal(row.status, 'failed');

    // Manual reset (like ui_channel_retry_inbox) + fixed execFn delivers it cleanly
    failMode = false;
    const resetCount = env.db.resetChannelInboxForRetry({ id: row.id }, 1_070_000);
    assert.equal(resetCount, 1);
    const recovered = await drainChannelInbox(env.db, cfg, {
      nowMs: 1_070_100,
      secretsPath: env.secretsPath,
      fetchFn: noopFetch,
      execFn,
    });
    assert.equal(recovered.dispatchedCount, 1);
    assert.equal(
      env.db.getChannelInboxByEventKey('ch:slack:sub:acme__app:control:C_REL:1700000100.000100').status,
      'sent'
    );

    // Stale claim recovery after daemon crash (> 60s old claim)
    const staleIns = env.db.enqueueChannelInbox(
      {
        eventKey: 'ch:slack:sub:acme__app:control:C_REL:1700000200.000100',
        subscriptionId: sub.id,
        provider: 'slack',
        channelId: 'C_REL',
        messageId: '1700000200.000100',
        senderName: 'Alice',
        textPreview: '@Control crashed mid-claim',
        matchedReason: 'mention',
        prompt: 'prompt 200',
        status: 'claimed',
        claimedAt: 1_000_000,
      },
      1_000_000
    );
    assert.equal(staleIns.inserted, true);
    const crashRecovery = await drainChannelInbox(env.db, cfg, {
      nowMs: 1_070_000,
      secretsPath: env.secretsPath,
      fetchFn: noopFetch,
      execFn,
    });
    assert.equal(crashRecovery.reclaimedCount, 1);
    assert.equal(crashRecovery.dispatchedCount, 1);
    assert.equal(
      env.db.getChannelInboxByEventKey('ch:slack:sub:acme__app:control:C_REL:1700000200.000100').status,
      'sent'
    );
  } finally {
    env.cleanup();
  }
});

test('Reliability 5: Socket Mode 60s reconciliation sweep and sleep/wake clock-drift watchdog trigger recovery', async () => {
  const env = makeTempEnv('gtd-rel-daemon-');
  let runner;
  try {
    let fakeNow = 1_000_000;
    const cfg = makeControlConfig({ transportMode: 'socket' });
    cfg.channelPollIntervalSec = 3;
    saveConfig(cfg, env.cfgPath);

    env.db.upsertChannelCursor(cfg.subscriptions[0].id, 'slack', 'C_REL', {
      cursor: '1700000010.000000',
      lastPollAt: fakeNow,
      nowMs: fakeNow,
    });

    let pollCount = 0;
    let skipCount = 0;
    let forceReconnectReasons = [];

    const fakeSocketMgr = {
      reconcile: () => {},
      stop: () => {},
      needsCatchUp: () => false,
      isSubscriptionSocketActive: () => true,
      markCatchUpDone: () => {},
      forceReconnectAll: (reason) => {
        forceReconnectReasons.push(reason);
      },
    };

    runner = createSidecarRunner({
      loadConfigFn: () => loadConfig(env.cfgPath),
      getDbFn: () => env.db,
      closeDbFn: () => {},
      configPath: env.cfgPath,
      secretsPath: env.secretsPath,
      configWatchIntervalMs: 0,
      socketReconcileIntervalMs: 60_000,
      sleepWatchIntervalMs: 5_000,
      sleepDriftThresholdMs: 15_000,
      nowFn: () => fakeNow,
      socketManager: fakeSocketMgr,
      unrefTimers: true,
      runTickFn: async () => ({}),
      pollChannelsFn: async (db, loadedCfg, opts) => {
        pollCount++;
        const sub = loadedCfg.subscriptions[0];
        const cursorRow = db.getChannelCursor(sub.id, 'slack', 'C_REL');
        if (opts.shouldSkipSubscriptionPoll?.(sub, cursorRow)) {
          skipCount++;
          return [{ subscriptionId: sub.id, skipped: true, reason: 'socket_active' }];
        }
        const res = { subscriptionId: sub.id, fetchedCount: 0, dispatchedCount: 0 };
        await opts.onSubscriptionPolled?.(sub, res);
        return [res];
      },
    });

    runner.start();
    // Initial poll starts skipped because last_poll_at === fakeNow (< 60s)
    await waitFor(() => skipCount >= 1);
    const pollsBeforeReconcile = pollCount;

    // Advance virtual clock by 65s -> next poll MUST bypass skip and execute reconciliation sweep!
    fakeNow += 65_000;
    await runner.triggerChannelPollNow();
    assert.equal(pollCount, pollsBeforeReconcile + 1);
    assert.equal(skipCount, 1);

    // Immediately after reconciliation -> skips again (< 60s)
    fakeNow += 5_000;
    await runner.triggerChannelPollNow();
    assert.equal(skipCount, 2);

    // Simulate OS sleep/wake clock jump (+30s > 5s + 15s) -> watchdog forces reconnect + catch-up poll
    fakeNow += 30_000;
    const driftDetected = runner.checkSleepDriftNow();
    assert.equal(driftDetected, true);
    assert.deepEqual(forceReconnectReasons, ['sleep_wake_detected']);
    await waitFor(() => pollCount >= 4);
  } finally {
    await runner?.stop();
    env.cleanup();
  }
});

test('Reliability 6: Socket Mode handles message_changed edits conditionally without duplicates and posts best-effort eyes reaction', async () => {
  const env = makeTempEnv('gtd-rel-edit-');
  const wsServer = createLoopbackWsServer();
  let manager;
  try {
    const wsUrl = await wsServer.start();
    setChannelSecret(
      'acct-sock-rel',
      {
        botToken: 'xoxb-mock-sock-rel-1111',
        appToken: 'xapp-mock-sock-rel-1111',
      },
      env.secretsPath
    );

    const cfg = makeControlConfig({
      accountId: 'acct-sock-rel',
      scopes: ['channels:read', 'channels:history', 'chat:write', 'reactions:write'],
      transportMode: 'socket',
    });

    const reactionCalls = [];
    const fetchFn = async (url, init) => {
      const u = String(url);
      if (u.includes('apps.connections.open')) {
        return { ok: true, status: 200, headers: new Map(), json: async () => ({ ok: true, url: wsUrl }) };
      }
      if (u.includes('users.info')) {
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({ ok: true, user: { id: 'U_HUMAN', profile: { display_name: 'Alice' } } }),
        };
      }
      if (u.includes('reactions.add')) {
        const body = JSON.parse(init.body);
        reactionCalls.push(body);
        return { ok: true, status: 200, headers: new Map(), json: async () => ({ ok: true }) };
      }
      throw new Error(`Unexpected fetch: ${u}`);
    };

    const deliveredPrompts = [];
    const execFn = async (_bin, args) => {
      deliveredPrompts.push(args[args.length - 1]);
      return { stdout: 'delivered', stderr: '' };
    };

    manager = new ChannelSocketManager({
      db: env.db,
      loadConfigFn: () => cfg,
      secretsPath: env.secretsPath,
      fetchFn,
      execFn,
      helloTimeoutMs: 500,
      retryDelaysMs: [50],
      jitterFn: (ms) => ms,
    });

    manager.reconcile(cfg);
    await waitFor(() => wsServer.connections.length === 1);
    const conn = wsServer.connections[0];
    conn.sendJson({ type: 'hello', num_connections: 1 });
    await waitFor(() => manager.getClient('acct-sock-rel')?.status === 'connected');

    // 1. Original unmentioned message -> stored in channel_messages, 0 wakeups, 0 reactions
    conn.sendJson({
      envelope_id: 'env-orig',
      type: 'events_api',
      payload: {
        event: {
          type: 'message',
          channel: 'C_REL',
          ts: '1700000500.000100',
          user: 'U_HUMAN',
          text: 'oops I forgot to tag control here',
        },
      },
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(deliveredPrompts.length, 0);
    assert.equal(reactionCalls.length, 0);

    // 2. Human edits the message adding @Control -> dispatches ONCE + adds 'eyes' reaction
    conn.sendJson({
      envelope_id: 'env-edit-1',
      type: 'events_api',
      payload: {
        event: {
          type: 'message',
          subtype: 'message_changed',
          channel: 'C_REL',
          message: {
            type: 'message',
            ts: '1700000500.000100',
            user: 'U_HUMAN',
            text: '@Control oops now tagged please check #99',
          },
        },
      },
    });
    await waitFor(() => deliveredPrompts.length === 1 && reactionCalls.length === 1);
    assert.match(deliveredPrompts[0], /please check #99/);
    assert.equal(reactionCalls[0].channel, 'C_REL');
    assert.equal(reactionCalls[0].timestamp, '1700000500.000100');
    assert.equal(reactionCalls[0].name, 'eyes');

    // 3. Second edit on the same already-dispatched ts -> NO duplicate wakeup
    conn.sendJson({
      envelope_id: 'env-edit-2',
      type: 'events_api',
      payload: {
        event: {
          type: 'message',
          subtype: 'message_changed',
          channel: 'C_REL',
          message: {
            type: 'message',
            ts: '1700000500.000100',
            user: 'U_HUMAN',
            text: '@Control fixed typo again',
          },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(deliveredPrompts.length, 1);

    // Verify Manifest includes reactions:write
    assert.equal(SLACK_BOT_SCOPES.includes('reactions:write'), true);
    const reactionRes = await slackAdapter.addReaction(
      { botToken: 'xoxb-mock-react-1111' },
      {
        channelId: 'C_REL',
        messageId: '1700000500.000100',
        fetchFn: async () => ({
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({ ok: false, error: 'already_reacted' }),
        }),
      }
    );
    assert.equal(reactionRes.ok, true);
    assert.equal(reactionRes.alreadyReacted, true);

    // 4. Missing reactions:write scope skips reactions.add completely; failing reactions.add does not fail delivery
    let unexpectedReactionCalled = false;
    const cfgNoReactScope = makeControlConfig({
      accountId: 'acct-sock-rel',
      scopes: ['channels:read', 'channels:history', 'chat:write'],
      transportMode: 'socket',
    });
    env.db.enqueueChannelInbox({
      eventKey: 'ch:slack:sub:acme__app:control:C_REL:1700000510.000100',
      subscriptionId: cfgNoReactScope.subscriptions[0].id,
      provider: 'slack',
      channelId: 'C_REL',
      messageId: '1700000510.000100',
      senderName: 'Alice',
      textPreview: '@Control no react scope',
      matchedReason: 'mention',
      prompt: 'no-react-prompt',
      status: 'pending',
    });
    const noScopeDrain = await drainChannelInbox(env.db, cfgNoReactScope, {
      execFn,
      secretsPath: env.secretsPath,
      fetchFn: async (u) => {
        if (String(u).includes('reactions.add')) unexpectedReactionCalled = true;
        throw new Error(`Should not call fetch: ${u}`);
      },
    });
    assert.equal(noScopeDrain.dispatchedCount, 1);
    assert.equal(unexpectedReactionCalled, false);

    // With reactions:write scope, if reactions.add fails, message delivery still marks sent
    env.db.enqueueChannelInbox({
      eventKey: 'ch:slack:sub:acme__app:control:C_REL:1700000511.000100',
      subscriptionId: cfg.subscriptions[0].id,
      provider: 'slack',
      channelId: 'C_REL',
      messageId: '1700000511.000100',
      senderName: 'Alice',
      textPreview: '@Control reaction error tolerated',
      matchedReason: 'mention',
      prompt: 'tolerated-react-error-prompt',
      status: 'pending',
    });
    const errReactDrain = await drainChannelInbox(env.db, cfg, {
      execFn,
      secretsPath: env.secretsPath,
      fetchFn: async () => ({
        ok: true,
        status: 200,
        headers: new Map(),
        json: async () => ({ ok: false, error: 'too_many_reactions' }),
      }),
    });
    assert.equal(errReactDrain.dispatchedCount, 1);
    assert.equal(
      env.db.getChannelInboxByEventKey('ch:slack:sub:acme__app:control:C_REL:1700000511.000100').status,
      'sent'
    );
  } finally {
    manager?.stop();
    await wsServer.stop();
    env.cleanup();
  }
});

test('Reliability 7: MCP stdio exposes ui_channel_retry_inbox, ui_channel_dismiss_inbox, and channelInboxSummary', async () => {
  const env = makeTempEnv('gtd-rel-mcp-');
  const cfg = makeControlConfig({ conversationId: '' }); // unbound so retry moves or reports waiting
  saveConfig(cfg, env.cfgPath);
  // Seed cached auth state in DB before running status check
  setGhAuthCacheEntry(env.db, '', { ok: true, login: 'test-user', checkedAt: Date.now() }, Date.now());

  const ins1 = env.db.enqueueChannelInbox(
    {
      eventKey: 'ch:slack:sub:acme__app:control:C_REL:1700000901.000100',
      subscriptionId: cfg.subscriptions[0].id,
      provider: 'slack',
      channelId: 'C_REL',
      messageId: '1700000901.000100',
      senderName: 'Alice',
      textPreview: '@Control failed msg 1',
      prompt: 'p1',
      status: 'failed',
      retryCount: 4,
      lastError: 'timeout',
    },
    Date.now()
  );
  const ins2 = env.db.enqueueChannelInbox(
    {
      eventKey: 'ch:slack:sub:acme__app:control:C_REL:1700000902.000100',
      subscriptionId: cfg.subscriptions[0].id,
      provider: 'slack',
      channelId: 'C_REL',
      messageId: '1700000902.000100',
      senderName: 'Bob',
      textPreview: '@Control failed msg 2',
      prompt: 'p2',
      status: 'failed',
      retryCount: 4,
      lastError: 'timeout',
    },
    Date.now()
  );
  env.db.close();

  const binPath = path.join(PROJECT_ROOT, 'bin', 'dispatch.mjs');
  const client = startMcpStdioClient({ dataDir: env.dir });
  try {
    await client.init();
    const listRes = await client.rpc(2, 'tools/list');
    const names = (listRes?.result?.tools || []).map((t) => t.name);
    assert.equal(names.includes('ui_action'), true);
    assert.equal(names.includes('ui_channel_action'), true);

    const statusOut = execFileSync(process.execPath, [binPath, 'status'], {
      env: { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: env.dir, GITHUB_TASK_DISPATCH_GH_BIN: '/nonexistent/gh' },
      encoding: 'utf8',
    });
    const summary = JSON.parse(statusOut)?.channelInboxSummary;
    assert.equal(summary.failedCount, 2);

    const dismissRes = await client.rpc(4, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_dismiss_inbox',
        params: { id: ins1.row.id },
      },
    });
    assert.equal(dismissRes?.result?.structuredContent?.dismissed, true);
    assert.equal(dismissRes?.result?.structuredContent?.state?.channelInboxSummary?.failedCount, 1);

    const retryRes = await client.rpc(5, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_retry_inbox',
        params: { id: ins2.row.id, subscriptionId: cfg.subscriptions[0].id },
      },
    });
    assert.equal(retryRes?.result?.structuredContent?.resetCount, 1);
    // Since Control window is still unbound in cfg, draining immediately transitions it cleanly to waiting_target
    assert.equal(
      retryRes?.result?.structuredContent?.state?.channelInboxSummary?.waitingTargetCount,
      1
    );
  } finally {
    await client.close();
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});
