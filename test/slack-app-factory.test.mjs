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
  isTerminalSlackRefreshError,
  listSlackFactoryRefreshTargets,
  rotateSlackConfigToken,
  saveSlackAppFactory,
  setChannelSecret,
  slackFactoryKeys,
  validateHttpsRedirectUri,
  validateSlackBotName,
} from '../src/shared/channels/index.mjs';
import {
  createDefaultConfig,
  loadConfig,
  normalizeConfig,
  saveConfig,
  upsertChannelAccount,
  upsertSubscription,
} from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { createSidecarRunner } from '../src/sidecar/daemon.mjs';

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
    await assert.rejects(
      () =>
        saveSlackAppFactory({
          db,
          cfg,
          configToken: 'xoxe-mock-access-only',
          secretsPath: env.secretsPath,
        }),
      /Refresh Token/
    );
    assert.equal(getChannelSecret(SLACK_APP_FACTORY_SECRET_KEY, env.secretsPath), null);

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
    assert.equal(getChannelSecret(SLACK_APP_FACTORY_SECRET_KEY, env.secretsPath), null);
    const rawSecret = getChannelSecret(SLACK_APP_FACTORY_SECRET_KEY + ':T_FACTORY', env.secretsPath);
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
    const notice = db.getKv(SLACK_APP_FACTORY_ERROR_KV + ':T_FACTORY', null);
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
    assert.equal(getChannelSecret(SLACK_APP_FACTORY_SECRET_KEY + ':T_FACTORY', env.secretsPath), null);
    assert.equal(db.getKv(SLACK_APP_FACTORY_ERROR_KV + ':T_FACTORY', null), null);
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

    // Inject a refresh token so force-rotation retry can recover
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
    assert.deepEqual(
      [...names].sort(),
      ['open_task_dispatch', 'ui_action', 'ui_channel_action', 'ui_get_state', 'window_handshake']
    );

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

