import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ChannelSocketManager,
  INLINE_IMAGE_MAX_BYTES,
  SlackSocketClient,
  buildAttachmentCachePath,
  findCachedAttachment,
  getChannelSecret,
  normalizeSlackMsg,
  pollControlChannels,
  readControlChannelAttachment,
  setChannelSecret,
  slackAdapter,
  writeCachedAttachment,
} from '../src/shared/channels/index.mjs';
import { createDefaultConfig, normalizeConfig, saveConfig, upsertChannelAccount } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { createSidecarRunner } from '../src/sidecar/daemon.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'gtd-reg-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function encodeWsFrame(opcode, payloadBuf = Buffer.alloc(0)) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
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

function createWsServer() {
  const sockets = [];
  const server = http.createServer((_req, res) => {
    res.writeHead(426);
    res.end();
  });
  server.on('upgrade', (req, socket) => {
    socket.on('error', () => {});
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
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    sockets.push(socket);
  });
  return {
    sockets,
    async start() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      return `ws://127.0.0.1:${server.address().port}/ws`;
    },
    async stop() {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    },
  };
}

async function waitFor(predicate, { timeoutMs = 4000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('Timed out waiting for condition');
}

function startMcpClient({ dataDir, preloadPath = '' }) {
  const serverPath = path.join(PROJECT_ROOT, 'src', 'server', 'mcp-server.mjs');
  const nodeArgs = preloadPath ? ['--import', pathToFileURL(preloadPath).href, serverPath] : [serverPath];
  const child = spawn(process.execPath, nodeArgs, {
    env: { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: dataDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  const pending = new Map();
  child.stdout.on('data', (c) => {
    buf += c.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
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
      const t = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 6000);
      pending.set(id, (msg) => {
        clearTimeout(t);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  return {
    rpc,
    async init() {
      const res = await rpc(1, 'initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'reg-test', version: '1.0.0' },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      return res;
    },
    async close() {
      child.kill('SIGTERM');
      await new Promise((r) => {
        child.once('exit', r);
        setTimeout(r, 800);
      });
    },
  };
}

test('Regression R1: downloadAttachment redirect hops (>3 rejected, 3 allowed), domain/scheme bypasses, multi-hop CDN auth stripping, and zero-byte files', async () => {
  const token = 'xoxb-mock-redir-1';

  let hop3 = 0;
  const ok3 = await slackAdapter.downloadAttachment(
    { botToken: token },
    { id: 'F_3HOP', name: 'ok.txt', mimeType: 'text/plain', size: 2, downloadUrl: 'https://files.slack.com/0' },
    {
      fetchFn: async () => {
        hop3++;
        if (hop3 <= 3) {
          return { ok: false, status: 302, headers: new Map([['location', `https://files.slack.com/${hop3}`]]) };
        }
        return { ok: true, status: 200, headers: new Map([['content-type', 'text/plain']]), arrayBuffer: async () => Buffer.from('ok') };
      },
    }
  );
  assert.equal(ok3.size, 2);

  let hop4 = 0;
  await assert.rejects(
    () =>
      slackAdapter.downloadAttachment(
        { botToken: token },
        { id: 'F_4HOP', name: 'fail.txt', mimeType: 'text/plain', size: 2, downloadUrl: 'https://files.slack.com/0' },
        {
          fetchFn: async () => {
            hop4++;
            return { ok: false, status: 302, headers: new Map([['location', `https://files.slack.com/${hop4}`]]) };
          },
        }
      ),
    /重定向次数过多/
  );

  for (const badRedirect of [
    'http://files.slack.com/downgrade',
    'https://evil.com/x',
    'https://slack.com.evil.com/x',
    'https://notslack-files.com/x',
    'https://slack-edge.com/x',
  ]) {
    await assert.rejects(
      () =>
        slackAdapter.downloadAttachment(
          { botToken: token },
          { id: 'F_SSRF', name: 'a.png', mimeType: 'image/png', size: 5, downloadUrl: 'https://files.slack.com/start' },
          {
            fetchFn: async () => ({
              ok: false,
              status: 302,
              headers: new Map([['location', badRedirect]]),
            }),
          }
        ),
      /不允许/
    );
  }

  const seenHeaders = [];
  await slackAdapter.downloadAttachment(
    { botToken: token },
    { id: 'F_MULTI_CDN', name: 'a.png', mimeType: 'image/png', size: 2, downloadUrl: 'https://files.slack.com/start' },
    {
      fetchFn: async (url, init) => {
        seenHeaders.push({ url: String(url), auth: init.headers?.Authorization || null });
        if (String(url).includes('files.slack.com')) {
          return { ok: false, status: 302, headers: new Map([['location', 'https://files.slack-edge.com/cdn1']]) };
        }
        if (String(url).includes('files.slack-edge.com')) {
          return { ok: false, status: 302, headers: new Map([['location', 'https://files.slack-files.com/cdn2']]) };
        }
        return { ok: true, status: 200, headers: new Map([['content-type', 'image/png']]), arrayBuffer: async () => Buffer.from('ok') };
      },
    }
  );
  assert.deepEqual(seenHeaders, [
    { url: 'https://files.slack.com/start', auth: `Bearer ${token}` },
    { url: 'https://files.slack-edge.com/cdn1', auth: null },
    { url: 'https://files.slack-files.com/cdn2', auth: null },
  ]);

  const zeroDl = await slackAdapter.downloadAttachment(
    { botToken: token },
    { id: 'F_ZERO', name: 'empty.txt', mimeType: 'text/plain', size: 0, downloadUrl: 'https://files.slack.com/empty' },
    {
      fetchFn: async () => ({
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'text/plain'], ['content-length', '0']]),
        arrayBuffer: async () => Buffer.alloc(0),
      }),
    }
  );
  assert.equal(zeroDl.size, 0);
  assert.equal(zeroDl.buffer.length, 0);
});

test('Regression R1: attachment-cache rejects dot fileIds, neutralizes null bytes & traversal, and normalizes filetype-based images', () => {
  const env = makeTempDir('gtd-reg-cache-');
  try {
    for (const badId of ['.', '..', '...', '../..', '   ']) {
      assert.throws(() =>
        buildAttachmentCachePath(env.dir, { provider: 'slack', channelId: 'C1', fileId: badId, name: 'x.png' })
      );
    }

    const safePath = buildAttachmentCachePath(env.dir, {
      provider: '../../etc',
      channelId: '../../etc/passwd\0c',
      fileId: '../../etc/passwd\0f',
      name: '../../etc/passwd\0.png',
    });
    assert.equal(safePath.startsWith(path.resolve(env.dir) + path.sep), true);
    assert.equal(safePath.includes('\0'), false);
    assert.equal(safePath.includes('..'), false);

    const writtenZero = writeCachedAttachment(
      env.dir,
      { provider: 'slack', channelId: 'C1', fileId: 'F_ZERO', name: 'empty.txt', buffer: Buffer.alloc(0) },
      { skipCleanup: true }
    );
    assert.equal(writtenZero.size, 0);
    assert.equal(findCachedAttachment(env.dir, { provider: 'slack', channelId: 'C1', fileId: 'F_ZERO' }), writtenZero.filePath);

    // Partial Slack file metadata with filetype='png' but no mimetype should still be marked isImage=true per SPEC 2.1
    const norm = normalizeSlackMsg(
      {
        ts: '1700000001.000100',
        user: 'U1',
        text: '',
        files: [{ id: 'F_IMG_FT', name: 'shot.png', filetype: 'png', url_private: 'https://files.slack.com/shot.png' }],
      },
      'C1'
    );
    assert.equal(norm.attachments[0].isImage, true);
  } finally {
    env.cleanup();
  }
});

test('Regression R1 CLI: channel read-file skips inline base64 for non-image and >4MiB image', async () => {
  const env = makeTempDir('gtd-reg-mcp-att-');
  const db = new DispatchDb(path.join(env.dir, 'dispatch.db'));
  let cfg = createDefaultConfig();
  cfg.repos.push({ repo: 'acme/app', alias: 'app', enabled: true });
  cfg = upsertChannelAccount(cfg, { id: 'acct-m', provider: 'slack', accountId: 'U_B', botId: 'B_B', scopes: ['files:read'] }).config;
  cfg.subscriptions.push({
    id: 'sub:acme__app:control',
    repo: 'acme/app',
    unit: 'Control',
    role: 'control',
    enabled: true,
    humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-m', channelId: 'C1' },
  });
  saveConfig(cfg, path.join(env.dir, 'config.json'));
  setChannelSecret('acct-m', { botToken: 'xoxb-mock-mcp-att' }, path.join(env.dir, 'channel-secrets.json'));

  const cacheDir = path.join(env.dir, 'channel-attachments');
  writeCachedAttachment(cacheDir, { provider: 'slack', channelId: 'C1', fileId: 'F_PDF', name: 'spec.pdf', buffer: Buffer.from('%PDF-1.4') }, { skipCleanup: true });
  writeCachedAttachment(cacheDir, { provider: 'slack', channelId: 'C1', fileId: 'F_BIG', name: 'big.png', buffer: Buffer.alloc(INLINE_IMAGE_MAX_BYTES + 10, 1) }, { skipCleanup: true });
  db.upsertChannelMessages('sub:acme__app:control', 'slack', 'C1', [
    {
      messageId: '1700000001.1',
      senderId: 'U1',
      senderName: 'Alice',
      text: '',
      attachments: [
        { id: 'F_PDF', name: 'spec.pdf', mimeType: 'application/pdf', size: 8, isImage: false },
        { id: 'F_BIG', name: 'big.png', mimeType: 'image/png', size: INLINE_IMAGE_MAX_BYTES + 10, isImage: true },
      ],
      createdAtMs: 1700000001000,
    },
  ]);
  db.close();

  const binPath = path.join(PROJECT_ROOT, 'bin', 'dispatch.mjs');
  try {
    const pdfOut = execFileSync(
      process.execPath,
      [binPath, 'channel', 'read-file', '--sub', 'sub:acme__app:control', '--file-id', 'F_PDF'],
      { env: { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: env.dir }, encoding: 'utf8' }
    );
    const pdfRes = JSON.parse(pdfOut);
    assert.equal(pdfRes.isImage, false);
    assert.equal(pdfRes.inlineImageIncluded, false);
    assert.equal(Boolean(pdfRes.localPath), true);
    assert.equal('base64Data' in pdfRes, false);

    const bigOut = execFileSync(
      process.execPath,
      [binPath, 'channel', 'read-file', '--sub', 'sub:acme__app:control', '--file-id', 'F_BIG'],
      { env: { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: env.dir }, encoding: 'utf8' }
    );
    const bigRes = JSON.parse(bigOut);
    assert.equal(bigRes.isImage, true);
    assert.equal(bigRes.inlineImageIncluded, false);
    assert.equal(bigRes.inlineSkippedReason, 'exceeds_inline_limit');
    assert.equal('base64Data' in bigRes, false);
  } finally {
    env.cleanup();
  }
});

test('Regression R3 Socket: malformed/binary WS frames do not crash client, rapid disconnect coalesces, and concurrent cursor race preserves missed + live messages', async () => {
  const wsServer = createWsServer();
  const wsUrl = await wsServer.start();
  const env = makeTempDir('gtd-reg-sock-');
  const db = new DispatchDb(path.join(env.dir, 'dispatch.db'));
  const secretsPath = path.join(env.dir, 'channel-secrets.json');

  let client;
  let mgr;
  try {
    // 1. Malformed JSON, empty, primitive, and binary WS frames must not crash SlackSocketClient
    const received = [];
    client = new SlackSocketClient({
      accountId: 'a-mal',
      credentials: { appToken: 'xapp-mock-mal', botToken: 'xoxb-mock-mal' },
      minDisconnectDelayMs: 130,
      retryDelaysMs: [20],
      jitterFn: (ms) => ms,
      openConnectionFn: async () => ({ url: wsUrl }),
      onMessageEvent: (ev) => received.push(ev),
    });
    client.start();
    await waitFor(() => wsServer.sockets.length === 1);
    const s1 = wsServer.sockets[0];
    s1.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify({ type: 'hello' }))));
    await waitFor(() => client.status === 'connected');
    s1.write(encodeWsFrame(0x1, Buffer.from('{not-json')));
    s1.write(encodeWsFrame(0x1, Buffer.from('')));
    s1.write(encodeWsFrame(0x1, Buffer.from('null')));
    s1.write(encodeWsFrame(0x1, Buffer.from('42')));
    s1.write(encodeWsFrame(0x2, Buffer.from([0xff, 0xfe, 0x00, 0x01])));
    s1.write(
      encodeWsFrame(
        0x1,
        Buffer.from(
          JSON.stringify({
            envelope_id: 'env-mal-ok',
            type: 'events_api',
            payload: { event: { type: 'message', channel: 'C1', ts: '1700000100.1', user: 'U1', text: 'alive' } },
          })
        )
      )
    );
    await waitFor(() => received.length === 1);
    assert.equal(client.status, 'connected');

    // 2. Rapid burst of disconnect frames respects minDisconnectDelayMs floor and coalesces into 1 reconnect
    const t0 = Date.now();
    for (let i = 0; i < 5; i++) {
      s1.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify({ type: 'disconnect', reason: `burst-${i}` }))));
    }
    await waitFor(() => wsServer.sockets.length === 2);
    assert.equal(Date.now() - t0 >= 115, true);
    client.stop();

    // 3. True concurrent cursor race: live events_api arrives WHILE catch-up HTTP poll is in-flight
    setChannelSecret('acct-race', { botToken: 'xoxb-mock-race', appToken: 'xapp-mock-race' }, secretsPath);
    let cfg = createDefaultConfig();
    cfg.dispatchEnabled = true;
    cfg.repos.push({ repo: 'acme/app', alias: 'app', enabled: true });
    cfg = upsertChannelAccount(cfg, { id: 'acct-race', provider: 'slack', accountId: 'U_BOT', botId: 'B_BOT', transportMode: 'socket' }).config;
    cfg.subscriptions.push({
      id: 'sub:acme__app:control',
      repo: 'acme/app',
      unit: 'Control',
      role: 'control',
      enabled: true,
      routeMode: 'per-role',
      conversationId: 'conv-1',
      humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-race', channelId: 'C1', triggerMode: 'mention' },
    });
    db.upsertChannelCursor('sub:acme__app:control', 'slack', 'C1', { cursor: '1700000010.000000', lastPollAt: 1000 });

    let releaseHistory;
    let historyInFlight = false;
    const dispatched = [];
    const fetchMock = async (url) => {
      if (String(url).includes('conversations.history')) {
        historyInFlight = true;
        await new Promise((r) => {
          releaseHistory = r;
        });
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({ ok: true, messages: [{ ts: '1700000015.000000', user: 'U1', text: '@Control missed 15' }] }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        json: async () => ({ ok: true, user: { id: 'U1', profile: { display_name: 'Alice' } } }),
      };
    };

    mgr = new ChannelSocketManager({
      db,
      loadConfigFn: () => cfg,
      secretsPath,
      openConnectionFn: async () => ({ url: wsUrl }),
      fetchFn: fetchMock,
      execFn: async (_b, args) => {
        dispatched.push(args[args.length - 1]);
        return { stdout: 'ok', stderr: '' };
      },
    });
    mgr.reconcile(cfg);
    await waitFor(() => wsServer.sockets.length === 3);
    const s3 = wsServer.sockets[2];
    s3.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify({ type: 'hello' }))));
    await waitFor(() => mgr.needsCatchUp('sub:acme__app:control'));

    const pollPromise = pollControlChannels(db, cfg, {
      secretsPath,
      fetchFn: fetchMock,
      execFn: async (_b, args) => {
        dispatched.push(args[args.length - 1]);
        return { stdout: 'ok', stderr: '' };
      },
      onSubscriptionPolled: (sub, res) => {
        if (!res?.error && !res?.skipped) mgr.markCatchUpDone(sub.id);
      },
    });
    await waitFor(() => historyInFlight);

    // Live message 20 arrives BEFORE catch-up HTTP poll resolves
    s3.write(
      encodeWsFrame(
        0x1,
        Buffer.from(
          JSON.stringify({
            envelope_id: 'env-live-20',
            type: 'events_api',
            payload: { event: { type: 'message', channel: 'C1', ts: '1700000020.000000', user: 'U1', text: '@Control live 20' } },
          })
        )
      )
    );
    await waitFor(() => dispatched.length === 1);
    assert.equal(db.getChannelCursor('sub:acme__app:control', 'slack', 'C1').cursor, '1700000010.000000');

    releaseHistory();
    await pollPromise;
    assert.equal(dispatched.length, 2);
    assert.equal(mgr.needsCatchUp('sub:acme__app:control'), false);
    assert.equal(db.getChannelCursor('sub:acme__app:control', 'slack', 'C1').cursor, '1700000015.000000');
  } finally {
    client?.stop();
    mgr?.stop();
    db.close();
    await wsServer.stop();
    env.cleanup();
  }
});

