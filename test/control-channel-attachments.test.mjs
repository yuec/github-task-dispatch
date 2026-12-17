import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  INLINE_IMAGE_MAX_BYTES,
  SLACK_APP_LEVEL_SCOPES,
  SLACK_BOT_SCOPES,
  SLACK_SOCKET_BOT_EVENTS,
  buildControlChannelPrompt,
  buildSlackAppCreateUrl,
  buildSlackAppManifest,
  cleanupAttachmentCache,
  evaluateInboundChannelMessage,
  findCachedAttachment,
  normalizeSlackMsg,
  readCachedAttachment,
  readControlChannelAttachment,
  setChannelSecret,
  slackAdapter,
  writeCachedAttachment,
} from '../src/shared/channels/index.mjs';
import { createDefaultConfig, upsertChannelAccount } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';

function makeTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-att-test-'));
  const dbPath = path.join(dir, 'dispatch.db');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const cacheDir = path.join(dir, 'channel-attachments');
  return {
    dir,
    dbPath,
    secretsPath,
    cacheDir,
    cleanup: () => {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeControlSetup(env, { scopes = ['channels:read', 'channels:history', 'chat:write', 'files:read', 'users:read'] } = {}) {
  setChannelSecret('acct-ctrl', { botToken: 'xoxb-mock-att-token' }, env.secretsPath);
  let cfg = createDefaultConfig();
  cfg.dispatchEnabled = true;
  cfg.repos.push({ repo: 'acme/app', alias: 'app', enabled: true });
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-ctrl',
    provider: 'slack',
    label: 'Acme Slack',
    accountId: 'U_BOT',
    botId: 'B_BOT',
    accountName: 'control-bot',
    tokenMask: 'xoxb-***oken',
    scopes,
  }).config;
  cfg.subscriptions.push({
    id: 'sub:acme__app:control',
    repo: 'acme/app',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    routeMode: 'per-role',
    conversationId: 'conv-control-att',
    maxConcurrent: 1,
    humanChannel: {
      enabled: true,
      provider: 'slack',
      accountId: 'acct-ctrl',
      channelId: 'C_ENG',
      channelName: 'eng-ops',
      triggerMode: 'mention',
      notifyOnEscalation: true,
    },
  });
  return cfg;
}

test('R1: Slack files normalization preserves attachments, skips tombstones, and supports attachment-only messages', async () => {
  const norm = normalizeSlackMsg(
    {
      ts: '1700000100.000100',
      user: 'U_HUMAN',
      text: '',
      files: [
        {
          id: 'F_TOMB',
          mode: 'tombstone',
        },
        {
          name: 'missing-id.png',
        },
        {
          id: 'F_IMG1',
          name: 'screenshot.png',
          title: 'Bug screenshot',
          mimetype: 'image/png',
          filetype: 'png',
          size: 2048,
          url_private_download: 'https://files.slack.com/files-pri/T1-F_IMG1/download/screenshot.png',
          permalink: 'https://acme.slack.com/files/U_HUMAN/F_IMG1/screenshot.png',
        },
      ],
    },
    'C_ENG',
    new Map([['U_HUMAN', 'Alice']])
  );

  assert.equal(norm.text, '');
  assert.equal(norm.attachments.length, 1);
  assert.deepEqual(norm.attachments[0], {
    id: 'F_IMG1',
    name: 'screenshot.png',
    title: 'Bug screenshot',
    mimeType: 'image/png',
    filetype: 'png',
    size: 2048,
    isImage: true,
    downloadUrl: 'https://files.slack.com/files-pri/T1-F_IMG1/download/screenshot.png',
    permalink: 'https://acme.slack.com/files/U_HUMAN/F_IMG1/screenshot.png',
    mode: '',
  });

  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes('conversations.history')) {
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        json: async () => ({
          ok: true,
          messages: [
            {
              ts: '1700000101.000100',
              user: 'U_HUMAN',
              text: '',
              files: [
                {
                  id: 'F_ONLY_IMG',
                  name: 'crash.png',
                  mimetype: 'image/png',
                  filetype: 'png',
                  size: 512,
                  url_private: 'https://files.slack.com/files-pri/T1-F_ONLY_IMG/crash.png',
                },
              ],
            },
          ],
        }),
      };
    }
    if (u.includes('conversations.replies')) {
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        json: async () => ({
          ok: true,
          messages: [
            {
              ts: '1700000102.000200',
              thread_ts: '1700000101.000100',
              user: 'U_HUMAN',
              text: '',
              files: [
                {
                  id: 'F_THREAD_LOG',
                  name: 'trace.log',
                  mimetype: 'text/plain',
                  filetype: 'log',
                  size: 128,
                  url_private: 'https://files.slack.com/files-pri/T1-F_THREAD_LOG/trace.log',
                },
              ],
            },
          ],
        }),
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

  const fetched = await slackAdapter.fetchMessages(
    { botToken: 'xoxb-mock-att-token' },
    { channelId: 'C_ENG', fetchFn: mockFetch, sleepFn: async () => {} }
  );
  assert.equal(fetched.messages.length, 1);
  assert.equal(fetched.messages[0].attachments[0].id, 'F_ONLY_IMG');

  const threadMsgs = await slackAdapter.fetchThread(
    { botToken: 'xoxb-mock-att-token' },
    { channelId: 'C_ENG', threadId: '1700000101.000100', fetchFn: mockFetch, sleepFn: async () => {} }
  );
  assert.equal(threadMsgs.length, 1);
  assert.equal(threadMsgs[0].attachments[0].isImage, false);

  const evalAll = evaluateInboundChannelMessage(
    {
      enabled: true,
      unit: 'Control',
      humanChannel: { enabled: true, triggerMode: 'all' },
    },
    { accountId: 'U_BOT', botId: 'B_BOT', accountName: 'control-bot' },
    fetched.messages[0]
  );
  assert.equal(evalAll.matched, true);
});

