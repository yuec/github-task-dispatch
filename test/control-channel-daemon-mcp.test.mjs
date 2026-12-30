import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  getChannelSecret,
  setChannelSecret,
  writeCachedAttachment,
} from '../src/shared/channels/index.mjs';
import {
  createDefaultConfig,
  loadConfig,
  normalizeChannelAccountConfig,
  normalizeConfig,
  saveConfig,
  upsertChannelAccount,
} from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { runTickOnce } from '../src/shared/orchestrator.mjs';
import { createSidecarRunner, hasActiveControlChannel } from '../src/sidecar/daemon.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function makeTempEnv(prefix = 'gtd-m2-test-') {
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

async function waitFor(predicate, { timeoutMs = 4000, intervalMs = 15 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('Timed out waiting for condition');
}

function startMcpStdioClient({ dataDir, preloadPath = '' }) {
  const serverPath = path.join(PROJECT_ROOT, 'src', 'server', 'mcp-server.mjs');
  const nodeArgs = preloadPath ? ['--import', pathToFileURL(preloadPath).href, serverPath] : [serverPath];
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
        clientInfo: { name: 'm2-test-harness', version: '1.0.0' },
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

test('R3 config & secrets: channelPollIntervalSec clamps [3, 300], strips tokens, and stores 0o600 appToken', () => {
  const env = makeTempEnv('gtd-cfg-');
  try {
    const def = createDefaultConfig();
    assert.equal(def.channelPollIntervalSec, 3);

    assert.equal(normalizeConfig({ channelPollIntervalSec: 1 }).channelPollIntervalSec, 3);
    assert.equal(normalizeConfig({ channelPollIntervalSec: 301 }).channelPollIntervalSec, 300);
    assert.equal(normalizeConfig({ channelPollIntervalSec: 12.6 }).channelPollIntervalSec, 13);
    assert.equal(normalizeConfig({ channelPollIntervalSec: '' }).channelPollIntervalSec, 3);
    assert.equal(normalizeConfig({ channelPollIntervalSec: null }).channelPollIntervalSec, 3);

    const normSock = normalizeChannelAccountConfig({
      id: 'acct-s1',
      provider: 'slack',
      transportMode: 'socket',
      hasAppToken: true,
      appTokenMask: 'xapp-***9999',
      tokenMask: 'xoxb-***1111',
      botToken: 'xoxb-mock-leak-1111',
      appToken: 'xapp-mock-leak-9999',
    });
    assert.equal(normSock.transportMode, 'socket');
    assert.equal(normSock.hasAppToken, true);
    assert.equal(normSock.appTokenMask, 'xapp-***9999');
    assert.equal('botToken' in normSock, false);
    assert.equal('appToken' in normSock, false);

    assert.equal(
      normalizeChannelAccountConfig({ id: 'a2', provider: 'slack', transportMode: 'bogus' }).transportMode,
      'polling'
    );

    const { config: nextCfg } = upsertChannelAccount(def, {
      id: 'acct-s1',
      provider: 'slack',
      transportMode: 'socket',
      hasAppToken: true,
      appTokenMask: 'xapp-***9999',
      tokenMask: 'xoxb-***1111',
      botToken: 'xoxb-mock-leak-1111',
      appToken: 'xapp-mock-leak-9999',
    });
    saveConfig(nextCfg, env.cfgPath);
    const rawCfg = fs.readFileSync(env.cfgPath, 'utf8');
    assert.equal(rawCfg.includes('xoxb-mock-leak-1111'), false);
    assert.equal(rawCfg.includes('xapp-mock-leak-9999'), false);
    assert.equal(loadConfig(env.cfgPath).channelAccounts[0].transportMode, 'socket');

    setChannelSecret(
      'acct-s1',
      { botToken: 'xoxb-mock-leak-1111', appToken: 'xapp-mock-leak-9999' },
      env.secretsPath
    );
    assert.equal(fs.statSync(env.secretsPath).mode & 0o777, 0o600);
    const secret = getChannelSecret('acct-s1', env.secretsPath);
    assert.equal(secret.botToken, 'xoxb-mock-leak-1111');
    assert.equal(secret.appToken, 'xapp-mock-leak-9999');
  } finally {
    env.cleanup();
  }
});

test('R3 daemon import safety, hasActiveControlChannel, and runTickOnce includeChannels', async () => {
  const env = makeTempEnv('gtd-daemon-import-');
  try {
    // Importing daemon.mjs in a fresh process must create ZERO DB files or sidecar timers
    const daemonUrl = pathToFileURL(path.join(PROJECT_ROOT, 'src', 'sidecar', 'daemon.mjs')).href;
    execFileSync(
      process.execPath,
      ['-e', `import(${JSON.stringify(daemonUrl)}).then(() => process.exit(0))`],
      {
        env: {
          ...process.env,
          GITHUB_TASK_DISPATCH_DATA_DIR: env.dir,
        },
        stdio: 'pipe',
      }
    );
    assert.equal(fs.existsSync(env.dbPath), false);

    // hasActiveControlChannel predicate checks
    const baseSub = {
      id: 'sub:acme__app:control',
      repo: 'acme/app',
      unit: 'Control',
      role: 'control',
      enabled: true,
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-1',
        channelId: 'C_ENG',
      },
    };
    assert.equal(hasActiveControlChannel({ subscriptions: [baseSub] }), true);
    assert.equal(hasActiveControlChannel({ subscriptions: [{ ...baseSub, role: 'worker' }] }), false);
    assert.equal(hasActiveControlChannel({ subscriptions: [{ ...baseSub, enabled: false }] }), false);
    assert.equal(
      hasActiveControlChannel({
        subscriptions: [{ ...baseSub, humanChannel: { ...baseSub.humanChannel, enabled: false } }],
      }),
      false
    );
    assert.equal(
      hasActiveControlChannel({
        subscriptions: [{ ...baseSub, humanChannel: { ...baseSub.humanChannel, channelId: '' } }],
      }),
      false
    );

    // runTickOnce includeChannels flag
    const db = new DispatchDb(env.dbPath);
    try {
      setChannelSecret('acct-1', { botToken: 'xoxb-mock-tick-1111' }, env.secretsPath);
      const cfg = createDefaultConfig();
      cfg.subscriptions.push(baseSub);
      cfg.channelAccounts.push({ id: 'acct-1', provider: 'slack', accountId: 'U_BOT', botId: 'B_BOT' });

      let fetchHits = 0;
      const mockExec = async (bin, args) => {
        if ((bin === 'gh' || bin.endsWith('gh')) && args[0] === 'api' && args[1] === 'user') {
          return { stdout: JSON.stringify({ login: 'alice' }), stderr: '' };
        }
        return { stdout: '', stderr: '' };
      };
      const mockFetch = async () => {
        fetchHits++;
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({ ok: true, messages: [] }),
        };
      };

      const resNoChan = await runTickOnce(db, cfg, {
        includeChannels: false,
        execFn: mockExec,
        fetchFn: mockFetch,
      });
      assert.deepEqual(resNoChan.channelResults, []);
      assert.equal(fetchHits, 0);

      // Default includeChannels=true calls pollControlChannels (and updates channel_cursors)
      const prevEnv = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
      process.env.GITHUB_TASK_DISPATCH_DATA_DIR = env.dir;
      try {
        const resWithChan = await runTickOnce(db, cfg, {
          execFn: mockExec,
          fetchFn: mockFetch,
        });
        assert.equal(resWithChan.channelResults.length, 1);
        assert.equal(fetchHits, 1);
      } finally {
        if (prevEnv === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
        else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevEnv;
      }
    } finally {
      db.close();
    }
  } finally {
    env.cleanup();
  }
});

test('R3 createSidecarRunner: inactive skip, non-overlapping independent loop, config mtime watch, runtime status, and Socket catch-up coordination', async () => {
  const env = makeTempEnv('gtd-runner-');
  const db = new DispatchDb(env.dbPath);
  let runner;

  try {
    let cfg = createDefaultConfig();
    cfg.pollIntervalSec = 3600; // huge GitHub interval to prove channelWatch + channelLoop act independently
    cfg.channelPollIntervalSec = 3;
    cfg.repos.push({ repo: 'acme/app', alias: 'app', enabled: true });
    cfg = upsertChannelAccount(cfg, {
      id: 'acct-run',
      provider: 'slack',
      accountId: 'U_BOT',
      botId: 'B_BOT',
      transportMode: 'polling',
    }).config;
    cfg.subscriptions.push({
      id: 'sub:acme__app:control',
      repo: 'acme/app',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      routeMode: 'per-role',
      conversationId: 'conv-1',
      humanChannel: {
        enabled: false,
        provider: 'slack',
        accountId: 'acct-run',
        channelId: 'C_ENG',
      },
    });
    saveConfig(cfg, env.cfgPath);

    let githubTicks = 0;
    let channelPollCalls = 0;
    let concurrentPolls = 0;
    let maxConcurrentPolls = 0;
    let holdFirstPollResolve = null;
    let socketConnected = false;
    let needsCatchUpFlag = false;
    let markCatchUpDoneCount = 0;
    let reconcileCount = 0;
    let stopMgrCount = 0;

    const fakeSocketMgr = {
      reconcile: () => {
        reconcileCount++;
      },
      stop: () => {
        stopMgrCount++;
      },
      needsCatchUp: () => needsCatchUpFlag,
      isSubscriptionSocketActive: () => socketConnected && !needsCatchUpFlag,
      markCatchUpDone: () => {
        needsCatchUpFlag = false;
        markCatchUpDoneCount++;
      },
    };

    runner = createSidecarRunner({
      loadConfigFn: () => loadConfig(env.cfgPath),
      getDbFn: () => db,
      closeDbFn: () => {},
      configPath: env.cfgPath,
      secretsPath: env.secretsPath,
      configWatchIntervalMs: 50,
      socketManager: fakeSocketMgr,
      unrefTimers: true,
      runTickFn: async (_db, _cfg, opts) => {
        assert.equal(opts.includeChannels, false);
        githubTicks++;
        return {};
      },
      pollChannelsFn: async (_db, loadedCfg, opts) => {
        channelPollCalls++;
        concurrentPolls++;
        maxConcurrentPolls = Math.max(maxConcurrentPolls, concurrentPolls);
        try {
          if (holdFirstPollResolve) {
            const p = new Promise((r) => {
              holdFirstPollResolve = r;
            });
            await p;
          }
          const sub = loadedCfg.subscriptions[0];
          const cursorRow = { cursor: '1700000001.000000' };
          const shouldSkip = opts.shouldSkipSubscriptionPoll?.(sub, cursorRow);
          if (shouldSkip) {
            return [{ subscriptionId: sub.id, skipped: true, reason: 'socket_active' }];
          }
          const res = { subscriptionId: sub.id, fetchedCount: 0, dispatchedCount: 0 };
          await opts.onSubscriptionPolled?.(sub, res);
          return [res];
        } finally {
          concurrentPolls--;
        }
      },
    });

    // 1. Starts with humanChannel.enabled=false -> channel loop stays inactive
    runner.start();
    await waitFor(() => githubTicks === 1);
    assert.equal(runner.isChannelLoopActive(), false);
    assert.equal(channelPollCalls, 0);

    // 2. Enable humanChannel in config.json -> mtime watcher activates channel loop promptly
    holdFirstPollResolve = () => {};
    cfg.subscriptions[0].humanChannel.enabled = true;
    saveConfig(cfg, env.cfgPath);
    // Ensure mtime shifts on fast filesystems
    const nextTime = new Date(Date.now() + 2000);
    fs.utimesSync(env.cfgPath, nextTime, nextTime);

    await waitFor(() => channelPollCalls === 1);
    assert.equal(runner.isChannelLoopActive(), true);

    // Trigger while in-flight -> must queue instead of overlapping
    const queuedPromise = runner.triggerChannelPollNow();
    assert.equal(concurrentPolls, 1);
    holdFirstPollResolve();
    holdFirstPollResolve = null;
    await queuedPromise;
    await waitFor(() => channelPollCalls >= 2);
    assert.equal(maxConcurrentPolls, 1);

    // Verify channel_runtime_status updated for polling account
    const rt = db.getKv('channel_runtime_status', {});
    assert.equal(rt['acct-run'].transportMode, 'polling');
    assert.equal(rt['acct-run'].status, 'polling');
    assert.ok(rt['acct-run'].lastPollAt > 0);

    // 3. Socket catch-up coordination: needsCatchUp=true executes catch-up poll & clears needsCatchUp
    socketConnected = true;
    needsCatchUpFlag = true;
    const beforeCalls = channelPollCalls;
    await runner.triggerChannelPollNow();
    assert.equal(channelPollCalls, beforeCalls + 1);
    assert.equal(markCatchUpDoneCount >= 1, true);
    assert.equal(needsCatchUpFlag, false);

    // 4. Disable humanChannel -> mtime watcher stops channel loop & socket manager
    cfg.subscriptions[0].humanChannel.enabled = false;
    saveConfig(cfg, env.cfgPath);
    const nextTime2 = new Date(Date.now() + 4000);
    fs.utimesSync(env.cfgPath, nextTime2, nextTime2);

    await waitFor(() => stopMgrCount >= 2 && !runner.isChannelLoopActive());
    assert.ok(reconcileCount >= 2);
  } finally {
    await runner?.stop({ closeDb: false });
    db.close();
    env.cleanup();
  }
});

test('R1 & R3 MCP + CLI: 5-tool MCP surface, ui_save_config, status CLI, channel read-file CLI, and ui_channel_save_account partial update', async () => {
  const env = makeTempEnv('gtd-mcp-m2-');
  const client1 = startMcpStdioClient({ dataDir: env.dir });

  try {
    // Seed DB & config for status + attachment read tests
    const db = new DispatchDb(env.dbPath);
    let cfg = createDefaultConfig();
    cfg.repos.push({ repo: 'acme/app', alias: 'app', enabled: true });
    cfg = upsertChannelAccount(cfg, {
      id: 'acct-mcp',
      provider: 'slack',
      accountId: 'U_BOT',
      botId: 'B_BOT',
      accountName: 'control-bot',
      tokenMask: 'xoxb-***1111',
      scopes: ['channels:read', 'files:read'],
    }).config;
    cfg.subscriptions.push({
      id: 'sub:acme__app:control',
      repo: 'acme/app',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      routeMode: 'per-role',
      conversationId: 'conv-mcp',
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-mcp',
        channelId: 'C_ENG',
        channelName: 'eng-ops',
      },
    });
    saveConfig(cfg, env.cfgPath);
    setChannelSecret('acct-mcp', { botToken: 'xoxb-mock-mcp-1111' }, env.secretsPath);

    const samplePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const cacheDir = path.join(env.dir, 'channel-attachments');
    writeCachedAttachment(
      cacheDir,
      {
        provider: 'slack',
        channelId: 'C_ENG',
        fileId: 'F_MCP_1',
        name: 'ui-bug.png',
        buffer: samplePng,
      },
      { skipCleanup: true }
    );
    db.upsertChannelMessages('sub:acme__app:control', 'slack', 'C_ENG', [
      {
        messageId: '1700000500.000100',
        senderId: 'U_HUMAN',
        senderName: 'Alice',
        text: '',
        attachments: [
          {
            id: 'F_MCP_1',
            name: 'ui-bug.png',
            mimeType: 'image/png',
            size: samplePng.length,
            isImage: true,
            downloadUrl: 'https://files.slack.com/files-pri/T1-F_MCP_1/ui-bug.png',
          },
        ],
        createdAtMs: 1700000500000,
      },
    ]);
    db.setKv('channel_runtime_status', {
      'acct-mcp': {
        accountId: 'acct-mcp',
        provider: 'slack',
        transportMode: 'polling',
        status: 'polling',
        lastPollAt: 1700000500000,
      },
    });
    db.close();

    await client1.init();

    // 1. tools/list exposes strictly the 5 minimalist MCP tools
    const toolsRes = await client1.rpc(2, 'tools/list', {});
    const toolNames = toolsRes.result.tools.map((t) => t.name);
    assert.deepEqual(
      [...toolNames].sort(),
      ['open_task_dispatch', 'ui_action', 'ui_channel_action', 'ui_get_state', 'window_handshake']
    );

    // 2. ui_save_config persists & clamps channelPollIntervalSec
    const toggleRes = await client1.rpc(3, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_save_config',
        params: { channelPollIntervalSec: 12 },
      },
    });
    assert.equal(toggleRes.result.isError, undefined);
    assert.equal(toggleRes.result.structuredContent.state.config.channelPollIntervalSec, 12);

    const clampLow = await client1.rpc(4, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_save_config',
        params: { channelPollIntervalSec: 1 },
      },
    });
    assert.equal(clampLow.result.structuredContent.state.config.channelPollIntervalSec, 3);

    // 3. CLI status exposes channelPollIntervalSec & channelRuntimeStatus
    const binPath = path.join(PROJECT_ROOT, 'bin', 'dispatch.mjs');
    const statusOut = execFileSync(process.execPath, [binPath, 'status'], {
      env: { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: env.dir, GITHUB_TASK_DISPATCH_GH_BIN: '/nonexistent/gh' },
      encoding: 'utf8',
    });
    const statusPayload = JSON.parse(statusOut);
    assert.equal(statusPayload.channelPollIntervalSec, 3);
    assert.equal(statusPayload.channelRuntimeStatus['acct-mcp'].status, 'polling');

    // 4. CLI channel read-file returns cached path & compact metadata without base64Data
    const attOut = execFileSync(
      process.execPath,
      [binPath, 'channel', 'read-file', '--sub', 'sub:acme__app:control', '--file-id', 'F_MCP_1'],
      { env: { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: env.dir }, encoding: 'utf8' }
    );
    const attPayload = JSON.parse(attOut);
    assert.equal(attPayload.ok, true);
    assert.equal(attPayload.cached, true);
    assert.equal(Boolean(attPayload.localPath), true);
    assert.equal(attPayload.inlineImageIncluded, true);
    assert.equal('base64Data' in attPayload, false);

    // --no-include-base64 marks inlineSkippedReason cleanly
    const attNoInlineOut = execFileSync(
      process.execPath,
      [
        binPath,
        'channel',
        'read-file',
        '--sub',
        'sub:acme__app:control',
        '--file-id',
        'F_MCP_1',
        '--no-include-base64',
      ],
      { env: { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: env.dir }, encoding: 'utf8' }
    );
    const attNoInlinePayload = JSON.parse(attNoInlineOut);
    assert.equal(attNoInlinePayload.inlineImageIncluded, false);
    assert.equal(attNoInlinePayload.inlineSkippedReason, 'include_base64_false');

    // 5. ui_channel_save_account rejects socket mode without xapp- token
    const missingAppToken = await client1.rpc(8, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_save_account',
        params: {
          provider: 'slack',
          accountRecordId: 'acct-mcp',
          transportMode: 'socket',
        },
      },
    });
    assert.equal(missingAppToken.result.isError, true);
    assert.match(missingAppToken.result.content[0].text, /xapp-/);

    const badAppToken = await client1.rpc(9, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_save_account',
        params: {
          provider: 'slack',
          accountRecordId: 'acct-mcp',
          transportMode: 'socket',
          credentials: { appToken: 'not-xapp-token' },
        },
      },
    });
    assert.equal(badAppToken.result.isError, true);
    assert.match(badAppToken.result.content[0].text, /xapp-/);

    await client1.close();

    // 6. ui_channel_save_account partial update preserving botToken while setting socket + appToken
    const preloadPath = path.join(env.dir, 'mock-slack-auth.mjs');
    fs.writeFileSync(
      preloadPath,
      `
      const origFetch = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        if (String(url).includes('https://slack.com/api/auth.test')) {
          return {
            ok: true,
            status: 200,
            headers: new Map([['x-oauth-scopes', 'channels:read,channels:history,chat:write,files:read,users:read']]),
            json: async () => ({
              ok: true,
              user_id: 'U_BOT',
              bot_id: 'B_BOT',
              user: 'control-bot',
              team_id: 'T_ACME',
              team: 'Acme Team',
            }),
          };
        }
        if (String(url).includes('https://slack.com/api/apps.connections.open')) {
          return {
            ok: true,
            status: 200,
            headers: new Map(),
            json: async () => ({
              ok: true,
              url: 'wss://wss-primary.slack.com/link/?ticket=mock-mcp',
            }),
          };
        }
        return origFetch(url, init);
      };
      `,
      'utf8'
    );

    const client2 = startMcpStdioClient({ dataDir: env.dir, preloadPath });
    try {
      await client2.init();
      const saveRes = await client2.rpc(10, 'tools/call', {
        name: 'ui_channel_action',
        arguments: {
          action: 'ui_channel_save_account',
          params: {
            provider: 'slack',
            accountRecordId: 'acct-mcp',
            transportMode: 'socket',
            credentials: { appToken: 'xapp-mock-mcp-2222' },
          },
        },
      });
      assert.equal(saveRes.result.isError, undefined);
      const acct = saveRes.result.structuredContent.account;
      assert.equal(acct.id, 'acct-mcp');
      assert.equal(acct.transportMode, 'socket');
      assert.equal(acct.tokenMask, 'xoxb-***1111');
      assert.equal(acct.hasAppToken, true);
      assert.equal(acct.appTokenMask, 'xapp-***2222');

      const mergedSecret = getChannelSecret('acct-mcp', env.secretsPath);
      assert.equal(mergedSecret.botToken, 'xoxb-mock-mcp-1111');
      assert.equal(mergedSecret.appToken, 'xapp-mock-mcp-2222');
      assert.equal(fs.statSync(env.secretsPath).mode & 0o777, 0o600);

      const rawCfgAfter = fs.readFileSync(env.cfgPath, 'utf8');
      assert.equal(rawCfgAfter.includes('xoxb-mock-mcp-1111'), false);
      assert.equal(rawCfgAfter.includes('xapp-mock-mcp-2222'), false);
    } finally {
      await client2.close();
    }
  } finally {
    await client1.close();
    env.cleanup();
  }
});