test('Factory 9: terminal Refresh Token errors pause daemon retries and return inline recovery via MCP', async () => {
  // 1. Helper classification
  for (const code of ['invalid_refresh_token', 'invalid_grant', 'token_revoked', 'invalid_auth', 'not_authed']) {
    const err = new Error('dead');
    err.slackError = code;
    assert.equal(isTerminalSlackRefreshError(err), true);
  }
  const transient = new Error('limit');
  transient.slackError = 'ratelimited';
  assert.equal(isTerminalSlackRefreshError(transient), false);
  assert.equal(isTerminalSlackRefreshError(new Error('generic')), false);

  // 2. Sidecar daemon skips background rotation once SLACK_APP_FACTORY_ERROR_KV has a terminal code
  const daemonEnv = makeTempEnv('gtd-daemon-reauth-');
  const db = new DispatchDb(daemonEnv.dbPath);
  try {
    let cfg = normalizeConfig(createDefaultConfig());
    const acctRes = upsertChannelAccount(cfg, {
      id: 'chacct:slack:t1',
      provider: 'slack',
      label: 'Ctrl',
      accountId: 'U_BOT',
      botId: 'B_BOT',
    });
    cfg = acctRes.config;
    cfg = upsertSubscription(cfg, {
      id: 'sub:acme__app:control',
      repo: 'acme/app',
      unit: 'Control',
      role: 'control',
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'chacct:slack:t1',
        channelId: 'C_CTRL',
      },
    }).config;
    saveConfig(cfg, daemonEnv.cfgPath);
    setChannelSecret('chacct:slack:t1', { botToken: 'xoxb-mock-daemon' }, daemonEnv.secretsPath);

    setChannelSecret(SLACK_APP_FACTORY_SECRET_KEY, {
      configRefreshToken: 'xoxe-dead-daemon-token',
    }, daemonEnv.secretsPath);
    let nowMs = 100_000;
    let refreshCalls = 0;
    db.setKv(SLACK_APP_FACTORY_ERROR_KV, {
      code: 'invalid_refresh_token',
      message: 'dead',
      updatedAt: nowMs,
    });

    const runner = createSidecarRunner({
      getDbFn: () => db,
      loadConfigFn: () => cfg,
      pollChannelsFn: async () => [],
      runTickFn: async () => {},
      secretsPath: daemonEnv.secretsPath,
      configPath: daemonEnv.cfgPath,
      factoryRefreshIntervalMs: 60_000,
      userSyncIntervalMs: 0,
      configWatchIntervalMs: 0,
      socketReconcileIntervalMs: 0,
      sleepWatchIntervalMs: 0,
      nowFn: () => nowMs,
      ensureFreshConfigTokenFn: async () => {
        refreshCalls += 1;
      },
    });

    runner.start();
    await runner.triggerChannelPollNow();
    assert.equal(refreshCalls, 0);

    // Clearing the terminal error resumes background rotation
    db.setKv(SLACK_APP_FACTORY_ERROR_KV, null);
    nowMs += 65_000;
    await runner.triggerChannelPollNow();
    assert.equal(refreshCalls, 1);

    await runner.stop();
  } finally {
    db.close();
    daemonEnv.cleanup();
  }

  // 3. Stdio MCP ui_channel_create_slack_app + ui_channel_upgrade_slack_scopes inline recovery
  const mcpEnv = makeTempEnv('gtd-mcp-reauth-');
  const preloadPath = path.join(mcpEnv.dir, 'mock-reauth-fetch.mjs');
  fs.writeFileSync(
    preloadPath,
    `
    globalThis.fetch = async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/tooling.tokens.rotate')) {
        const body = String(init?.body || '');
        if (body.includes('xoxe-1-fresh-recovery')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              token: 'xoxe-mock-fresh-cfg',
              refresh_token: 'xoxe-1-next-rotated',
              team_id: 'T_REAUTH',
              user_id: 'U_REAUTH',
              exp: Math.floor((Date.now() + 3600_000) / 1000),
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: false, error: 'invalid_refresh_token' }),
        };
      }
      if (urlStr.endsWith('/apps.manifest.create')) {
        const authHeader = String(
          init?.headers?.Authorization || init?.headers?.authorization || ''
        );
        if (authHeader.includes('xoxe-mock-fresh-cfg')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              app_id: 'A_REAUTH_NEW',
              credentials: { client_id: 'C_NEW', client_secret: 'S_NEW' },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: false, error: 'token_expired' }),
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
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      throw new Error('Unexpected fetch in Factory 9: ' + urlStr);
    };
    `
  );

  let cfg = normalizeConfig(createDefaultConfig());
  cfg = upsertChannelAccount(cfg, {
    id: 'chacct:slack:reauth1',
    workspaceId: 'T_REAUTH',
    provider: 'slack',
    accountId: 'U_BOT_R1',
    botId: 'B_BOT_R1',
    appId: 'A_REAUTH_1',
    scopes: ['channels:read', 'chat:write'],
  }).config;
  saveConfig(cfg, mcpEnv.cfgPath);
  setChannelSecret(
    'chacct:slack:reauth1',
    {
      botToken: 'xoxb-mock-reauth-bot',
      appId: 'A_REAUTH_1',
      clientId: 'C_REAUTH_1',
      clientSecret: 'S_REAUTH_1',
    },
    mcpEnv.secretsPath
  );
  // Seed expired config token + dead refresh token
  setChannelSecret(
    SLACK_APP_FACTORY_SECRET_KEY,
    {
      configToken: 'xoxe-expired-cfg',
      configRefreshToken: 'xoxe-1-dead-recovery',
      expiresAt: Date.now() - 10_000,
      teamId: 'T_REAUTH',
    },
    mcpEnv.secretsPath
  );

  const client = startMcpStdioClient({ dataDir: mcpEnv.dir, preloadPath });
  try {
    await client.init();

    // Creating bot with dead refresh token returns factory_reauth_required + sets authError
    const createFailRes = await client.rpc(2, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_slack_app',
        params: { botName: 'ControlTwo', socketMode: false },
      },
    });
    assert.equal(createFailRes.result?.isError, undefined);
    const createFailPayload = createFailRes.result?.structuredContent;
    assert.equal(createFailPayload.mode, 'factory_reauth_required');
    assert.equal(createFailPayload.factoryAuthExpired, true);
    assert.equal(createFailPayload.errorCode, 'invalid_refresh_token');
    assert.equal(
      createFailPayload.state?.channelAppFactory?.slack?.authError?.code,
      'invalid_refresh_token'
    );

    // Upgrading scopes with dead refresh token returns structured recovery payload (not a thrown error)
    const upgradeFailRes = await client.rpc(3, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_upgrade_slack_scopes',
        params: { accountId: 'chacct:slack:reauth1' },
      },
    });
    assert.equal(upgradeFailRes.result?.isError, undefined);
    const upgradeFailPayload = upgradeFailRes.result?.structuredContent;
    assert.equal(upgradeFailPayload.mode, 'factory_reauth_required');
    assert.equal(upgradeFailPayload.factoryAuthExpired, true);
    assert.ok(upgradeFailPayload.addedScopes.includes('files:write'));

    // One-step inline recovery: pass fresh configRefreshToken -> saves, clears authError, updates manifest, starts OAuth
    const upgradeRecoverRes = await client.rpc(4, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_upgrade_slack_scopes',
        params: {
          accountId: 'chacct:slack:reauth1',
          configRefreshToken: 'xoxe-1-fresh-recovery',
        },
      },
    });
    const upgradeRecoverPayload = upgradeRecoverRes.result?.structuredContent;
    assert.equal(upgradeRecoverPayload.mode, 'oauth');
    assert.equal(upgradeRecoverPayload.updated, true);
    assert.ok(upgradeRecoverPayload.addedScopes.includes('files:write'));
    assert.equal(upgradeRecoverPayload.state?.channelAppFactory?.slack?.authError, null);
    assert.ok(upgradeRecoverPayload.oauthStatus?.authorizeUrl);

    await client.rpc(5, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_oauth_status',
        params: { action: 'cancel' },
      },
    });

    // One-step create with inline fresh configRefreshToken saves token, clears authError, and creates app
    const createRecoverRes = await client.rpc(6, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_slack_app',
        params: {
          botName: 'ControlThree',
          socketMode: false,
          configRefreshToken: 'xoxe-1-fresh-recovery',
        },
      },
    });
    const createRecoverPayload = createRecoverRes.result?.structuredContent;
    assert.equal(createRecoverPayload.mode, 'oauth');
    assert.equal(createRecoverPayload.appId, 'A_REAUTH_NEW');
    assert.equal(createRecoverPayload.state?.channelAppFactory?.slack?.authError, null);
    assert.ok(createRecoverPayload.oauthStatus?.authorizeUrl);

    await client.rpc(7, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_oauth_status',
        params: { action: 'cancel' },
      },
    });
  } finally {
    await client.close();
    mcpEnv.cleanup();
  }
});

