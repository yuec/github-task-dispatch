import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  SLACK_APP_FACTORY_SECRET_KEY,
  SLACK_BOT_SCOPES,
  SLACK_PENDING_APP_PREFIX,
  SLACK_PENDING_BY_NAME_PREFIX,
  findDuplicateSlackAccount,
  getChannelSecret,
  isSlackAccountUnhealthy,
  setChannelSecret,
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
import { getRememberedRepoLocalPath } from '../src/shared/workspace.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function makeTempEnv(prefix = 'gtd-m3-fix-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const cfgPath = path.join(dir, 'config.json');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  return {
    dir,
    dbPath,
    cfgPath,
    secretsPath,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function makeFakeGhBin(binDir, scriptBody) {
  fs.mkdirSync(binDir, { recursive: true });
  const binPath = path.join(binDir, 'gh');
  fs.writeFileSync(binPath, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
  return binPath;
}

function initGitRepo(repoDir, remoteUrl) {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['remote', 'add', 'origin', remoteUrl], { cwd: repoDir, stdio: 'ignore' });
}

function startMcpStdioClient({ dataDir, preloadPath = '', extraEnv = {} }) {
  const serverPath = path.join(PROJECT_ROOT, 'src', 'server', 'mcp-server.mjs');
  const nodeArgs = preloadPath
    ? ['--import', pathToFileURL(preloadPath).href, serverPath]
    : [serverPath];
  const child = spawn(process.execPath, nodeArgs, {
    env: {
      ...process.env,
      GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
      GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN: '1',
      GITHUB_TASK_DISPATCH_DISABLE_OSASCRIPT: '1',
      ...extraEnv,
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
        clientInfo: { name: 'm3-test-client', version: '1.0.0' },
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

test('P0-3 & P1-2: ui_bind_conversation and all 8 ui_* handlers preserve caller currentConversationId via buildStateForCall', async () => {
  const env = makeTempEnv('gtd-m3-p03-');
  const repoDir = path.join(env.dir, 'acme-app');
  initGitRepo(repoDir, 'https://github.com/acme/app.git');
  fs.mkdirSync(path.join(repoDir, 'factory'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'factory', 'config.json'),
    JSON.stringify({
      repo: 'acme/app',
      subscriptions: [
        {
          id: 'sub:acme__app:worker',
          repo: 'acme/app',
          unit: 'Worker',
          role: 'worker',
          routeMode: 'per-role',
        },
      ],
    })
  );
  const ghBin = makeFakeGhBin(
    path.join(env.dir, 'bin'),
    `
    const args = process.argv.slice(2);
    if (args[0] === 'api' && args[1] === 'user') {
      process.stdout.write(JSON.stringify({ login: 'octocat' }));
      process.exit(0);
    }
    if (args[0] === 'issue' || args[0] === 'pr') {
      process.stdout.write('[]');
      process.exit(0);
    }
    if (args[0] === 'api' && String(args[1] || '').includes('/issues')) {
      process.stdout.write('[]');
      process.exit(0);
    }
    process.stdout.write('[]');
    `
  );

  const db = new DispatchDb(env.dbPath);
  db.upsertRepoItem({
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 10,
    kind: 'issue',
    title: 'Sample task',
    state: 'open',
    html_url: 'https://github.com/acme/app/issues/10',
    labels: [],
  });
  db.acquireOccupancy({
    memberId: 'worker-1',
    scopeKey: 'github.com|default|acme/app',
    repo: 'acme/app',
    number: 10,
    subscriptionId: 'sub:acme__app:worker',
    slot: 'default',
  });
  db.close();

  let cfg = normalizeConfig({
    repos: [{ repo: 'acme/app', alias: 'app', localPath: repoDir, enabled: true }],
    subscriptions: [
      {
        id: 'sub:acme__app:worker',
        repo: 'acme/app',
        name: 'Worker',
        unit: 'Worker',
        role: 'worker',
        enabled: true,
        routeMode: 'per-role',
      },
    ],
  });
  saveConfig(cfg, env.cfgPath);

  const lsSrv = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      conversations: [{ id: 'conv-target-B', state: { runState: 'RUN_STATE_IDLE' } }],
    }));
  });
  await new Promise((resolve) => lsSrv.listen(0, '127.0.0.1', resolve));
  const lsPort = lsSrv.address().port;

  const client = startMcpStdioClient({
    dataDir: env.dir,
    extraEnv: {
      ANTIGRAVITY_CONVERSATION_ID: 'conv-host-A',
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsPort}`,
      ANTIGRAVITY_CSRF_TOKEN: 'm3-test-csrf',
      GITHUB_TASK_DISPATCH_GH_BIN: ghBin,
    },
  });

  try {
    await client.init();

    // 1. tools/list strictly 5 tools <= 30 chars
    const toolsRes = await client.rpc(2, 'tools/list', {});
    const toolNames = (toolsRes.result?.tools || []).map((t) => t.name);
    assert.deepEqual(
      [...toolNames].sort(),
      ['open_task_dispatch', 'ui_action', 'ui_channel_action', 'ui_get_state', 'window_handshake']
    );
    for (const n of toolNames) {
      assert.ok(n.length <= 30, `Tool name too long: ${n}`);
    }

    // Release seeded occupancy before testing immediate ui_bind_conversation on idle target
    const preReleaseRes = await client.rpc(9, 'tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_release_slot', params: { repo: 'acme/app', number: 10 } },
    });
    assert.equal(preReleaseRes.result?.isError, undefined);
    assert.equal(preReleaseRes.result?.structuredContent?.state?.currentConversationId, 'conv-host-A');

    // 2. ui_bind_conversation targeting conv-target-B must keep caller currentConversationId = conv-host-A
    const bindTargetRes = await client.rpc(3, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_bind_conversation',
        params: {
          subscriptionId: 'sub:acme__app:worker',
          conversationId: 'conv-target-B',
          windowMode: 'bound',
        },
      },
    });
    assert.equal(bindTargetRes.result?.structuredContent?.boundConversationId, 'conv-target-B');
    assert.equal(
      bindTargetRes.result?.structuredContent?.state?.currentConversationId,
      'conv-host-A'
    );

    // 3. Explicit unbind then switch to ephemeral keeps caller currentConversationId = conv-host-A
    const unbindRes = await client.rpc(4, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_bind_conversation',
        params: {
          subscriptionId: 'sub:acme__app:worker',
          windowMode: 'unbind',
        },
      },
    });
    assert.equal(unbindRes.result?.structuredContent?.boundConversationId, '');
    const bindEphRes = await client.rpc(5, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_bind_conversation',
        params: {
          subscriptionId: 'sub:acme__app:worker',
          windowMode: 'ephemeral',
        },
      },
    });
    assert.equal(bindEphRes.result?.structuredContent?.boundConversationId, '');
    assert.equal(
      bindEphRes.result?.structuredContent?.state?.currentConversationId,
      'conv-host-A'
    );

    // 4. All 8 previously omitted handlers preserve currentConversationId = conv-host-A
    const calls = [
      ['ui_save_config', { dispatchEnabled: true }],
      ['ui_sync_now', { repo: 'acme/app' }],
      ['ui_trigger_dispatch', { repo: 'acme/app', number: 10, dryRun: true }],
      ['ui_release_slot', { repo: 'acme/app', number: 10 }],
      ['ui_save_subscription', { subscription: { repo: 'acme/app', unit: 'Reviewer', role: 'judge' } }],
      ['ui_delete_subscription', { subscriptionId: 'sub:acme__app:reviewer' }],
      ['ui_import_factory', { localPath: repoDir }],
      ['ui_delete_repo', { repo: 'acme/app' }],
    ];
    let id = 10;
    for (const [action, params] of calls) {
      const res = await client.rpc(id++, 'tools/call', {
        name: 'ui_action',
        arguments: { action, params },
      });
      assert.equal(res.result?.isError, undefined, `${action} failed: ${JSON.stringify(res)}`);
      assert.equal(
        res.result?.structuredContent?.state?.currentConversationId,
        'conv-host-A',
        `${action} dropped currentConversationId`
      );
    }
  } finally {
    await client.close();
    await new Promise((resolve) => lsSrv.close(resolve));
    env.cleanup();
  }
});

test('P2-3: slow async RPCs reload loadConfig() after I/O so newer config edits are not overwritten or masked', async () => {
  const env = makeTempEnv('gtd-m3-p23-');
  const preloadPath = path.join(env.dir, 'preload-slow.mjs');
  fs.writeFileSync(
    preloadPath,
    `
    import fs from 'node:fs';
    const cfgPath = ${JSON.stringify(env.cfgPath)};
    globalThis.fetch = async (url) => {
      if (String(url).includes('chat.postMessage')) {
        await new Promise((r) => setTimeout(r, 80));
        // Simulate a concurrent config update while Slack send I/O is in flight
        const cur = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        cur.dispatchEnabled = true;
        fs.writeFileSync(cfgPath, JSON.stringify(cur, null, 2));
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({ ok: true, channel: 'C_SLOW', ts: '1700000999.000100', message: {} }),
        };
      }
      throw new Error('Unexpected fetch: ' + url);
    };
    `
  );

  let cfg = createDefaultConfig();
  cfg.dispatchEnabled = false;
  cfg.repos.push({ repo: 'acme/slow', alias: 'slow', enabled: true });
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-slow',
    provider: 'slack',
    accountId: 'U_BOT',
    botId: 'B_BOT',
    scopes: ['chat:write'],
  }).config;
  cfg.subscriptions.push({
    id: 'sub:acme__slow:control',
    repo: 'acme/slow',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-slow', channelId: 'C_SLOW' },
  });
  saveConfig(cfg, env.cfgPath);
  setChannelSecret('acct-slow', { botToken: 'xoxb-mock-slow-1' }, env.secretsPath);

  const client = startMcpStdioClient({ dataDir: env.dir, preloadPath });
  try {
    await client.init();
    const res = await client.rpc(2, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_send_message',
        params: {
          subscriptionId: 'sub:acme__slow:control',
          text: 'hello slow path',
        },
      },
    });
    assert.equal(res.result?.isError, undefined);
    assert.equal(res.result?.structuredContent?.ok, true);
    assert.equal(res.result?.structuredContent?.state?.config?.dispatchEnabled, true);
  } finally {
    await client.close();
    const verifyDb = new DispatchDb(env.dbPath);
    try {
      const sentRows = verifyDb.listChannelMessages({
        subscriptionId: 'sub:acme__slow:control',
        provider: 'slack',
        channelId: 'C_SLOW',
        limit: 20,
      });
      assert.equal(sentRows.at(-1)?.raw?.source, 'agent_sent');
    } finally {
      verifyDb.close();
    }
    env.cleanup();
  }
});

test('P0-2: ui_channel_create_slack_app handles refreshTokenSaved create_error, token_expired, subscriptionId, and OAuth listen manual_install fallback', async () => {
  const env = makeTempEnv('gtd-m3-p02-');
  const preloadPath = path.join(env.dir, 'preload-p02.mjs');
  const failListenFlag = path.join(env.dir, 'fail-listen.flag');
  const modeFile = path.join(env.dir, 'create-mode.txt');
  fs.writeFileSync(modeFile, 'invalid_manifest');

  fs.writeFileSync(
    preloadPath,
    `
    import fs from 'node:fs';
    import net from 'node:net';
    const failFlag = ${JSON.stringify(failListenFlag)};
    const modeFile = ${JSON.stringify(modeFile)};
    const origListen = net.Server.prototype.listen;
    net.Server.prototype.listen = function (...args) {
      if (fs.existsSync(failFlag)) {
        const err = new Error('EADDRINUSE simulated');
        queueMicrotask(() => this.emit('error', err));
        return this;
      }
      return origListen.apply(this, args);
    };
    let rotateCount = 0;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith('/tooling.tokens.rotate')) {
        rotateCount += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            token: 'xoxe-mock-cfg-' + rotateCount,
            refresh_token: 'xoxe-mock-ref-rotated-' + rotateCount,
            team_id: 'T_P02',
            user_id: 'U_P02',
            exp: Math.floor((Date.now() + 3600_000) / 1000),
          }),
        };
      }
      if (u.endsWith('/apps.manifest.create')) {
        const auth = String(init?.headers?.Authorization || init?.headers?.authorization || '');
        if (auth.includes('xoxe-expired')) {
          return { ok: true, status: 200, json: async () => ({ ok: false, error: 'token_expired' }) };
        }
        const mode = fs.readFileSync(modeFile, 'utf8').trim();
        if (mode === 'invalid_manifest') {
          return { ok: true, status: 200, json: async () => ({ ok: false, error: 'invalid_manifest' }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            app_id: 'A_P02_OK',
            credentials: { client_id: 'C_P02', client_secret: 'S_P02' },
          }),
        };
      }
      throw new Error('Unexpected fetch: ' + u);
    };
    `
  );

  saveConfig(createDefaultConfig(), env.cfgPath);
  const client = startMcpStdioClient({ dataDir: env.dir, preloadPath });
  try {
    await client.init();

    // 1. Single-use token saved, createSlackBotApp fails with invalid_manifest -> returns structured create_error + state
    const errRes = await client.rpc(2, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_slack_app',
        params: {
          botName: 'ControlP02',
          configRefreshToken: 'xoxe-1-singleuse-p02',
          subscriptionId: 'sub:acme__p02:control',
        },
      },
    });
    assert.equal(errRes.result?.isError, undefined);
    const errPayload = errRes.result?.structuredContent;
    assert.equal(errPayload.duplicate, false);
    assert.equal(errPayload.mode, 'create_error');
    assert.equal(errPayload.refreshTokenSaved, true);
    assert.equal(errPayload.errorCode, 'invalid_manifest');
    assert.equal(errPayload.state?.channelAppFactory?.slack?.configured, true);
    assert.equal(
      getChannelSecret(SLACK_APP_FACTORY_SECRET_KEY + ':T_P02', env.secretsPath)?.configRefreshToken,
      'xoxe-mock-ref-rotated-1'
    );

    // 2. OAuth local listen fails after createSlackBotApp succeeds -> manual_install fallback with oauthError & state
    fs.writeFileSync(modeFile, 'ok');
    fs.writeFileSync(failListenFlag, '1');
    const oauthFailRes = await client.rpc(3, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_slack_app',
        params: {
          botName: 'ControlP02',
          subscriptionId: 'sub:acme__p02:control',
        },
      },
    });
    assert.equal(oauthFailRes.result?.isError, undefined);
    const manualFallback = oauthFailRes.result?.structuredContent;
    assert.equal(manualFallback.duplicate, false);
    assert.equal(manualFallback.mode, 'manual_install');
    assert.equal(manualFallback.appId, 'A_P02_OK');
    assert.ok(manualFallback.installPageUrl.includes('A_P02_OK'));
    assert.ok(manualFallback.socketTokenPageUrl.includes('A_P02_OK'));
    assert.match(manualFallback.oauthError, /EADDRINUSE/);
    assert.ok(manualFallback.state);

    // 3. Successful OAuth start propagates subscriptionId on oauthStatus
    fs.rmSync(failListenFlag, { force: true });
    const okRes = await client.rpc(4, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_slack_app',
        params: {
          botName: 'ControlP02',
          subscriptionId: 'sub:acme__p02:control',
        },
      },
    });
    const okPayload = okRes.result?.structuredContent;
    assert.equal(okPayload.mode, 'oauth');
    assert.equal(okPayload.reusedPending, true);
    assert.equal(okPayload.oauthStatus?.subscriptionId, 'sub:acme__p02:control');
    await client.rpc(5, 'tools/call', {
      name: 'ui_channel_action',
      arguments: { action: 'ui_channel_oauth_status', params: { action: 'cancel' } },
    });

    // 4. Expired configToken without refreshToken -> factory_reauth_required
    setChannelSecret(
      SLACK_APP_FACTORY_SECRET_KEY + ':T_P02',
      { teamId: 'T_P02', configToken: 'xoxe-expired-no-ref', configRefreshToken: '', expiresAt: Date.now() - 1000 },
      env.secretsPath
    );
    const expRes = await client.rpc(6, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_slack_app',
        params: { botName: 'ControlP02Exp', allowDuplicate: true },
      },
    });
    assert.equal(expRes.result?.isError, undefined);
    assert.equal(expRes.result?.structuredContent?.mode, 'factory_reauth_required');
    assert.equal(expRes.result?.structuredContent?.errorCode, 'token_expired');
  } finally {
    await client.close();
    env.cleanup();
  }
});

test('P1-1: ui_channel_upgrade_slack_scopes saves token before discovery, defers appId persist, handles token_expired & OAuth listen fallback', async () => {
  const env = makeTempEnv('gtd-m3-p11-');
  const preloadPath = path.join(env.dir, 'preload-p11.mjs');
  const failListenFlag = path.join(env.dir, 'fail-listen.flag');
  const botModeFile = path.join(env.dir, 'bot-mode.txt');
  fs.writeFileSync(botModeFile, 'revoked');

  fs.writeFileSync(
    preloadPath,
    `
    import fs from 'node:fs';
    import net from 'node:net';
    const failFlag = ${JSON.stringify(failListenFlag)};
    const botModeFile = ${JSON.stringify(botModeFile)};
    const origListen = net.Server.prototype.listen;
    net.Server.prototype.listen = function (...args) {
      if (fs.existsSync(failFlag)) {
        const err = new Error('EACCES oauth bind');
        queueMicrotask(() => this.emit('error', err));
        return this;
      }
      return origListen.apply(this, args);
    };
    let rotateCount = 0;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith('/tooling.tokens.rotate')) {
        rotateCount += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            token: 'xoxe-mock-p11-cfg-' + rotateCount,
            refresh_token: 'xoxe-mock-p11-ref-' + rotateCount,
            team_id: 'T_P11',
            user_id: 'U_P11',
            exp: Math.floor((Date.now() + 3600_000) / 1000),
          }),
        };
      }
      if (u.includes('/bots.info')) {
        const mode = fs.readFileSync(botModeFile, 'utf8').trim();
        if (mode === 'revoked') {
          return { ok: true, status: 200, json: async () => ({ ok: false, error: 'token_revoked' }) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, bot: { id: 'B_P11', app_id: 'A_DISCOVERED' } }) };
      }
      if (u.endsWith('/apps.manifest.export')) {
        const auth = String(init?.headers?.Authorization || init?.headers?.authorization || '');
        if (auth.includes('xoxe-expired')) {
          return { ok: true, status: 200, json: async () => ({ ok: false, error: 'token_expired' }) };
        }
        const body = JSON.parse(String(init?.body || '{}'));
        if (body.app_id === 'A_DISCOVERED') {
          return { ok: true, status: 200, json: async () => ({ ok: false, error: 'access_denied' }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            manifest: {
              oauth_config: { redirect_urls: [], scopes: { bot: ['channels:read', 'chat:write'] } },
            },
          }),
        };
      }
      if (u.endsWith('/apps.manifest.update')) {
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      throw new Error('Unexpected fetch: ' + u);
    };
    `
  );

  let cfg = createDefaultConfig();
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-no-appid',
    workspaceId: 'T_P11',
    provider: 'slack',
    accountId: 'U_BOT_1',
    botId: 'B_P11',
    appId: '',
    scopes: ['channels:read', 'chat:write'],
  }).config;
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-with-appid',
    workspaceId: 'T_P11',
    provider: 'slack',
    accountId: 'U_BOT_2',
    botId: 'B_BOT_2',
    appId: 'A_READY_P11',
    scopes: ['channels:read', 'chat:write'],
  }).config;
  saveConfig(cfg, env.cfgPath);
  setChannelSecret('acct-no-appid', { botToken: 'xoxb-mock-revoked-1' }, env.secretsPath);
  setChannelSecret(
    'acct-with-appid',
    { botToken: 'xoxb-mock-ready-2', appId: 'A_READY_P11', clientId: 'C_R', clientSecret: 'S_R' },
    env.secretsPath
  );

  const client = startMcpStdioClient({ dataDir: env.dir, preloadPath });
  try {
    await client.init();

    // 1. bots.info fails (token_revoked), but incoming refresh token was saved FIRST
    const res1 = await client.rpc(2, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_upgrade_slack_scopes',
        params: {
          accountId: 'acct-no-appid',
          configRefreshToken: 'xoxe-1-p11-fresh',
        },
      },
    });
    assert.equal(res1.result?.isError, undefined);
    const p1 = res1.result?.structuredContent;
    assert.equal(p1.mode, 'app_not_found');
    assert.equal(p1.refreshTokenSaved, true);
    assert.equal(p1.errorCode, 'token_revoked');
    assert.equal(p1.state?.channelAppFactory?.slack?.configured, true);

    // 2. bots.info discovers A_DISCOVERED, but manifest.export fails -> A_DISCOVERED must NOT be persisted!
    fs.writeFileSync(botModeFile, 'ok');
    const res2 = await client.rpc(3, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_upgrade_slack_scopes',
        params: {
          accountId: 'acct-no-appid',
          configRefreshToken: 'xoxe-1-p11-fresh-2',
        },
      },
    });
    const p2 = res2.result?.structuredContent;
    assert.equal(p2.mode, 'manifest_error');
    assert.equal(p2.appId, 'A_DISCOVERED');
    const cfgAfterFail = loadConfig(env.cfgPath);
    assert.equal(cfgAfterFail.channelAccounts.find((a) => a.id === 'acct-no-appid').appId, '');
    assert.equal(getChannelSecret('acct-no-appid', env.secretsPath).appId, undefined);

    // 3. OAuth listen error after manifest.update -> manual_install fallback + subscriptionId on success
    fs.writeFileSync(failListenFlag, '1');
    const res3 = await client.rpc(4, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_upgrade_slack_scopes',
        params: {
          accountId: 'acct-with-appid',
          subscriptionId: 'sub:acme__p11:control',
        },
      },
    });
    const p3 = res3.result?.structuredContent;
    assert.equal(p3.updated, true);
    assert.equal(p3.mode, 'manual_install');
    assert.equal(p3.appId, 'A_READY_P11');
    assert.match(p3.oauthError, /EACCES/);
    assert.ok(p3.state);

    fs.rmSync(failListenFlag, { force: true });
    const res4 = await client.rpc(5, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_upgrade_slack_scopes',
        params: {
          accountId: 'acct-with-appid',
          subscriptionId: 'sub:acme__p11:control',
        },
      },
    });
    assert.equal(res4.result?.structuredContent?.mode, 'oauth');
    assert.equal(
      res4.result?.structuredContent?.oauthStatus?.subscriptionId,
      'sub:acme__p11:control'
    );
    await client.rpc(6, 'tools/call', {
      name: 'ui_channel_action',
      arguments: { action: 'ui_channel_oauth_status', params: { action: 'cancel' } },
    });

    // 4. token_expired without refresh token -> factory_reauth_required
    setChannelSecret(
      SLACK_APP_FACTORY_SECRET_KEY + ':T_P11',
      { teamId: 'T_P11', configToken: 'xoxe-expired', configRefreshToken: '', expiresAt: Date.now() - 1000 },
      env.secretsPath
    );
    const res5 = await client.rpc(7, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_upgrade_slack_scopes',
        params: { accountId: 'acct-with-appid' },
      },
    });
    assert.equal(res5.result?.isError, undefined);
    assert.equal(res5.result?.structuredContent?.mode, 'factory_reauth_required');
    assert.equal(res5.result?.structuredContent?.errorCode, 'token_expired');
  } finally {
    await client.close();
    env.cleanup();
  }
});

test('P1-3 & P2-5: ui_channel_save_account verifies appToken, rediscovers appId on botToken change, preserves scopes/appId, clears errors, and delete cleans up', async () => {
  const env = makeTempEnv('gtd-m3-p13-');
  const preloadPath = path.join(env.dir, 'preload-p13.mjs');
  const omitScopeFlag = path.join(env.dir, 'omit-scopes.flag');
  const badSocketFlag = path.join(env.dir, 'bad-socket.flag');

  fs.writeFileSync(
    preloadPath,
    `
    import fs from 'node:fs';
    const omitScopeFlag = ${JSON.stringify(omitScopeFlag)};
    const badSocketFlag = ${JSON.stringify(badSocketFlag)};
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/auth.test')) {
        const auth = String(init?.headers?.Authorization || init?.headers?.authorization || '');
        const isBot2 = auth.includes('xoxb-mock-new-222');
        const headers = fs.existsSync(omitScopeFlag)
          ? new Map()
          : new Map([['x-oauth-scopes', isBot2 ? 'channels:read,chat:write,files:read' : 'channels:read,chat:write']]);
        return {
          ok: true,
          status: 200,
          headers,
          json: async () => ({
            ok: true,
            user_id: isBot2 ? 'U_BOT_2' : 'U_BOT_1',
            bot_id: isBot2 ? 'B_BOT_2' : 'B_BOT_1',
            user: 'verified_name',
            team_id: 'T_P13',
            team: 'P13 Team',
          }),
        };
      }
      if (u.includes('/bots.info')) {
        const isBot2 = u.includes('bot=B_BOT_2');
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            bot: { id: isBot2 ? 'B_BOT_2' : 'B_BOT_1', app_id: isBot2 ? 'A_NEW_2' : 'A_OLD_1' },
          }),
        };
      }
      if (u.includes('/apps.connections.open')) {
        if (fs.existsSync(badSocketFlag)) {
          return { ok: true, status: 200, json: async () => ({ ok: false, error: 'invalid_auth' }) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, url: 'wss://wss.slack.com/ok' }) };
      }
      if (u.includes('/users.list')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, members: [], response_metadata: { next_cursor: '' } }) };
      }
      throw new Error('Unexpected fetch: ' + u);
    };
    `
  );

  let cfg = createDefaultConfig();
  cfg.repos.push({ repo: 'acme/p13', alias: 'p13', enabled: true });
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-p13',
    provider: 'slack',
    appId: 'A_OLD_1',
    accountId: 'U_BOT_1',
    botId: 'B_BOT_1',
    accountName: 'old_bot',
    scopes: ['channels:read', 'chat:write'],
    transportMode: 'polling',
  }).config;
  cfg.subscriptions.push({
    id: 'sub:acme__p13:control',
    repo: 'acme/p13',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-p13', channelId: 'C_P13' },
  });
  saveConfig(cfg, env.cfgPath);
  setChannelSecret('acct-p13', { botToken: 'xoxb-mock-old-111', appId: 'A_OLD_1' }, env.secretsPath);
  setChannelSecret(`${SLACK_PENDING_APP_PREFIX}A_NEW_2`, { appId: 'A_NEW_2', botName: 'Display Bot Name', clientId: 'C2', clientSecret: 'S2' }, env.secretsPath);
  setChannelSecret(`${SLACK_PENDING_BY_NAME_PREFIX}display bot name`, { appId: 'A_NEW_2' }, env.secretsPath);
  setChannelSecret(`${SLACK_PENDING_BY_NAME_PREFIX}verified_name`, { appId: 'A_NEW_2' }, env.secretsPath);

  const db = new DispatchDb(env.dbPath);
  db.upsertChannelCursor('sub:acme__p13:control', 'slack', 'C_P13', { cursor: '1700.1', lastError: 'old_auth_err' });
  db.setKv('channel_runtime_status', { 'acct-p13': { status: 'error', lastError: 'old_auth_err' } });
  db.enqueueChannelInbox({
    eventKey: 'ch:slack:sub:acme__p13:control:C_P13:1',
    subscriptionId: 'sub:acme__p13:control',
    provider: 'slack',
    channelId: 'C_P13',
    messageId: '1',
    senderId: 'U1',
    senderName: 'Alice',
    textPreview: 'hi',
    prompt: 'hi',
    status: 'pending',
  });
  db.close();

  const client = startMcpStdioClient({ dataDir: env.dir, preloadPath });
  try {
    await client.init();

    // 1. Socket mode rejects bad appToken via apps.connections.open
    fs.writeFileSync(badSocketFlag, '1');
    const badSockRes = await client.rpc(2, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_save_account',
        params: {
          provider: 'slack',
          accountRecordId: 'acct-p13',
          transportMode: 'socket',
          credentials: { appToken: 'xapp-mock-bad-sock' },
        },
      },
    });
    assert.equal(badSockRes.result?.isError, true);

    // 2. Valid socket appToken-only update preserves existing appId & scopes (even if x-oauth-scopes header absent), clears cursor/runtime errors
    fs.rmSync(badSocketFlag, { force: true });
    fs.writeFileSync(omitScopeFlag, '1');
    const okSockRes = await client.rpc(3, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_save_account',
        params: {
          provider: 'slack',
          accountRecordId: 'acct-p13',
          transportMode: 'socket',
          credentials: { appToken: 'xapp-mock-good-sock' },
        },
      },
    });
    assert.equal(okSockRes.result?.isError, undefined);
    const sockAcct = okSockRes.result?.structuredContent?.account;
    assert.equal(sockAcct.appId, 'A_OLD_1');
    assert.deepEqual(sockAcct.scopes, ['channels:read', 'chat:write']);
    const stateAfterSave = okSockRes.result?.structuredContent?.state;
    assert.equal(stateAfterSave.channelCursors[0].last_error, '');
    assert.equal(stateAfterSave.channelRuntimeStatus['acct-p13'], undefined);

    // 3. Changing botToken rediscovers new appId (A_NEW_2) and deletes BOTH pending-by-name keys
    fs.rmSync(omitScopeFlag, { force: true });
    const botChangeRes = await client.rpc(4, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_save_account',
        params: {
          provider: 'slack',
          accountRecordId: 'acct-p13',
          credentials: { botToken: 'xoxb-mock-new-222' },
        },
      },
    });
    const changedAcct = botChangeRes.result?.structuredContent?.account;
    assert.equal(changedAcct.appId, 'A_NEW_2');
    assert.equal(getChannelSecret(`${SLACK_PENDING_BY_NAME_PREFIX}display bot name`, env.secretsPath), null);
    assert.equal(getChannelSecret(`${SLACK_PENDING_BY_NAME_PREFIX}verified_name`, env.secretsPath), null);

    // 4. ui_channel_delete_account resets cursor, dismisses inbox, clears runtime status, and cancels matching OAuth
    const delRes = await client.rpc(5, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_delete_account',
        params: { accountId: 'acct-p13' },
      },
    });
    assert.equal(delRes.result?.structuredContent?.removed, true);
    const verifyDb = new DispatchDb(env.dbPath);
    try {
      assert.equal(verifyDb.listChannelCursors({ subscriptionId: 'sub:acme__p13:control' }).length, 0);
      assert.equal(
        verifyDb.listChannelInboxItems({ subscriptionId: 'sub:acme__p13:control', statuses: ['pending'] }).length,
        0
      );
    } finally {
      verifyDb.close();
    }
  } finally {
    await client.close();
    env.cleanup();
  }
});

test('P1-2, F44, P2-1, P2-7, P2-13: create_target inviteErrors/name_taken, join_target, test_send, scope refresh, retry_inbox scoping, and send_message state', async () => {
  const env = makeTempEnv('gtd-m3-chan-');
  const preloadPath = path.join(env.dir, 'preload-chan.mjs');
  const joinFailFlag = path.join(env.dir, 'join-fail.flag');
  const scopeUpgradeFlag = path.join(env.dir, 'scope-upgrade.flag');

  fs.writeFileSync(
    preloadPath,
    `
    import fs from 'node:fs';
    const joinFailFlag = ${JSON.stringify(joinFailFlag)};
    const scopeUpgradeFlag = ${JSON.stringify(scopeUpgradeFlag)};
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/auth.test')) {
        const scopes = fs.existsSync(scopeUpgradeFlag)
          ? ${JSON.stringify(SLACK_BOT_SCOPES.join(','))}
          : 'channels:read,groups:write,chat:write';
        return {
          ok: true,
          status: 200,
          headers: new Map([['x-oauth-scopes', scopes]]),
          json: async () => ({ ok: true, user_id: 'U_BOT', bot_id: 'B_BOT', user: 'Control', team_id: 'T1', team: 'Team' }),
        };
      }
      if (u.includes('/conversations.list')) {
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({
            ok: true,
            channels: [{ id: 'C_VIS', name: 'ctrl-taken-2', is_private: true, is_member: true }],
            response_metadata: { next_cursor: '' },
          }),
        };
      }
      if (u.includes('/conversations.create')) {
        const body = JSON.parse(String(init?.body || '{}'));
        if (body.name === 'ctrl-taken' || body.name === 'ctrl-auto') {
          return { ok: true, status: 200, json: async () => ({ ok: false, error: 'name_taken' }) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, channel: { id: 'G_NEW_1', name: body.name, is_private: true } }) };
      }
      if (u.includes('/conversations.invite')) {
        return { ok: true, status: 200, json: async () => ({ ok: false, error: 'user_not_found' }) };
      }
      if (u.includes('/conversations.join')) {
        if (fs.existsSync(joinFailFlag)) {
          return { ok: true, status: 200, json: async () => ({ ok: false, error: 'missing_scope', needed: 'channels:join' }) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, channel: { id: 'C_PUB_1' } }) };
      }
      if (u.includes('/conversations.history')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, messages: [], response_metadata: { next_cursor: '' } }) };
      }
      if (u.includes('/chat.postMessage')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, channel: 'C_PUB_1', ts: '1700000777.000100', message: {} }) };
      }
      if (u.includes('/files.getUploadURLExternal')) {
        return { ok: true, status: 200, json: async () => ({ ok: false, error: 'missing_scope', needed: 'files:write' }) };
      }
      if (u.includes('/users.list')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, members: [{ id: 'U_ALICE', name: 'alice', profile: { display_name: 'Alice' } }], response_metadata: { next_cursor: '' } }) };
      }
      throw new Error('Unexpected fetch: ' + u);
    };
    `
  );

  let cfg = createDefaultConfig();
  cfg.dispatchEnabled = false;
  cfg.repos.push({ repo: 'acme/chan', alias: 'chan', enabled: true });
  cfg.repos.push({ repo: 'acme/other', alias: 'other', enabled: true });
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-chan',
    provider: 'slack',
    accountId: 'U_BOT',
    botId: 'B_BOT',
    installerUserId: 'U_INSTALLER',
    scopes: ['channels:read', 'groups:write', 'chat:write'],
  }).config;
  cfg.subscriptions.push({
    id: 'sub:acme__chan:control',
    repo: 'acme/chan',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-chan', channelId: 'C_PUB_1' },
  });
  cfg.subscriptions.push({
    id: 'sub:acme__other:control',
    repo: 'acme/other',
    name: 'OtherControl',
    unit: 'Control',
    role: 'control',
    enabled: true,
    humanChannel: { enabled: true, provider: 'slack', accountId: 'acct-chan', channelId: 'C_OTHER' },
  });
  saveConfig(cfg, env.cfgPath);
  setChannelSecret('acct-chan', { botToken: 'xoxb-mock-chan-1' }, env.secretsPath);

  const db = new DispatchDb(env.dbPath);
  db.upsertChannelCursor('sub:acme__chan:control', 'slack', 'C_PUB_1', { cursor: '1700.1', lastError: 'stale_err' });
  db.setKv('channel_runtime_status', { 'acct-chan': { status: 'error', lastError: 'stale_err', transportMode: 'polling' } });
  const itemA = db.enqueueChannelInbox({
    eventKey: 'ch:slack:sub:acme__chan:control:C_PUB_1:10',
    subscriptionId: 'sub:acme__chan:control',
    provider: 'slack',
    channelId: 'C_PUB_1',
    messageId: '10',
    senderId: 'U1',
    senderName: 'Alice',
    textPreview: 'a',
    prompt: 'a',
    status: 'failed',
  }).row;
  const itemB = db.enqueueChannelInbox({
    eventKey: 'ch:slack:sub:acme__other:control:C_OTHER:20',
    subscriptionId: 'sub:acme__other:control',
    provider: 'slack',
    channelId: 'C_OTHER',
    messageId: '20',
    senderId: 'U1',
    senderName: 'Alice',
    textPreview: 'b',
    prompt: 'b',
    status: 'waiting_target',
  }).row;
  db.close();

  const client = startMcpStdioClient({ dataDir: env.dir, preloadPath });
  try {
    await client.init();

    // 1. ui_channel_create_target forwards inviteErrors on partial invite failure
    const createRes = await client.rpc(2, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_target',
        params: { accountId: 'acct-chan', repo: 'acme/chan' },
      },
    });
    const cp = createRes.result?.structuredContent;
    assert.equal(cp.ok, true);
    assert.equal(cp.channelId, 'G_NEW_1');
    assert.equal(cp.inviteErrors.length, 1);
    assert.equal(cp.inviteErrors[0].slackError, 'user_not_found');

    // 2. F44 name_taken with explicit channelName returns structured JSON (not isError) with suggestedChannelName skipping visible ctrl-taken-2
    const takenRes = await client.rpc(3, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_target',
        params: { accountId: 'acct-chan', repo: 'acme/taken', channelName: 'ctrl-taken' },
      },
    });
    assert.equal(takenRes.result?.isError, undefined);
    const tp = takenRes.result?.structuredContent;
    assert.equal(tp.ok, false);
    assert.equal(tp.nameTaken, true);
    assert.equal(tp.slackError, 'name_taken');
    assert.equal(tp.channelName, 'ctrl-taken');
    assert.equal(tp.suggestedChannelName, 'ctrl-taken-3');

    // 2b. Default one-click call (no explicit channelName) auto-suffixes name_taken to ctrl-auto-2
    const autoRes = await client.rpc(31, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_target',
        params: { accountId: 'acct-chan', repo: 'acme/auto' },
      },
    });
    assert.equal(autoRes.result?.isError, undefined);
    const ap = autoRes.result?.structuredContent;
    assert.equal(ap.ok, true);
    assert.equal(ap.created, true);
    assert.equal(ap.channelName, 'ctrl-auto-2');
    assert.equal(ap.fallbackFromName, 'ctrl-auto');

    // 3. ui_channel_join_target missing_scope returns structured payload; success clears errors & refreshes scopes
    fs.writeFileSync(joinFailFlag, '1');
    const joinMiss = await client.rpc(4, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_join_target',
        params: { accountId: 'acct-chan', channelId: 'C_PUB_1' },
      },
    });
    assert.equal(joinMiss.result?.isError, undefined);
    assert.equal(joinMiss.result?.structuredContent?.slackError, 'missing_scope');
    assert.equal(joinMiss.result?.structuredContent?.needed, 'channels:join');

    fs.rmSync(joinFailFlag, { force: true });
    fs.writeFileSync(scopeUpgradeFlag, '1');
    const joinOk = await client.rpc(5, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_join_target',
        params: { accountId: 'acct-chan', channelId: 'C_PUB_1' },
      },
    });
    assert.equal(joinOk.result?.structuredContent?.ok, true);
    assert.equal(joinOk.result?.structuredContent?.state?.channelCursors.find((c) => c.subscription_id === 'sub:acme__chan:control')?.last_error, '');
    assert.equal(joinOk.result?.structuredContent?.state?.channelRuntimeStatus['acct-chan'].lastError, '');
    assert.equal(joinOk.result?.structuredContent?.state?.channelScopeGaps['acct-chan'], undefined);

    // 4. ui_channel_test_send returns state and clears cursor/runtime errors
    const dbErr = new DispatchDb(env.dbPath);
    dbErr.upsertChannelCursor('sub:acme__chan:control', 'slack', 'C_PUB_1', { cursor: '1700.1', lastError: 'err_before_test' });
    dbErr.setKv('channel_runtime_status', { 'acct-chan': { status: 'error', lastError: 'err_before_test', transportMode: 'polling' } });
    dbErr.close();
    const testSendRes = await client.rpc(6, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_test_send',
        params: { subscriptionId: 'sub:acme__chan:control' },
      },
    });
    assert.equal(testSendRes.result?.structuredContent?.ok, true);
    assert.equal(testSendRes.result?.structuredContent?.state?.channelCursors.find((c) => c.subscription_id === 'sub:acme__chan:control')?.last_error, '');
    assert.equal(testSendRes.result?.structuredContent?.state?.channelRuntimeStatus['acct-chan'].lastError, '');

    // 5. ui_channel_retry_inbox with id only scopes to itemA's subscription and reports dispatchEnabled: false
    const retryRes = await client.rpc(7, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_retry_inbox',
        params: { id: itemA.id },
      },
    });
    const rp = retryRes.result?.structuredContent;
    assert.equal(rp.dispatchEnabled, false);
    assert.equal(rp.resetCount, 1);
    const verifyDb = new DispatchDb(env.dbPath);
    try {
      assert.equal(verifyDb.getChannelInboxById(itemA.id).status, 'pending');
      assert.equal(verifyDb.getChannelInboxById(itemB.id).status, 'waiting_target');
    } finally {
      verifyDb.close();
    }

    // 6. ui_channel_send_message returns state even when lacksFileWriteScope triggers
    const sendMissingScopeRes = await client.rpc(8, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_send_message',
        params: {
          subscriptionId: 'sub:acme__chan:control',
          text: 'upload',
          files: [{ name: 'a.txt', data: Buffer.from('hello').toString('base64') }],
        },
      },
    });
    assert.equal(sendMissingScopeRes.result?.structuredContent?.ok, false);
    assert.equal(sendMissingScopeRes.result?.structuredContent?.missingScope, true);
    assert.ok(sendMissingScopeRes.result?.structuredContent?.state);

    // 7. P2-13: ui_channel_list_targets and ui_channel_list_messages (refresh: true) persist refreshed scopes
    fs.rmSync(scopeUpgradeFlag, { force: true });
    const listTargetsRes = await client.rpc(9, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_list_targets',
        params: { accountId: 'acct-chan' },
      },
    });
    assert.ok(listTargetsRes.result?.structuredContent?.channels);
    assert.ok(listTargetsRes.result?.structuredContent?.state?.channelScopeGaps?.['acct-chan']);

    fs.writeFileSync(scopeUpgradeFlag, '1');
    const listMsgsRes = await client.rpc(10, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_list_messages',
        params: { subscriptionId: 'sub:acme__chan:control', refresh: true },
      },
    });
    assert.equal(listMsgsRes.result?.structuredContent?.scopeGap, null);
    assert.deepEqual(
      loadConfig(env.cfgPath).channelAccounts.find((a) => a.id === 'acct-chan').scopes,
      SLACK_BOT_SCOPES
    );
  } finally {
    await client.close();
    env.cleanup();
  }
});

test('P0-7, P1-13, P1-18, P1-19, P2-1: subscription uniqueness, replaceExisting dispatch_log purge, path validation/memory, sync slug check, and post_comment warning', async () => {
  const env = makeTempEnv('gtd-m3-repo-');
  const repoDir = path.join(env.dir, 'acme-repo');
  initGitRepo(repoDir, 'https://github.com/acme/repo.git');

  const commentSyncFlag = path.join(env.dir, 'fail-sync.flag');
  const ghBin = makeFakeGhBin(
    path.join(env.dir, 'bin'),
    `
    import fs from 'node:fs';
    const args = process.argv.slice(2);
    if (args[0] === 'api' && args[1] === 'user') {
      process.stdout.write(JSON.stringify({ login: 'octocat' }));
      process.exit(0);
    }
    if (args[0] === 'label' && args[1] === 'create') {
      process.exit(0);
    }
    if (args.some((a) => String(a).includes('/comments')) && args.includes('POST')) {
      process.stdout.write(JSON.stringify({ id: 9001, body: 'hi' }));
      process.exit(0);
    }
    if (
      (args[0] === 'issue' && args[1] === 'view') ||
      args.some((a) => String(a).includes('/issues/5'))
    ) {
      if (fs.existsSync(${JSON.stringify(commentSyncFlag)})) {
        process.stderr.write('simulated gh timeout');
        process.exit(1);
      }
      process.stdout.write(JSON.stringify({ number: 5, title: 'T5', state: 'OPEN', labels: [] }));
      process.exit(0);
    }
    process.stdout.write('[]');
    `
  );

  const db = new DispatchDb(env.dbPath);
  db.upsertRepoItem({
    scopeKey: 'github.com|default|acme/repo',
    repo: 'acme/repo',
    number: 5,
    kind: 'issue',
    title: 'T5',
    state: 'open',
    html_url: 'https://github.com/acme/repo/issues/5',
  });
  db.claimDispatchEvent({
    eventKey: 'sub:acme__repo:worker:5:e1',
    subscriptionId: 'sub:acme__repo:worker',
    scopeKey: 'github.com|default|acme/repo',
    repo: 'acme/repo',
    number: 5,
    unit: 'Worker',
    slot: 'default',
  });
  db.close();

  const initCfg = normalizeConfig({
    repos: [{ repo: 'acme/repo', alias: 'repo', localPath: repoDir, enabled: true }],
    subscriptions: [
      {
        id: 'sub:acme__repo:worker',
        repo: 'acme/repo',
        name: 'Worker',
        unit: 'Worker',
        role: 'worker',
        enabled: true,
      },
    ],
  });
  saveConfig(initCfg, env.cfgPath);

  const client = startMcpStdioClient({
    dataDir: env.dir,
    extraEnv: {
      GITHUB_TASK_DISPATCH_GH_BIN: ghBin,
      ANTIGRAVITY_CONVERSATION_ID: 'conv-repo-1',
    },
  });

  try {
    await client.init();

    // 1. P1-13: ui_save_subscription without id allocates unique ID instead of overwriting
    const subAdd = await client.rpc(2, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_save_subscription',
        params: { subscription: { repo: 'acme/repo', unit: 'Worker', role: 'custom' } },
      },
    });
    const subs = subAdd.result?.structuredContent?.state?.config?.subscriptions || [];
    assert.equal(subs.length, 2);
    assert.notEqual(subs[0].id, subs[1].id);

    // 2. P0-7 + P1-19: ui_init_factory replaceExisting purges dispatch_log even for same-ID replacement & remembers localPath
    const initRes = await client.rpc(3, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_init_factory',
        params: {
          repo: 'acme/repo',
          localPath: repoDir,
          replaceExisting: true,
        },
      },
    });
    assert.equal(initRes.result?.isError, undefined);
    const verifyDb = new DispatchDb(env.dbPath);
    try {
      assert.equal(verifyDb.getDispatchByEventKey('sub:acme__repo:worker:5:e1'), null);
      assert.equal(getRememberedRepoLocalPath(verifyDb, 'acme/repo'), repoDir);
    } finally {
      verifyDb.close();
    }

    // 3. P1-19: ui_connect_repo rejects non-existent localPath
    const badPathRes = await client.rpc(4, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_connect_repo',
        params: { repo: 'acme/other', localPath: path.join(env.dir, 'missing-dir') },
      },
    });
    assert.equal(badPathRes.result?.isError, true);

    // 4. P2-1: ui_sync_now rejects invalid non-empty repo slug
    const badSyncRes = await client.rpc(5, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_sync_now',
        params: { repo: 'not-a-valid-slug' },
      },
    });
    assert.equal(badSyncRes.result?.isError, true);

    // 5. P1-18: ui_post_comment returns posted: true + syncWarning + state when post-comment sync fails
    fs.writeFileSync(commentSyncFlag, '1');
    const commentRes = await client.rpc(6, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_post_comment',
        params: { repo: 'acme/repo', number: 5, body: 'Hello from UI' },
      },
    });
    assert.equal(commentRes.result?.isError, undefined);
    const cp = commentRes.result?.structuredContent;
    assert.equal(cp.posted, true);
    assert.equal(cp.commentId, 9001);
    assert.match(cp.syncWarning, /simulated gh timeout|Command failed/i);
    assert.equal(cp.state?.currentConversationId, 'conv-repo-1');
  } finally {
    await client.close();
    env.cleanup();
  }
});

test('isSlackAccountUnhealthy and findDuplicateSlackAccount filter terminal auth errors only when excludeInactive is enabled', () => {
  const cfg = normalizeConfig({
    channelAccounts: [
      { id: 'acct-inactive', provider: 'slack', accountName: 'DeadBot', label: 'DeadBot' },
      { id: 'acct-revoked', provider: 'slack', accountName: 'RevokedBot', label: 'Revoked Label' },
      { id: 'acct-invalid', provider: 'slack', accountName: 'InvalidBot', label: 'InvalidBot' },
      { id: 'acct-chan-err', provider: 'slack', accountName: 'ChanErrBot', label: 'ChanErrBot' },
      { id: 'acct-shared-dead', provider: 'slack', accountName: 'SharedBot', label: 'SharedBot' },
      { id: 'acct-shared-ok', provider: 'slack', accountName: 'SharedBot', label: 'SharedBot' },
    ],
  });
  const runtimeStatus = {
    'acct-inactive': { status: 'error', lastError: 'account_inactive' },
    'acct-revoked': { status: 'error', lastError: 'Slack API error: token_revoked' },
    'acct-invalid': { status: 'error', lastError: 'INVALID_AUTH' },
    'acct-chan-err': { status: 'error', lastError: 'channel_not_found' },
    'acct-archived': { status: 'error', lastError: 'is_archived' },
    'acct-shared-dead': { status: 'error', lastError: 'account_inactive' },
    'acct-shared-ok': { status: 'connected', lastError: '' },
  };

  assert.equal(isSlackAccountUnhealthy('acct-inactive', runtimeStatus), true);
  assert.equal(isSlackAccountUnhealthy('acct-revoked', runtimeStatus), true);
  assert.equal(isSlackAccountUnhealthy('acct-invalid', runtimeStatus), true);
  assert.equal(isSlackAccountUnhealthy('acct-chan-err', runtimeStatus), false);
  assert.equal(isSlackAccountUnhealthy('acct-archived', runtimeStatus), false);
  assert.equal(isSlackAccountUnhealthy('acct-shared-ok', runtimeStatus), false);
  assert.equal(isSlackAccountUnhealthy('acct-missing', runtimeStatus), false);
  assert.equal(isSlackAccountUnhealthy('', runtimeStatus), false);
  assert.equal(isSlackAccountUnhealthy('acct-inactive', null), false);

  // 2-arg call preserves matching even when the account has a terminal auth error
  assert.equal(findDuplicateSlackAccount(cfg, 'DeadBot')?.id, 'acct-inactive');
  assert.equal(findDuplicateSlackAccount(cfg, '@Revoked Label')?.id, 'acct-revoked');
  assert.equal(findDuplicateSlackAccount(cfg, 'InvalidBot')?.id, 'acct-invalid');
  assert.equal(findDuplicateSlackAccount(cfg, 'SharedBot')?.id, 'acct-shared-dead');

  // excludeInactive: true skips terminal auth errors while keeping healthy and channel-errored bots
  assert.equal(
    findDuplicateSlackAccount(cfg, 'DeadBot', { runtimeStatus, excludeInactive: true }),
    null
  );
  assert.equal(
    findDuplicateSlackAccount(cfg, 'RevokedBot', { runtimeStatus, excludeInactive: true }),
    null
  );
  assert.equal(
    findDuplicateSlackAccount(cfg, 'InvalidBot', { runtimeStatus, excludeInactive: true }),
    null
  );
  assert.equal(
    findDuplicateSlackAccount(cfg, 'ChanErrBot', { runtimeStatus, excludeInactive: true })?.id,
    'acct-chan-err'
  );
  assert.equal(
    findDuplicateSlackAccount(cfg, 'SharedBot', { runtimeStatus, excludeInactive: true })?.id,
    'acct-shared-ok'
  );
});

test('ui_channel_configure_control and ui_channel_create_slack_app distinguish channel errors from dead Bots', async () => {
  const env = makeTempEnv('gtd-m3-deadbot-');
  const preloadPath = path.join(env.dir, 'preload-deadbot.mjs');
  const manifestCallsFile = path.join(env.dir, 'manifest-calls.json');

  fs.writeFileSync(
    preloadPath,
    `
    import fs from 'node:fs';
    const manifestCallsFile = ${JSON.stringify(manifestCallsFile)};
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith('/apps.manifest.create')) {
        const body = JSON.parse(String(init?.body || '{}'));
        const manifest = JSON.parse(String(body.manifest || '{}'));
        const prev = fs.existsSync(manifestCallsFile)
          ? JSON.parse(fs.readFileSync(manifestCallsFile, 'utf8'))
          : [];
        prev.push(manifest?.display_information?.name || '');
        fs.writeFileSync(manifestCallsFile, JSON.stringify(prev));
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            app_id: 'A_RECREATED_1',
            credentials: { client_id: 'C_REC_1', client_secret: 'S_REC_1' },
          }),
        };
      }
      throw new Error('Unexpected fetch: ' + u);
    };
    `
  );

  let cfg = createDefaultConfig();
  cfg.repos.push(
    { repo: 'acme/sock', alias: 'sock', enabled: true },
    { repo: 'acme/dead', alias: 'dead', enabled: true }
  );
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-sock',
    workspaceId: 'T_TEST',
    provider: 'slack',
    accountId: 'U_SOCK',
    botId: 'B_SOCK',
    accountName: 'SocketBot',
    label: 'SocketBot',
    transportMode: 'socket',
    hasAppToken: true,
    scopes: SLACK_BOT_SCOPES,
  }).config;
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-dead',
    workspaceId: 'T_TEST',
    provider: 'slack',
    accountId: 'U_DEAD',
    botId: 'B_DEAD',
    accountName: 'DeadControlBot',
    label: 'DeadControlBot',
    transportMode: 'polling',
    scopes: SLACK_BOT_SCOPES,
  }).config;
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-healthy',
    workspaceId: 'T_TEST',
    provider: 'slack',
    accountId: 'U_FRESH',
    botId: 'B_FRESH',
    accountName: 'FreshControlBot',
    label: 'FreshControlBot',
    transportMode: 'socket',
    hasAppToken: true,
    scopes: SLACK_BOT_SCOPES,
  }).config;
  cfg.channelFactoryMeta = {
    slack: { configured: true, teamId: 'T_TEST', userId: 'U_TEST', updatedAt: Date.now() },
  };
  cfg.subscriptions.push(
    {
      id: 'sub:acme__sock:control',
      repo: 'acme/sock',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-sock',
        channelId: 'C_OLD_MISSING',
      },
    },
    {
      id: 'sub:acme__dead:control',
      repo: 'acme/dead',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-dead',
        channelId: 'C_DEAD_1',
      },
    }
  );
  saveConfig(cfg, env.cfgPath);
  setChannelSecret(
    'acct-sock',
    { botToken: 'xoxb-mock-sock-a', appToken: 'xapp-mock-sock-a' },
    env.secretsPath
  );
  setChannelSecret('acct-dead', { botToken: 'xoxb-mock-dead-a' }, env.secretsPath);
  setChannelSecret(
    'acct-healthy',
    { botToken: 'xoxb-mock-healthy-b', appToken: 'xapp-mock-healthy-b' },
    env.secretsPath
  );
  setChannelSecret(
    SLACK_APP_FACTORY_SECRET_KEY,
    {
      configToken: 'xoxe-1-mock-cfg-a',
      configRefreshToken: 'xoxe-1-mock-ref-a',
      expiresAt: Date.now() + 3600_000,
      teamId: 'T_TEST',
      userId: 'U_TEST',
    },
    env.secretsPath
  );

  const db = new DispatchDb(env.dbPath);
  db.upsertChannelCursor('sub:acme__sock:control', 'slack', 'C_OLD_MISSING', {
    cursor: '1700.1',
    lastError: 'channel_not_found',
  });
  const sockInbox = db.enqueueChannelInbox({
    eventKey: 'ch:slack:sub:acme__sock:control:C_OLD_MISSING:1',
    subscriptionId: 'sub:acme__sock:control',
    provider: 'slack',
    channelId: 'C_OLD_MISSING',
    messageId: '1',
    senderId: 'U1',
    senderName: 'Alice',
    textPreview: 'stale',
    prompt: 'stale',
    status: 'failed',
  }).row;
  db.upsertChannelCursor('sub:acme__dead:control', 'slack', 'C_DEAD_1', {
    cursor: '1700.2',
    lastError: 'account_inactive',
  });
  db.setKv('channel_runtime_status', {
    'acct-sock': { status: 'error', lastError: 'channel_not_found', transportMode: 'socket' },
    'acct-dead': { status: 'error', lastError: 'account_inactive', transportMode: 'polling' },
    'acct-healthy': { status: 'connected', lastError: '', transportMode: 'socket' },
  });
  db.close();

  const client = startMcpStdioClient({ dataDir: env.dir, preloadPath });
  try {
    await client.init();

    // 1. Switching channelId on a socket account with channel_not_found clears lastError, sets status: connected, and clears cursor/inbox
    const sockRes = await client.rpc(2, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_configure_control',
        params: {
          subscriptionId: 'sub:acme__sock:control',
          humanChannel: {
            enabled: true,
            provider: 'slack',
            accountId: 'acct-sock',
            channelId: 'C_NEW_VALID',
          },
        },
      },
    });
    assert.equal(sockRes.result?.isError, undefined);
    const sockState = sockRes.result?.structuredContent?.state;
    assert.equal(sockState.channelRuntimeStatus['acct-sock'].lastError, '');
    assert.equal(sockState.channelRuntimeStatus['acct-sock'].status, 'connected');
    assert.equal(sockState.channelRuntimeStatus['acct-sock'].transportMode, 'socket');
    assert.equal(
      sockState.channelCursors.filter((c) => c.subscription_id === 'sub:acme__sock:control').length,
      0
    );

    const verifySockDb = new DispatchDb(env.dbPath);
    try {
      assert.equal(verifySockDb.getChannelInboxById(sockInbox.id).status, 'dismissed');
      // Also verify is_archived behaves identically when switching channelId
      const rt = verifySockDb.getKv('channel_runtime_status', {});
      verifySockDb.setKv('channel_runtime_status', {
        ...rt,
        'acct-sock': { status: 'error', lastError: 'is_archived', transportMode: 'socket' },
      });
    } finally {
      verifySockDb.close();
    }

    const archivedRes = await client.rpc(3, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_configure_control',
        params: {
          subscriptionId: 'sub:acme__sock:control',
          humanChannel: {
            enabled: true,
            provider: 'slack',
            accountId: 'acct-sock',
            channelId: 'C_NEW_VALID_2',
          },
        },
      },
    });
    assert.equal(archivedRes.result?.isError, undefined);
    const archivedState = archivedRes.result?.structuredContent?.state;
    assert.equal(archivedState.channelRuntimeStatus['acct-sock'].lastError, '');
    assert.equal(archivedState.channelRuntimeStatus['acct-sock'].status, 'connected');
    assert.equal(archivedState.channelRuntimeStatus['acct-sock'].transportMode, 'socket');

    // 2. Changing ONLY channelId on a dead Bot (account_inactive) preserves account_inactive on the Bot
    const deadChanRes = await client.rpc(4, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_configure_control',
        params: {
          subscriptionId: 'sub:acme__dead:control',
          humanChannel: {
            enabled: true,
            provider: 'slack',
            accountId: 'acct-dead',
            channelId: 'C_DEAD_2',
          },
        },
      },
    });
    assert.equal(deadChanRes.result?.isError, undefined);
    const deadChanState = deadChanRes.result?.structuredContent?.state;
    assert.equal(deadChanState.channelRuntimeStatus['acct-dead'].status, 'error');
    assert.equal(deadChanState.channelRuntimeStatus['acct-dead'].lastError, 'account_inactive');
    assert.equal(deadChanState.channelRuntimeStatus['acct-dead'].transportMode, 'polling');
    assert.equal(
      deadChanState.config.subscriptions.find((s) => s.id === 'sub:acme__dead:control').humanChannel
        .channelId,
      'C_DEAD_2'
    );

    // 3. Switching accountId from the dead Bot to a healthy replacement Bot clears cursor/inbox and uses healthy state
    const seedDeadDb = new DispatchDb(env.dbPath);
    let deadInbox;
    try {
      seedDeadDb.upsertChannelCursor('sub:acme__dead:control', 'slack', 'C_DEAD_2', {
        cursor: '1700.3',
        lastError: 'account_inactive',
      });
      deadInbox = seedDeadDb.enqueueChannelInbox({
        eventKey: 'ch:slack:sub:acme__dead:control:C_DEAD_2:2',
        subscriptionId: 'sub:acme__dead:control',
        provider: 'slack',
        channelId: 'C_DEAD_2',
        messageId: '2',
        senderId: 'U2',
        senderName: 'Bob',
        textPreview: 'dead bot stale msg',
        prompt: 'dead bot stale msg',
        status: 'failed',
      }).row;
    } finally {
      seedDeadDb.close();
    }

    const switchAcctRes = await client.rpc(5, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_configure_control',
        params: {
          subscriptionId: 'sub:acme__dead:control',
          humanChannel: {
            enabled: true,
            provider: 'slack',
            accountId: 'acct-healthy',
            channelId: 'C_DEAD_2',
          },
        },
      },
    });
    assert.equal(switchAcctRes.result?.isError, undefined);
    const switchAcctState = switchAcctRes.result?.structuredContent?.state;
    assert.equal(
      switchAcctState.config.subscriptions.find((s) => s.id === 'sub:acme__dead:control')
        .humanChannel.accountId,
      'acct-healthy'
    );
    assert.equal(
      switchAcctState.channelCursors.filter((c) => c.subscription_id === 'sub:acme__dead:control')
        .length,
      0
    );
    assert.equal(switchAcctState.channelRuntimeStatus['acct-healthy'].status, 'connected');
    assert.equal(switchAcctState.channelRuntimeStatus['acct-healthy'].lastError, '');
    assert.equal(switchAcctState.channelRuntimeStatus['acct-healthy'].transportMode, 'socket');
    assert.equal(switchAcctState.channelRuntimeStatus['acct-dead'].lastError, 'account_inactive');

    const verifySwitchDb = new DispatchDb(env.dbPath);
    try {
      assert.equal(verifySwitchDb.getChannelInboxById(deadInbox.id).status, 'dismissed');
    } finally {
      verifySwitchDb.close();
    }

    // 4. ui_channel_create_slack_app (without allowDuplicate) skips dead account_inactive Bot, but blocks active/healthy Bot
    const recreateRes = await client.rpc(6, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_slack_app',
        params: {
          botName: 'DeadControlBot',
          manualInstall: true,
        },
      },
    });
    assert.equal(recreateRes.result?.isError, undefined);
    const recreatePayload = recreateRes.result?.structuredContent;
    assert.equal(recreatePayload.duplicate, false);
    assert.equal(recreatePayload.mode, 'manual_install');
    assert.equal(recreatePayload.appId, 'A_RECREATED_1');
    assert.equal(recreatePayload.botName, 'DeadControlBot');

    const dupRes = await client.rpc(7, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_slack_app',
        params: {
          botName: 'FreshControlBot',
          manualInstall: true,
        },
      },
    });
    assert.equal(dupRes.result?.isError, undefined);
    const dupPayload = dupRes.result?.structuredContent;
    assert.equal(dupPayload.duplicate, true);
    assert.equal(dupPayload.existingAccount?.id, 'acct-healthy');

    assert.deepEqual(JSON.parse(fs.readFileSync(manifestCallsFile, 'utf8')), ['DeadControlBot']);
  } finally {
    await client.close();
    env.cleanup();
  }
});

test('ui_channel_save_account deduplicates by (workspaceId, botId) preserving secrets and returns botChanged on bot switch', async () => {
  const env = makeTempEnv('gtd-m3-save-dedup-');
  const preloadPath = path.join(env.dir, 'preload-save-dedup.mjs');

  fs.writeFileSync(
    preloadPath,
    `
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/auth.test')) {
        const auth = String(init?.headers?.Authorization || init?.headers?.authorization || '');
        const isOtherBot = auth.includes('xoxb-mock-other-bot');
        return {
          ok: true,
          status: 200,
          headers: new Map([['x-oauth-scopes', 'channels:read,chat:write,groups:write']]),
          json: async () => ({
            ok: true,
            user_id: isOtherBot ? 'U_BOT_OTHER' : 'U_BOT_DEDUP',
            bot_id: isOtherBot ? 'B_BOT_OTHER' : 'B_BOT_DEDUP',
            user: isOtherBot ? 'other_bot' : 'dedup_bot',
            team_id: 'T_DEDUP',
            team: 'Dedup Team',
          }),
        };
      }
      if (u.includes('/bots.info')) {
        const isOtherBot = u.includes('bot=B_BOT_OTHER');
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            bot: {
              id: isOtherBot ? 'B_BOT_OTHER' : 'B_BOT_DEDUP',
              app_id: isOtherBot ? 'A_OTHER_2' : 'A_DEDUP_1',
            },
          }),
        };
      }
      if (u.includes('/apps.connections.open')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, url: 'wss://wss.slack.com/dedup' }),
        };
      }
      if (u.includes('/users.list')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, members: [], response_metadata: { next_cursor: '' } }),
        };
      }
      if (u.includes('/users.info')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, user: { id: 'U_BOT_DEDUP', profile: {} } }),
        };
      }
      throw new Error('Unexpected fetch: ' + u);
    };
    `
  );

  let cfg = createDefaultConfig();
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-dedup-orig',
    provider: 'slack',
    label: 'Dedup Team / dedup_bot',
    appId: 'A_DEDUP_1',
    workspaceId: 'T_DEDUP',
    workspaceName: 'Dedup Team',
    accountId: 'U_BOT_DEDUP',
    botId: 'B_BOT_DEDUP',
    accountName: 'dedup_bot',
    installerUserId: 'U_INST_DEDUP',
    scopes: ['channels:read', 'chat:write'],
    transportMode: 'socket',
    hasAppToken: true,
    appTokenMask: 'xapp-***orig',
    createdAt: 1700000005000,
  }).config;
  saveConfig(cfg, env.cfgPath);
  setChannelSecret(
    'acct-dedup-orig',
    {
      botToken: 'xoxb-mock-dedup-a',
      appId: 'A_DEDUP_1',
      appToken: 'xapp-mock-preserved-1',
      clientId: 'CID_ORIG',
      clientSecret: 'CSEC_ORIG',
    },
    env.secretsPath
  );

  const client = startMcpStdioClient({ dataDir: env.dir, preloadPath });
  try {
    await client.init();

    // 1. Save without accountRecordId for same (workspaceId, botId) deduplicates and preserves secrets & transportMode
    const dedupRes = await client.rpc(2, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_save_account',
        params: {
          provider: 'slack',
          credentials: { botToken: 'xoxb-mock-dedup-b' },
        },
      },
    });
    assert.equal(dedupRes.result?.isError, undefined);
    const dedupPayload = dedupRes.result?.structuredContent;
    assert.equal(dedupPayload.deduplicated, true);
    assert.equal(dedupPayload.botChanged, false);
    assert.equal(dedupPayload.account.id, 'acct-dedup-orig');
    assert.equal(dedupPayload.account.createdAt, 1700000005000);
    assert.equal(dedupPayload.account.installerUserId, 'U_INST_DEDUP');
    assert.equal(dedupPayload.account.transportMode, 'socket');
    assert.equal(dedupPayload.account.hasAppToken, true);
    assert.equal(dedupPayload.state.config.channelAccounts.length, 1);

    const savedSecret = getChannelSecret('acct-dedup-orig', env.secretsPath);
    assert.equal(savedSecret.botToken, 'xoxb-mock-dedup-b');
    assert.equal(savedSecret.appToken, 'xapp-mock-preserved-1');
    assert.equal(savedSecret.clientId, 'CID_ORIG');
    assert.equal(savedSecret.clientSecret, 'CSEC_ORIG');

    // 2. Updating an existing accountRecordId with a different botId returns botChanged: true
    const switchedRes = await client.rpc(3, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_save_account',
        params: {
          provider: 'slack',
          accountRecordId: 'acct-dedup-orig',
          credentials: { botToken: 'xoxb-mock-other-bot' },
        },
      },
    });
    assert.equal(switchedRes.result?.isError, undefined);
    const switchedPayload = switchedRes.result?.structuredContent;
    assert.equal(switchedPayload.botChanged, true);
    assert.equal(switchedPayload.deduplicated, false);
    assert.equal(switchedPayload.account.id, 'acct-dedup-orig');
    assert.equal(switchedPayload.account.botId, 'B_BOT_OTHER');
    assert.equal(switchedPayload.account.appId, 'A_OTHER_2');
    assert.equal(switchedPayload.state.config.channelAccounts.length, 1);
  } finally {
    await client.close();
    env.cleanup();
  }
});

test('ui_channel_list_targets, ui_channel_create_target, and ui_channel_configure_control enforce occupancy, privateOnly, account check, and conflicts', async () => {
  const env = makeTempEnv('gtd-m3-chan-isolation-');
  const preloadPath = path.join(env.dir, 'preload-chan-isolation.mjs');
  const createdNamesFile = path.join(env.dir, 'created-names.json');

  fs.writeFileSync(
    preloadPath,
    `
    import fs from 'node:fs';
    const createdNamesFile = ${JSON.stringify(createdNamesFile)};
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/conversations.list')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            channels: [
              { id: 'C_ONE', name: 'ctrl-one', is_private: true, is_member: true },
              { id: 'C_TWO', name: 'ctrl-two', is_private: true, is_member: true },
              { id: 'C_FREE', name: 'ctrl-free', is_private: true, is_member: true },
              { id: 'C_CTRL_APP', name: 'ctrl-app', is_private: true, is_member: true },
              { id: 'C_PUB_JOINED', name: 'ctrl-public-test', is_private: false, is_member: true },
            ],
            response_metadata: { next_cursor: '' },
          }),
        };
      }
      if (u.includes('/conversations.create')) {
        const body = JSON.parse(String(init?.body || '{}'));
        const prev = fs.existsSync(createdNamesFile)
          ? JSON.parse(fs.readFileSync(createdNamesFile, 'utf8'))
          : [];
        prev.push(body.name);
        fs.writeFileSync(createdNamesFile, JSON.stringify(prev));
        if (body.name === 'ctrl-app' || body.name === 'ctrl-public-test') {
          return { ok: true, status: 200, json: async () => ({ ok: false, error: 'name_taken' }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            channel: {
              id: body.name === 'ctrl-app-2' ? 'G_APP_2' : 'G_PUB_2',
              name: body.name,
              is_private: true,
            },
          }),
        };
      }
      if (u.includes('/conversations.invite')) {
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      if (u.includes('/auth.test')) {
        return {
          ok: true,
          status: 200,
          headers: new Map([['x-oauth-scopes', 'channels:read,groups:read,groups:write,im:read,chat:write,users:read']]),
          json: async () => ({
            ok: true,
            user_id: 'U_SHARED',
            bot_id: 'B_SHARED',
            user: 'shared_bot',
            team_id: 'T_ISO',
            team: 'Isolation Team',
          }),
        };
      }
      if (u.includes('/users.list')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            members: [{ id: 'U_OWNER', name: 'owner', profile: { display_name: 'Owner' } }],
            response_metadata: { next_cursor: '' },
          }),
        };
      }
      if (u.includes('/bots.info')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, bot: { id: 'B_SHARED', icons: {} } }) };
      }
      if (u.includes('/users.info')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, user: { id: 'U_SHARED', profile: {} } }) };
      }
      throw new Error('Unexpected fetch: ' + u);
    };
    `
  );

  let cfg = createDefaultConfig();
  cfg.repos.push(
    { repo: 'acme/one', alias: 'one', enabled: true },
    { repo: 'acme/two', alias: 'two', enabled: true },
    { repo: 'acme/legacy', alias: 'legacy', enabled: true },
    { repo: 'acme/app', alias: 'app', enabled: true },
    { repo: 'acme/public-test', alias: 'public-test', enabled: true }
  );
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-shared',
    provider: 'slack',
    workspaceId: 'T_ISO',
    workspaceName: 'Isolation Team',
    accountId: 'U_SHARED',
    botId: 'B_SHARED',
    accountName: 'shared_bot',
    installerUserId: 'U_OWNER',
    scopes: SLACK_BOT_SCOPES,
    transportMode: 'polling',
  }).config;
  cfg.subscriptions.push(
    {
      id: 'sub:acme__one:control',
      repo: 'acme/one',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-shared',
        channelId: 'C_ONE',
        channelName: 'ctrl-one',
      },
    },
    {
      id: 'sub:acme__two:control',
      repo: 'acme/two',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-shared',
        channelId: 'C_TWO',
        channelName: 'ctrl-two',
      },
    },
    {
      id: 'sub:acme__legacy:control',
      repo: 'acme/legacy',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-shared',
        channelId: 'C_CTRL_APP',
        channelName: 'ctrl-app',
      },
    },
    {
      id: 'sub:acme__app:control',
      repo: 'acme/app',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      humanChannel: { enabled: false },
    },
    {
      id: 'sub:acme__public-test:control',
      repo: 'acme/public-test',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      humanChannel: { enabled: false },
    }
  );
  saveConfig(cfg, env.cfgPath);
  setChannelSecret('acct-shared', { botToken: 'xoxb-mock-shared-1' }, env.secretsPath);

  const client = startMcpStdioClient({ dataDir: env.dir, preloadPath });
  try {
    await client.init();

    // 1. ui_channel_list_targets annotates other repos' channels while excluding own subscriptionId
    const listRes = await client.rpc(2, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_list_targets',
        params: { accountId: 'acct-shared', subscriptionId: 'sub:acme__one:control' },
      },
    });
    assert.equal(listRes.result?.isError, undefined);
    const channels = listRes.result?.structuredContent?.channels || [];
    const chOne = channels.find((c) => c.id === 'C_ONE');
    const chTwo = channels.find((c) => c.id === 'C_TWO');
    const chFree = channels.find((c) => c.id === 'C_FREE');
    assert.equal(chOne.occupiedByRepo, undefined);
    assert.equal(chOne.occupiedBySubscriptionId, undefined);
    assert.equal(chTwo.occupiedByRepo, 'acme/two');
    assert.equal(chTwo.occupiedBySubscriptionId, 'sub:acme__two:control');
    assert.equal(chFree.occupiedByRepo, undefined);
    assert.equal(chFree.occupiedBySubscriptionId, undefined);

    // 2. ui_channel_create_target skips another repo's occupied #ctrl-app via excludeChannelIds + creates #ctrl-app-2
    const createAppRes = await client.rpc(3, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_target',
        params: {
          accountId: 'acct-shared',
          repo: 'acme/app',
          subscriptionId: 'sub:acme__app:control',
        },
      },
    });
    assert.equal(createAppRes.result?.isError, undefined);
    const createAppPayload = createAppRes.result?.structuredContent;
    assert.equal(createAppPayload.ok, true);
    assert.equal(createAppPayload.created, true);
    assert.equal(createAppPayload.channelId, 'G_APP_2');
    assert.equal(createAppPayload.channelName, 'ctrl-app-2');
    assert.equal(createAppPayload.fallbackFromName, 'ctrl-app');

    // 2b. ui_channel_create_target also passes privateOnly: true, skipping joined public #ctrl-public-test
    const createPubRes = await client.rpc(4, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_target',
        params: {
          accountId: 'acct-shared',
          repo: 'acme/public-test',
          subscriptionId: 'sub:acme__public-test:control',
        },
      },
    });
    assert.equal(createPubRes.result?.isError, undefined);
    const createPubPayload = createPubRes.result?.structuredContent;
    assert.equal(createPubPayload.ok, true);
    assert.equal(createPubPayload.created, true);
    assert.equal(createPubPayload.channelId, 'G_PUB_2');
    assert.equal(createPubPayload.channelName, 'ctrl-public-test-2');
    assert.equal(createPubPayload.fallbackFromName, 'ctrl-public-test');

    assert.deepEqual(JSON.parse(fs.readFileSync(createdNamesFile, 'utf8')), [
      'ctrl-app',
      'ctrl-app-2',
      'ctrl-public-test',
      'ctrl-public-test-2',
    ]);

    // 3. ui_channel_configure_control rejects unknown enabled Slack accountId
    const missingAcctRes = await client.rpc(5, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_configure_control',
        params: {
          subscriptionId: 'sub:acme__app:control',
          humanChannel: {
            enabled: true,
            provider: 'slack',
            accountId: 'acct-does-not-exist',
            channelId: 'C_FREE',
          },
        },
      },
    });
    assert.equal(missingAcctRes.result?.isError, true);
    assert.match(
      String(missingAcctRes.result?.content?.[0]?.text || ''),
      /未找到对应的 Slack Bot 账号/
    );

    // 4. ui_channel_configure_control hard-rejects binding a channel occupied by another repo
    const conflictRes = await client.rpc(6, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_configure_control',
        params: {
          subscriptionId: 'sub:acme__app:control',
          humanChannel: {
            enabled: true,
            provider: 'slack',
            accountId: 'acct-shared',
            channelId: 'C_TWO',
            channelName: 'ctrl-two',
          },
        },
      },
    });
    assert.equal(conflictRes.result?.isError, true);
    const conflictText = String(conflictRes.result?.content?.[0]?.text || '');
    assert.match(conflictText, /acme\/two/);
    assert.match(conflictText, /每个需求群仅支持绑定一个仓库/);
    const cfgAfterConflict = loadConfig(env.cfgPath);
    const appSubAfterConflict = cfgAfterConflict.subscriptions.find(
      (s) => s.id === 'sub:acme__app:control'
    );
    assert.equal(appSubAfterConflict?.humanChannel?.channelId || '', '');

    // 5. Binding the dedicated #ctrl-app-2 channel succeeds without channelConflict
    const cleanBindRes = await client.rpc(7, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_configure_control',
        params: {
          subscriptionId: 'sub:acme__app:control',
          humanChannel: {
            enabled: true,
            provider: 'slack',
            accountId: 'acct-shared',
            channelId: 'G_APP_2',
            channelName: 'ctrl-app-2',
          },
        },
      },
    });
    assert.equal(cleanBindRes.result?.isError, undefined);
    assert.equal(cleanBindRes.result?.structuredContent?.channelConflict, undefined);
  } finally {
    await client.close();
    env.cleanup();
  }
});

test('ui_channel_create_slack_app bypasses stale pending cache for dead Bot and isolates teamId across workspaces', async () => {
  const env = makeTempEnv('gtd-m3-create-cache-team-');
  const preloadPath = path.join(env.dir, 'preload-create-cache-team.mjs');
  const manifestCallsFile = path.join(env.dir, 'manifest-calls.json');

  fs.writeFileSync(
    preloadPath,
    `
    import fs from 'node:fs';
    const manifestCallsFile = ${JSON.stringify(manifestCallsFile)};
    let seq = 0;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith('/apps.manifest.create')) {
        seq += 1;
        const body = JSON.parse(String(init?.body || '{}'));
        const manifest = JSON.parse(String(body.manifest || '{}'));
        const prev = fs.existsSync(manifestCallsFile)
          ? JSON.parse(fs.readFileSync(manifestCallsFile, 'utf8'))
          : [];
        prev.push(manifest?.display_information?.name || '');
        fs.writeFileSync(manifestCallsFile, JSON.stringify(prev));
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            app_id: 'A_FRESH_' + seq,
            credentials: { client_id: 'CID_' + seq, client_secret: 'CSEC_' + seq },
          }),
        };
      }
      throw new Error('Unexpected fetch: ' + u);
    };
    `
  );

  let cfg = createDefaultConfig();
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-dead-team-a',
    provider: 'slack',
    workspaceId: 'T_TEAM_A',
    accountId: 'U_DEAD_A',
    botId: 'B_DEAD_A',
    accountName: 'DeadCacheBot',
    label: 'DeadCacheBot',
    transportMode: 'polling',
    scopes: SLACK_BOT_SCOPES,
  }).config;
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-healthy-team-b',
    provider: 'slack',
    workspaceId: 'T_TEAM_B',
    accountId: 'U_HEALTHY_B',
    botId: 'B_HEALTHY_B',
    accountName: 'CrossTeamBot',
    label: 'CrossTeamBot',
    transportMode: 'socket',
    hasAppToken: true,
    scopes: SLACK_BOT_SCOPES,
  }).config;
  cfg.channelFactoryMeta = {
    slack: { configured: true, teamId: 'T_TEAM_A', userId: 'U_ADMIN_A', updatedAt: Date.now() },
  };
  saveConfig(cfg, env.cfgPath);
  setChannelSecret('acct-dead-team-a', { botToken: 'xoxb-mock-dead-ta' }, env.secretsPath);
  setChannelSecret(
    'acct-healthy-team-b',
    { botToken: 'xoxb-mock-healthy-tb', appToken: 'xapp-mock-healthy-tb' },
    env.secretsPath
  );
  setChannelSecret(
    SLACK_APP_FACTORY_SECRET_KEY,
    {
      configToken: 'xoxe-1-mock-cfg-ta',
      configRefreshToken: 'xoxe-1-mock-ref-ta',
      expiresAt: Date.now() + 3600_000,
      teamId: 'T_TEAM_A',
      userId: 'U_ADMIN_A',
    },
    env.secretsPath
  );
  setChannelSecret(
    `${SLACK_PENDING_BY_NAME_PREFIX}t_team_a:deadcachebot`,
    {
      appId: 'A_STALE_DEAD',
      clientId: 'C_STALE',
      clientSecret: 'S_STALE',
      botName: 'DeadCacheBot',
      teamId: 'T_TEAM_A',
      socketMode: false,
      redirectUri: '',
      createdAt: Date.now(),
    },
    env.secretsPath
  );
  setChannelSecret(
    `${SLACK_PENDING_BY_NAME_PREFIX}t_team_b:isolatedbot`,
    {
      appId: 'A_TEAM_B_PEND',
      clientId: 'C_TB',
      clientSecret: 'S_TB',
      botName: 'IsolatedBot',
      teamId: 'T_TEAM_B',
      socketMode: false,
      redirectUri: '',
      createdAt: Date.now(),
    },
    env.secretsPath
  );

  const db = new DispatchDb(env.dbPath);
  db.setKv('channel_runtime_status', {
    'acct-dead-team-a': { status: 'error', lastError: 'account_inactive', transportMode: 'polling' },
    'acct-healthy-team-b': { status: 'connected', lastError: '', transportMode: 'socket' },
  });
  db.close();

  const client = startMcpStdioClient({ dataDir: env.dir, preloadPath });
  try {
    await client.init();

    // 1. Dead same-name Bot in T_TEAM_A bypasses stale pending cache A_STALE_DEAD
    const deadBypassRes = await client.rpc(2, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_slack_app',
        params: { botName: 'DeadCacheBot', teamId: 'T_TEAM_A', manualInstall: true },
      },
    });
    assert.equal(deadBypassRes.result?.isError, undefined);
    const deadBypassPayload = deadBypassRes.result?.structuredContent;
    assert.equal(deadBypassPayload.duplicate, false);
    assert.equal(deadBypassPayload.reusedPending, false);
    assert.equal(deadBypassPayload.appId, 'A_FRESH_1');

    // 2. Healthy same-name Bot in T_TEAM_B does NOT trigger duplicate in T_TEAM_A
    const crossTeamRes = await client.rpc(3, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_slack_app',
        params: { botName: 'CrossTeamBot', teamId: 'T_TEAM_A', manualInstall: true },
      },
    });
    assert.equal(crossTeamRes.result?.isError, undefined);
    const crossTeamPayload = crossTeamRes.result?.structuredContent;
    assert.equal(crossTeamPayload.duplicate, false);
    assert.equal(crossTeamPayload.reusedPending, false);
    assert.equal(crossTeamPayload.appId, 'A_FRESH_2');

    // 3. Pending cache from T_TEAM_B is isolated from T_TEAM_A, while T_TEAM_A caches its own new pending app
    const isolated1 = await client.rpc(4, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_slack_app',
        params: { botName: 'IsolatedBot', teamId: 'T_TEAM_A', manualInstall: true },
      },
    });
    assert.equal(isolated1.result?.isError, undefined);
    assert.equal(isolated1.result?.structuredContent?.duplicate, false);
    assert.equal(isolated1.result?.structuredContent?.reusedPending, false);
    assert.equal(isolated1.result?.structuredContent?.appId, 'A_FRESH_3');

    const isolated2 = await client.rpc(5, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_slack_app',
        params: { botName: 'IsolatedBot', teamId: 'T_TEAM_A', manualInstall: true },
      },
    });
    assert.equal(isolated2.result?.isError, undefined);
    assert.equal(isolated2.result?.structuredContent?.reusedPending, true);
    assert.equal(isolated2.result?.structuredContent?.appId, 'A_FRESH_3');

    assert.equal(
      getChannelSecret(`${SLACK_PENDING_BY_NAME_PREFIX}t_team_b:isolatedbot`, env.secretsPath)?.appId,
      'A_TEAM_B_PEND'
    );
    assert.deepEqual(JSON.parse(fs.readFileSync(manifestCallsFile, 'utf8')), [
      'DeadCacheBot',
      'CrossTeamBot',
      'IsolatedBot',
    ]);
  } finally {
    await client.close();
    env.cleanup();
  }
});

test('MCP enforces single Control and single channel per repo, blocks shared 1v1 DM conflicts, and reports affectedRepos on delete', async () => {
  const env = makeTempEnv('gtd-m3-single-repo-');
  let cfg = createDefaultConfig();
  cfg.repos.push(
    { repo: 'acme/alpha', alias: 'alpha', enabled: true },
    { repo: 'acme/beta', alias: 'beta', enabled: true }
  );
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-shared-dm',
    provider: 'slack',
    workspaceId: 'T_DM',
    workspaceName: 'DM Team',
    accountId: 'U_BOT_DM',
    botId: 'B_BOT_DM',
    accountName: 'dm_bot',
    scopes: SLACK_BOT_SCOPES,
    transportMode: 'polling',
  }).config;
  cfg.subscriptions.push(
    {
      id: 'sub:acme__alpha:control',
      repo: 'acme/alpha',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-shared-dm',
        channelId: 'D_SHARED_DM',
        channelName: 'owner',
      },
    },
    {
      id: 'sub:acme__alpha:worker',
      repo: 'acme/alpha',
      name: 'Worker',
      unit: 'Worker',
      role: 'worker',
      enabled: true,
      humanChannel: { enabled: false },
    },
    {
      id: 'sub:acme__beta:control',
      repo: 'acme/beta',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      humanChannel: { enabled: false },
    }
  );
  saveConfig(cfg, env.cfgPath);
  setChannelSecret('acct-shared-dm', { botToken: 'xoxb-mock-dm-1' }, env.secretsPath);

  const client = startMcpStdioClient({ dataDir: env.dir });
  try {
    await client.init();

    // 1. Reject creating a second Control subscription on acme/alpha
    const dupCtrlRes = await client.rpc(2, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_save_subscription',
        params: {
          syncMissingLabels: false,
          subscription: {
            repo: 'acme/alpha',
            name: 'Control Two',
            unit: 'Control2',
            role: 'control',
          },
        },
      },
    });
    assert.equal(dupCtrlRes.result?.isError, true);
    assert.match(String(dupCtrlRes.result?.content?.[0]?.text || ''), /同一仓库仅支持一个 Control 角色/);

    // 2. Reject enabling humanChannel on worker subscription
    const nonCtrlConfigure = await client.rpc(3, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_configure_control',
        params: {
          subscriptionId: 'sub:acme__alpha:worker',
          humanChannel: {
            enabled: true,
            provider: 'slack',
            accountId: 'acct-shared-dm',
            channelId: 'C_NEW_CHANNEL',
          },
        },
      },
    });
    assert.equal(nonCtrlConfigure.result?.isError, true);
    assert.match(String(nonCtrlConfigure.result?.content?.[0]?.text || ''), /仅 Control 角色支持绑定外部需求群/);

    // 3. Reject ui_channel_create_target when called with a non-control subscriptionId
    const nonCtrlCreate = await client.rpc(4, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_target',
        params: {
          accountId: 'acct-shared-dm',
          repo: 'acme/alpha',
          subscriptionId: 'sub:acme__alpha:worker',
        },
      },
    });
    assert.equal(nonCtrlCreate.result?.isError, true);
    assert.match(String(nonCtrlCreate.result?.content?.[0]?.text || ''), /仅 Control 角色支持绑定外部需求群/);

    // 4. Reject cross-repo 1v1 DM conflict on acme/beta
    const dmConflict = await client.rpc(5, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_configure_control',
        params: {
          subscriptionId: 'sub:acme__beta:control',
          humanChannel: {
            enabled: true,
            provider: 'slack',
            accountId: 'acct-shared-dm',
            channelId: 'D_SHARED_DM',
            channelName: 'owner',
          },
        },
      },
    });
    assert.equal(dmConflict.result?.isError, true);
    assert.match(String(dmConflict.result?.content?.[0]?.text || ''), /acme\/alpha/);

    // 5. Bind distinct channel C_BETA on acme/beta, then delete shared account and assert affectedRepos
    const bindBeta = await client.rpc(6, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_configure_control',
        params: {
          subscriptionId: 'sub:acme__beta:control',
          humanChannel: {
            enabled: true,
            provider: 'slack',
            accountId: 'acct-shared-dm',
            channelId: 'C_BETA',
            channelName: 'ctrl-beta',
          },
        },
      },
    });
    assert.equal(bindBeta.result?.isError, undefined);

    const delRes = await client.rpc(7, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_delete_account',
        params: { accountId: 'acct-shared-dm' },
      },
    });
    assert.equal(delRes.result?.isError, undefined);
    assert.equal(delRes.result?.structuredContent?.removed, true);
    assert.deepEqual(delRes.result?.structuredContent?.affectedRepos, ['acme/alpha', 'acme/beta']);
  } finally {
    await client.close();
    env.cleanup();
  }
});

test('ui_channel_send_message and ui_channel_list_messages record live Slack errors, preserve is_archived across history reads, and return cursor/runtime health', async () => {
  const env = makeTempEnv('gtd-m3-live-err-sync-');
  const preloadPath = path.join(env.dir, 'preload-live-err.mjs');
  const modeFile = path.join(env.dir, 'live-mode.txt');
  fs.writeFileSync(modeFile, 'archived_post');

  fs.writeFileSync(
    preloadPath,
    `
    import fs from 'node:fs';
    const modeFile = ${JSON.stringify(modeFile)};
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const mode = fs.existsSync(modeFile) ? fs.readFileSync(modeFile, 'utf8').trim() : 'ok';
      if (u.includes('/chat.postMessage')) {
        if (mode === 'archived_post') {
          return { ok: true, status: 200, json: async () => ({ ok: false, error: 'is_archived' }) };
        }
        if (mode === 'dead_bot') {
          return { ok: true, status: 200, json: async () => ({ ok: false, error: 'account_inactive' }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, channel: 'C_LIVE_A', ts: '1700000099.000100' }),
        };
      }
      if (u.includes('/conversations.history')) {
        if (mode === 'dead_bot') {
          return { ok: true, status: 200, json: async () => ({ ok: false, error: 'account_inactive' }) };
        }
        if (mode === 'channel_gone') {
          return { ok: true, status: 200, json: async () => ({ ok: false, error: 'channel_not_found' }) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, messages: [] }) };
      }
      if (u.includes('/auth.test')) {
        if (mode === 'dead_bot') {
          return { ok: true, status: 200, json: async () => ({ ok: false, error: 'account_inactive' }) };
        }
        return {
          ok: true,
          status: 200,
          headers: new Map([['x-oauth-scopes', 'channels:read,channels:history,chat:write,users:read']]),
          json: async () => ({
            ok: true,
            user_id: 'U_LIVE',
            bot_id: 'B_LIVE',
            user: 'livebot',
            team_id: 'T_LIVE',
            team: 'Live Team',
          }),
        };
      }
      if (u.includes('/bots.info')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, bot: { id: 'B_LIVE', icons: {} } }) };
      }
      if (u.includes('/users.info')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, user: { id: 'U_LIVE', profile: {} } }) };
      }
      throw new Error('Unexpected fetch: ' + u);
    };
    `
  );

  let cfg = createDefaultConfig();
  cfg.repos.push(
    { repo: 'acme/live-a', alias: 'live-a', enabled: true },
    { repo: 'acme/live-b', alias: 'live-b', enabled: true }
  );
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-live',
    provider: 'slack',
    workspaceId: 'T_LIVE',
    accountId: 'U_LIVE',
    botId: 'B_LIVE',
    accountName: 'LiveBot',
    scopes: ['channels:read', 'channels:history', 'chat:write', 'users:read'],
    transportMode: 'polling',
  }).config;
  cfg.subscriptions.push(
    {
      id: 'sub:acme__live-a:control',
      repo: 'acme/live-a',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-live',
        channelId: 'C_LIVE_A',
        channelName: 'ctrl-live-a',
      },
    },
    {
      id: 'sub:acme__live-b:control',
      repo: 'acme/live-b',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-live',
        channelId: 'C_LIVE_B',
        channelName: 'ctrl-live-b',
      },
    }
  );
  saveConfig(cfg, env.cfgPath);
  setChannelSecret('acct-live', { botToken: 'xoxb-mock-live-1' }, env.secretsPath);

  const initDb = new DispatchDb(env.dbPath);
  initDb.setKv('channel_runtime_status', {
    'acct-live': {
      accountId: 'acct-live',
      provider: 'slack',
      transportMode: 'polling',
      status: 'polling',
      lastError: '',
      subscriptionIds: ['sub:acme__live-a:control', 'sub:acme__live-b:control'],
    },
  });
  initDb.close();

  const client = startMcpStdioClient({ dataDir: env.dir, preloadPath });
  try {
    await client.init();

    // 1. Send hitting is_archived returns structured ok:false + state, writes cursor error ONLY on subA (does NOT pollute shared runtime!)
    const archivedSend = await client.rpc(2, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_send_message',
        params: {
          subscriptionId: 'sub:acme__live-a:control',
          channelId: 'C_LIVE_A',
          text: 'test archived',
        },
      },
    });
    assert.equal(archivedSend.result?.isError, undefined);
    const archivedPayload = archivedSend.result?.structuredContent;
    assert.equal(archivedPayload?.ok, false);
    assert.equal(archivedPayload?.slackError, 'is_archived');
    assert.equal(archivedPayload?.errorScope, 'channel');
    assert.match(archivedPayload?.error || '', /is_archived/);
    assert.equal(archivedPayload?.state?.channelRuntimeStatus['acct-live']?.lastError, '');
    assert.match(
      archivedPayload?.state?.channelCursors.find(
        (c) => c.subscription_id === 'sub:acme__live-a:control'
      )?.last_error || '',
      /is_archived/
    );

    // 2. Manual refresh reading archived history does NOT clear is_archived cursor error, and returns channelCursor + accountRuntime
    const refreshArchived = await client.rpc(3, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_list_messages',
        params: { subscriptionId: 'sub:acme__live-a:control', refresh: true },
      },
    });
    assert.equal(refreshArchived.result?.isError, undefined);
    assert.match(
      refreshArchived.result?.structuredContent?.channelCursor?.last_error || '',
      /is_archived/
    );
    assert.equal(
      refreshArchived.result?.structuredContent?.accountRuntime?.status,
      'polling'
    );

    // 3. Successful send on unarchived channel clears stale cursor error
    fs.writeFileSync(modeFile, 'ok');
    const okSend = await client.rpc(4, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_send_message',
        params: {
          subscriptionId: 'sub:acme__live-a:control',
          channelId: 'C_LIVE_A',
          text: 'unarchived send ok',
        },
      },
    });
    assert.equal(okSend.result?.structuredContent?.ok, true);
    assert.equal(
      okSend.result?.structuredContent?.state?.channelCursors.find(
        (c) => c.subscription_id === 'sub:acme__live-a:control'
      )?.last_error,
      ''
    );

    // 4. Refresh failing with channel_not_found persists cursor error + syncWarning
    fs.writeFileSync(modeFile, 'channel_gone');
    const goneRefresh = await client.rpc(5, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_list_messages',
        params: { subscriptionId: 'sub:acme__live-a:control', refresh: true },
      },
    });
    assert.match(goneRefresh.result?.structuredContent?.syncWarning || '', /channel_not_found/);
    assert.match(
      goneRefresh.result?.structuredContent?.channelCursor?.last_error || '',
      /channel_not_found/
    );

    // 5. Send hitting account_inactive returns structured ok:false + marks shared channelRuntimeStatus error
    fs.writeFileSync(modeFile, 'dead_bot');
    const deadSend = await client.rpc(6, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_send_message',
        params: {
          subscriptionId: 'sub:acme__live-a:control',
          channelId: 'C_LIVE_A',
          text: 'send on dead bot',
        },
      },
    });
    const deadPayload = deadSend.result?.structuredContent;
    assert.equal(deadPayload?.ok, false);
    assert.equal(deadPayload?.slackError, 'account_inactive');
    assert.equal(deadPayload?.errorScope, 'account');
    assert.equal(deadPayload?.state?.channelRuntimeStatus['acct-live']?.status, 'error');
    assert.match(
      deadPayload?.state?.channelRuntimeStatus['acct-live']?.lastError || '',
      /account_inactive/
    );
  } finally {
    await client.close();
    env.cleanup();
  }
});