test('Regression R3 Socket: app_mention (without files) arriving before message (with files) must not lose attachments', async () => {
  const wsServer = createWsServer();
  const wsUrl = await wsServer.start();
  const env = makeTempDir('gtd-reg-dup-att-');
  const db = new DispatchDb(path.join(env.dir, 'dispatch.db'));
  const secretsPath = path.join(env.dir, 'channel-secrets.json');
  setChannelSecret('acct-s', { botToken: 'xoxb-mock-dup', appToken: 'xapp-mock-dup' }, secretsPath);

  let cfg = createDefaultConfig();
  cfg.dispatchEnabled = true;
  cfg.repos.push({ repo: 'acme/app', alias: 'app', enabled: true });
  cfg = upsertChannelAccount(cfg, { id: 'acct-s', provider: 'slack', accountId: 'U_BOT', botId: 'B_BOT', transportMode: 'socket' }).config;
  cfg.subscriptions.push({
    id: 'sub:acme__app:control',
    repo: 'acme/app',
    unit: 'Control',
    role: 'control',
    enabled: true,
    routeMode: 'per-role',
    conversationId: 'conv-1',
    humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-s', channelId: 'C1', triggerMode: 'mention' },
  });

  const dispatched = [];
  const mgr = new ChannelSocketManager({
    db,
    loadConfigFn: () => cfg,
    secretsPath,
    openConnectionFn: async () => ({ url: wsUrl }),
    fetchFn: async () => ({
      ok: true,
      status: 200,
      headers: new Map(),
      json: async () => ({ ok: true, user: { id: 'U1', profile: { display_name: 'Alice' } } }),
    }),
    execFn: async (_b, args) => {
      dispatched.push(args[args.length - 1]);
      return { stdout: 'ok', stderr: '' };
    },
  });

  try {
    mgr.reconcile(cfg);
    await waitFor(() => wsServer.sockets.length === 1);
    const sock = wsServer.sockets[0];
    sock.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify({ type: 'hello' }))));
    await waitFor(() => mgr.getClient('acct-s')?.status === 'connected');

    sock.write(
      encodeWsFrame(
        0x1,
        Buffer.from(
          JSON.stringify({
            envelope_id: 'e-mention-first',
            type: 'events_api',
            payload: { event: { type: 'app_mention', channel: 'C1', ts: '1700000200.000100', user: 'U1', text: '@Control see bug' } },
          })
        )
      )
    );
    sock.write(
      encodeWsFrame(
        0x1,
        Buffer.from(
          JSON.stringify({
            envelope_id: 'e-msg-second',
            type: 'events_api',
            payload: {
              event: {
                type: 'message',
                subtype: 'file_share',
                channel: 'C1',
                ts: '1700000200.000100',
                user: 'U1',
                text: '@Control see bug',
                files: [{ id: 'F_ATT_1', name: 'bug.png', mimetype: 'image/png', size: 12, url_private: 'https://files.slack.com/bug.png' }],
              },
            },
          })
        )
      )
    );

    await waitFor(() => dispatched.length === 1);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(dispatched.length, 1);
    const msgs = db.listChannelMessages({ subscriptionId: 'sub:acme__app:control', channelId: 'C1' });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].attachments.length, 1);
    assert.equal(msgs[0].attachments[0].id, 'F_ATT_1');
  } finally {
    mgr.stop();
    db.close();
    await wsServer.stop();
    env.cleanup();
  }
});

