import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  MAX_OUTGOING_BYTES,
  MAX_OUTGOING_FILES,
  MAX_PANEL_BYTES,
  SLACK_BOT_SCOPES,
  SLACK_SCOPE_USES,
  decodePanelFiles,
  lacksFileWriteScope,
  readControlChannelHistory,
  readOutgoingFiles,
  sendControlChannelMessage,
  setChannelSecret,
  slackAdapter,
} from '../src/shared/channels/index.mjs';
import { createDefaultConfig, saveConfig, upsertChannelAccount } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function makeTempEnv(prefix = 'gtd-msg-ui-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const cfgPath = path.join(dir, 'config.json');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const cacheDir = path.join(dir, 'channel-attachments');
  return {
    dir,
    dbPath,
    cfgPath,
    secretsPath,
    cacheDir,
    cleanup: () => {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeControlSetup(
  env,
  { scopes = ['channels:read', 'channels:history', 'chat:write', 'files:read', 'files:write', 'users:read'] } = {}
) {
  setChannelSecret('acct-ctrl', { botToken: 'xoxb-mock-att-token', appId: 'A_MSG_01' }, env.secretsPath);
  let cfg = createDefaultConfig();
  cfg.dispatchEnabled = true;
  cfg.repos.push({
    id: 'repo:acme/app',
    repo: 'acme/app',
    alias: 'app',
    localPath: '',
    enabled: true,
    factoryConfigPath: '',
    allowSelfWakeMarkers: true,
  });
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-ctrl',
    provider: 'slack',
    label: 'Acme Slack',
    accountId: 'U_BOT',
    botId: 'B_BOT',
    appId: 'A_MSG_01',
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
    conversationId: 'conv-control-msg',
    maxConcurrent: 1,
    humanChannel: {
      enabled: true,
      provider: 'slack',
      accountId: 'acct-ctrl',
      channelId: 'C_ENG',
      channelName: 'ctrl-acme-app',
      triggerMode: 'mention',
      notifyOnEscalation: true,
    },
  });
  return cfg;
}

function startMcpStdioClient({ dataDir, preloadPath = '' }) {
  const serverPath = path.join(PROJECT_ROOT, 'src', 'server', 'mcp-server.mjs');
  const nodeArgs = preloadPath
    ? ['--import', pathToFileURL(preloadPath).href, serverPath]
    : [serverPath];
  const child = spawn(process.execPath, nodeArgs, {
    env: {
      ...process.env,
      GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
      GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN: '1',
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
    child,
    rpc,
    async init() {
      const initRes = await rpc(1, 'initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      return initRes;
    },
    async close() {
      child.stdin.end();
      await new Promise((r) => child.once('close', r));
    },
  };
}

test('M1: DB listChannelMessages supports topLevelOnly, query matching parent or thread reply, and getChannelThreadReplyCounts', () => {
  const env = makeTempEnv('gtd-db-msg-');
  const db = new DispatchDb(env.dbPath);
  try {
    db.upsertChannelMessages('sub:1', 'slack', 'C_ENG', [
      {
        messageId: '1700.001',
        threadId: '',
        senderId: 'U1',
        senderName: 'Alice',
        text: 'Deploy checklist started',
        createdAtMs: 1700001000,
      },
      {
        messageId: '1700.002',
        threadId: '1700.001',
        senderId: 'U2',
        senderName: 'Bob',
        text: 'Confirmed 100% canary rollout complete',
        createdAtMs: 1700002000,
      },
      {
        messageId: '1700.003',
        threadId: '1700.001',
        senderId: 'U1',
        senderName: 'Alice',
        text: 'Second reply',
        createdAtMs: 1700003000,
      },
      {
        messageId: '1700.004',
        threadId: '',
        senderId: 'U3',
        senderName: 'Charlie',
        text: 'Unrelated build failure',
        createdAtMs: 1700004000,
      },
    ]);

    const topAll = db.listChannelMessages({
      subscriptionId: 'sub:1',
      channelId: 'C_ENG',
      topLevelOnly: true,
    });
    assert.deepEqual(
      topAll.map((m) => m.message_id),
      ['1700.001', '1700.004']
    );

    const counts = db.getChannelThreadReplyCounts('sub:1', 'slack', 'C_ENG');
    assert.equal(counts['1700.001']?.count, 2);
    assert.equal(counts['1700.001']?.latestAtMs, 1700003000);
    assert.equal(counts['1700.004'], undefined);

    // Search query matches nested reply text while returning top-level parent cleanly
    const searchReplyMatch = db.listChannelMessages({
      subscriptionId: 'sub:1',
      channelId: 'C_ENG',
      topLevelOnly: true,
      query: '100% canary',
    });
    assert.deepEqual(
      searchReplyMatch.map((m) => m.message_id),
      ['1700.001']
    );

    // Thread view includes root + all replies and filters accurately by query
    const threadAll = db.listChannelMessages({
      subscriptionId: 'sub:1',
      channelId: 'C_ENG',
      threadId: '1700.001',
    });
    assert.deepEqual(
      threadAll.map((m) => m.message_id),
      ['1700.001', '1700.002', '1700.003']
    );
    const scope = { subscriptionId: 'sub:1', provider: 'slack', channelId: 'C_ENG' };
    const batch = Array.from({ length: 235 }, (_, i) => ({
      messageId: 'msg-' + String(i).padStart(3, '0'), createdAtMs: 1800000000,
      text: 'long history ' + i, senderName: 'Example',
    }));
    db.upsertChannelMessages(scope.subscriptionId, scope.provider, scope.channelId, batch);
    db.upsertChannelMessages(scope.subscriptionId, scope.provider, 'other', batch);
    const seen = [];
    let before;
    for (let page = 0; page < 3; page++) {
      const response = db.listChannelMessagePage({ ...scope, query: 'long history', topLevelOnly: true, limit: 80, before });
      assert.equal(response.hasMore, page < 2);
      const first = response.messages[0];
      before = { createdAtMs: first.created_at_ms, messageId: first.message_id };
      seen.unshift(...response.messages.map(row => row.message_id));
    }
    assert.deepEqual(seen, batch.map(item => item.messageId));
  } finally {
    db.close();
    env.cleanup();
  }
});

test('M2: outgoing-files blocks secrets, empty/oversized files, enforces limits, and allows cached channel-attachments', () => {
  const env = makeTempEnv('gtd-out-files-');
  try {
    const workDir = path.join(env.dir, 'workspace');
    const pluginDataDir = path.join(env.dir, 'plugin-data');
    const pluginCacheDir = path.join(pluginDataDir, 'channel-attachments');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(pluginCacheDir, { recursive: true });

    const safeFile = path.join(workDir, 'notes.txt');
    fs.writeFileSync(safeFile, 'Build log looks healthy.\n');

    const cachedAtt = path.join(pluginCacheDir, 'slack_C1_F1_screenshot.png');
    fs.writeFileSync(cachedAtt, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const loadedSafe = readOutgoingFiles([safeFile, cachedAtt], {
      dataDir: pluginDataDir,
      attachmentCacheDir: pluginCacheDir,
    });
    assert.equal(loadedSafe.length, 2);
    assert.equal(loadedSafe[0].name, 'notes.txt');
    assert.equal(loadedSafe[1].name, 'slack_C1_F1_screenshot.png');

    // Secret filename refusal (.env, credentials.json, .ssh)
    const dotEnvPath = path.join(workDir, '.env.production');
    fs.writeFileSync(dotEnvPath, 'PORT=3000\n');
    assert.throws(
      () =>
        readOutgoingFiles([dotEnvPath], {
          dataDir: pluginDataDir,
          attachmentCacheDir: pluginCacheDir,
        }),
      /密钥或登录凭证/
    );

    const sshDir = path.join(workDir, '.ssh');
    fs.mkdirSync(sshDir, { recursive: true });
    const fakeKeyFile = path.join(sshDir, 'id_rsa');
    fs.writeFileSync(fakeKeyFile, 'dummy-key-material');
    assert.throws(
      () =>
        readOutgoingFiles([fakeKeyFile], {
          dataDir: pluginDataDir,
          attachmentCacheDir: pluginCacheDir,
        }),
      /密钥或登录凭证/
    );

    // Plugin data dir refusal (secrets.json outside channel-attachments/)
    const pluginSecret = path.join(pluginDataDir, 'channel-secrets.json');
    fs.writeFileSync(pluginSecret, '{"bot":"secret"}');
    assert.throws(
      () =>
        readOutgoingFiles([pluginSecret], {
          dataDir: pluginDataDir,
          attachmentCacheDir: pluginCacheDir,
        }),
      /密钥或登录凭证/
    );

    // Secret content refusal (constructed dynamically to avoid static token scanner false positives)
    const leakyTxt = path.join(workDir, 'debug.txt');
    const fakeSlack = ['xoxb', 'alpha', 'fake', 'secret', 'tokenvalue123456'].join('-');
    fs.writeFileSync(leakyTxt, `token=${fakeSlack}\n`);
    assert.throws(
      () =>
        readOutgoingFiles([leakyTxt], {
          dataDir: pluginDataDir,
          attachmentCacheDir: pluginCacheDir,
        }),
      /Slack Token/
    );

    const fakePem = path.join(workDir, 'cert.txt');
    fs.writeFileSync(fakePem, '-----BEGIN ' + 'RSA PRIVATE KEY-----\nabc\n');
    assert.throws(
      () =>
        readOutgoingFiles([fakePem], {
          dataDir: pluginDataDir,
          attachmentCacheDir: pluginCacheDir,
        }),
      /私钥/
    );

    // Empty file rejected
    const emptyFile = path.join(workDir, 'empty.txt');
    fs.writeFileSync(emptyFile, '');
    assert.throws(
      () =>
        readOutgoingFiles([emptyFile], {
          dataDir: pluginDataDir,
          attachmentCacheDir: pluginCacheDir,
        }),
      /空文件/
    );

    // Max count rejected
    const tooMany = Array.from({ length: MAX_OUTGOING_FILES + 1 }, () => safeFile);
    assert.throws(
      () =>
        readOutgoingFiles(tooMany, {
          dataDir: pluginDataDir,
          attachmentCacheDir: pluginCacheDir,
        }),
      /最多带 10 个附件/
    );

    // decodePanelFiles validation
    const decoded = decodePanelFiles([
      { name: 'hello.txt', data: 'data:text/plain;base64,' + Buffer.from('hi').toString('base64') },
    ]);
    assert.equal(decoded[0].name, 'hello.txt');
    assert.equal(decoded[0].bytes.toString('utf8'), 'hi');

    assert.throws(() => decodePanelFiles([{ name: 'zero.txt', data: '' }]), /空文件/);
    const bigB64 = Buffer.alloc(MAX_PANEL_BYTES + 8, 65).toString('base64');
    assert.throws(() => decodePanelFiles([{ name: 'big.bin', data: bigB64 }]), /超过 10 MB/);
    assert.equal(MAX_OUTGOING_BYTES, 50 * 1024 * 1024);

    assert.equal(lacksFileWriteScope(decoded, { slackError: 'missing_scope' }), true);
    assert.equal(lacksFileWriteScope([], { slackError: 'missing_scope' }), false);
  } finally {
    env.cleanup();
  }
});

test('M3: slackAdapter.sendMessage supports Slack v2 file upload (form-encoded slot, raw bytes POST, completeUploadExternal, poll)', async () => {
  assert.ok(SLACK_BOT_SCOPES.includes('files:write'));
  assert.ok(SLACK_SCOPE_USES.some(([, scopes]) => scopes.includes('files:write')));

  const calls = [];
  let filesInfoCount = 0;

  const mockFetch = async (url, init) => {
    const urlStr = String(url);
    calls.push({ url: urlStr, method: init?.method, headers: init?.headers, body: init?.body });

    if (urlStr.endsWith('/files.getUploadURLExternal')) {
      assert.equal(init.headers['Content-Type'], 'application/x-www-form-urlencoded; charset=utf-8');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          file_id: 'F_UP_1',
          upload_url: 'https://files.slack.com/upload/v1/abc123',
        }),
      };
    }

    if (urlStr === 'https://files.slack.com/upload/v1/abc123') {
      assert.equal(init.method, 'POST');
      assert.equal(init.headers.Authorization, undefined);
      assert.equal(Buffer.isBuffer(init.body), true);
      return { ok: true, status: 200, text: async () => 'OK' };
    }

    if (urlStr.endsWith('/files.completeUploadExternal')) {
      const payload = JSON.parse(String(init.body));
      assert.equal(payload.channel_id, 'C_ENG');
      assert.equal(payload.thread_ts, '1700.001');
      assert.match(payload.initial_comment, /See attached/);
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }

    if (urlStr.includes('/files.info')) {
      filesInfoCount += 1;
      if (filesInfoCount === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, file: { id: 'F_UP_1', name: 'report.png', shares: {} } }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          file: {
            id: 'F_UP_1',
            name: 'report.png',
            title: 'report.png',
            mimetype: 'image/png',
            filetype: 'png',
            size: 4,
            url_private_download: 'https://files.slack.com/files-pri/T1-F_UP_1/download/report.png',
            shares: {
              private: {
                C_ENG: [{ ts: '1700.099' }],
              },
            },
          },
        }),
      };
    }

    throw new Error(`Unexpected fetch URL: ${urlStr}`);
  };

  const res = await slackAdapter.sendMessage(
    { botToken: 'xoxb-mock-att-token' },
    {
      channelId: 'C_ENG',
      text: 'See attached',
      threadId: '1700.001',
      files: [{ name: 'report.png', bytes: Buffer.from([1, 2, 3, 4]) }],
      pollDelaysMs: [0, 1],
      sleepFn: async () => {},
      fetchFn: mockFetch,
    }
  );

  assert.equal(res.ok, true);
  assert.equal(res.pending, false);
  assert.equal(res.messageId, '1700.099');
  assert.equal(res.threadId, '1700.001');
  assert.equal(res.attachments.length, 1);
  assert.equal(res.attachments[0].id, 'F_UP_1');
  assert.equal(res.attachments[0].isImage, true);
  assert.equal(calls.length, 5);

  // Pending fallback when Slack does not populate shares yet
  const pendingRes = await slackAdapter.sendMessage(
    { botToken: 'xoxb-mock-att-token' },
    {
      channelId: 'C_ENG',
      text: '',
      files: [{ name: 'clip.txt', bytes: Buffer.from('hello') }],
      pollDelaysMs: [0],
      sleepFn: async () => {},
      fetchFn: async (url) => {
        const s = String(url);
        if (s.endsWith('/files.getUploadURLExternal')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, file_id: 'F_PEND', upload_url: 'https://files.slack.com/upload/v1/pend' }),
          };
        }
        if (s.startsWith('https://files.slack.com/upload/')) {
          return { ok: true, status: 200, text: async () => 'OK' };
        }
        if (s.endsWith('/files.completeUploadExternal')) {
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        if (s.includes('/files.info')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, file: { id: 'F_PEND', shares: {} } }) };
        }
        throw new Error(`Unexpected: ${s}`);
      },
    }
  );
  assert.equal(pendingRes.ok, true);
  assert.equal(pendingRes.pending, true);
  assert.equal(pendingRes.messageId, '');

  // Friendly upload error mapping
  await assert.rejects(
    slackAdapter.sendMessage(
      { botToken: 'xoxb-mock-att-token' },
      {
        channelId: 'C_ENG',
        text: '',
        files: [{ name: 'x.txt', bytes: Buffer.from('x') }],
        fetchFn: async () => ({
          ok: true,
          status: 200,
          json: async () => ({ ok: false, error: 'file_uploads_disabled' }),
        }),
      }
    ),
    /这个工作区关闭了上传文件/
  );
});