test('Factory 10: ui_channel_upgrade_slack_scopes preserves saved refresh token on app_not_found / manifest_error and UI decouples recovery cards', async () => {
  const mcpEnv = makeTempEnv('gtd-mcp-app-missing-');
  const preloadPath = path.join(mcpEnv.dir, 'mock-app-missing-fetch.mjs');
  fs.writeFileSync(
    preloadPath,
    `
    globalThis.fetch = async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/tooling.tokens.rotate')) {
        const body = String(init?.body || '');
        if (body.includes('xoxe-1-fresh-recovery')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              token: 'xoxe-mock-fresh-cfg',
              refresh_token: 'xoxe-1-next-rotated',
              team_id: 'T_MISS',
              user_id: 'U_MISS',
              exp: Math.floor((Date.now() + 3600_000) / 1000),
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: false, error: 'invalid_refresh_token' }),
        };
      }
      if (urlStr.endsWith('/apps.manifest.export')) {
        const body = JSON.parse(String(init?.body || '{}'));
        if (body.app_id === 'A_MISSING_01') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: false, error: 'app_not_found' }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: false, error: 'access_denied' }),
        };
      }
      throw new Error('Unexpected fetch in Factory 10: ' + urlStr);
    };
    `
  );

  let cfg = normalizeConfig(createDefaultConfig());
  cfg = upsertChannelAccount(cfg, {
    id: 'chacct:slack:missing1',
    workspaceId: 'T_MISS',
    provider: 'slack',
    accountId: 'U_BOT_M1',
    botId: 'B_BOT_M1',
    appId: 'A_MISSING_01',
    scopes: ['channels:read', 'chat:write'],
  }).config;
  cfg = upsertChannelAccount(cfg, {
    id: 'chacct:slack:denied1',
    workspaceId: 'T_MISS',
    provider: 'slack',
    accountId: 'U_BOT_D1',
    botId: 'B_BOT_D1',
    appId: 'A_DENIED_01',
    scopes: ['channels:read', 'chat:write'],
  }).config;
  saveConfig(cfg, mcpEnv.cfgPath);
  setChannelSecret(
    'chacct:slack:missing1',
    { botToken: 'xoxb-mock-miss-1', appId: 'A_MISSING_01' },
    mcpEnv.secretsPath
  );
  setChannelSecret(
    'chacct:slack:denied1',
    { botToken: 'xoxb-mock-denied-1', appId: 'A_DENIED_01' },
    mcpEnv.secretsPath
  );

  const seedExpiredFactory = () => {
    const db = new DispatchDb(mcpEnv.dbPath);
    db.setKv(
      SLACK_APP_FACTORY_ERROR_KV,
      { code: 'invalid_refresh_token', message: 'Expired token', updatedAt: Date.now() },
      Date.now()
    );
    db.close();
    setChannelSecret(
      SLACK_APP_FACTORY_SECRET_KEY,
      {
        configToken: 'xoxe-expired-cfg',
        configRefreshToken: 'xoxe-1-dead-recovery',
        expiresAt: Date.now() - 10_000,
        teamId: 'T_MISS',
      },
      mcpEnv.secretsPath
    );
  };

  seedExpiredFactory();
  const client = startMcpStdioClient({ dataDir: mcpEnv.dir, preloadPath });
  try {
    await client.init();

    // 1. Standalone Refresh Token update succeeds and clears authError even when old App is deleted.
    const saveRes = await client.rpc(2, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_save_app_factory',
        params: { provider: 'slack', configRefreshToken: 'xoxe-1-fresh-recovery' },
      },
    });
    assert.equal(saveRes.result?.isError, undefined);
    assert.equal(saveRes.result?.structuredContent?.appFactory?.configured, true);
    assert.equal(saveRes.result?.structuredContent?.state?.channelAppFactory?.slack?.authError, null);

    // 2. Subsequent scope upgrade hitting app_not_found returns structured app_not_found payload.
    const missingAfterSaveRes = await client.rpc(3, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_upgrade_slack_scopes',
        params: { accountId: 'chacct:slack:missing1' },
      },
    });
    assert.equal(missingAfterSaveRes.result?.isError, undefined);
    const missingPayload = missingAfterSaveRes.result?.structuredContent;
    assert.equal(missingPayload.mode, 'app_not_found');
    assert.equal(missingPayload.errorCode, 'app_not_found');
    assert.equal(missingPayload.appId, 'A_MISSING_01');
    assert.equal(missingPayload.refreshTokenSaved, false);
    assert.equal(missingPayload.state?.channelAppFactory?.slack?.authError, null);

    // 3. Re-seed expired factory and pass fresh token inline -> returns app_not_found AND refreshTokenSaved=true + cleared authError.
    seedExpiredFactory();
    const inlineMissingRes = await client.rpc(4, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_upgrade_slack_scopes',
        params: {
          accountId: 'chacct:slack:missing1',
          configRefreshToken: 'xoxe-1-fresh-recovery',
        },
      },
    });
    assert.equal(inlineMissingRes.result?.isError, undefined);
    const inlineMissingPayload = inlineMissingRes.result?.structuredContent;
    assert.equal(inlineMissingPayload.mode, 'app_not_found');
    assert.equal(inlineMissingPayload.refreshTokenSaved, true);
    assert.equal(inlineMissingPayload.state?.channelAppFactory?.slack?.authError, null);

    // 4. Non-app_not_found manifest failure after inline token save returns manifest_error with fresh state preserved.
    seedExpiredFactory();
    const manifestErrRes = await client.rpc(5, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_upgrade_slack_scopes',
        params: {
          accountId: 'chacct:slack:denied1',
          configRefreshToken: 'xoxe-1-fresh-recovery',
        },
      },
    });
    assert.equal(manifestErrRes.result?.isError, undefined);
    const manifestErrPayload = manifestErrRes.result?.structuredContent;
    assert.equal(manifestErrPayload.mode, 'manifest_error');
    assert.equal(manifestErrPayload.refreshTokenSaved, true);
    assert.equal(manifestErrPayload.errorCode, 'access_denied');
    assert.match(manifestErrPayload.errorMessage, /access_denied/);
    assert.equal(manifestErrPayload.state?.channelAppFactory?.slack?.authError, null);
  } finally {
    await client.close();
    mcpEnv.cleanup();
  }

  // Static UI assertions for decoupled Refresh Token card + app_not_found handling + zero U+00B7
  const ctlSrc = fs.readFileSync(
    path.join(PROJECT_ROOT, 'src/ui/components/slack/useSlackChannelController.ts'),
    'utf8'
  );
  const issueRowSrc = fs.readFileSync(
    path.join(PROJECT_ROOT, 'src/ui/components/slack/IssueRow.tsx'),
    'utf8'
  );
  const permViewSrc = fs.readFileSync(
    path.join(PROJECT_ROOT, 'src/ui/components/slack/PermissionsUpgradeView.tsx'),
    'utf8'
  );
  assert.ok(ctlSrc.includes('handleSaveInlineRefreshToken'));
  assert.ok(ctlSrc.includes("res?.mode === 'app_not_found'"));
  assert.ok(ctlSrc.includes("res?.mode === 'manifest_error'"));
  assert.ok(issueRowSrc.includes('export function RefreshTokenRecoveryCard'));
  assert.ok(issueRowSrc.includes('验证并更新 Refresh Token'));
  assert.ok(permViewSrc.includes('RefreshTokenRecoveryCard'));
  assert.ok(permViewSrc.includes('needsRefreshTokenFix'));
  for (const src of [ctlSrc, issueRowSrc, permViewSrc]) {
    assert.equal(src.includes('\u00b7'), false);
  }
});