test('R1: channel_messages.attachments_json persists and migrates older DB schema via ALTER TABLE', () => {
  const env = makeTempEnv();
  try {
    // Create a legacy DB missing channel_messages.attachments_json
    const rawConn = new DatabaseSync(env.dbPath);
    rawConn.exec(`
      CREATE TABLE channel_messages (
        subscription_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        thread_id TEXT DEFAULT '',
        sender_id TEXT DEFAULT '',
        sender_name TEXT DEFAULT '',
        bot_id TEXT DEFAULT '',
        is_bot INTEGER DEFAULT 0,
        direction TEXT DEFAULT 'inbound',
        text TEXT DEFAULT '',
        raw_json TEXT DEFAULT '{}',
        created_at_ms INTEGER DEFAULT 0,
        PRIMARY KEY (subscription_id, provider, channel_id, message_id)
      );
      INSERT INTO channel_messages (
        subscription_id, provider, channel_id, message_id, sender_id, sender_name, text, created_at_ms
      ) VALUES ('sub:acme__app:control', 'slack', 'C_ENG', '1700000001.000000', 'U1', 'Alice', 'legacy msg', 1700000001000);
    `);
    rawConn.close();

    const db = new DispatchDb(env.dbPath);
    try {
      const cols = db.conn.prepare('PRAGMA table_info(channel_messages)').all();
      assert.equal(cols.some((c) => c.name === 'attachments_json'), true);

      const legacyRows = db.listChannelMessages({ subscriptionId: 'sub:acme__app:control' });
      assert.equal(legacyRows.length, 1);
      assert.deepEqual(legacyRows[0].attachments, []);

      db.upsertChannelMessages('sub:acme__app:control', 'slack', 'C_ENG', [
        {
          messageId: '1700000002.000000',
          senderId: 'U1',
          senderName: 'Alice',
          text: '',
          attachments: [
            {
              id: 'F_MIG_1',
              name: 'screen.png',
              mimeType: 'image/png',
              filetype: 'png',
              size: 1234,
              isImage: true,
              downloadUrl: 'https://files.slack.com/files-pri/T1-F_MIG_1/screen.png',
            },
          ],
          createdAtMs: 1700000002000,
        },
      ]);

      const rows = db.listChannelMessages({ subscriptionId: 'sub:acme__app:control' });
      assert.equal(rows.length, 2);
      assert.equal(rows[1].attachments[0].id, 'F_MIG_1');

      const found = db.findChannelAttachment('sub:acme__app:control', 'F_MIG_1');
      assert.ok(found);
      assert.equal(found.channelId, 'C_ENG');
      assert.equal(found.messageId, '1700000002.000000');
      assert.equal(found.attachment.name, 'screen.png');
    } finally {
      db.close();
    }
  } finally {
    env.cleanup();
  }
});