test('M4: sendControlChannelMessage persists attachments + anchors and readControlChannelHistory forwards db & accountId', async () => {
  const env = makeTempEnv('gtd-engine-att-');
  const cfg = makeControlSetup(env);
  const db = new DispatchDb(env.dbPath);

  try {
    db.upsertChannelUsers('acct-ctrl', [
      { id: 'U_ALICE', name: 'alice', display_name: 'Alice Chen', real_name: 'Alice Chen', is_bot: false },
    ]);

    const seenFetchAccountIds = [];
    await readControlChannelHistory(db, cfg, {
      subscriptionId: 'sub:acme__app:control',
      channelId: 'C_ENG',
      refresh: true,
      secretsPath: env.secretsPath,
      fetchFn: async (url) => {
        const s = String(url);
        if (s.includes('/conversations.history')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              messages: [{ ts: '1700.010', user: 'U_ALICE', text: 'Ping <@U_ALICE>' }],
            }),
          };
        }
        if (s.includes('/users.info')) {
          seenFetchAccountIds.push(s);
          return { ok: true, status: 200, json: async () => ({ ok: false, error: 'user_not_found' }) };
        }
        throw new Error(`Unexpected fetch: ${s}`);
      },
    });
    // Because db + accountId were passed, U_ALICE resolved from SQLite without hitting users.info!
    assert.equal(seenFetchAccountIds.length, 0);
    const cachedAfterRead = db.listChannelMessages({
      subscriptionId: 'sub:acme__app:control',
      channelId: 'C_ENG',
      topLevelOnly: true,
    });
    assert.equal(cachedAfterRead[0].sender_name, 'Alice Chen');

    const res = await sendControlChannelMessage(db, cfg, {
      subscriptionId: 'sub:acme__app:control',
      text: 'Attached build proof',
      repo: 'acme/app',
      issueNumber: 42,
      files: [{ name: 'proof.png', bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]) }],
      pollDelaysMs: [0],
      sleepFn: async () => {},
      secretsPath: env.secretsPath,
      fetchFn: async (url) => {
        const s = String(url);
        if (s.endsWith('/files.getUploadURLExternal')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, file_id: 'F_PROOF', upload_url: 'https://files.slack.com/upload/v1/proof' }),
          };
        }
        if (s.startsWith('https://files.slack.com/upload/')) {
          return { ok: true, status: 200, text: async () => 'OK' };
        }
        if (s.endsWith('/files.completeUploadExternal')) {
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        if (s.includes('/files.info')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              file: {
                id: 'F_PROOF',
                name: 'proof.png',
                mimetype: 'image/png',
                size: 4,
                shares: { private: { C_ENG: [{ ts: '1700.050' }] } },
              },
            }),
          };
        }
        throw new Error(`Unexpected: ${s}`);
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.messageId, '1700.050');
    assert.equal(res.attachments.length, 1);

    const stored = db.listChannelMessages({
      subscriptionId: 'sub:acme__app:control',
      channelId: 'C_ENG',
    });
    const outMsg = stored.find((m) => m.message_id === '1700.050');
    assert.ok(outMsg);
    assert.equal(outMsg.attachments.length, 1);
    assert.equal(outMsg.attachments[0].id, 'F_PROOF');

    const anchor = db.getTaskChannelThread({ scopeKey: 'github.com|default|acme/app', repo: 'acme/app', number: 42 });
    assert.equal(anchor?.thread_id, '1700.050');
  } finally {
    db.close();
    env.cleanup();
  }
});