test('Workspace factory validates ownership, isolates rotation failures, and never clears another team', async () => {
  const env = makeTempEnv();
  const db = new DispatchDb(env.dbPath);
  const opts = { db, secretsPath: env.secretsPath };
  const rotate = (team, seed) => async (url, init) => {
    assert.ok(url.endsWith('/tooling.tokens.rotate'));
    assert.equal(new URLSearchParams(init.body).get('refresh_token'), seed);
    return Response.json({
      ok: true, team_id: team, user_id: 'installer-' + team,
      token: 'mock-config-' + team, refresh_token: 'mock-refresh-' + team,
    });
  };
  const save = (team, returned = team) => saveSlackAppFactory({
    ...opts, teamId: team, configRefreshToken: 'fake-seed', fetchFn: rotate(returned, 'fake-seed'),
  });
  const read = team => getChannelSecret(slackFactoryKeys(team).secret, env.secretsPath);
  try {
    await save('', 'T_ALPHA');
    assert.equal(getSafeSlackAppFactorySummary(opts).teamId, 'T_ALPHA');
    assert.equal(getSafeSlackAppFactorySummary({ ...opts, teamId: 'T_BETA' }).configured, false);
    await assert.rejects(ensureFreshSlackConfigToken({ ...opts, teamId: 'T_BETA' }), /尚未配置/);
    await save('T_BETA');
    const before = fs.readFileSync(env.secretsPath, 'utf8');
    await assert.rejects(save('T_BETA', 'T_ALPHA'), { code: 'SLACK_WORKSPACE_MISMATCH' });
    await assert.rejects(save('', ''), /未返回工作区 ID/);
    await assert.rejects(saveSlackAppFactory({ ...opts, clear: true }), /选择/);
    await assert.rejects(ensureFreshSlackConfigToken(opts), /选择/);
    assert.equal(fs.readFileSync(env.secretsPath, 'utf8'), before);
    const summary = getSafeSlackAppFactorySummary(opts);
    assert.equal(summary.configured, false);
    assert.deepEqual(summary.workspaces.map(w => w.teamId), ['T_ALPHA', 'T_BETA']);
    for (const w of summary.workspaces) {
      assert.equal(w.hasRefreshToken, true);
      assert.ok(w.refreshTokenMask.includes('***'));
      assert.equal(JSON.stringify(summary).includes(read(w.teamId).configRefreshToken), false);
      assert.equal(JSON.stringify(summary).includes(read(w.teamId).configToken), false);
    }
    const force = (teamId, fetchFn) => ensureFreshSlackConfigToken({ ...opts, teamId, force: true, fetchFn });
    await assert.rejects(force('T_ALPHA', rotate('T_BETA', 'mock-refresh-T_ALPHA')),
      { code: 'SLACK_WORKSPACE_MISMATCH' });
    assert.equal(fs.readFileSync(env.secretsPath, 'utf8'), before);
    const results = await Promise.allSettled([
      force('T_ALPHA', async () => Response.json({ ok: false, error: 'token_revoked' })),
      force('T_BETA', rotate('T_BETA', 'mock-refresh-T_BETA')),
    ]);
    assert.equal(results[0].reason.slackError, 'token_revoked');
    assert.equal(results[1].value.teamId, 'T_BETA');
    assert.equal(getSafeSlackAppFactorySummary({ ...opts, teamId: 'T_ALPHA' }).authError.code, 'token_revoked');
    assert.equal(getSafeSlackAppFactorySummary({ ...opts, teamId: 'T_BETA' }).authError, null);
    assert.deepEqual(listSlackFactoryRefreshTargets(opts), []);
    assert.deepEqual(listSlackFactoryRefreshTargets({ ...opts, bufferMs: 24 * 3600_000 }), ['T_BETA']);
    const beta = read('T_BETA');
    await saveSlackAppFactory({ ...opts, teamId: 'T_ALPHA', clear: true });
    assert.equal(read('T_ALPHA'), null);
    assert.deepEqual(read('T_BETA'), beta);
    assert.equal(db.getKv(slackFactoryKeys('T_ALPHA').error, null), null);
    const manual = await saveSlackAppFactory({ ...opts, oauthRedirectUri: 'manual' });
    assert.equal(manual.oauthRedirectUri, 'manual');
    assert.equal(manual.summary.oauthRedirectUri, '');
  } finally {
    db.close();
    env.cleanup();
  }
});