test('R1: slackAdapter.downloadAttachment enforces files:read scope, HTML check, SSRF allowlist, header stripping, and maxBytes', async () => {
  const token = 'xoxb-mock-dl-1111';

  // 1. Missing files:read in grantedScopes
  await assert.rejects(
    () =>
      slackAdapter.downloadAttachment(
        { botToken: token },
        {
          id: 'F_SCOPE',
          name: 'pic.png',
          mimeType: 'image/png',
          size: 100,
          downloadUrl: 'https://files.slack.com/files-pri/T1-F_SCOPE/pic.png',
        },
        { grantedScopes: ['channels:read', 'chat:write'], fetchFn: async () => { throw new Error('must not fetch'); } }
      ),
    /files:read/
  );

  // 2. files.info missing_scope error mapping
  await assert.rejects(
    () =>
      slackAdapter.downloadAttachment({ botToken: token }, 'F_INFO_SCOPE', {
        fetchFn: async () => ({
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({ ok: false, error: 'missing_scope', needed: 'files:read' }),
        }),
      }),
    /files:read/
  );

  // 3. HTTP 401/403 rejection
  await assert.rejects(
    () =>
      slackAdapter.downloadAttachment(
        { botToken: token },
        {
          id: 'F_403',
          name: 'pic.png',
          mimeType: 'image/png',
          size: 100,
          downloadUrl: 'https://files.slack.com/files-pri/T1-F_403/pic.png',
        },
        {
          fetchFn: async () => ({
            ok: false,
            status: 403,
            headers: new Map(),
          }),
        }
      ),
    /files:read|HTTP 403/
  );

  // 4. HTML login redirect response rejection
  await assert.rejects(
    () =>
      slackAdapter.downloadAttachment(
        { botToken: token },
        {
          id: 'F_HTML',
          name: 'pic.png',
          mimeType: 'image/png',
          size: 100,
          downloadUrl: 'https://files.slack.com/files-pri/T1-F_HTML/pic.png',
        },
        {
          fetchFn: async () => ({
            ok: true,
            status: 200,
            headers: new Map([['content-type', 'text/html; charset=utf-8']]),
            arrayBuffer: async () => Buffer.from('<html>login</html>'),
          }),
        }
      ),
    /HTML|files:read/
  );

  // 5. SSRF non-Slack domain & insecure HTTP rejection
  await assert.rejects(
    () =>
      slackAdapter.downloadAttachment(
        { botToken: token },
        {
          id: 'F_SSRF1',
          name: 'pic.png',
          mimeType: 'image/png',
          size: 100,
          downloadUrl: 'https://evil.example.com/pic.png',
        },
        { fetchFn: async () => { throw new Error('must not fetch'); } }
      ),
    /非 Slack 域名/
  );

  await assert.rejects(
    () =>
      slackAdapter.downloadAttachment(
        { botToken: token },
        {
          id: 'F_HTTP',
          name: 'pic.png',
          mimeType: 'image/png',
          size: 100,
          downloadUrl: 'http://files.slack.com/pic.png',
        },
        { fetchFn: async () => { throw new Error('must not fetch'); } }
      ),
    /不允许的附件下载协议/
  );

  // 6. Redirect SSRF rejection
  await assert.rejects(
    () =>
      slackAdapter.downloadAttachment(
        { botToken: token },
        {
          id: 'F_REDIR_EVIL',
          name: 'pic.png',
          mimeType: 'image/png',
          size: 100,
          downloadUrl: 'https://files.slack.com/files-pri/T1-F_REDIR_EVIL/pic.png',
        },
        {
          fetchFn: async () => ({
            ok: false,
            status: 302,
            headers: new Map([['location', 'https://attacker.example.net/steal']]),
          }),
        }
      ),
    /非 Slack 域名/
  );

  // 7. Redirect to Slack CDN strips Authorization header
  const seenHeaders = [];
  const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const cdnResult = await slackAdapter.downloadAttachment(
    { botToken: token },
    {
      id: 'F_CDN',
      name: 'ok.png',
      mimeType: 'image/png',
      size: pngBytes.length,
      downloadUrl: 'https://files.slack.com/files-pri/T1-F_CDN/ok.png',
    },
    {
      fetchFn: async (url, init) => {
        seenHeaders.push({ url: String(url), auth: init.headers?.Authorization || null });
        if (String(url).startsWith('https://files.slack.com/')) {
          return {
            ok: false,
            status: 302,
            headers: new Map([['location', 'https://files.slack-edge.com/T1/F_CDN/ok.png']]),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Map([
            ['content-type', 'image/png'],
            ['content-length', String(pngBytes.length)],
          ]),
          arrayBuffer: async () => pngBytes,
        };
      },
    }
  );
  assert.equal(seenHeaders.length, 2);
  assert.equal(seenHeaders[0].auth, `Bearer ${token}`);
  assert.equal(seenHeaders[1].auth, null);
  assert.equal(cdnResult.size, pngBytes.length);
  assert.equal(cdnResult.sha256, crypto.createHash('sha256').update(pngBytes).digest('hex'));

  // 8. maxBytes pre-transfer check (declared size > maxBytes)
  let fetchCalled = false;
  await assert.rejects(
    () =>
      slackAdapter.downloadAttachment(
        { botToken: token },
        {
          id: 'F_BIG_DECL',
          name: 'big.bin',
          mimeType: 'application/octet-stream',
          size: 5000,
          downloadUrl: 'https://files.slack.com/files-pri/T1-F_BIG_DECL/big.bin',
        },
        {
          maxBytes: 1024,
          fetchFn: async () => {
            fetchCalled = true;
            throw new Error('must not fetch');
          },
        }
      ),
    /超过限制/
  );
  assert.equal(fetchCalled, false);

  // 9. Real local HTTP server: Content-Length limit & chunked streaming limit
  const server = http.createServer((req, res) => {
    if (req.url === '/too-big-header') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': '4096' });
      res.end(Buffer.alloc(4096, 1));
      return;
    }
    if (req.url === '/too-big-stream') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.write(Buffer.alloc(700, 2));
      res.write(Buffer.alloc(700, 3));
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    await assert.rejects(
      () =>
        slackAdapter.downloadAttachment(
          { botToken: token },
          { id: 'F_CL', name: 'cl.png', mimeType: 'image/png', size: 0, downloadUrl: `${baseUrl}/too-big-header` },
          { maxBytes: 1024, allowLocalTestServer: true }
        ),
      /超过限制/
    );

    await assert.rejects(
      () =>
        slackAdapter.downloadAttachment(
          { botToken: token },
          { id: 'F_STREAM', name: 'stream.png', mimeType: 'image/png', size: 0, downloadUrl: `${baseUrl}/too-big-stream` },
          { maxBytes: 1024, allowLocalTestServer: true }
        ),
      /流大小超过限制|超过限制/
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('R1: attachment-cache enforces 0o600/0o700, path traversal safety, bare fileId lookup, and TTL/size eviction', () => {
  const env = makeTempEnv();
  try {
    const w1 = writeCachedAttachment(
      env.cacheDir,
      {
        provider: '../slack',
        channelId: '../../C_ENG',
        fileId: 'F_CACHE_1',
        name: '../../evil/screenshot.png',
        buffer: Buffer.from('img-bytes-1'),
      },
      { skipCleanup: true }
    );
    assert.equal(w1.filePath.startsWith(path.resolve(env.cacheDir) + path.sep), true);
    assert.equal(fs.statSync(w1.filePath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(w1.filePath)).mode & 0o777, 0o700);

    // Lookup by bare fileId even when name isn't known (sanitized provider/channel match)
    const foundPath = findCachedAttachment(env.cacheDir, {
      provider: '../slack',
      channelId: '../../C_ENG',
      fileId: 'F_CACHE_1',
    });
    assert.equal(foundPath, w1.filePath);

    const readRes = readCachedAttachment(env.cacheDir, {
      provider: '../slack',
      channelId: '../../C_ENG',
      fileId: 'F_CACHE_1',
    });
    assert.equal(readRes.name, 'screenshot.png');
    assert.equal(readRes.size, 11);

    // Eviction by age and total size
    const now = Date.now();
    const a1 = writeCachedAttachment(
      env.cacheDir,
      { provider: 'slack', channelId: 'C1', fileId: 'F_OLD', name: 'old.bin', buffer: Buffer.alloc(100, 1) },
      { skipCleanup: true }
    );
    const a2 = writeCachedAttachment(
      env.cacheDir,
      { provider: 'slack', channelId: 'C1', fileId: 'F_MID', name: 'mid.bin', buffer: Buffer.alloc(100, 2) },
      { skipCleanup: true }
    );
    const a3 = writeCachedAttachment(
      env.cacheDir,
      { provider: 'slack', channelId: 'C1', fileId: 'F_NEW', name: 'new.bin', buffer: Buffer.alloc(100, 3) },
      { skipCleanup: true }
    );
    // Set mtimes: F_OLD expired (> 10s), F_MID older than F_NEW
    fs.utimesSync(a1.filePath, new Date(now - 20_000), new Date(now - 20_000));
    fs.utimesSync(a2.filePath, new Date(now - 5_000), new Date(now - 5_000));
    fs.utimesSync(a3.filePath, new Date(now - 1_000), new Date(now - 1_000));

    const cleanRes = cleanupAttachmentCache(env.cacheDir, {
      maxAgeMs: 10_000,
      maxTotalBytes: 150,
      nowMs: now,
    });
    assert.equal(fs.existsSync(a1.filePath), false);
    assert.equal(fs.existsSync(a2.filePath), false);
    assert.equal(fs.existsSync(a3.filePath), true);
    assert.equal(cleanRes.remainingBytes <= 150, true);
  } finally {
    env.cleanup();
  }
});

test('R1: buildControlChannelPrompt and readControlChannelAttachment handle inline images, cache hit, refresh bypass, and >4MiB limit', async () => {
  const env = makeTempEnv();
  const db = new DispatchDb(env.dbPath);
  try {
    // 1. Prompt formatting for attachment-only message
    const cfg = makeControlSetup(env, { scopes: ['channels:read', 'chat:write'] }); // intentionally missing files:read initially
    const sub = cfg.subscriptions[0];
    const prompt = buildControlChannelPrompt({
      subscription: sub,
      provider: slackAdapter,
      msg: {
        channelId: 'C_ENG',
        messageId: '1700000200.000100',
        threadId: '',
        senderName: 'Alice',
        text: '',
        attachments: [
          {
            id: 'F_SCR_1',
            name: 'error.png',
            mimeType: 'image/png',
            size: 128,
            isImage: true,
            downloadUrl: 'https://files.slack.com/files-pri/T1-F_SCR_1/error.png',
          },
        ],
      },
    });
    assert.match(prompt, /Message: \(no text; see attachments\)/);
    assert.match(prompt, /Attachments:/);
    assert.match(prompt, /file_id=F_SCR_1 name="error\.png" mime=image\/png size=128 type=image/);
    assert.equal(prompt.includes('Instructions:'), false);
    assert.match(
      prompt,
      /ref: provider=slack sub=sub:acme__app:control repo=acme\/app channel=C_ENG thread=1700000200\.000100 msg=1700000200\.000100/
    );

    // Persist message in DB
    db.upsertChannelMessages(sub.id, 'slack', 'C_ENG', [
      {
        messageId: '1700000200.000100',
        senderId: 'U_HUMAN',
        senderName: 'Alice',
        text: '',
        attachments: [
          {
            id: 'F_SCR_1',
            name: 'error.png',
            mimeType: 'image/png',
            size: 4,
            isImage: true,
            downloadUrl: 'https://files.slack.com/files-pri/T1-F_SCR_1/error.png',
          },
          {
            id: 'F_LARGE_IMG',
            name: 'huge.png',
            mimeType: 'image/png',
            size: INLINE_IMAGE_MAX_BYTES + 64,
            isImage: true,
            downloadUrl: 'https://files.slack.com/files-pri/T1-F_LARGE_IMG/huge.png',
          },
        ],
        createdAtMs: 1700000200000,
      },
    ]);

    const smallPng = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const largePng = Buffer.alloc(INLINE_IMAGE_MAX_BYTES + 64, 0x41);
    let fetchCount = 0;
    const mockFetch = async (url) => {
      fetchCount++;
      const u = String(url);
      if (u.includes('F_SCR_1')) {
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'image/png']]),
          arrayBuffer: async () => smallPng,
        };
      }
      if (u.includes('F_LARGE_IMG')) {
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'image/png']]),
          arrayBuffer: async () => largePng,
        };
      }
      throw new Error(`Unexpected fetch: ${u}`);
    };

    // 2. With stale scopes missing files:read, refresh=false fails before network
    await assert.rejects(
      () =>
        readControlChannelAttachment(db, cfg, {
          subscriptionId: sub.id,
          fileId: 'F_SCR_1',
          refresh: false,
          cacheDir: env.cacheDir,
          secretsPath: env.secretsPath,
          fetchFn: mockFetch,
        }),
      /files:read/
    );
    assert.equal(fetchCount, 0);

    // 3. refresh=true bypasses stale account.scopes and downloads + caches at 0o600
    const res1 = await readControlChannelAttachment(db, cfg, {
      subscriptionId: sub.id,
      fileId: 'F_SCR_1',
      refresh: true,
      cacheDir: env.cacheDir,
      secretsPath: env.secretsPath,
      fetchFn: mockFetch,
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.cached, false);
    assert.equal(res1.inlineImage, true);
    assert.equal(res1.base64Data, smallPng.toString('base64'));
    assert.equal(fs.statSync(res1.filePath).mode & 0o777, 0o600);
    assert.equal(fetchCount, 1);

    // 4. Subsequent read with bare fileId hits local cache with 0 network calls
    const res2 = await readControlChannelAttachment(db, cfg, {
      subscriptionId: sub.id,
      fileId: 'F_SCR_1',
      cacheDir: env.cacheDir,
      secretsPath: env.secretsPath,
      fetchFn: async () => {
        throw new Error('should hit cache');
      },
    });
    assert.equal(res2.cached, true);
    assert.equal(res2.filePath, res1.filePath);
    assert.equal(res2.inlineImage, true);
    assert.equal(res2.base64Data, smallPng.toString('base64'));

    // 5. Image > 4 MiB is cached locally but skips inline base64
    const resLarge = await readControlChannelAttachment(db, cfg, {
      subscriptionId: sub.id,
      fileId: 'F_LARGE_IMG',
      refresh: true,
      cacheDir: env.cacheDir,
      secretsPath: env.secretsPath,
      fetchFn: mockFetch,
    });
    assert.equal(resLarge.ok, true);
    assert.equal(resLarge.isImage, true);
    assert.equal(resLarge.size, INLINE_IMAGE_MAX_BYTES + 64);
    assert.equal(resLarge.inlineImage, false);
    assert.equal(resLarge.base64Data, null);
    assert.equal(fs.existsSync(resLarge.filePath), true);
  } finally {
    db.close();
    env.cleanup();
  }
});