test('Regression R3 Daemon & Config: boundary clamping, polling->socket->polling secret retention, non-overlapping slow poll + stop(), and pre-hello poll catch-up race', async () => {
  // 1. Boundary values for channelPollIntervalSec
  for (const [input, expected] of [
    [0, 3],
    [-5, 3],
    [2.9, 3],
    [3, 3],
    [300, 300],
    [999, 300],
    [NaN, 3],
  ]) {
    assert.equal(normalizeConfig({ channelPollIntervalSec: input }).channelPollIntervalSec, expected);
  }

  // 2. ui_channel_save_account polling -> socket -> polling keeps botToken & never writes appToken to config.json
  const envMcp = makeTempDir('gtd-reg-acct-');
  const preloadPath = path.join(envMcp.dir, 'preload.mjs');
  fs.writeFileSync(
    preloadPath,
    `globalThis.fetch = async (url) => {
       if (String(url).includes('slack.com/api/auth.test')) {
         return {
           ok: true, status: 200, headers: new Map([['x-oauth-scopes', 'channels:read,files:read']]),
           json: async () => ({ ok: true, user_id: 'U_B', bot_id: 'B_B', user: 'bot', team_id: 'T1', team: 'Team' }),
         };
       }
       if (String(url).includes('slack.com/api/apps.connections.open')) {
         return {
           ok: true, status: 200, headers: new Map(),
           json: async () => ({ ok: true, url: 'wss://wss-primary.slack.com/link/?ticket=mock' }),
         };
       }
       if (String(url).includes('slack.com/api/bots.info')) {
         return Response.json({ ok: true, bot: { id: 'B_B', app_id: 'A_TEST' } });
       }
       if (String(url).includes('slack.com/api/users.info')) {
         return Response.json({ ok: true, user: { id: 'U_B' } });
       }
       throw new Error('Unexpected test request');
     };`
  );
  const client = startMcpClient({ dataDir: envMcp.dir, preloadPath });
  try {
    await client.init();
    const r1 = await client.rpc(2, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_save_account',
        params: { provider: 'slack', transportMode: 'polling', credentials: { botToken: 'xoxb-mock-keep-1111' } },
      },
    });
    const acctId = r1.result.structuredContent.account.id;
    const r2 = await client.rpc(3, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_save_account',
        params: { provider: 'slack', accountRecordId: acctId, transportMode: 'socket', credentials: { appToken: 'xapp-mock-keep-2222' } },
      },
    });
    assert.equal(r2.result.structuredContent.account.transportMode, 'socket');
    const r3 = await client.rpc(4, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_save_account',
        params: { provider: 'slack', accountRecordId: acctId, transportMode: 'polling', credentials: {} },
      },
    });
    assert.equal(r3.result.structuredContent.account.transportMode, 'polling');

    const sec = getChannelSecret(acctId, path.join(envMcp.dir, 'channel-secrets.json'));
    assert.equal(sec.botToken, 'xoxb-mock-keep-1111');
    assert.equal(sec.appToken, 'xapp-mock-keep-2222');
    const cfgRaw = fs.readFileSync(path.join(envMcp.dir, 'config.json'), 'utf8');
    assert.equal(cfgRaw.includes('xoxb-mock-keep-1111'), false);
    assert.equal(cfgRaw.includes('xapp-mock-keep-2222'), false);
  } finally {
    await client.close();
    envMcp.cleanup();
  }

  // 3. Slow pollControlChannels (> channelPollIntervalSec) non-overlap + clean stop()
  const envSlow = makeTempDir('gtd-reg-slow-');
  const dbSlow = new DispatchDb(path.join(envSlow.dir, 'd.db'));
  const cfgPathSlow = path.join(envSlow.dir, 'config.json');
  let cfgSlow = createDefaultConfig();
  cfgSlow.channelPollIntervalSec = 3;
  cfgSlow.pollIntervalSec = 3600;
  cfgSlow.repos.push({ repo: 'acme/app', alias: 'app', enabled: true });
  cfgSlow.subscriptions.push({
    id: 'sub:acme__app:control',
    repo: 'acme/app',
    unit: 'Control',
    role: 'control',
    enabled: true,
    humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-1', channelId: 'C1' },
  });
  saveConfig(cfgSlow, cfgPathSlow);

  let inFlight = 0;
  let maxConcurrent = 0;
  const runnerSlow = createSidecarRunner({
    loadConfigFn: () => cfgSlow,
    getDbFn: () => dbSlow,
    closeDbFn: () => {},
    configPath: cfgPathSlow,
    configWatchIntervalMs: 30,
    unrefTimers: true,
    runTickFn: async () => ({}),
    pollChannelsFn: async () => {
      inFlight++;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      await new Promise((r) => setTimeout(r, 200));
      inFlight--;
      return [];
    },
  });
  try {
    runnerSlow.start();
    await waitFor(() => inFlight === 1);
    fs.utimesSync(cfgPathSlow, new Date(Date.now() + 3000), new Date(Date.now() + 3000));
    const p = runnerSlow.triggerChannelPollNow();
    assert.equal(maxConcurrent, 1);
    await Promise.all([p, runnerSlow.stop({ closeDb: false })]);
    assert.equal(inFlight, 0);
    assert.equal(runnerSlow.isChannelLoopActive(), false);
  } finally {
    dbSlow.close();
    envSlow.cleanup();
  }

  // 4. Pre-hello in-flight poll must NOT clear needsCatchUp set by a hello arriving mid-poll
  const envRace = makeTempDir('gtd-reg-hello-race-');
  const dbRace = new DispatchDb(path.join(envRace.dir, 'd.db'));
  const cfgPathRace = path.join(envRace.dir, 'config.json');
  const secretsPathRace = path.join(envRace.dir, 'channel-secrets.json');
  setChannelSecret('acct-r', { botToken: 'xoxb-mock-hr', appToken: 'xapp-mock-hr' }, secretsPathRace);
  let cfgRace = createDefaultConfig();
  cfgRace.pollIntervalSec = 3600;
  cfgRace.channelPollIntervalSec = 60;
  cfgRace.repos.push({ repo: 'acme/app', alias: 'app', enabled: true });
  cfgRace = upsertChannelAccount(cfgRace, { id: 'acct-r', provider: 'slack', accountId: 'U_BOT', botId: 'B_BOT', transportMode: 'socket' }).config;
  cfgRace.subscriptions.push({
    id: 'sub:acme__app:control',
    repo: 'acme/app',
    unit: 'Control',
    role: 'control',
    enabled: true,
    humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-r', channelId: 'C1' },
  });
  saveConfig(cfgRace, cfgPathRace);
  dbRace.upsertChannelCursor('sub:acme__app:control', 'slack', 'C1', { cursor: '1700000010.000000', lastPollAt: 1000 });

  let socketStatus = 'connecting';
  const needsCatchUpSet = new Set();
  const fakeMgr = {
    reconcile() {},
    stop() {},
    needsCatchUp: (id) => needsCatchUpSet.has(id),
    isSubscriptionSocketActive: (id) => socketStatus === 'connected' && !needsCatchUpSet.has(id),
    markCatchUpDone: (id) => needsCatchUpSet.delete(id),
  };
  const pollRuns = [];
  let releaseFirst;
  const firstPoll = new Promise((resolve) => { releaseFirst = resolve; });
  const runnerRace = createSidecarRunner({
    loadConfigFn: () => cfgRace,
    getDbFn: () => dbRace,
    closeDbFn: () => {},
    configPath: cfgPathRace,
    secretsPath: secretsPathRace,
    socketManager: fakeMgr,
    unrefTimers: true,
    // Directory and avatar lookups run before polling. Keep their network
    // latency out of the simulated hello/poll race.
    fetchFn: async (url) => {
      const method = new URL(url).pathname.split('/').pop();
      if (method === 'users.list') return Response.json({ ok: true, members: [] });
      if (method === 'bots.info') return Response.json({ ok: true, bot: {} });
      if (method === 'users.info') return Response.json({ ok: true, user: {} });
      throw new Error('Unexpected test request: ' + method);
    },
    runTickFn: async () => ({}),
    pollChannelsFn: async (_db, _cfg, opts) => {
      const sub = cfgRace.subscriptions[0];
      const skipped = Boolean(opts.shouldSkipSubscriptionPoll?.(sub, { cursor: '1700000010.000000' }));
      pollRuns.push({ skipped });
      if (pollRuns.length === 1) await firstPoll;
      const res = skipped ? { subscriptionId: sub.id, skipped: true } : { subscriptionId: sub.id, fetchedCount: 0 };
      await opts.onSubscriptionPolled?.(sub, res);
      return [res];
    },
  });
  try {
    runnerRace.start();
    await waitFor(() => pollRuns.length === 1);
    socketStatus = 'connected';
    needsCatchUpSet.add('sub:acme__app:control');
    const queued = runnerRace.triggerChannelPollNow();
    releaseFirst();
    await queued;
    await waitFor(() => pollRuns.length >= 2);
    assert.equal(pollRuns[1].skipped, false);
  } finally {
    releaseFirst();
    await runnerRace.stop({ closeDb: false });
    dbRace.close();
    envRace.cleanup();
  }
});