test('Workspace migration preserves bot secrets and bindings, handles collisions and never guesses an unknown team', async () => {
  const env = makeTempEnv();
  const db = new DispatchDb(env.dbPath);
  const account = { id: 'acct-old', provider: 'slack', workspaceId: 'T_OLD', workspaceName: 'Demo' };
  const cfg = {
    channelAccounts: [account, { ...account, id: 'acct-another', workspaceId: 'T_OTHER' }],
    subscriptions: [{ id: 'sub-a', humanChannel: { accountId: account.id, channelId: 'C_OLD' } }],
  };
  const original = structuredClone(cfg);
  const opts = { db, cfg, secretsPath: env.secretsPath };
  const legacy = SLACK_APP_FACTORY_SECRET_KEY;
  const keys = slackFactoryKeys('T_OLD');
  try {
    setChannelSecret(account.id, { botToken: 'mock-bot-token', appToken: 'mock-app-token' }, env.secretsPath);
    const bot = getChannelSecret(account.id, env.secretsPath);
    setChannelSecret(legacy, { configRefreshToken: 'mock-unidentified' }, env.secretsPath);
    assert.ok(getSafeSlackAppFactorySummary(opts).workspaces.every(w => !w.configured));
    await assert.rejects(ensureFreshSlackConfigToken({ ...opts, teamId: 'T_OLD' }), /尚未配置/);
    setChannelSecret(legacy, { configRefreshToken: 'mock-original', teamId: 'T_OLD' }, env.secretsPath);
    db.setKv(SLACK_APP_FACTORY_ERROR_KV, { code: 'invalid_refresh_token', message: 'expired mock-original' });
    const catalog = getSafeSlackAppFactorySummary(opts);
    assert.equal(JSON.stringify(catalog).includes('mock-original'), false);
    assert.equal(catalog.teamId, '');
    assert.equal(catalog.workspaces[0].authError.code, 'invalid_refresh_token');
    assert.equal(catalog.workspaces[1].configured, false);
    assert.equal(db.getKv(SLACK_APP_FACTORY_ERROR_KV, null), null);
    assert.equal(getChannelSecret(legacy, env.secretsPath), null);
    assert.equal(getChannelSecret(keys.secret, env.secretsPath).configRefreshToken, 'mock-original');
    setChannelSecret(legacy, { configRefreshToken: 'older-loser', teamId: 'T_OLD' }, env.secretsPath);
    getSafeSlackAppFactorySummary(opts);
    assert.equal(getChannelSecret(legacy, env.secretsPath), null);
    assert.equal(getChannelSecret(keys.secret, env.secretsPath).configRefreshToken, 'mock-original');
    await assert.rejects(saveSlackAppFactory({ ...opts, clear: true }), /选择/);
    await saveSlackAppFactory({ ...opts, clear: true, teamId: 'T_OLD' });
    assert.deepEqual(cfg, original);
    assert.deepEqual(getChannelSecret(account.id, env.secretsPath), bot);
    assert.equal(fs.statSync(env.secretsPath).mode & 0o777, 0o600);
  } finally {
    db.close();
    env.cleanup();
  }
});