test('R2: buildSlackAppManifest, buildSlackAppCreateUrl, and slackAdapter.onboarding contain all required scopes & Socket Mode settings', () => {
  const requiredSeven = [
    'channels:read',
    'channels:history',
    'groups:read',
    'groups:history',
    'chat:write',
    'files:read',
    'users:read',
  ];
  for (const scope of requiredSeven) {
    assert.equal(SLACK_BOT_SCOPES.includes(scope), true, `Missing required bot scope: ${scope}`);
  }
  assert.equal(SLACK_BOT_SCOPES.includes('app_mentions:read'), true);
  assert.deepEqual(SLACK_APP_LEVEL_SCOPES, ['connections:write']);
  assert.equal(SLACK_SOCKET_BOT_EVENTS.includes('app_mention'), true);
  assert.equal(SLACK_SOCKET_BOT_EVENTS.includes('message.channels'), true);
  assert.equal(SLACK_SOCKET_BOT_EVENTS.includes('message.groups'), true);

  const pollManifest = buildSlackAppManifest({ appName: 'My Control Bot', socketMode: false });
  assert.equal(pollManifest.display_information.name, 'My Control Bot');
  assert.equal(pollManifest.settings.socket_mode_enabled, false);
  assert.equal(pollManifest.settings.event_subscriptions, undefined);
  assert.deepEqual(pollManifest.oauth_config.scopes.bot, SLACK_BOT_SCOPES);

  const socketManifest = buildSlackAppManifest({ appName: 'Socket Control', socketMode: true });
  assert.equal(socketManifest.settings.socket_mode_enabled, true);
  assert.deepEqual(socketManifest.settings.event_subscriptions.bot_events, SLACK_SOCKET_BOT_EVENTS);

  const createUrl = buildSlackAppCreateUrl({ socketMode: true });
  const parsed = new URL(createUrl);
  assert.equal(parsed.origin, 'https://api.slack.com');
  assert.equal(parsed.pathname, '/apps');
  assert.equal(parsed.searchParams.get('new_app'), '1');
  const decodedManifest = JSON.parse(parsed.searchParams.get('manifest_json'));
  assert.equal(decodedManifest.settings.socket_mode_enabled, true);

  assert.ok(slackAdapter.onboarding);
  assert.ok(slackAdapter.onboarding.createAppUrl.includes('manifest_json='));
  assert.ok(slackAdapter.onboarding.socketCreateAppUrl.includes('socket_mode_enabled'));
  assert.deepEqual(slackAdapter.onboarding.appLevelScopes, ['connections:write']);
});
