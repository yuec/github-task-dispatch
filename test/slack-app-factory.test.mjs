import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openInSystemBrowser, validateExternalHttpUrl } from '../src/shared/antigravity.mjs';
import {
  SLACK_APP_FACTORY_ERROR_KV,
  SLACK_APP_FACTORY_SECRET_KEY,
  SLACK_PENDING_APP_PREFIX,
  createSlackBotApp,
  createSlackOAuthSessionManager,
  ensureFreshSlackConfigToken,
  getChannelSecret,
  getSafeSlackAppFactorySummary,
  rotateSlackConfigToken,
  saveSlackAppFactory,
  validateHttpsRedirectUri,
  validateSlackBotName,
} from '../src/shared/channels/index.mjs';
import { createDefaultConfig, loadConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function makeTempEnv(prefix = 'gtd-factory-test-') {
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
        clientInfo: { name: 'factory-test-harness', version: '1.0.0' },
      });
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`
      );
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

test('Factory 1: validateSlackBotName and validateHttpsRedirectUri enforce Slack constraints', () => {
  assert.deepEqual(validateSlackBotName('@Control'), { ok: true, name: 'Control', error: '' });
  assert.deepEqual(validateSlackBotName('Dev-Bot_1'), { ok: true, name: 'Dev-Bot_1', error: '' });

  assert.equal(validateSlackBotName('').ok, false);
  assert.equal(validateSlackBotName('中文名').ok, false);
  assert.equal(validateSlackBotName('a').ok, false);
  assert.equal(validateSlackBotName('a'.repeat(36)).ok, false);
  assert.equal(validateSlackBotName('-badstart').ok, false);
  assert.equal(validateSlackBotName('slack').ok, false);
  assert.equal(validateSlackBotName('SlackBot').ok, false);
  assert.equal(validateSlackBotName('channel').ok, false);
  assert.equal(validateSlackBotName('12345').ok, false);

  assert.equal(validateHttpsRedirectUri(''), '');
  assert.equal(
    validateHttpsRedirectUri('https://example.github.io/gtd/oauth-callback.html'),
    'https://example.github.io/gtd/oauth-callback.html'
  );
  assert.throws(
    () => validateHttpsRedirectUri('http://example.com/oauth-callback.html'),
    /https:\/\//
  );
  assert.throws(() => validateHttpsRedirectUri('not a url'), /格式无效/);
});

test('Factory 2: DispatchDb tryAcquireLock / releaseLock enforces mutual exclusion and TTL takeover', () => {
  const env = makeTempEnv('gtd-lock-');
  const db = new DispatchDb(env.dbPath);
  try {
    const t0 = 1_000_000;
    assert.equal(db.tryAcquireLock('k1', 'owner-a', 15_000, t0), true);
    assert.equal(db.tryAcquireLock('k1', 'owner-b', 15_000, t0 + 1000), false);
    assert.equal(db.tryAcquireLock('k1', 'owner-a', 15_000, t0 + 2000), true);

    // Expired lock can be taken over
    assert.equal(db.tryAcquireLock('k1', 'owner-b', 15_000, t0 + 20_000), true);

    // Wrong owner cannot release lock
    db.releaseLock('k1', 'owner-a');
    assert.equal(db.tryAcquireLock('k1', 'owner-c', 15_000, t0 + 21_000), false);

    // Correct owner releases cleanly
    db.releaseLock('k1', 'owner-b');
    assert.equal(db.tryAcquireLock('k1', 'owner-c', 15_000, t0 + 22_000), true);
  } finally {
    db.close();
    env.cleanup();
  }
});

test('Factory 3: rotateSlackConfigToken calls tooling.tokens.rotate form-encoded and validates token kind', async () => {
  await assert.rejects(
    () => rotateSlackConfigToken({ refreshToken: 'xoxb-mock-bot-token' }),
    /App Configuration Refresh Token/
  );
  await assert.rejects(
    () => rotateSlackConfigToken({ refreshToken: 'xapp-mock-app-token' }),
    /App Configuration Refresh Token/
  );

  let seenUrl = '';
  let seenHeaders = null;
  let seenBody = '';
  const rotated = await rotateSlackConfigToken({
    refreshToken: 'xoxe-mock-refresh-init',
    fetchFn: async (url, init) => {
      seenUrl = url;
      seenHeaders = init.headers;
      seenBody = String(init.body || '');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          token: 'xoxe-mock-config-next',
          refresh_token: 'xoxe-mock-refresh-next',
          team_id: 'T_TEST_01',
          user_id: 'U_OWNER_01',
          exp: Math.floor((Date.now() + 3600_000) / 1000),
        }),
      };
    },
  });

  assert.equal(seenUrl, 'https://slack.com/api/tooling.tokens.rotate');
  assert.equal(seenHeaders.Authorization, undefined);
  assert.match(seenBody, /refresh_token=xoxe-mock-refresh-init/);
  assert.equal(rotated.configToken, 'xoxe-mock-config-next');
  assert.equal(rotated.configRefreshToken, 'xoxe-mock-refresh-next');
  assert.equal(rotated.teamId, 'T_TEST_01');

  await assert.rejects(
    () =>
      rotateSlackConfigToken({
        refreshToken: 'xoxe-mock-bad-refresh',
        fetchFn: async () => ({
          ok: true,
          status: 200,
          json: async () => ({ ok: false, error: 'invalid_refresh_token' }),
        }),
      }),
    (err) => {
      assert.equal(err.slackError, 'invalid_refresh_token');
      assert.match(err.message, /重新生成/);
      return true;
    }
  );
});

test('Factory 4: saveSlackAppFactory & ensureFreshSlackConfigToken store 0o600 secrets, auto-rotate under lock, and record terminal errors', async () => {
  const env = makeTempEnv('gtd-factory-save-');
  const db = new DispatchDb(env.dbPath);
  const cfg = createDefaultConfig();

  try {
    let rotateCalls = 0;
    const saved = await saveSlackAppFactory({
      db,
      cfg,
      configRefreshToken: 'xoxe-mock-refresh-seed',
      oauthRedirectUri: 'https://example.github.io/gtd/oauth-callback.html',
      secretsPath: env.secretsPath,
      fetchFn: async () => {
        rotateCalls += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            token: `xoxe-mock-cfg-${rotateCalls}`,
            refresh_token: `xoxe-mock-ref-${rotateCalls}`,
            team_id: 'T_FACTORY',
            user_id: 'U_ADMIN',
            // Almost expired (< 15m buffer) to trigger auto-rotation on ensureFresh
            exp: Math.floor((Date.now() + 60_000) / 1000),
          }),
        };
      },
    });

    assert.equal(rotateCalls, 1);
    assert.equal(saved.summary.configured, true);
    assert.equal(saved.summary.hasRefreshToken, true);
    assert.equal(saved.summary.teamId, 'T_FACTORY');
    assert.equal(
      saved.summary.oauthRedirectUri,
      'https://example.github.io/gtd/oauth-callback.html'
    );
    // Raw secrets must never leak into summary
    assert.equal(JSON.stringify(saved.summary).includes('xoxe-mock-cfg-1'), false);
    assert.equal(JSON.stringify(saved.summary).includes('xoxe-mock-ref-1'), false);

    // Secret file permissions must be 0o600
    const mode = fs.statSync(env.secretsPath).mode & 0o777;
    assert.equal(mode, 0o600);
    const rawSecret = getChannelSecret(SLACK_APP_FACTORY_SECRET_KEY, env.secretsPath);
    assert.equal(rawSecret.configToken, 'xoxe-mock-cfg-1');

    // Parallel ensureFreshSlackConfigToken should only rotate once thanks to lock + double-checked read
    const [rA, rB] = await Promise.all([
      ensureFreshSlackConfigToken({
        db,
        secretsPath: env.secretsPath,
        fetchFn: async () => {
          rotateCalls += 1;
          await new Promise((r) => setTimeout(r, 30));
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              token: `xoxe-mock-cfg-${rotateCalls}`,
              refresh_token: `xoxe-mock-ref-${rotateCalls}`,
              team_id: 'T_FACTORY',
              user_id: 'U_ADMIN',
              exp: Math.floor((Date.now() + 3600_000) / 1000),
            }),
          };
        },
      }),
      ensureFreshSlackConfigToken({
        db,
        secretsPath: env.secretsPath,
        fetchFn: async () => {
          rotateCalls += 1;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              token: `xoxe-mock-cfg-${rotateCalls}`,
              refresh_token: `xoxe-mock-ref-${rotateCalls}`,
              team_id: 'T_FACTORY',
              user_id: 'U_ADMIN',
              exp: Math.floor((Date.now() + 3600_000) / 1000),
            }),
          };
        },
      }),
    ]);

    assert.equal(rotateCalls, 2);
    assert.equal(rA.configToken, 'xoxe-mock-cfg-2');
    assert.equal(rB.configToken, 'xoxe-mock-cfg-2');

    // Terminal refresh error records KV notice
    await assert.rejects(() =>
      ensureFreshSlackConfigToken({
        db,
        force: true,
        secretsPath: env.secretsPath,
        fetchFn: async () => ({
          ok: true,
          status: 200,
          json: async () => ({ ok: false, error: 'token_revoked' }),
        }),
      })
    );
    const notice = db.getKv(SLACK_APP_FACTORY_ERROR_KV, null);
    assert.equal(notice.code, 'token_revoked');

    // Clear removes secret & KV notice
    const cleared = await saveSlackAppFactory({
      db,
      cfg,
      clear: true,
      secretsPath: env.secretsPath,
    });
    assert.equal(cleared.cleared, true);
    assert.equal(cleared.summary.configured, false);
    assert.equal(getChannelSecret(SLACK_APP_FACTORY_SECRET_KEY, env.secretsPath), null);
    assert.equal(db.getKv(SLACK_APP_FACTORY_ERROR_KV, null), null);
  } finally {
    db.close();
    env.cleanup();
  }
});

test('Factory 5: createSlackBotApp builds manifest, handles token_expired force rotation retry, and saves pending app', async () => {
  const env = makeTempEnv('gtd-create-app-');
  const db = new DispatchDb(env.dbPath);

  try {
    let manifestCallCount = 0;
    let rotateCount = 0;

    await saveSlackAppFactory({
      db,
      cfg: createDefaultConfig(),
      configToken: 'xoxe-mock-stale-cfg',
      secretsPath: env.secretsPath,
    });
    // Also inject a refresh token so force-rotation retry can recover
    await saveSlackAppFactory({
      db,
      cfg: createDefaultConfig(),
      configRefreshToken: 'xoxe-mock-refresh-alpha',
      secretsPath: env.secretsPath,
      fetchFn: async () => {
        rotateCount += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            token: `xoxe-mock-cfg-${rotateCount}`,
            refresh_token: `xoxe-mock-ref-${rotateCount}`,
            team_id: 'T_TEAM',
            user_id: 'U_USER',
            exp: Math.floor((Date.now() + 3600_000) / 1000),
          }),
        };
      },
    });

    const created = await createSlackBotApp({
      db,
      botName: 'Control',
      displayName: 'Control',
      socketMode: true,
      redirectUri: 'https://example.github.io/gtd/oauth-callback.html',
      secretsPath: env.secretsPath,
      fetchFn: async (url, init) => {
        if (String(url).endsWith('/tooling.tokens.rotate')) {
          rotateCount += 1;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              token: `xoxe-mock-cfg-${rotateCount}`,
              refresh_token: `xoxe-mock-ref-${rotateCount}`,
              team_id: 'T_TEAM',
              user_id: 'U_USER',
              exp: Math.floor((Date.now() + 3600_000) / 1000),
            }),
          };
        }
        if (String(url).endsWith('/apps.manifest.create')) {
          manifestCallCount += 1;
          if (manifestCallCount === 1) {
            return {
              ok: true,
              status: 200,
              json: async () => ({ ok: false, error: 'token_expired' }),
            };
          }
          const payload = JSON.parse(String(init.body || '{}'));
          const manifest = JSON.parse(payload.manifest);
          assert.equal(manifest.display_information.name, 'Control');
          assert.equal(manifest.settings.socket_mode_enabled, true);
          assert.deepEqual(manifest.oauth_config.redirect_urls, [
            'https://example.github.io/gtd/oauth-callback.html',
          ]);
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              app_id: 'A_MOCK_001',
              credentials: {
                client_id: 'C_CLIENT_001',
                client_secret: 'S_SECRET_001',
              },
              oauth_authorize_url: 'https://slack.com/oauth/v2/authorize?client_id=C_CLIENT_001',
            }),
          };
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    assert.equal(rotateCount, 2);
    assert.equal(manifestCallCount, 2);
    assert.equal(created.appId, 'A_MOCK_001');
    assert.equal(created.installPageUrl, 'https://api.slack.com/apps/A_MOCK_001/oauth');
    assert.equal(created.socketTokenPageUrl, 'https://api.slack.com/apps/A_MOCK_001/general');

    const pending = getChannelSecret(`${SLACK_PENDING_APP_PREFIX}A_MOCK_001`, env.secretsPath);
    assert.equal(pending.clientId, 'C_CLIENT_001');
    assert.equal(pending.clientSecret, 'S_SECRET_001');
  } finally {
    db.close();
    env.cleanup();
  }
});

test('Factory 6: createSlackOAuthSessionManager verifies state, exchanges code, invokes onAuthorized, and shuts down cleanly', async () => {
  let authorizedPayload = null;
  const manager = createSlackOAuthSessionManager({
    onAuthorized: async (payload) => {
      authorizedPayload = payload;
      return {
        accountRecordId: 'chacct:slack:oauth1',
        accountName: 'Control',
        workspaceName: payload.teamName,
        appId: payload.appId,
      };
    },
  });

  try {
    const status = await manager.start({
      clientId: 'C_CLIENT_001',
      clientSecret: 'S_SECRET_001',
      appId: 'A_MOCK_001',
      botName: 'Control',
      redirectUri: 'https://example.github.io/gtd/oauth-callback.html',
      fetchFn: async (url) => {
        assert.equal(url, 'https://slack.com/api/oauth.v2.access');
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            access_token: 'xoxb-mock-oauth-bot-token',
            bot_user_id: 'U_BOT_OAUTH',
            app_id: 'A_MOCK_001',
            team: { id: 'T_OAUTH', name: 'OAuth Team' },
            scope: 'channels:read,chat:write',
          }),
        };
      },
    });

    assert.equal(status.status, 'waiting');
    assert.ok(status.port > 0);
    const authUrl = new URL(status.authorizeUrl);
    const state = authUrl.searchParams.get('state');
    assert.ok(state);

    // Invalid state must return 400 and keep session waiting
    const badRes = await fetch(
      `${status.localCallbackUrl}?code=bad&state=${encodeURIComponent('wrong.state')}`
    );
    assert.equal(badRes.status, 400);
    assert.equal(manager.getStatus().status, 'waiting');

    // Valid callback exchanges token and succeeds
    const goodRes = await fetch(
      `${status.localCallbackUrl}?code=good_code_123&state=${encodeURIComponent(state)}`
    );
    assert.equal(goodRes.status, 200);
    const goodHtml = await goodRes.text();
    assert.match(goodHtml, /授权成功/);
    assert.equal(goodHtml.includes('\u00b7'), false);

    assert.equal(authorizedPayload.accessToken, 'xoxb-mock-oauth-bot-token');
    const finalStatus = manager.getStatus();
    assert.equal(finalStatus.status, 'succeeded');
    assert.equal(finalStatus.accountRecordId, 'chacct:slack:oauth1');
    assert.equal(finalStatus.workspaceName, 'OAuth Team');
  } finally {
    manager.close();
  }
});

test('Factory 7: MCP stdio exposes App Factory UI tools, OAuth/duplicate/join/scope-upgrade flows, and masks factory tokens in ui_get_state', async () => {
  const env = makeTempEnv('gtd-mcp-factory-');
  const preloadPath = path.join(env.dir, 'mock-fetch.mjs');
  const fetchLogPath = path.join(env.dir, 'fetch-events.jsonl');
  fs.writeFileSync(
    preloadPath,
    `
    import fs from 'node:fs';
    const logPath = ${JSON.stringify(fetchLogPath)};
    let createCount = 0;
    const logEvent = (entry) => {
      fs.appendFileSync(logPath, JSON.stringify(entry) + '\\n');
    };
    globalThis.fetch = async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/tooling.tokens.rotate')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            token: 'xoxe-mock-mcp-cfg',
            refresh_token: 'xoxe-mock-mcp-ref',
            team_id: 'T_MCP',
            user_id: 'U_MCP',
            exp: Math.floor((Date.now() + 3600_000) / 1000),
          }),
        };
      }
      if (urlStr.endsWith('/apps.manifest.create')) {
        createCount += 1;
        const appId = createCount === 1 ? 'A_MCP_001' : 'A_MCP_00' + createCount;
        logEvent({ endpoint: 'apps.manifest.create', appId });
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            app_id: appId,
            credentials: {
              client_id: 'C_MCP_' + createCount,
              client_secret: 'S_MCP_' + createCount,
            },
          }),
        };
      }
      if (urlStr.endsWith('/apps.manifest.export')) {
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
      if (urlStr.endsWith('/apps.manifest.update')) {
        const payload = JSON.parse(String(init?.body || '{}'));
        const manifest =
          typeof payload.manifest === 'string'
            ? JSON.parse(payload.manifest)
            : payload.manifest || {};
        logEvent({
          endpoint: 'apps.manifest.update',
          appId: payload.app_id,
          scopes: manifest?.oauth_config?.scopes?.bot || [],
          redirectUrls: manifest?.oauth_config?.redirect_urls || [],
        });
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true }),
        };
      }
      if (urlStr.includes('/auth.test')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'x-oauth-scopes': 'channels:read,chat:write' }),
          json: async () => ({
            ok: true,
            user_id: 'U_BOT_MCP',
            bot_id: 'B_BOT_MCP',
            user: 'Control',
            team_id: 'T_MCP',
            team: 'MCP Team',
          }),
        };
      }
      if (urlStr.includes('/bots.info')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            bot: { id: 'B_BOT_MCP', app_id: 'A_MCP_001' },
          }),
        };
      }
      if (urlStr.includes('/users.list')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            members: [
              { id: 'U_ALICE', name: 'alice', real_name: 'Alice Chen', profile: { display_name: 'Alice' } },
            ],
            response_metadata: { next_cursor: '' },
          }),
        };
      }
      if (urlStr.includes('/conversations.join')) {
        const payload = JSON.parse(String(init?.body || '{}'));
        logEvent({ endpoint: 'conversations.join', channel: payload.channel });
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            channel: { id: payload.channel },
          }),
        };
      }
      throw new Error('Unexpected fetch in MCP test: ' + urlStr);
    };
    `
  );

  saveConfig(createDefaultConfig(), env.cfgPath);
  const client = startMcpStdioClient({ dataDir: env.dir, preloadPath });
  try {
    await client.init();

    const listRes = await client.rpc(2, 'tools/list');
    const names = (listRes.result?.tools || []).map((t) => t.name);
    assert.ok(names.includes('ui_get_state'));
    assert.ok(names.includes('ui_action'));
    assert.ok(names.includes('ui_channel_action'));
    const ghTools = names.filter((n) => n.startsWith('gh_dispatch_'));
    assert.equal(ghTools.length > 0, true);
    assert.equal(ghTools.some((n) => n.includes('factory_token') || n.includes('oauth') || n.includes('open_external')), false);

    const saveFactoryRes = await client.rpc(3, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_save_app_factory',
        params: {
          provider: 'slack',
          configRefreshToken: 'xoxe-mock-initial-mcp',
        },
      },
    });
    const savePayload = saveFactoryRes.result?.structuredContent;
    assert.equal(savePayload.appFactory.configured, true);
    assert.equal(savePayload.appFactory.teamId, 'T_MCP');
    assert.equal(
      savePayload.appFactory.oauthRedirectUri,
      'https://yuec.github.io/github-task-dispatch/oauth-callback.html'
    );
    assert.equal(JSON.stringify(savePayload).includes('xoxe-mock-mcp-cfg'), false);

    // Default create uses zero-paste OAuth redirect URI
    const createOAuthRes = await client.rpc(4, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_slack_app',
        params: {
          botName: 'Control',
          socketMode: false,
        },
      },
    });
    const oauthCreatePayload = createOAuthRes.result?.structuredContent;
    assert.equal(oauthCreatePayload.duplicate, false);
    assert.equal(oauthCreatePayload.mode, 'oauth');
    assert.equal(oauthCreatePayload.appId, 'A_MCP_001');
    assert.equal(
      oauthCreatePayload.oauthStatus.redirectUri,
      'https://yuec.github.io/github-task-dispatch/oauth-callback.html'
    );

    // Cancel OAuth and call again with same options: reuses cached pending app without extra manifest create
    const cancelOAuthRes = await client.rpc(5, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_oauth_status',
        params: { action: 'cancel' },
      },
    });
    assert.equal(cancelOAuthRes.result?.structuredContent?.oauthStatus?.status, 'cancelled');

    const reuseOAuthRes = await client.rpc(6, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_slack_app',
        params: {
          botName: 'Control',
          socketMode: false,
        },
      },
    });
    const reusePayload = reuseOAuthRes.result?.structuredContent;
    assert.equal(reusePayload.mode, 'oauth');
    assert.equal(reusePayload.reusedPending, true);
    assert.equal(reusePayload.appId, 'A_MCP_001');
    await client.rpc(7, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_oauth_status',
        params: { action: 'cancel' },
      },
    });

    // Manual install flag switches mode to manual_install (different redirectUri creates A_MCP_002)
    const createManualRes = await client.rpc(8, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_slack_app',
        params: {
          botName: 'Control',
          socketMode: false,
          manualInstall: true,
        },
      },
    });
    const manualPayload = createManualRes.result?.structuredContent;
    assert.equal(manualPayload.mode, 'manual_install');
    assert.equal(manualPayload.reusedPending, false);
    assert.equal(manualPayload.appId, 'A_MCP_002');

    const accountRes = await client.rpc(9, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_save_account',
        params: {
          provider: 'slack',
          appId: 'A_MCP_002',
          credentials: { botToken: 'xoxb-mock-mcp-bot' },
          transportMode: 'polling',
        },
      },
    });
    const savedAcct = accountRes.result?.structuredContent?.account;
    assert.equal(savedAcct?.appId, 'A_MCP_002');
    assert.equal(
      getChannelSecret(`${SLACK_PENDING_APP_PREFIX}A_MCP_002`, env.secretsPath),
      null
    );
    assert.equal(getChannelSecret('slack_pending_name:control', env.secretsPath), null);

    // Duplicate bot guard catches existing Control bot unless allowDuplicate=true
    const dupRes = await client.rpc(10, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_slack_app',
        params: { botName: 'Control', socketMode: false },
      },
    });
    const dupPayload = dupRes.result?.structuredContent;
    assert.equal(dupPayload.duplicate, true);
    assert.equal(dupPayload.existingAccount?.id, savedAcct.id);

    const allowDupRes = await client.rpc(11, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_slack_app',
        params: { botName: 'Control', socketMode: false, manualInstall: true, allowDuplicate: true },
      },
    });
    const allowDupPayload = allowDupRes.result?.structuredContent;
    assert.equal(allowDupPayload.duplicate, false);
    assert.equal(allowDupPayload.appId, 'A_MCP_003');

    // Join public channel via ui_channel_join_target
    const joinRes = await client.rpc(12, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_join_target',
        params: { accountId: savedAcct.id, channelId: 'C_PUBLIC_1' },
      },
    });
    assert.equal(joinRes.result?.structuredContent?.ok, true);
    assert.equal(joinRes.result?.structuredContent?.channelId, 'C_PUBLIC_1');

    // Upgrade Slack scopes patches manifest scopes + redirect_urls and starts OAuth in-place
    const upgradeRes = await client.rpc(13, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_upgrade_slack_scopes',
        params: { accountId: savedAcct.id },
      },
    });
    const upgradePayload = upgradeRes.result?.structuredContent;
    assert.equal(upgradePayload.updated, true);
    assert.equal(upgradePayload.mode, 'oauth');
    assert.ok(upgradePayload.addedScopes.includes('channels:join'));
    assert.equal(upgradePayload.oauthStatus?.existingAccountRecordId, savedAcct.id);
    await client.rpc(14, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_oauth_status',
        params: { action: 'cancel' },
      },
    });

    const stateRes = await client.rpc(15, 'tools/call', {
      name: 'ui_get_state',
      arguments: {},
    });
    const uiState = stateRes.result?.structuredContent;
    assert.equal(uiState.channelAppFactory?.slack?.configured, true);
    assert.equal(uiState.channelInboxSummary?.blockedHopCount, 0);
    assert.ok(uiState.channelScopeGaps?.[savedAcct.id]?.missing?.includes('channels:join'));
    assert.equal(JSON.stringify(uiState).includes('xoxe-mock-mcp-cfg'), false);
    assert.equal(JSON.stringify(uiState).includes('xoxb-mock-mcp-bot'), false);
    assert.equal(JSON.stringify(uiState).includes('S_MCP_2'), false);

    // config.json must not contain refresh token
    const savedCfg = loadConfig(env.cfgPath);
    assert.equal(JSON.stringify(savedCfg).includes('xoxe-mock-mcp-ref'), false);
    assert.equal(savedCfg.channelAccounts[0].appId, 'A_MCP_002');

    const badOpenRes = await client.rpc(16, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_open_external_url',
        params: { url: 'javascript:alert(1)' },
      },
    });
    assert.equal(badOpenRes.result?.isError, true);

    const events = fs
      .readFileSync(fetchLogPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const manifestUpdates = events.filter((e) => e.endpoint === 'apps.manifest.update');
    assert.equal(manifestUpdates.length, 1);
    assert.ok(manifestUpdates[0].scopes.includes('channels:join'));
    assert.ok(
      manifestUpdates[0].redirectUrls.includes(
        'https://yuec.github.io/github-task-dispatch/oauth-callback.html'
      )
    );
    assert.equal(
      events.filter((e) => e.endpoint === 'apps.manifest.create').length,
      3
    );
    assert.equal(
      events.filter((e) => e.endpoint === 'conversations.join').length,
      1
    );
  } finally {
    await client.close();
    env.cleanup();
  }
});

test('Factory 8: validateExternalHttpUrl & openInSystemBrowser safely invoke platform launcher', async () => {
  assert.equal(validateExternalHttpUrl('https://api.slack.com/apps'), 'https://api.slack.com/apps');
  assert.equal(
    validateExternalHttpUrl('https://github.com/acme/repo/issues/1'),
    'https://github.com/acme/repo/issues/1'
  );
  assert.equal(validateExternalHttpUrl('javascript:alert(1)'), '');
  assert.equal(validateExternalHttpUrl('file:///etc/passwd'), '');
  assert.equal(validateExternalHttpUrl('https://user:pass@api.slack.com/apps'), '');
  assert.equal(validateExternalHttpUrl('https://api.slack.com/apps\\bad'), '');
  assert.equal(validateExternalHttpUrl('https://api.slack.com/apps\nbad'), '');

  const invocations = [];
  const mockRun = async (bin, args) => {
    invocations.push({ bin, args });
  };

  assert.equal(
    await openInSystemBrowser('https://api.slack.com/apps', {
      platform: 'darwin',
      runFileFn: mockRun,
    }),
    true
  );
  assert.equal(
    await openInSystemBrowser('https://api.slack.com/apps', {
      platform: 'linux',
      runFileFn: mockRun,
    }),
    true
  );
  assert.equal(
    await openInSystemBrowser('https://api.slack.com/apps', {
      platform: 'win32',
      runFileFn: mockRun,
    }),
    true
  );
  assert.equal(
    await openInSystemBrowser('javascript:alert(1)', {
      platform: 'darwin',
      runFileFn: mockRun,
    }),
    false
  );

  assert.deepEqual(invocations, [
    { bin: '/usr/bin/open', args: ['-u', 'https://api.slack.com/apps'] },
    { bin: 'xdg-open', args: ['https://api.slack.com/apps'] },
    { bin: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', 'https://api.slack.com/apps'] },
  ]);
});