test('Workspace factory skips malformed metadata without losing healthy refresh targets', async () => {
  const env = makeTempEnv();
  const opts = { secretsPath: env.secretsPath };
  try {
    const invalid = { teamId: 'wrong:id', configRefreshToken: 'fake-invalid' };
    setChannelSecret(SLACK_APP_FACTORY_SECRET_KEY, invalid, env.secretsPath);
    setChannelSecret(slackFactoryKeys('T_INVALID').secret, invalid, env.secretsPath);
    setChannelSecret(slackFactoryKeys('T_OTHER').secret, {
      teamId: 'T_WRONG', configRefreshToken: 'fake-mismatch',
    }, env.secretsPath);
    setChannelSecret(slackFactoryKeys('T_VALID').secret, {
      teamId: 'T_VALID', configRefreshToken: 'fake-healthy',
    }, env.secretsPath);
    assert.deepEqual(listSlackFactoryRefreshTargets(opts), ['T_VALID']);
    assert.deepEqual(getSafeSlackAppFactorySummary(opts).workspaces.map(w => w.teamId), ['T_VALID']);
    await assert.rejects(ensureFreshSlackConfigToken({ ...opts, teamId: 'T_OTHER' }), /尚未配置/);
    await assert.rejects(saveSlackAppFactory({ ...opts, teamId: 'wrong:id', clear: true }), /无效/);
    assert.ok(getChannelSecret(slackFactoryKeys('T_VALID').secret, env.secretsPath));
  } finally {
    env.cleanup();
  }
});