test('M5: stdio MCP exposes ui_channel_* message/attachment tools, enforces scopes, redacts downloadUrl, and skips real browser on autoOpenBrowser under test flag', async () => {
  const env = makeTempEnv('gtd-mcp-msg-ui-');
  const cfg = makeControlSetup(env, {
    scopes: ['channels:read', 'channels:history', 'chat:write', 'files:read', 'users:read'], // deliberately omit files:write
  });
  saveConfig(cfg, env.cfgPath);

  const db = new DispatchDb(env.dbPath);
  db.upsertRepoItem({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 7,
    kind: 'issue',
    title: 'Fix login redirect',
    body: '',
    state: 'open',
    is_draft: false,
    is_merged: false,
    author_login: 'alice',
    html_url: 'https://github.com/acme/app/issues/7',
    labels: ['stage:spec'],
    updated_at_iso: new Date().toISOString(),
    updated_at_ms: Date.now(),
  });
  db.upsertChannelUsers('acct-ctrl', [
    { id: 'U_ALICE', name: 'alice', display_name: 'Alice', real_name: 'Alice', is_bot: false },
  ]);
  db.upsertChannelMessages('sub:acme__app:control', 'slack', 'C_ENG', [
    {
      messageId: '1700.100',
      threadId: '',
      senderId: 'U_ALICE',
      senderName: 'Alice',
      text: 'Screenshot attached for issue #7',
      attachments: [
        {
          id: 'F_IMG_1',
          name: 'bug.png',
          mimeType: 'image/png',
          filetype: 'png',
          size: 4,
          isImage: true,
          downloadUrl: 'https://files.slack.com/files-pri/T1-F_IMG_1/download/bug.png',
        },
      ],
      createdAtMs: 1700100000,
    },
    {
      messageId: '1700.101',
      threadId: '1700.100',
      senderId: 'U_BOT',
      senderName: 'control-bot',
      botId: 'B_BOT',
      isBot: true,
      direction: 'outbound',
      text: 'Investigating #7',
      createdAtMs: 1700101000,
    },
  ]);
  db.upsertTaskChannelThread({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 7,
    subscriptionId: 'sub:acme__app:control',
    provider: 'slack',
    channelId: 'C_ENG',
    threadId: '1700.100',
  });
  db.enqueueChannelInbox({
    eventKey: 'ch:slack:C_ENG:1700.100',
    subscriptionId: 'sub:acme__app:control',
    provider: 'slack',
    channelId: 'C_ENG',
    messageId: '1700.100',
    threadId: '',
    senderId: 'U_ALICE',
    senderName: 'Alice',
    textPreview: 'Screenshot attached for issue #7',
    matchedReason: 'mention',
  });
  db.close();

  const preloadPath = path.join(env.dir, 'mock-mcp-fetch.mjs');
  fs.writeFileSync(
    preloadPath,
    `
    globalThis.fetch = async (url, init) => {
      const s = String(url);
      if (s.endsWith('/auth.test')) {
        // This legacy bot has no workspaceId. Its own token identifies the team.
        return Response.json({ ok: true, user_id: 'U_MOCK_BOT', team_id: 'T1' });
      }
      if (s.includes('/files.info')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            file: {
              id: 'F_IMG_1',
              name: 'bug.png',
              mimetype: 'image/png',
              filetype: 'png',
              size: 4,
              url_private_download: 'https://files.slack.com/files-pri/T1-F_IMG_1/download/bug.png',
            },
          }),
        };
      }
      if (s.startsWith('https://files.slack.com/files-pri/')) {
        const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
        return new Response(bytes, {
          status: 200,
          headers: { 'content-type': 'image/png', 'content-length': '4' },
        });
      }
      if (s.endsWith('/files.getUploadURLExternal')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: false, error: 'missing_scope', needed: 'files:write' }),
        };
      }
      if (s.endsWith('/chat.postMessage')) {
        const body = JSON.parse(String(init?.body || '{}'));
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            channel: body.channel,
            ts: '1700.200',
          }),
        };
      }
      if (s.endsWith('/tooling.tokens.rotate')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            token: 'xoxe-mock-cfg',
            refresh_token: 'xoxe-mock-ref',
            team_id: 'T1',
            user_id: 'U1',
            exp: Math.floor((Date.now() + 3600_000) / 1000),
          }),
        };
      }
      if (s.endsWith('/apps.manifest.create')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            app_id: 'A_AUTO_BROWSER_1',
            credentials: { client_id: 'C1', client_secret: 'S1' },
          }),
        };
      }
      if (s.endsWith('/apps.manifest.export')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            manifest: {
              display_information: { name: 'Control' },
              oauth_config: {
                redirect_urls: [],
                scopes: { bot: ['channels:read', 'chat:write'] },
              },
            },
          }),
        };
      }
      if (s.endsWith('/apps.manifest.update')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true }),
        };
      }
      throw new Error('Unexpected fetch in MCP UI test: ' + s);
    };
    `
  );

  const client = startMcpStdioClient({ dataDir: env.dir, preloadPath });
  try {
    await client.init();

    const toolsRes = await client.rpc(2, 'tools/list');
    const tools = toolsRes.result?.tools || [];
    const names = tools.map((t) => t.name);
    assert.deepEqual(
      [...names].sort(),
      ['open_task_dispatch', 'ui_action', 'ui_channel_action', 'ui_get_state', 'window_handshake']
    );

    const openDef = tools.find((t) => t.name === 'open_task_dispatch');
    assert.equal(openDef?.annotations?.readOnlyHint, true, 'open_task_dispatch should expose readOnlyHint: true');
    const handshakeDef = tools.find((t) => t.name === 'window_handshake');
    assert.equal(handshakeDef?.annotations?.idempotentHint, true, 'window_handshake should expose idempotentHint: true');
    assert.equal(handshakeDef?.annotations?.readOnlyHint, false, 'window_handshake should expose readOnlyHint: false');
    assert.equal(handshakeDef?.annotations?.destructiveHint, false, 'window_handshake should expose destructiveHint: false');
    for (const uiTool of ['ui_get_state', 'ui_action', 'ui_channel_action']) {
      const def = tools.find((t) => t.name === uiTool);
      assert.equal(def?._meta?.ui?.visibility?.includes('app'), true, `${uiTool} must be app-only`);
    }

    // ui_get_state includes taskChannelThreads
    const stateRes = await client.rpc(3, 'tools/call', { name: 'ui_get_state', arguments: {} });
    const uiState = stateRes.result?.structuredContent;
    assert.equal(uiState.taskChannelThreads?.length, 1);
    assert.equal(uiState.taskChannelThreads[0].number, 7);
    const deskState = await client.rpc(80, 'tools/call', {
      name: 'ui_get_state', arguments: { conversationId: 'conv-control-msg' },
    });
    const preview = deskState.result.structuredContent.channelPreview;
    assert.equal(preview.channelId, 'C_ENG');
    assert.equal(preview.subscriptionId, 'sub:acme__app:control');
    assert.equal(preview.isReply, true);
    assert.equal(preview.text, 'Investigating #7');
    assert.doesNotMatch(JSON.stringify(preview), /downloadUrl|raw_json|attachments|files\.slack/);
    const unknown = await client.rpc(81, 'tools/call', {
      name: 'ui_get_state', arguments: { conversationId: 'conv-unbound' },
    });
    assert.equal(unknown.result.structuredContent.channelPreview, null);
    const history = async (id, before) => (await client.rpc(id, 'tools/call', {
      name: 'ui_channel_action',
      arguments: { action: 'ui_channel_list_messages', params: {
        subscriptionId: preview.subscriptionId, threadId: '1700.100', refresh: false, limit: 1, before,
      } },
    })).result.structuredContent;
    const newest = await history(82);
    assert.equal(newest.hasMore, true);
    const reply = newest.messages[0];
    assert.equal(reply.message_id, '1700.101');
    const older = await history(83, { createdAtMs: reply.created_at_ms, messageId: reply.message_id });
    assert.equal(older.hasMore, false);
    assert.deepEqual(older.messages.map(row => row.message_id), ['1700.100']);

    // ui_channel_list_messages enriches top-level message and strips downloadUrl
    const listRes = await client.rpc(4, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_list_messages',
        params: { subscriptionId: 'sub:acme__app:control', refresh: false },
      },
    });
    const listPayload = listRes.result?.structuredContent;
    assert.equal(listPayload.messages.length, 1);
    const parentMsg = listPayload.messages[0];
    assert.equal(parentMsg.message_id, '1700.100');
    assert.equal(parentMsg.replyCount, 1);
    assert.equal(parentMsg.linkedTask?.number, 7);
    assert.equal(parentMsg.inboxStatus, 'pending');
    assert.equal(parentMsg.attachments.length, 1);
    assert.equal(parentMsg.attachments[0].downloadUrl, undefined);
    assert.equal(listPayload.knownUsers.length, 2);
    assert.ok(listPayload.knownUsers.some((u) => u.id === 'U_ALICE'));
    assert.ok(
      listPayload.knownUsers.some((u) => u.id === 'U_BOT' && u.isSelfBot && u.botId === 'B_BOT')
    );
    assert.ok(listPayload.scopeGap?.missing?.includes('files:write'));

    // ui_channel_read_attachment downloads & returns dataUrl + localPath
    const attRes = await client.rpc(5, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_read_attachment',
        params: { subscriptionId: 'sub:acme__app:control', fileId: 'F_IMG_1', channelId: 'C_ENG' },
      },
    });
    const attPayload = attRes.result?.structuredContent;
    assert.equal(attPayload.ok, true);
    assert.equal(attPayload.inlineImage, true);
    assert.ok(attPayload.dataUrl.startsWith('data:image/png;base64,'));
    assert.ok(fs.existsSync(attPayload.localPath));

    // ui_channel_send_message returns missingScope: true when files:write is missing
    const missRes = await client.rpc(6, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_send_message',
        params: {
          subscriptionId: 'sub:acme__app:control',
          channelId: 'C_ENG',
          text: 'Uploading screenshot',
          files: [{ name: 'pic.png', data: Buffer.from([1, 2, 3]).toString('base64') }],
        },
      },
    });
    const missPayload = missRes.result?.structuredContent;
    assert.equal(missPayload.ok, false);
    assert.equal(missPayload.missingScope, true);
    assert.equal(missPayload.neededScope, 'files:write');

    // Text-only ui_channel_send_message succeeds
    const sendTextRes = await client.rpc(7, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_send_message',
        params: {
          subscriptionId: 'sub:acme__app:control',
          channelId: 'C_ENG',
          threadId: '1700.100',
          text: 'Hello @Alice',
        },
      },
    });
    assert.equal(sendTextRes.result?.structuredContent?.ok, true);
    assert.equal(sendTextRes.result?.structuredContent?.sent?.messageId, '1700.200');

    // CLI channel send refuses secret filePaths
    const envSecretPath = path.join(env.dir, '.env');
    fs.writeFileSync(envSecretPath, 'SECRET=1');
    const binPath = path.join(PROJECT_ROOT, 'bin', 'dispatch.mjs');
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [binPath, 'channel', 'send', '--sub', 'sub:acme__app:control', '--text', 'should fail', '--file', envSecretPath],
          { env: { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: env.dir }, encoding: 'utf8', stdio: 'pipe' }
        ),
      /status 1|secret|sensitive|\.env/i
    );

    // Save factory & create bot with autoOpenBrowser: true respects GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN=1
    await client.rpc(9, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_save_app_factory',
        params: { provider: 'slack', configRefreshToken: 'xoxe-mock-ref' },
      },
    });
    const autoBotRes = await client.rpc(10, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_slack_app',
        params: { botName: 'ControlAuto', socketMode: false, autoOpenBrowser: true },
      },
    });
    const autoBotPayload = autoBotRes.result?.structuredContent;
    assert.equal(autoBotPayload.mode, 'oauth');
    assert.equal(autoBotPayload.browserOpened, false);
    assert.ok(autoBotPayload.oauthStatus?.authorizeUrl);
    assert.equal(new URL(autoBotPayload.oauthStatus.authorizeUrl).searchParams.get('team'), 'T1');
    // Cancel previous OAuth then test ui_channel_upgrade_slack_scopes with autoOpenBrowser: true
    await client.rpc(11, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_oauth_status',
        params: { action: 'cancel' },
      },
    });
    const upgradeBrowserRes = await client.rpc(12, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_upgrade_slack_scopes',
        params: { accountId: 'acct-ctrl', autoOpenBrowser: true },
      },
    });
    const upgradePayload = upgradeBrowserRes.result?.structuredContent;
    assert.equal(upgradePayload.browserOpened, false);
    assert.ok(upgradePayload.installPageUrl.includes('A_MSG_01'));
  } finally {
    await client.close();
    env.cleanup();
  }
});
