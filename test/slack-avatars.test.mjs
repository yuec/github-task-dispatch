import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  AVATAR_MAX_BYTES,
  fetchSlackAvatarDataUrl,
  fetchSlackBotAvatarUrl,
  getAvatarCacheDir,
  isAllowedSlackAvatarUrl,
  normalizeSlackUser,
  readCachedAvatarDataUrl,
  setChannelSecret,
} from '../src/shared/channels/index.mjs';
import {
  createDefaultConfig,
  loadConfig,
  saveConfig,
  upsertChannelAccount,
} from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

// Valid 1x1 transparent PNG bytes for avatar cache tests.
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const SAMPLE_PNG_BUFFER = Buffer.from(SAMPLE_PNG_BASE64, 'base64');

function makeTempEnv(prefix = 'gtd-slack-avatars-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const cfgPath = path.join(dir, 'config.json');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  return {
    dir,
    dbPath,
    cfgPath,
    secretsPath,
    cleanup: () => {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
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
      GTD_NO_SIDECAR_AUTOSTART: '1',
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

test('isAllowedSlackAvatarUrl permits Slack CDN hosts and blocks unsafe URLs', () => {
  assert.equal(isAllowedSlackAvatarUrl('https://avatars.slack-edge.com/2026-01-01/mock_72.png'), true);
  assert.equal(isAllowedSlackAvatarUrl('https://ca.slack-edge.com/T001-U001-mock-72'), true);
  assert.equal(isAllowedSlackAvatarUrl('https://secure.gravatar.com/avatar/mockhash?s=72&d=identicon'), true);

  assert.equal(isAllowedSlackAvatarUrl('http://avatars.slack-edge.com/mock.png'), false);
  assert.equal(isAllowedSlackAvatarUrl('https://user:pass@avatars.slack-edge.com/mock.png'), false);
  assert.equal(isAllowedSlackAvatarUrl('https://127.0.0.1/avatar.png'), false);
  assert.equal(isAllowedSlackAvatarUrl('https://169.254.169.254/latest/meta-data/'), false);
  assert.equal(isAllowedSlackAvatarUrl('https://evil.example.com/avatar.png'), false);
  assert.equal(isAllowedSlackAvatarUrl('https://i0.wp.com/evil.png'), false);
  assert.equal(isAllowedSlackAvatarUrl('https://i0.wp.com/a.slack-edge.com/df10d/ava.png'), false);
  assert.equal(isAllowedSlackAvatarUrl('javascript:alert(1)'), false);
  assert.equal(isAllowedSlackAvatarUrl(`data:image/png;base64,${SAMPLE_PNG_BASE64}`), false);
  assert.equal(isAllowedSlackAvatarUrl(''), false);
});

test('fetchSlackAvatarDataUrl caches PNG on disk (0o600), hits cache, and enforces content/size/redirect safety', async () => {
  const env = makeTempEnv('gtd-avatar-cache-');
  try {
    const url = 'https://avatars.slack-edge.com/2026-01-01/ctrl_bot_72.png';
    let fetchCount = 0;
    const mockFetch = async () => {
      fetchCount += 1;
      return new Response(SAMPLE_PNG_BUFFER, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    };

    const dataUrl = await fetchSlackAvatarDataUrl(url, { dataDir: env.dir, fetchFn: mockFetch });
    assert.ok(dataUrl);
    assert.match(dataUrl, /^data:image\/png;base64,/);
    assert.equal(fetchCount, 1);

    const decoded = Buffer.from(dataUrl.split(',')[1], 'base64');
    assert.deepEqual(decoded, SAMPLE_PNG_BUFFER);

    const cacheDir = getAvatarCacheDir(env.dir);
    const cachedFiles = fs.readdirSync(cacheDir).filter((f) => !f.startsWith('tmp'));
    assert.equal(cachedFiles.length, 1);
    if (process.platform !== 'win32') {
      const mode = fs.statSync(path.join(cacheDir, cachedFiles[0])).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    const fromDisk = readCachedAvatarDataUrl(url, { dataDir: env.dir });
    assert.equal(fromDisk, dataUrl);

    const cachedSecond = await fetchSlackAvatarDataUrl(url, {
      dataDir: env.dir,
      fetchFn: async () => {
        throw new Error('should not refetch cached avatar');
      },
    });
    assert.equal(cachedSecond, dataUrl);

    // Reject HTML content type.
    const htmlRes = await fetchSlackAvatarDataUrl('https://avatars.slack-edge.com/2026-01-01/not_image.png', {
      dataDir: env.dir,
      fetchFn: async () =>
        new Response('<html>nope</html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    });
    assert.ok(!htmlRes);

    // Reject oversized body > AVATAR_MAX_BYTES.
    const oversizedUrl = 'https://avatars.slack-edge.com/2026-01-01/huge.png';
    const oversizedRes = await fetchSlackAvatarDataUrl(oversizedUrl, {
      dataDir: env.dir,
      fetchFn: async () =>
        new Response(Buffer.alloc(AVATAR_MAX_BYTES + 128, 0x41), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
    });
    assert.ok(!oversizedRes);

    // Allow safe redirect to ca.slack-edge.com.
    const redirectGoodUrl = 'https://avatars.slack-edge.com/2026-01-01/redirect_ok.png';
    const redirected = await fetchSlackAvatarDataUrl(redirectGoodUrl, {
      dataDir: env.dir,
      fetchFn: async (target) => {
        if (String(target) === redirectGoodUrl) {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://ca.slack-edge.com/T001-U002-avatar-72' },
          });
        }
        return new Response(SAMPLE_PNG_BUFFER, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      },
    });
    assert.match(String(redirected || ''), /^data:image\/png;base64,/);

    // Reject redirect to untrusted domain or internal IP.
    let touchedEvil = false;
    const redirectBadUrl = 'https://avatars.slack-edge.com/2026-01-01/redirect_bad.png';
    const blocked = await fetchSlackAvatarDataUrl(redirectBadUrl, {
      dataDir: env.dir,
      fetchFn: async (target) => {
        if (String(target) === redirectBadUrl) {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://evil.example.com/steal.png' },
          });
        }
        touchedEvil = true;
        return new Response(SAMPLE_PNG_BUFFER, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      },
    });
    assert.ok(!blocked);
    assert.equal(touchedEvil, false);
  } finally {
    env.cleanup();
  }
});

test('fetchSlackAvatarDataUrl unwraps Gravatar 302 through WordPress Photon safely without widening allowlist', async () => {
  const env = makeTempEnv('gtd-avatar-gravatar-');
  try {
    // 1. Gravatar with d= fallback URL redirecting 302 -> i0.wp.com unwraps to d= direct URL and caches (0o600).
    const fallbackDirectUrl = 'https://a.slack-edge.com/df10d/img/avatars/ava_0001-72.png';
    const gravatarWithD = `https://secure.gravatar.com/avatar/mockuserhash?s=72&d=${encodeURIComponent(fallbackDirectUrl)}`;
    const visitedWithD = [];
    const dataUrlWithD = await fetchSlackAvatarDataUrl(gravatarWithD, {
      dataDir: env.dir,
      fetchFn: async (target) => {
        const u = String(target);
        visitedWithD.push(u);
        if (u === gravatarWithD) {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://i0.wp.com/a.slack-edge.com/df10d/img/avatars/ava_0001-72.png?ssl=1' },
          });
        }
        if (u === fallbackDirectUrl) {
          return new Response(SAMPLE_PNG_BUFFER, {
            status: 200,
            headers: { 'content-type': 'image/png' },
          });
        }
        throw new Error(`Unexpected fetch target: ${u}`);
      },
    });
    assert.match(String(dataUrlWithD || ''), /^data:image\/png;base64,/);
    assert.deepEqual(visitedWithD, [gravatarWithD, fallbackDirectUrl]);
    assert.equal(readCachedAvatarDataUrl(gravatarWithD, { dataDir: env.dir }), dataUrlWithD);

    const cacheDir = getAvatarCacheDir(env.dir);
    const cachedFiles = fs.readdirSync(cacheDir).filter((f) => !f.startsWith('tmp'));
    assert.equal(cachedFiles.length, 1);
    if (process.platform !== 'win32') {
      const mode = fs.statSync(path.join(cacheDir, cachedFiles[0])).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    // 2. Gravatar without d= param redirecting 302 -> i[0-3].wp.com/<slack-edge-host>/<path> unwraps to https://<host>/<path>.
    const gravatarNoD = 'https://secure.gravatar.com/avatar/nodparamhash?s=72';
    const expectedDirectNoD = 'https://a.slack-edge.com/df10d/img/avatars/ava_0002-72.png?ssl=1';
    const visitedNoD = [];
    const dataUrlNoD = await fetchSlackAvatarDataUrl(gravatarNoD, {
      dataDir: env.dir,
      fetchFn: async (target) => {
        const u = String(target);
        visitedNoD.push(u);
        if (u === gravatarNoD) {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://i2.wp.com/a.slack-edge.com/df10d/img/avatars/ava_0002-72.png?ssl=1' },
          });
        }
        if (u === expectedDirectNoD) {
          return new Response(SAMPLE_PNG_BUFFER, {
            status: 200,
            headers: { 'content-type': 'image/png' },
          });
        }
        throw new Error(`Unexpected fetch target: ${u}`);
      },
    });
    assert.match(String(dataUrlNoD || ''), /^data:image\/png;base64,/);
    assert.deepEqual(visitedNoD, [gravatarNoD, expectedDirectNoD]);

    // 3. Direct custom Gravatar returning 200 image/* keeps working without redirects.
    const customGravatar = 'https://secure.gravatar.com/avatar/customhash?s=72&d=identicon';
    const customRes = await fetchSlackAvatarDataUrl(customGravatar, {
      dataDir: env.dir,
      fetchFn: async (target) => {
        assert.equal(String(target), customGravatar);
        return new Response(SAMPLE_PNG_BUFFER, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      },
    });
    assert.match(String(customRes || ''), /^data:image\/png;base64,/);

    // 4. Reject i0.wp.com/evil.example.com/... and d=https://evil.example.com/... and internal IPs.
    const blockedCases = [
      {
        url: 'https://secure.gravatar.com/avatar/evil1?s=72',
        location: 'https://i0.wp.com/evil.example.com/steal.png',
      },
      {
        url: `https://secure.gravatar.com/avatar/evil2?s=72&d=${encodeURIComponent('https://evil.example.com/steal.png')}`,
        location: 'https://i0.wp.com/evil.example.com/steal.png',
      },
      {
        url: `https://secure.gravatar.com/avatar/evil3?s=72&d=${encodeURIComponent('https://evil.example.com/steal.png')}`,
        location: 'https://evil.example.com/steal.png',
      },
      {
        url: 'https://secure.gravatar.com/avatar/evil4?s=72',
        location: 'https://i0.wp.com/169.254.169.254/latest/meta-data/',
      },
      {
        url: 'https://secure.gravatar.com/avatar/evil5?s=72',
        location: 'https://i0.wp.com/a.slack-edge.com@evil.example.com/steal.png',
      },
      {
        url: 'https://avatars.slack-edge.com/2026-01-01/non_gravatar_photon.png',
        location: 'https://i0.wp.com/a.slack-edge.com/df10d/ava.png',
      },
    ];
    for (const c of blockedCases) {
      let extraFetch = false;
      const res = await fetchSlackAvatarDataUrl(c.url, {
        dataDir: env.dir,
        fetchFn: async (target) => {
          if (String(target) === c.url) {
            return new Response(null, { status: 302, headers: { location: c.location } });
          }
          extraFetch = true;
          return new Response(SAMPLE_PNG_BUFFER, {
            status: 200,
            headers: { 'content-type': 'image/png' },
          });
        },
      });
      assert.equal(res, '', `Expected blocked result for ${c.url} -> ${c.location}`);
      assert.equal(extraFetch, false, `Must not fetch disallowed redirect target for ${c.location}`);
    }
  } finally {
    env.cleanup();
  }
});

test('normalizeSlackUser extracts avatar_url and DispatchDb migrates legacy channel_users without overwriting avatars', () => {
  const env = makeTempEnv('gtd-avatar-db-');
  try {
    // Seed a legacy SQLite DB missing channel_users.avatar_url.
    const legacy = new DatabaseSync(env.dbPath);
    legacy.exec(`
      CREATE TABLE channel_users (
        account_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        name TEXT DEFAULT '',
        display_name TEXT DEFAULT '',
        real_name TEXT DEFAULT '',
        is_bot INTEGER DEFAULT 0,
        updated_at INTEGER DEFAULT 0,
        PRIMARY KEY (account_id, user_id)
      );
      INSERT INTO channel_users (account_id, user_id, name, display_name, real_name, is_bot, updated_at)
      VALUES ('acct-1', 'U_LEGACY', 'legacy', 'Legacy', 'Legacy User', 0, 1000);
    `);
    legacy.close();

    const db = new DispatchDb(env.dbPath);
    try {
      const cols = db.conn.prepare('PRAGMA table_info(channel_users)').all().map((c) => c.name);
      assert.ok(cols.includes('avatar_url'));
      assert.ok(cols.includes('bot_id'));

      const legacyRow = db.getChannelUser('acct-1', 'U_LEGACY');
      assert.equal(legacyRow.user_id, 'U_LEGACY');
      assert.equal(legacyRow.avatar_url, '');
      assert.equal(legacyRow.bot_id, '');

      const alice = normalizeSlackUser({
        id: 'U_ALICE',
        name: 'alice',
        real_name: 'Alice',
        profile: {
          display_name: 'Alice Chen',
          image_72: 'https://avatars.slack-edge.com/2026/alice_72.png',
        },
        is_bot: false,
      });
      assert.equal(alice.avatar_url, 'https://avatars.slack-edge.com/2026/alice_72.png');
      assert.equal(alice.bot_id, '');

      const helperBot = normalizeSlackUser({
        id: 'U_HELPER_BOT',
        name: 'helper',
        profile: {
          display_name: 'Helper',
          bot_id: 'B_HELPER_99',
          image_72: 'https://avatars.slack-edge.com/2026/helper_72.png',
        },
        is_bot: true,
      });
      assert.equal(helperBot.bot_id, 'B_HELPER_99');

      db.upsertChannelUsers('acct-1', [alice, helperBot], 2000);
      assert.equal(db.getChannelUser('acct-1', 'U_ALICE').avatar_url, 'https://avatars.slack-edge.com/2026/alice_72.png');
      assert.equal(db.getChannelUser('acct-1', 'U_HELPER_BOT').bot_id, 'B_HELPER_99');

      const listed = db.listChannelUsers('acct-1', { includeBots: true });
      const foundAlice = listed.find((u) => u.user_id === 'U_ALICE');
      const foundBot = listed.find((u) => u.user_id === 'U_HELPER_BOT');
      assert.equal(foundAlice?.avatar_url, 'https://avatars.slack-edge.com/2026/alice_72.png');
      assert.equal(foundBot?.bot_id, 'B_HELPER_99');

      // Re-upserting with empty avatar_url/bot_id must preserve stored values.
      db.upsertChannelUsers(
        'acct-1',
        [
          { id: 'U_ALICE', name: 'alice', display_name: 'Alice Chen', real_name: 'Alice', avatar_url: '', is_bot: false },
          { id: 'U_HELPER_BOT', name: 'helper', display_name: 'Helper', bot_id: '', is_bot: true },
        ],
        3000
      );
      assert.equal(db.getChannelUser('acct-1', 'U_ALICE').avatar_url, 'https://avatars.slack-edge.com/2026/alice_72.png');
      assert.equal(db.getChannelUser('acct-1', 'U_HELPER_BOT').bot_id, 'B_HELPER_99');
    } finally {
      db.close();
    }

    // Verify config avatarUrl round-trip.
    let cfg = createDefaultConfig();
    cfg = upsertChannelAccount(cfg, {
      id: 'acct-1',
      provider: 'slack',
      label: 'Test Slack',
      accountId: 'U_BOT',
      botId: 'B_BOT',
      appId: 'A_APP_01',
      accountName: 'ctrl-bot',
      avatarUrl: 'https://avatars.slack-edge.com/2026/bot_72.png',
    }).config;
    saveConfig(cfg, env.cfgPath);
    const reloaded = loadConfig(env.cfgPath);
    assert.equal(reloaded.channelAccounts[0].avatarUrl, 'https://avatars.slack-edge.com/2026/bot_72.png');
    assert.equal(reloaded.channelAccounts[0].botId, 'B_BOT');
  } finally {
    env.cleanup();
  }
});

test('fetchSlackBotAvatarUrl uses bots.info icons and falls back to users.info safely', async () => {
  const fromBotsInfo = await fetchSlackBotAvatarUrl({
    botToken: 'xoxb-mock-avatar-token',
    botId: 'B_CTRL',
    userId: 'U_BOT',
    fetchFn: async (url) => {
      if (String(url).includes('/bots.info')) {
        return new Response(
          JSON.stringify({
            ok: true,
            bot: {
              id: 'B_CTRL',
              user_id: 'U_BOT',
              icons: { image_72: 'https://avatars.slack-edge.com/2026/bot_direct_72.png' },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected call: ${url}`);
    },
  });
  assert.equal(fromBotsInfo, 'https://avatars.slack-edge.com/2026/bot_direct_72.png');

  const fromUsersFallback = await fetchSlackBotAvatarUrl({
    botToken: 'xoxb-mock-avatar-token',
    botId: 'B_CTRL',
    userId: 'U_BOT',
    fetchFn: async (url) => {
      if (String(url).includes('/bots.info')) {
        return new Response(JSON.stringify({ ok: true, bot: { id: 'B_CTRL', user_id: 'U_BOT', icons: {} } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (String(url).includes('/users.info')) {
        return new Response(
          JSON.stringify({
            ok: true,
            user: {
              id: 'U_BOT',
              profile: { image_72: 'https://avatars.slack-edge.com/2026/bot_user_72.png' },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected call: ${url}`);
    },
  });
  assert.equal(fromUsersFallback, 'https://avatars.slack-edge.com/2026/bot_user_72.png');

  const networkErrorRes = await fetchSlackBotAvatarUrl({
    botToken: 'xoxb-mock-avatar-token',
    botId: 'B_CTRL',
    userId: 'U_BOT',
    fetchFn: async () => {
      throw new Error('network down');
    },
  });
  assert.ok(!networkErrorRes);
});

test('MCP ui_get_state auto-heals connected Bot avatar and ui_channel_list_messages returns Bot and sender avatars', async () => {
  const env = makeTempEnv('gtd-mcp-avatars-');
  let client;
  try {
    setChannelSecret('acct-ctrl', { botToken: 'xoxb-mock-avatar-token', appId: 'A_AVATAR_01' }, env.secretsPath);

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
      botId: 'B_CTRL_01',
      appId: 'A_AVATAR_01',
      accountName: 'control-bot',
      avatarUrl: '', // Simulate pre-existing bot saved before avatar syncing existed.
      tokenMask: 'xoxb-***oken',
      scopes: ['channels:read', 'channels:history', 'chat:write', 'users:read'],
    }).config;
    cfg.subscriptions.push({
      id: 'sub:acme__app:control',
      repo: 'acme/app',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      routeMode: 'per-role',
      conversationId: 'conv-ctrl-avatar',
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
    saveConfig(cfg, env.cfgPath);

    const db = new DispatchDb(env.dbPath);
    try {
      db.upsertChannelUsers(
        'acct-ctrl',
        [
          {
            id: 'U_ALICE',
            name: 'alice',
            display_name: 'Alice',
            real_name: 'Alice Chen',
            avatar_url: 'https://avatars.slack-edge.com/2026/alice_72.png',
            is_bot: false,
          },
          {
            id: 'U_OTHER_BOT',
            name: 'control_alt',
            display_name: 'control-bot',
            real_name: 'Other Control Bot',
            bot_id: 'B_OTHER_02',
            is_bot: true,
          },
        ],
        Date.now()
      );
      db.upsertChannelMessages('sub:acme__app:control', 'slack', 'C_ENG', [
        {
          messageId: '1700.100',
          threadId: '',
          senderId: 'U_ALICE',
          senderName: 'Alice',
          text: 'Check status please',
          isSelfBot: false,
          createdAtMs: 1700001000,
        },
        {
          messageId: '1700.200',
          threadId: '',
          senderId: 'U_BOT',
          senderName: 'control-bot',
          text: 'All green',
          isSelfBot: true,
          createdAtMs: 1700002000,
        },
      ]);
    } finally {
      db.close();
    }

    const preloadPath = path.join(env.dir, 'mock-fetch-preload.mjs');
    fs.writeFileSync(
      preloadPath,
      `
const PNG = Buffer.from('${SAMPLE_PNG_BASE64}', 'base64');
globalThis.fetch = async (input) => {
  const url = String(input);
  if (url.includes('/bots.info')) {
    return new Response(JSON.stringify({
      ok: true,
      bot: {
        id: 'B_CTRL_01',
        user_id: 'U_BOT',
        icons: { image_72: 'https://avatars.slack-edge.com/2026/bot_72.png' },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (url === 'https://avatars.slack-edge.com/2026/bot_72.png' || url === 'https://avatars.slack-edge.com/2026/alice_72.png') {
    return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
  }
  if (url.includes('/conversations.list') || url.includes('/conversations.history') || url.includes('/users.list')) {
    return new Response(JSON.stringify({ ok: true, channels: [], messages: [], members: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
};
`,
      'utf8'
    );

    client = startMcpStdioClient({ dataDir: env.dir, preloadPath });
    await client.init();

    const stateRes = await client.rpc(2, 'tools/call', { name: 'ui_get_state', arguments: {} });
    const state = stateRes.result.structuredContent;
    assert.equal(state.config.channelAccounts[0].botId, 'B_CTRL_01');
    assert.equal(state.config.channelAccounts[0].avatarUrl, 'https://avatars.slack-edge.com/2026/bot_72.png');
    assert.match(state.channelAccountAvatars['acct-ctrl'] || '', /^data:image\/png;base64,/);

    const listRes = await client.rpc(3, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_list_messages',
        params: { subscriptionId: 'sub:acme__app:control', refresh: false },
      },
    });
    const listData = listRes.result.structuredContent;
    const aliceMsg = listData.messages.find((m) => m.sender_id === 'U_ALICE');
    const botMsg = listData.messages.find((m) => m.sender_id === 'U_BOT');
    assert.match(aliceMsg?.senderAvatarDataUrl || '', /^data:image\/png;base64,/);
    assert.match(botMsg?.senderAvatarDataUrl || '', /^data:image\/png;base64,/);

    const aliceKnown = (listData.knownUsers || []).find((u) => u.id === 'U_ALICE');
    assert.match(aliceKnown?.avatarDataUrl || '', /^data:image\/png;base64,/);

    // Self-bot must be backfilled with botId, isSelfBot=true, and its cached avatar.
    const selfKnown = (listData.knownUsers || []).find((u) => u.id === 'U_BOT');
    assert.equal(selfKnown?.botId, 'B_CTRL_01');
    assert.equal(selfKnown?.isSelfBot, true);
    assert.equal(selfKnown?.isBot, true);
    assert.match(selfKnown?.avatarDataUrl || '', /^data:image\/png;base64,/);

    // Other bots preserve their own bot_id and stay marked isSelfBot=false.
    const otherKnown = (listData.knownUsers || []).find((u) => u.id === 'U_OTHER_BOT');
    assert.equal(otherKnown?.botId, 'B_OTHER_02');
    assert.equal(otherKnown?.isSelfBot, false);
    assert.equal(otherKnown?.isBot, true);
  } finally {
    if (client) await client.close();
    env.cleanup();
  }
});

test('UI renders Slack avatar support, Bot ID markers, mention disambiguation, and focused permissions dialog without middle dot', () => {
  const checks = [
    ['src/ui/components/RoleAvatar.tsx', 'imageUrl'],
    ['src/ui/components/slack/BotIdentityCard.tsx', 'Bot ID'],
    ['src/ui/components/slack/SlackChannelDialog.tsx', 'BotIdentityCard'],
    ['src/ui/components/slack/SlackChannelDialog.tsx', '补齐 Slack Bot 权限'],
    ['src/ui/components/slack/SlackChannelDialog.tsx', 'PermissionsUpgradeView'],
    ['src/ui/components/slack/PermissionsUpgradeView.tsx', '当前缺少以下 Slack 权限'],
    ['src/ui/components/slack/PermissionsUpgradeView.tsx', '处理步骤'],
    ['src/ui/components/slack/useSlackChannelController.ts', "initialFocus === 'permissions'"],
    ['src/ui/components/slack/IssueRow.tsx', '补齐缺失权限'],
    ['src/ui/components/slack/BotConnectStep.tsx', 'Bot ID'],
    ['src/ui/components/channel/ChannelComposer.tsx', 'botSuffix'],
    ['src/ui/components/channel/ChannelComposer.tsx', '本插件'],
    ['src/ui/components/channel/ChannelMessageRow.tsx', '本插件'],
    ['src/ui/components/ChannelMessagesView.tsx', 'Bot:'],
    ['src/ui/components/RoleDetailSheet.tsx', 'Bot ID'],
    ['src/ui/components/IdentityBar.tsx', 'resolveRoleBotAvatar'],
  ];
  for (const [rel, needle] of checks) {
    const content = fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');
    assert.ok(content.includes(needle), `${rel} should include ${needle}`);
    assert.ok(!content.includes('\u00b7'), `${rel} must not contain middle dot`);
  }
});