test('Workspace MCP reuses one refresh per team across repositories and pins existing bots to their team', async () => {
  const env = makeTempEnv();
  const preloadPath = path.join(env.dir, 'workspace-fetch.mjs');
  const log = path.join(env.dir, 'methods.log');
  fs.writeFileSync(preloadPath, [
    "import fs from 'node:fs';",
    'const log = ' + JSON.stringify(log) + ';',
    'let next = 0;',
    'globalThis.fetch = ' + (async (url, init) => {
      const method = String(url).split('/').pop();
      if (method === 'tooling.tokens.rotate') {
        const token = new URLSearchParams(init.body).get('refresh_token');
        const team = { 'seed-red': 'T_RED', 'seed-blue': 'T_BLUE' }[token];
        if (!team) throw new Error('Unexpected refresh');
        fs.appendFileSync(log, method + ' ' + team + '\n');
        return Response.json({ ok: true, team_id: team, token: 'access-secret-' + team,
          refresh_token: 'rotated-secret-' + team });
      }
      const team = String(init.headers.Authorization).replace('Bearer access-secret-', '');
      if (!['T_BLUE', 'T_RED'].includes(team)) throw new Error('Unexpected workspace credential');
      fs.appendFileSync(log, method + ' ' + team + '\n');
      if (method === 'apps.manifest.create') {
        return Response.json({ ok: true, app_id: 'A_' + team + '_' + ++next,
          credentials: { client_id: 'mock-client', client_secret: 'mock-secret' } });
      }
      if (method === 'apps.manifest.export') {
        return Response.json({ ok: true, manifest: { oauth_config: { scopes: { bot: ['chat:write'] } } } });
      }
      if (method === 'apps.manifest.update') return Response.json({ ok: true });
      throw new Error('Unexpected method ' + method);
    }).toString(),
  ].join('\n'));
  let cfg = createDefaultConfig();
  for (const team of ['T_BLUE', 'T_RED']) {
    cfg = upsertChannelAccount(cfg, {
      id: 'bot-' + team, provider: 'slack', workspaceId: team, workspaceName: 'Same Name',
      appId: 'APP_' + team, accountName: 'Existing', botId: 'B_' + team,
    }).config;
    setChannelSecret('bot-' + team, { botToken: 'bot-secret-' + team, appId: 'APP_' + team }, env.secretsPath);
  }
  for (const [name, team] of [['first', 'T_RED'], ['second', 'T_RED'], ['third', 'T_BLUE']]) {
    cfg = upsertSubscription(cfg, {
      id: 'sub-' + name, repo: 'example/' + name, role: 'control', unit: 'Control',
      humanChannel: { enabled: true, provider: 'slack', accountId: 'bot-' + team, channelId: 'C_' + name },
    }).config;
  }
  saveConfig(cfg, env.cfgPath);
  const original = loadConfig(env.cfgPath);
  const client = startMcpStdioClient({ dataDir: env.dir, preloadPath });
  let id = 1;
  const call = async (action, params, rejection) => {
    const response = await client.rpc(++id, 'tools/call', {
      name: 'ui_channel_action', arguments: { action: 'ui_channel_' + action, params },
    });
    assert.doesNotMatch(JSON.stringify(response), /access-secret-|rotated-secret-|bot-secret-|mock-secret/);
    if (rejection) {
      assert.ok(response.error || response.result?.isError);
      assert.match(JSON.stringify(response), rejection);
      return;
    }
    assert.ok(response.result?.structuredContent, response.result?.content?.[0]?.text);
    return response.result.structuredContent;
  };
  try {
    await client.init();
    await call('save_app_factory', { teamId: 'T_RED', configRefreshToken: 'seed-red' });
    await call('create_slack_app', { botName: 'ControlDemo' }, /选择 Slack 工作区/);
    await call('create_slack_app', { botName: 'ControlDemo', subscriptionId: 'sub-third' }, /尚未配置/);
    const added = await call('create_slack_app', {
      botName: 'DemoBlue', newWorkspace: true, configRefreshToken: 'seed-blue', manualInstall: true,
    });
    assert.equal(added.teamId, 'T_BLUE');
    for (const [subscriptionId, botName, team] of [
      ['sub-first', 'DemoOne', 'T_RED'], ['sub-second', 'DemoTwo', 'T_RED'], ['sub-third', 'DemoOne', 'T_BLUE'],
    ]) {
      const result = await call('create_slack_app', { subscriptionId, botName, manualInstall: true });
      assert.equal(result.teamId, team);
      assert.ok(result.appId.startsWith('A_' + team));
      assert.equal(result.refreshTokenSaved, false);
    }
    const mismatch = { accountId: 'bot-T_RED', teamId: 'T_BLUE' };
    await call('upgrade_slack_scopes', mismatch, /不符/);
    await call('save_app_factory', { ...mismatch, clear: true }, /不符/);
    await call('upgrade_slack_scopes', { accountId: 'bot-T_RED', manualInstall: true });
    await call('save_app_factory', { accountId: 'bot-T_RED', clear: true });
    assert.equal(getChannelSecret(slackFactoryKeys('T_RED').secret, env.secretsPath), null);
    assert.ok(getChannelSecret(slackFactoryKeys('T_BLUE').secret, env.secretsPath));
    assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), [
      'tooling.tokens.rotate T_RED', 'tooling.tokens.rotate T_BLUE',
      'apps.manifest.create T_BLUE', 'apps.manifest.create T_RED', 'apps.manifest.create T_RED',
      'apps.manifest.create T_BLUE', 'apps.manifest.export T_RED', 'apps.manifest.update T_RED',
    ]);
    const after = loadConfig(env.cfgPath);
    assert.deepEqual(after.subscriptions, original.subscriptions);
    assert.deepEqual(after.channelAccounts, original.channelAccounts);
    assert.equal(getChannelSecret('bot-T_RED', env.secretsPath).botToken, 'bot-secret-T_RED');
  } finally {
    await client.close();
    env.cleanup();
  }
});

test('Workspace OAuth rejects a callback from another workspace before saving a bot', async () => {
  let saves = 0;
  const manager = createSlackOAuthSessionManager({ onAuthorized: async () => { saves++; } });
  try {
    const status = await manager.start({
      teamId: 'T_BLUE', appId: 'A_OAUTH', botName: 'Control',
      clientId: 'mock-client', clientSecret: 'mock-secret',
      redirectUri: 'https://example.org/callback',
      fetchFn: async () => Response.json({ ok: true, app_id: 'A_OAUTH', access_token: 'mock-token',
        bot_user_id: 'U_DEMO', team: { id: 'T_RED' } }),
    });
    const params = new URL(status.authorizeUrl).searchParams;
    assert.equal(params.get('team'), 'T_BLUE');
    const url = new URL(status.localCallbackUrl);
    url.searchParams.set('code', 'mock-code');
    url.searchParams.set('state', params.get('state'));
    assert.equal((await fetch(url)).status, 500);
    assert.equal(saves, 0);
    assert.match(manager.getStatus().error, /工作区/);
  } finally {
    manager.close();
  }
});
