import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import esbuild from 'esbuild';
import {
  ESCALATION_STAGES,
  SLACK_BOT_SCOPES,
  SLACK_SCOPE_USES,
  addMissingSlackBotScopes,
  buildCoalescedControlChannelPrompt,
  buildControlChannelPrompt,
  computeSlackScopeGap,
  dispatchInboundChannelMessage,
  drainChannelInbox,
  evaluateInboundChannelMessage,
  exchangeSlackOAuthCode,
  formatControlEscalationMessage,
  normalizeSlackControlChannelName,
  pushControlEscalationsForRepo,
  sendControlChannelMessage,
  setChannelSecret,
  slackAdapter,
} from '../src/shared/channels/index.mjs';
import {
  bindConversation,
  createDefaultConfig,
  loadConfig,
  normalizeChannelAccountConfig,
  saveConfig,
  upsertChannelAccount,
} from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { syncRepo } from '../src/shared/github-sync.mjs';
import { evaluateAndDispatchRepo, runTickOnce } from '../src/shared/orchestrator.mjs';
import { buildDispatchPrompt } from '../src/shared/prompt-builder.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function makeTempEnv(prefix = 'gtd-upg-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const cfgPath = path.join(dir, 'config.json');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const db = new DispatchDb(dbPath);
  return {
    dir,
    dbPath,
    cfgPath,
    secretsPath,
    db,
    cleanup: () => {
      try {
        db.close();
      } catch {
        // ignore close errors
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeSlackResponse(body, { status = 200, headers = {} } = {}) {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => h.get(String(name || '').toLowerCase()) ?? null,
    },
    json: async () => body,
  };
}

function buildBaseSetup(env, overrides = {}) {
  const accountId = overrides.accountId || 'chacct:slack:ctrl';
  const account = {
    id: accountId,
    provider: 'slack',
    label: 'Acme / Control',
    appId: overrides.appId || 'A_CTRL_1',
    workspaceId: overrides.workspaceId || 'T_ACME',
    workspaceName: 'Acme Workspace',
    accountId: overrides.botUserId || 'U_BOT_CTRL',
    botId: overrides.botId || 'B_BOT_CTRL',
    accountName: overrides.accountName || 'Control',
    installerUserId: overrides.installerUserId ?? 'U_INSTALLER',
    scopes: overrides.scopes || [...SLACK_BOT_SCOPES],
    tokenMask: 'xoxb-***mock',
    transportMode: 'polling',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  setChannelSecret(
    accountId,
    {
      botToken: overrides.botToken || 'xoxb-mock-upgrade-token',
      appId: account.appId,
    },
    env.secretsPath
  );

  const sub = {
    id: overrides.subId || 'sub:acme__app:control',
    repo: overrides.repo || 'acme/app',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    routeMode: overrides.routeMode || 'per-role',
    conversationId: overrides.conversationId !== undefined ? overrides.conversationId : 'conv-ctrl-1',
    maxConcurrent: 1,
    cooldownSec: 0,
    rules: {
      itemKinds: ['issue', 'pr'],
      allLabels: [],
      anyLabels: [],
      excludeLabels: [],
      allowSelfWakeMarkers: false,
      respectLeases: false,
    },
    humanChannel: {
      enabled: overrides.channelEnabled !== false,
      provider: 'slack',
      accountId,
      channelId: overrides.channelId || 'C_CTRL_1',
      channelName: overrides.channelName || 'ctrl-app',
      triggerMode: overrides.triggerMode || 'mention',
      triggerKeywords: overrides.triggerKeywords || [],
      notifyOnEscalation: overrides.notifyOnEscalation !== false,
      ackReaction: false,
      maxAutomatedHops: overrides.maxAutomatedHops ?? 2,
    },
  };

  let cfg = createDefaultConfig();
  cfg.dispatchEnabled = overrides.dispatchEnabled !== false;
  cfg.repos.push({ repo: sub.repo, alias: 'app', enabled: true, localPath: env.dir });
  cfg = upsertChannelAccount(cfg, account).config;
  cfg.subscriptions.push(sub);

  return { cfg, sub, account };
}

function startMcpStdioClient({ dataDir, preloadPath = '', extraEnv = {} }) {
  const serverPath = path.join(PROJECT_ROOT, 'src', 'server', 'mcp-server.mjs');
  const nodeArgs = preloadPath
    ? ['--import', pathToFileURL(preloadPath).href, serverPath]
    : [serverPath];
  const childEnv = {
    ...process.env,
    GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
    GITHUB_TASK_DISPATCH_DISABLE_OSASCRIPT: '1',
    ...extraEnv,
  };
  if (!Object.prototype.hasOwnProperty.call(extraEnv, 'ANTIGRAVITY_CONVERSATION_ID')) {
    delete childEnv.ANTIGRAVITY_CONVERSATION_ID;
  }
  const child = spawn(process.execPath, nodeArgs, {
    env: childEnv,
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
      const res = await rpc(1, 'initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'upgrade-test-client', version: '1.0.0' },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      return res;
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

// =====================================================================
// R1: Scopes, OAuth installerUserId, Channel Name, Private Channel & DM
// =====================================================================

test('R1.1: SLACK_BOT_SCOPES includes groups:write, Scope Gap patches it, and OAuth installerUserId persists across partial updates', async () => {
  assert.ok(SLACK_BOT_SCOPES.includes('groups:write'));
  const groupsWriteUse = SLACK_SCOPE_USES.find(([, scopes]) => scopes.includes('groups:write'));
  assert.ok(groupsWriteUse);

  const partialScopes = SLACK_BOT_SCOPES.filter((s) => s !== 'groups:write');
  const gap = computeSlackScopeGap(partialScopes);
  assert.ok(gap);
  assert.deepEqual(gap.missing, ['groups:write']);
  assert.ok(gap.uses.includes(groupsWriteUse[0]));
  assert.equal(computeSlackScopeGap(SLACK_BOT_SCOPES), null);

  // addMissingSlackBotScopes adds groups:write via apps.manifest.update
  const env = makeTempEnv('gtd-r1-scope-');
  try {
    setChannelSecret(
      'provider_factory:slack',
      {
        configToken: 'xoxe-mock-cfg-valid',
        configRefreshToken: 'xoxe-mock-ref-valid',
        expiresAt: Date.now() + 3600_000,
      },
      env.secretsPath
    );

    let updatedManifestScopes = [];
    const patchRes = await addMissingSlackBotScopes({
      db: env.db,
      appId: 'A_TEST_GAP',
      secretsPath: env.secretsPath,
      fetchFn: async (url, init) => {
        const u = String(url);
        if (u.endsWith('/apps.manifest.export')) {
          return makeSlackResponse({
            ok: true,
            manifest: {
              oauth_config: {
                redirect_urls: [],
                scopes: { bot: [...partialScopes] },
              },
            },
          });
        }
        if (u.endsWith('/apps.manifest.update')) {
          const body = JSON.parse(String(init.body || '{}'));
          const m = JSON.parse(body.manifest);
          updatedManifestScopes = m.oauth_config.scopes.bot;
          return makeSlackResponse({ ok: true });
        }
        throw new Error(`Unexpected fetch: ${u}`);
      },
    });
    assert.equal(patchRes.updated, true);
    assert.deepEqual(patchRes.addedScopes, ['groups:write']);
    assert.ok(updatedManifestScopes.includes('groups:write'));

    // exchangeSlackOAuthCode extracts authed_user.id -> installerUserId
    const oauthRes = await exchangeSlackOAuthCode({
      clientId: 'C_OAUTH',
      clientSecret: 'S_OAUTH',
      code: 'code-123',
      redirectUri: 'https://example.github.io/callback',
      fetchFn: async (url) => {
        assert.ok(String(url).endsWith('/oauth.v2.access'));
        return makeSlackResponse({
          ok: true,
          access_token: 'xoxb-mock-oauth-tok',
          bot_user_id: 'U_BOT_OAUTH',
          app_id: 'A_OAUTH',
          team: { id: 'T_OAUTH', name: 'OAuth Team' },
          authed_user: { id: 'U_HUMAN_INSTALLER' },
          scope: 'channels:read,groups:write,chat:write',
        });
      },
    });
    assert.equal(oauthRes.installerUserId, 'U_HUMAN_INSTALLER');
    assert.equal(oauthRes.botUserId, 'U_BOT_OAUTH');

    // ChannelAccountConfig persists and preserves installerUserId on partial update
    const norm = normalizeChannelAccountConfig({
      id: 'acct-1',
      provider: 'slack',
      installerUserId: '  U_HUMAN_INSTALLER  ',
      tokenMask: 'xoxb-***tok',
    });
    assert.equal(norm.installerUserId, 'U_HUMAN_INSTALLER');

    const first = upsertChannelAccount(createDefaultConfig(), {
      id: 'acct-1',
      provider: 'slack',
      accountId: 'U_BOT_OAUTH',
      installerUserId: 'U_HUMAN_INSTALLER',
      tokenMask: 'xoxb-***tok',
    });
    assert.equal(first.account.installerUserId, 'U_HUMAN_INSTALLER');

    // Partial update via normalize / upsertChannelAccount without overwriting installerUserId
    const second = upsertChannelAccount(first.config, {
      ...first.account,
      label: 'Updated Label',
    });
    assert.equal(second.account.installerUserId, 'U_HUMAN_INSTALLER');
    assert.equal(second.account.label, 'Updated Label');
  } finally {
    env.cleanup();
  }
});

test('R1.2: normalizeSlackControlChannelName handles uppercase, dots, slashes, spaces, prefix, and >80-char truncation', () => {
  const cases = [
    ['Org/MyRepo', 'ctrl-myrepo'],
    ['org/foo.bar', 'ctrl-foo-bar'],
    ['acme / Web App v2', 'ctrl-web-app-v2'],
    ['acme/ctrl-ops', 'ctrl-ops'],
    ['///', 'ctrl-repo'],
    ['', 'ctrl-repo'],
    ['owner/UPPER_CASE.Name 123', 'ctrl-upper_case-name-123'],
    [`acme/${'a'.repeat(100)}`, `ctrl-${'a'.repeat(75)}`],
    [`acme/${'a'.repeat(74)}---`, `ctrl-${'a'.repeat(74)}`],
  ];
  for (const [input, expected] of cases) {
    const out = normalizeSlackControlChannelName(input);
    assert.equal(out, expected, `input=${JSON.stringify(input)}`);
    assert.match(out, /^[a-z0-9_-]{1,80}$/);
  }
  assert.equal(slackAdapter.normalizeControlChannelName('Org/App.Web'), 'ctrl-app-web');
});

test('R1.3: slackAdapter.ensurePrivateChannel creates, reuses public/private, handles name_taken race, already_in_channel, bot exclusion, and missing_scope', async () => {
  const creds = { botToken: 'xoxb-mock-priv-token' };

  // 1. Absent -> conversations.create(is_private: true) + conversations.invite excluding botUserId
  {
    const calls = [];
    const res = await slackAdapter.ensurePrivateChannel(creds, {
      repo: 'acme/Web.App',
      inviteUserIds: ['U_BOT', 'U_ALICE', 'U_ALICE', 'U_BOB'],
      botUserId: 'U_BOT',
      fetchFn: async (url, init) => {
        const u = String(url);
        calls.push({ url: u, body: init?.body ? JSON.parse(init.body) : null });
        if (u.includes('conversations.list')) {
          return makeSlackResponse({ ok: true, channels: [], response_metadata: { next_cursor: '' } });
        }
        if (u.includes('conversations.create')) {
          const payload = JSON.parse(init.body);
          assert.equal(payload.name, 'ctrl-web-app');
          assert.equal(payload.is_private, true);
          return makeSlackResponse({ ok: true, channel: { id: 'G_NEW_1', name: 'ctrl-web-app', is_private: true } });
        }
        if (u.includes('conversations.invite')) {
          const payload = JSON.parse(init.body);
          assert.notEqual(payload.users, 'U_BOT');
          return makeSlackResponse({ ok: true, channel: { id: 'G_NEW_1' } });
        }
        throw new Error(`Unexpected URL: ${u}`);
      },
    });
    assert.deepEqual(res, {
      ok: true,
      created: true,
      reused: false,
      channelId: 'G_NEW_1',
      channelName: 'ctrl-web-app',
      kind: 'private_channel',
      isMember: true,
      invitedUserIds: ['U_ALICE', 'U_BOB'],
    });
    assert.equal(calls.filter((c) => c.url.includes('conversations.invite')).length, 2);
  }

  // 2. Existing private channel + already_in_channel / cant_invite_self idempotent
  {
    let createCalls = 0;
    const res = await slackAdapter.ensurePrivateChannel(creds, {
      repo: 'acme/app',
      inviteUserIds: ['U_ALICE', 'U_BOT_ALT'],
      fetchFn: async (url, init) => {
        const u = String(url);
        if (u.includes('conversations.list')) {
          return makeSlackResponse({
            ok: true,
            channels: [{ id: 'G_EXIST', name: 'ctrl-app', is_private: true, is_member: true }],
          });
        }
        if (u.includes('conversations.create')) {
          createCalls++;
          return makeSlackResponse({ ok: true });
        }
        if (u.includes('conversations.invite')) {
          const body = JSON.parse(init.body);
          if (body.users === 'U_ALICE') {
            return makeSlackResponse({ ok: false, error: 'already_in_channel' });
          }
          return makeSlackResponse({ ok: false, error: 'cant_invite_self' });
        }
        throw new Error(`Unexpected URL: ${u}`);
      },
    });
    assert.equal(createCalls, 0);
    assert.equal(res.created, false);
    assert.equal(res.reused, true);
    assert.equal(res.channelId, 'G_EXIST');
    assert.deepEqual(res.invitedUserIds, ['U_ALICE']);
  }

  // 3. Existing unjoined public channel -> conversations.join without create
  {
    let joinedChannel = '';
    const res = await slackAdapter.ensurePrivateChannel(creds, {
      repo: 'acme/pub',
      fetchFn: async (url, init) => {
        const u = String(url);
        if (u.includes('conversations.list')) {
          return makeSlackResponse({
            ok: true,
            channels: [{ id: 'C_PUB', name: 'ctrl-pub', is_private: false, is_member: false }],
          });
        }
        if (u.includes('conversations.join')) {
          joinedChannel = JSON.parse(init.body).channel;
          return makeSlackResponse({ ok: true, channel: { id: 'C_PUB' } });
        }
        throw new Error(`Unexpected URL: ${u}`);
      },
    });
    assert.equal(joinedChannel, 'C_PUB');
    assert.equal(res.reused, true);
    assert.equal(res.created, false);
    assert.equal(res.kind, 'public_channel');
  }

  // 4. name_taken race -> re-queries conversations.list and reuses raced channel
  {
    let listCalls = 0;
    const res = await slackAdapter.ensurePrivateChannel(creds, {
      repo: 'acme/race',
      inviteUserIds: ['U_ALICE'],
      fetchFn: async (url) => {
        const u = String(url);
        if (u.includes('conversations.list')) {
          listCalls++;
          return makeSlackResponse({
            ok: true,
            channels:
              listCalls === 1
                ? []
                : [{ id: 'G_RACED', name: 'ctrl-race', is_private: true, is_member: true }],
          });
        }
        if (u.includes('conversations.create')) {
          return makeSlackResponse({ ok: false, error: 'name_taken' });
        }
        if (u.includes('conversations.invite')) {
          return makeSlackResponse({ ok: true });
        }
        throw new Error(`Unexpected URL: ${u}`);
      },
    });
    assert.equal(listCalls, 2);
    assert.equal(res.created, false);
    assert.equal(res.reused, true);
    assert.equal(res.channelId, 'G_RACED');
  }

  // 5. Propagates missing_scope
  await assert.rejects(
    () =>
      slackAdapter.ensurePrivateChannel(creds, {
        repo: 'acme/noscope',
        fetchFn: async (url) => {
          if (String(url).includes('conversations.list')) {
            return makeSlackResponse({ ok: true, channels: [] });
          }
          if (String(url).includes('conversations.create')) {
            return makeSlackResponse({ ok: false, error: 'missing_scope', needed: 'groups:write' });
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
      }),
    (err) => err.slackError === 'missing_scope'
  );
});

test('R1.4: slackAdapter.listConversations supports public/private/im DMs, skips deleted users, and falls back on im:read missing_scope', async () => {
  const creds = { botToken: 'xoxb-mock-list-token' };

  const items = await slackAdapter.listConversations(creds, {
    fetchFn: async (url) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith('/conversations.list')) {
        assert.equal(u.searchParams.get('types'), 'public_channel,private_channel,im');
        return makeSlackResponse({
          ok: true,
          channels: [
            { id: 'C_PUB', name: 'general', is_private: false, is_member: false, num_members: 10 },
            { id: 'G_PRIV', name: 'ctrl-app', is_private: true, is_member: true, num_members: 2 },
            { id: 'D_DM_1', is_im: true, user: 'U_ALICE', is_user_deleted: false },
            { id: 'D_DM_DEL', is_im: true, user: 'U_GHOST', is_user_deleted: true },
          ],
        });
      }
      if (u.pathname.endsWith('/users.info')) {
        const uid = u.searchParams.get('user');
        return makeSlackResponse({
          ok: true,
          user: { id: uid, name: 'alice', profile: { display_name: 'Alice Chen' } },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  assert.equal(items.some((c) => c.id === 'D_DM_DEL'), false);
  const dm = items.find((c) => c.id === 'D_DM_1');
  assert.deepEqual(dm, {
    id: 'D_DM_1',
    name: 'Alice Chen',
    kind: 'im',
    isMember: true,
    userId: 'U_ALICE',
    memberCount: 0,
  });
  const priv = items.find((c) => c.id === 'G_PRIV');
  assert.equal(priv.kind, 'private_channel');
  assert.equal(priv.isMember, true);
  const pub = items.find((c) => c.id === 'C_PUB');
  assert.equal(pub.kind, 'public_channel');
  assert.equal(pub.isMember, false);

  // Fallback when im:read is missing
  const requestedTypes = [];
  const fallbackList = await slackAdapter.listConversations(creds, {
    fetchFn: async (url) => {
      const u = new URL(String(url));
      const t = u.searchParams.get('types');
      requestedTypes.push(t);
      if (t.includes('im')) {
        return makeSlackResponse({ ok: false, error: 'missing_scope', needed: 'im:read' });
      }
      return makeSlackResponse({
        ok: true,
        channels: [{ id: 'C_FALLBACK', name: 'ops', is_private: false, is_member: true }],
      });
    },
  });
  assert.deepEqual(requestedTypes, [
    'public_channel,private_channel,im',
    'public_channel,private_channel',
  ]);
  assert.equal(fallbackList.length, 1);
  assert.equal(fallbackList[0].id, 'C_FALLBACK');
});

test('R1.5: stdio MCP ui_channel_create_target handles installerUserId, appFactory.userId fallback, manual selection, skipInvite, and missing_scope', async () => {
  const env = makeTempEnv('gtd-r1-mcp-');
  const fetchLogPath = path.join(env.dir, 'fetch-events.jsonl');
  const preloadPath = path.join(env.dir, 'mock-fetch-preload.mjs');

  fs.writeFileSync(
    preloadPath,
    `
    import fs from 'node:fs';
    const logPath = ${JSON.stringify(fetchLogPath)};
    const log = (entry) => fs.appendFileSync(logPath, JSON.stringify(entry) + '\\n');
    let missingScopeMode = false;
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/users.list')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            ok: true,
            members: [
              { id: 'U_ALICE', name: 'alice', real_name: 'Alice', is_bot: false, profile: { display_name: 'Alice' } },
              { id: 'U_OTHER_BOT', name: 'ci-bot', real_name: 'CI Bot', is_bot: true, profile: { display_name: 'CI Bot' } },
            ],
            response_metadata: { next_cursor: '' },
          }),
        };
      }
      if (u.includes('/conversations.list')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ ok: true, channels: [], response_metadata: { next_cursor: '' } }),
        };
      }
      if (u.includes('/conversations.create')) {
        const body = JSON.parse(String(init.body || '{}'));
        log({ endpoint: 'conversations.create', name: body.name, is_private: body.is_private });
        if (body.name === 'ctrl-noscope') {
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => ({ ok: false, error: 'missing_scope', needed: 'groups:write' }),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ ok: true, channel: { id: 'G_' + body.name, name: body.name, is_private: true } }),
        };
      }
      if (u.includes('/conversations.invite')) {
        const body = JSON.parse(String(init.body || '{}'));
        log({ endpoint: 'conversations.invite', channel: body.channel, users: body.users });
        return { ok: true, status: 200, headers: new Headers(), json: async () => ({ ok: true }) };
      }
      if (u.includes('/auth.test')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'x-oauth-scopes': 'channels:read,groups:write,chat:write' }),
          json: async () => ({
            ok: true,
            user_id: 'U_BOT',
            bot_id: 'B_BOT',
            user: 'Control',
            team_id: 'T_ACME',
            team: 'Acme',
          }),
        };
      }
      throw new Error('Unexpected fetch in R1.5 MCP: ' + u);
    };
    `
  );

  let cfg = createDefaultConfig();
  cfg.repos.push({ repo: 'acme/app', alias: 'app', enabled: true });
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-oauth',
    provider: 'slack',
    accountId: 'U_BOT',
    workspaceId: 'T_ACME',
    installerUserId: 'U_INSTALLER',
    tokenMask: 'xoxb-***1111',
  }).config;
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-factory-fallback',
    provider: 'slack',
    accountId: 'U_BOT',
    workspaceId: 'T_ACME',
    installerUserId: '',
    tokenMask: 'xoxb-***2222',
  }).config;
  cfg = upsertChannelAccount(cfg, {
    id: 'acct-manual',
    provider: 'slack',
    accountId: 'U_BOT',
    workspaceId: 'T_OTHER',
    installerUserId: '',
    tokenMask: 'xoxb-***3333',
  }).config;
  saveConfig(cfg, env.cfgPath);
  setChannelSecret('acct-oauth', { botToken: 'xoxb-mock-1' }, env.secretsPath);
  setChannelSecret('acct-factory-fallback', { botToken: 'xoxb-mock-2' }, env.secretsPath);
  setChannelSecret('acct-manual', { botToken: 'xoxb-mock-3' }, env.secretsPath);
  setChannelSecret(
    'provider_factory:slack',
    {
      configToken: 'xoxe-mock-cfg',
      teamId: 'T_ACME',
      userId: 'U_FACTORY_OWNER',
    },
    env.secretsPath
  );
  env.db.close();

  const client = startMcpStdioClient({ dataDir: env.dir, preloadPath });
  try {
    await client.init();

    // 1. Auto-invites installerUserId
    const res1 = await client.rpc(2, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_target',
        params: { accountId: 'acct-oauth', repo: 'acme/app' },
      },
    });
    const p1 = res1.result?.structuredContent;
    assert.equal(p1.ok, true);
    assert.deepEqual(p1.invitedUserIds, ['U_INSTALLER']);

    // 2. Falls back to appFactory.userId when workspaceId === teamId
    const res2 = await client.rpc(3, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_target',
        params: { accountId: 'acct-factory-fallback', repo: 'acme/app-two' },
      },
    });
    const p2 = res2.result?.structuredContent;
    assert.equal(p2.ok, true);
    assert.deepEqual(p2.invitedUserIds, ['U_FACTORY_OWNER']);

    // 3. Manual token (different workspace, no installerUserId) -> needsInviteSelection + non-bot users only
    const res3 = await client.rpc(4, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_target',
        params: { accountId: 'acct-manual', repo: 'acme/manual-repo' },
      },
    });
    const p3 = res3.result?.structuredContent;
    assert.equal(p3.ok, false);
    assert.equal(p3.needsInviteSelection, true);
    assert.equal(p3.channelName, 'ctrl-manual-repo');
    assert.deepEqual(
      p3.users.map((u) => u.user_id),
      ['U_ALICE']
    );

    // 4. Re-call with explicit inviteUserIds -> creates & invites
    const res4 = await client.rpc(5, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_target',
        params: {
          accountId: 'acct-manual',
          repo: 'acme/manual-repo',
          inviteUserIds: ['U_ALICE'],
        },
      },
    });
    const p4 = res4.result?.structuredContent;
    assert.equal(p4.ok, true);
    assert.deepEqual(p4.invitedUserIds, ['U_ALICE']);

    // 5. skipInvite: true -> creates without inviting anyone
    const res5 = await client.rpc(6, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_target',
        params: { accountId: 'acct-manual', repo: 'acme/skip-repo', skipInvite: true },
      },
    });
    const p5 = res5.result?.structuredContent;
    assert.equal(p5.ok, true);
    assert.deepEqual(p5.invitedUserIds, []);

    // 6. missing_scope -> structured error payload
    const res6 = await client.rpc(7, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_create_target',
        params: { accountId: 'acct-oauth', repo: 'acme/noscope' },
      },
    });
    const p6 = res6.result?.structuredContent;
    assert.equal(p6.ok, false);
    assert.equal(p6.slackError, 'missing_scope');
    assert.equal(p6.needed, 'groups:write');

    // 7. ui_channel_save_account partial update preserves installerUserId
    const res7 = await client.rpc(8, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_save_account',
        params: {
          accountRecordId: 'acct-oauth',
          provider: 'slack',
          label: 'Renamed OAuth Account',
          credentials: {},
        },
      },
    });
    assert.equal(res7.result?.structuredContent?.account?.installerUserId, 'U_INSTALLER');
  } finally {
    await client.close();
    env.cleanup();
  }
});

// =====================================================================
// R2: Thread Bidirectional Anchoring & Auto-Continue
// =====================================================================

test('R2.1: task_channel_threads bidirectional lookup & cascade cleanup on deleteRepoData / deleteSubscriptionData', () => {
  const env = makeTempEnv('gtd-r2-db-');
  try {
    const scopeApp = 'github.com|default|acme/app';
    const scopeOther = 'github.com|default|acme/other';
    const a1 = env.db.upsertTaskChannelThread(
      {
        scopeKey: scopeApp,
        repo: 'acme/app',
        number: 101,
        subscriptionId: 'sub:acme__app:control',
        provider: 'slack',
        channelId: 'C_1',
        threadId: '1700000101.000100',
      },
      1000
    );
    assert.equal(a1.thread_id, '1700000101.000100');

    // Forward lookup
    const fwd = env.db.getTaskChannelThread({
      scopeKey: scopeApp,
      repo: 'acme/app',
      number: 101,
      subscriptionId: 'sub:acme__app:control',
    });
    assert.equal(fwd.thread_id, '1700000101.000100');

    // Reverse lookup
    const rev = env.db.getTaskByChannelThread({
      subscriptionId: 'sub:acme__app:control',
      provider: 'slack',
      channelId: 'C_1',
      threadId: '1700000101.000100',
    });
    assert.equal(rev.repo, 'acme/app');
    assert.equal(rev.number, 101);

    // Other repo & other subscription remain isolated
    env.db.upsertTaskChannelThread({
      scopeKey: scopeOther,
      repo: 'acme/other',
      number: 202,
      subscriptionId: 'sub:acme__other:control',
      provider: 'slack',
      channelId: 'C_2',
      threadId: '1700000202.000100',
    });
    env.db.upsertTaskChannelThread({
      scopeKey: scopeApp,
      repo: 'acme/app',
      number: 102,
      subscriptionId: 'sub:acme__app:control-alt',
      provider: 'slack',
      channelId: 'C_1',
      threadId: '1700000102.000100',
    });

    env.db.deleteSubscriptionData('sub:acme__app:control-alt');
    assert.equal(
      env.db.getTaskChannelThread({
        scopeKey: scopeApp,
        repo: 'acme/app',
        number: 102,
        subscriptionId: 'sub:acme__app:control-alt',
      }),
      null
    );
    assert.ok(env.db.getTaskChannelThread({ scopeKey: scopeApp, repo: 'acme/app', number: 101 }));

    env.db.deleteRepoData(scopeApp, { subscriptionIds: ['sub:acme__app:control'] });
    assert.equal(env.db.getTaskChannelThread({ scopeKey: scopeApp, repo: 'acme/app', number: 101 }), null);
    assert.ok(env.db.getTaskChannelThread({ scopeKey: scopeOther, repo: 'acme/other', number: 202 }));
  } finally {
    env.cleanup();
  }
});

test('R2.2: sendControlChannelMessage & CLI channel send anchor thread on first send and reuse on subsequent send', async () => {
  const env = makeTempEnv('gtd-r2-send-');
  try {
    const { cfg } = buildBaseSetup(env);
    const posted = [];
    let seq = 0;
    const mockFetch = async (url, init) => {
      if (String(url).includes('chat.postMessage')) {
        seq++;
        const payload = JSON.parse(init.body);
        posted.push(payload);
        return makeSlackResponse({
          ok: true,
          channel: payload.channel,
          ts: `170000010${seq}.000100`,
          message: { thread_ts: payload.thread_ts || '' },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    // Dry-run before anchor: returns empty threadId without writing anchor
    const dryBefore = await sendControlChannelMessage(env.db, cfg, {
      subscriptionId: 'sub:acme__app:control',
      repo: 'acme/app',
      issueNumber: 55,
      text: 'Preview',
      dryRun: true,
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });
    assert.equal(dryBefore.dryRun, true);
    assert.equal(dryBefore.threadId, '');
    assert.equal(env.db.getTaskChannelThread({ scopeKey: 'github.com|default|acme/app', repo: 'acme/app', number: 55 }), null);

    // First live send: creates top-level message and writes thread anchor
    const send1 = await sendControlChannelMessage(env.db, cfg, {
      subscriptionId: 'sub:acme__app:control',
      repo: 'acme/app',
      issueNumber: 55,
      text: 'First update on #55',
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });
    assert.equal(send1.ok, true);
    assert.equal(send1.anchoredThreadId, '1700000101.000100');
    assert.equal(posted[0].thread_ts, undefined);

    // Dry-run after anchor: resolves anchoredThreadId without sending
    const dryAfter = await sendControlChannelMessage(env.db, cfg, {
      subscriptionId: 'sub:acme__app:control',
      repo: 'acme/app',
      issueNumber: 55,
      text: 'Second preview',
      dryRun: true,
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });
    assert.equal(dryAfter.threadId, '1700000101.000100');
    assert.equal(dryAfter.anchoredThreadId, '1700000101.000100');
    assert.equal(posted.length, 1);

    // Second live send without threadId: automatically replies inside anchored thread
    const send2 = await sendControlChannelMessage(env.db, cfg, {
      subscriptionId: 'sub:acme__app:control',
      repo: 'acme/app',
      issueNumber: 55,
      text: 'Follow-up on #55',
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });
    assert.equal(send2.threadId, '1700000101.000100');
    assert.equal(posted[1].thread_ts, '1700000101.000100');
  } finally {
    env.cleanup();
  }

  // Also test CLI channel send via bin/dispatch.mjs
  const mcpEnv = makeTempEnv('gtd-r2-mcp-send-');
  const postLogPath = path.join(mcpEnv.dir, 'posts.jsonl');
  const preloadPath = path.join(mcpEnv.dir, 'fetch-preload.mjs');
  fs.writeFileSync(
    preloadPath,
    `
    import fs from 'node:fs';
    let n = 0;
    globalThis.fetch = async (url, init = {}) => {
      if (String(url).includes('chat.postMessage')) {
        n += 1;
        const body = JSON.parse(String(init.body || '{}'));
        fs.appendFileSync(${JSON.stringify(postLogPath)}, JSON.stringify(body) + '\\n');
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            ok: true,
            channel: body.channel,
            ts: '170000020' + n + '.000100',
            message: { thread_ts: body.thread_ts || '' },
          }),
        };
      }
      throw new Error('Unexpected fetch: ' + url);
    };
    `
  );
  const { cfg } = buildBaseSetup(mcpEnv);
  saveConfig(cfg, mcpEnv.cfgPath);
  mcpEnv.db.close();

  const binPath = path.join(PROJECT_ROOT, 'bin', 'dispatch.mjs');
  try {
    const out1 = execFileSync(
      process.execPath,
      [
        '--import',
        pathToFileURL(preloadPath).href,
        binPath,
        'channel',
        'send',
        '--sub',
        'sub:acme__app:control',
        '--repo',
        'acme/app',
        '--issue',
        '77',
        '--text',
        'MCP anchor root',
      ],
      { env: { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: mcpEnv.dir }, encoding: 'utf8' }
    );
    const r1 = JSON.parse(out1);
    assert.equal(r1.anchoredThreadId, '1700000201.000100');

    const out2 = execFileSync(
      process.execPath,
      [
        '--import',
        pathToFileURL(preloadPath).href,
        binPath,
        'channel',
        'send',
        '--sub',
        'sub:acme__app:control',
        '--repo',
        'acme/app',
        '--issue',
        '77',
        '--text',
        'MCP anchor reply',
      ],
      { env: { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: mcpEnv.dir }, encoding: 'utf8' }
    );
    const r2 = JSON.parse(out2);
    assert.equal(r2.threadId, '1700000201.000100');
    const posts = fs
      .readFileSync(postLogPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(posts[0].thread_ts, undefined);
    assert.equal(posts[1].thread_ts, '1700000201.000100');
  } finally {
    mcpEnv.cleanup();
  }
});

test('R2.3 & R2.4: wakeup prompt anchoring, thread_continuation auto-continue without @Control, anti-self-loop, and per-thread blocked_hop_limit', async () => {
  const env = makeTempEnv('gtd-r2-thread-');
  try {
    const { cfg, sub, account } = buildBaseSetup(env, {
      triggerMode: 'mention',
      maxAutomatedHops: 2,
    });

    env.db.upsertRepoItem({
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number: 88,
      kind: 'issue',
      title: 'Fix OAuth redirect race',
      state: 'open',
      stage: 'stage:human-gate',
      html_url: 'https://github.com/acme/app/issues/88',
    });
    env.db.upsertTaskChannelThread({
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number: 88,
      subscriptionId: sub.id,
      provider: 'slack',
      channelId: 'C_CTRL_1',
      threadId: '1700000088.000100',
    });

    // 1. Prompt builders include Anchored Task, Anchored Thread, and repo/issueNumber
    const prompt1 = buildControlChannelPrompt({
      subscription: sub,
      provider: slackAdapter,
      msg: {
        channelId: 'C_CTRL_1',
        messageId: '1700000088.000200',
        threadId: '1700000088.000100',
        senderName: 'Alice',
        text: 'Please merge it now',
      },
      anchoredTask: {
        repo: 'acme/app',
        number: 88,
        title: 'Fix OAuth redirect race',
        stage: 'stage:human-gate',
        html_url: 'https://github.com/acme/app/issues/88',
        threadId: '1700000088.000100',
      },
    });
    assert.match(
      prompt1,
      /^---\ngtd: channel \| to: Control \| sender: Alice\nsub: sub:acme__app:control\nch: C_CTRL_1 \| th: 1700000088\.000100 \| msg: 1700000088\.000200\ntask: acme\/app#88 \[stage:human-gate\] - Fix OAuth redirect race\n---\nPlease merge it now$/
    );
    assert.equal(prompt1.includes('Anchored Thread:'), false);
    assert.equal(prompt1.includes('Instructions:'), false);

    const coalesced = buildCoalescedControlChannelPrompt({
      subscription: sub,
      provider: slackAdapter,
      items: [
        {
          channel_id: 'C_CTRL_1',
          message_id: '1700000088.000200',
          thread_id: '1700000088.000100',
          sender_name: 'Alice',
          text_preview: 'Msg 1',
        },
        {
          channel_id: 'C_CTRL_1',
          message_id: '1700000088.000300',
          thread_id: '1700000088.000100',
          sender_name: 'Alice',
          text_preview: 'Msg 2',
        },
      ],
      anchoredTask: {
        repo: 'acme/app',
        number: 88,
        stage: 'stage:human-gate',
        threadId: '1700000088.000100',
      },
    });
    assert.match(
      coalesced,
      /^---\ngtd: channel \| to: Control \| sender: Alice\nsub: sub:acme__app:control\nch: C_CTRL_1 \| th: 1700000088\.000100 \| msg: 1700000088\.000300\ntask: acme\/app#88 \[stage:human-gate\]\n---\n\[1\] \(msg=1700000088\.000200\): Msg 1\n\[2\] \(msg=1700000088\.000300\): Msg 2$/
    );
    assert.equal(coalesced.includes('Anchored Thread:'), false);
    assert.equal(coalesced.includes('Instructions:'), false);

    const dispatchPrompt = buildDispatchPrompt({
      subscription: sub,
      item: {
        repo: 'acme/app',
        number: 88,
        kind: 'issue',
        title: 'Fix OAuth redirect race',
        html_url: 'https://github.com/acme/app/issues/88',
      },
      signals: { stage: 'stage:human-gate' },
    });
    assert.match(
      dispatchPrompt,
      /^---\ngtd: task \| to: Control\nsub: sub:acme__app:control\nrepo: acme\/app \| num: 88 \| kind: issue \| stage: stage:human-gate \| priority: unranked \| track: default \| slot: default\n---\nFix OAuth redirect race$/
    );
    assert.equal(dispatchPrompt.includes('Channel:'), false);
    assert.equal(dispatchPrompt.includes('URL:'), false);
    assert.equal(dispatchPrompt.includes('Instructions:'), false);

    // 2. Unit evaluation checks for thread_continuation vs rejections
    assert.equal(
      evaluateInboundChannelMessage(sub, account, {
        channelId: 'C_CTRL_1',
        messageId: 'm-human-anchored',
        threadId: '1700000088.000100',
        senderId: 'U_ALICE',
        isBot: false,
        text: 'approved without mentioning bot',
      }, { isControlThreadParticipant: true }).reason,
      'thread_continuation'
    );

    assert.deepEqual(
      evaluateInboundChannelMessage(sub, account, {
        channelId: 'C_CTRL_1',
        messageId: 'm-human-unanchored',
        threadId: '1700000999.000100',
        senderId: 'U_ALICE',
        isBot: false,
        text: 'random thread chatter without mention',
      }, { isControlThreadParticipant: false }),
      { matched: false, reason: 'no_mention' }
    );

    assert.deepEqual(
      evaluateInboundChannelMessage(sub, account, {
        channelId: 'C_CTRL_1',
        messageId: 'm-self',
        threadId: '1700000088.000100',
        senderId: account.accountId,
        botId: account.botId,
        isBot: true,
        text: 'my own message',
      }, { isControlThreadParticipant: true }),
      { matched: false, reason: 'self_message' }
    );

    assert.deepEqual(
      evaluateInboundChannelMessage(sub, account, {
        channelId: 'C_CTRL_1',
        messageId: 'm-other-bot-nomention',
        threadId: '1700000088.000100',
        senderId: 'U_CI_BOT',
        botId: 'B_CI_BOT',
        isBot: true,
        text: 'CI build green',
      }, { isControlThreadParticipant: true }),
      { matched: false, reason: 'no_mention' }
    );

    // 3. End-to-end dispatchInboundChannelMessage on anchored thread & unanchored 3rd-party bot thread
    const dispatchedPrompts = [];
    const mockExec = async (_bin, args) => {
      dispatchedPrompts.push(args[args.length - 1]);
      return { stdout: 'delivered', stderr: '' };
    };

    const d1 = await dispatchInboundChannelMessage({
      db: env.db,
      cfg,
      subscription: sub,
      account,
      provider: slackAdapter,
      msg: {
        messageId: '1700000088.000200',
        threadId: '1700000088.000100',
        channelId: 'C_CTRL_1',
        senderId: 'U_ALICE',
        senderName: 'Alice',
        isBot: false,
        text: 'Go ahead and ship #88',
      },
      nowMs: 10_000,
      execFn: mockExec,
      secretsPath: env.secretsPath,
    });
    assert.equal(d1.matched, true);
    assert.equal(d1.reason, 'thread_continuation');
    assert.equal(d1.dispatched, true);
    assert.match(dispatchedPrompts[0], /task: acme\/app#88 \[stage:human-gate\] - Fix OAuth redirect race/);
    assert.match(dispatchedPrompts[0], /ch: C_CTRL_1 \| th: 1700000088\.000100 \| msg: 1700000088\.000200/);

    // Unrelated thread where only 3rd-party bot posted does NOT make Control a participant
    env.db.upsertChannelMessages(sub.id, 'slack', 'C_CTRL_1', [
      {
        messageId: '1700000777.000100',
        threadId: '',
        channelId: 'C_CTRL_1',
        senderId: 'U_CI_BOT',
        botId: 'B_CI_BOT',
        isBot: true,
        direction: 'inbound',
        text: 'Unrelated CI alert',
        createdAtMs: 11_000,
      },
    ]);
    const dUnrelated = await dispatchInboundChannelMessage({
      db: env.db,
      cfg,
      subscription: sub,
      account,
      provider: slackAdapter,
      msg: {
        messageId: '1700000777.000200',
        threadId: '1700000777.000100',
        channelId: 'C_CTRL_1',
        senderId: 'U_ALICE',
        senderName: 'Alice',
        isBot: false,
        text: 'looks good',
      },
      nowMs: 12_000,
      execFn: mockExec,
      secretsPath: env.secretsPath,
    });
    assert.equal(dUnrelated.matched, false);
    assert.equal(dUnrelated.reason, 'no_mention');

    // Control-participated thread (outbound reply in channel_messages without task_channel_threads row) also auto-continues
    env.db.upsertChannelMessages(sub.id, 'slack', 'C_CTRL_1', [
      {
        messageId: '1700000666.000100',
        threadId: '',
        channelId: 'C_CTRL_1',
        senderId: account.accountId,
        botId: account.botId,
        isBot: true,
        direction: 'outbound',
        text: 'Control kicked off this non-task thread',
        createdAtMs: 13_000,
      },
    ]);
    const dParticipated = await dispatchInboundChannelMessage({
      db: env.db,
      cfg,
      subscription: sub,
      account,
      provider: slackAdapter,
      msg: {
        messageId: '1700000666.000200',
        threadId: '1700000666.000100',
        channelId: 'C_CTRL_1',
        senderId: 'U_ALICE',
        senderName: 'Alice',
        isBot: false,
        text: 'thanks, please check logs too',
      },
      nowMs: 14_000,
      execFn: mockExec,
      secretsPath: env.secretsPath,
    });
    assert.equal(dParticipated.matched, true);
    assert.equal(dParticipated.reason, 'thread_continuation');
    assert.equal(dParticipated.dispatched, true);

    // Third-party bot @Control hits blocked_hop_limit after maxAutomatedHops=2, scoped to that thread
    for (let i = 1; i <= 2; i++) {
      const botRes = await dispatchInboundChannelMessage({
        db: env.db,
        cfg,
        subscription: sub,
        account,
        provider: slackAdapter,
        msg: {
          messageId: `1700000088.00040${i}`,
          threadId: '1700000088.000100',
          channelId: 'C_CTRL_1',
          senderId: 'U_CI_BOT',
          botId: 'B_CI_BOT',
          isBot: true,
          text: `@Control bot hop ${i}`,
        },
        nowMs: 20_000 + i * 1000,
        execFn: mockExec,
        secretsPath: env.secretsPath,
      });
      assert.equal(botRes.matched, true);
    }
    const blockedRes = await dispatchInboundChannelMessage({
      db: env.db,
      cfg,
      subscription: sub,
      account,
      provider: slackAdapter,
      msg: {
        messageId: '1700000088.000403',
        threadId: '1700000088.000100',
        channelId: 'C_CTRL_1',
        senderId: 'U_CI_BOT',
        botId: 'B_CI_BOT',
        isBot: true,
        text: '@Control bot hop 3 should block',
      },
      nowMs: 25_000,
      execFn: mockExec,
      secretsPath: env.secretsPath,
    });
    assert.equal(blockedRes.blocked, true);
    assert.equal(blockedRes.reason, 'max_automated_hops_exceeded');

    // Separate thread is NOT affected by hop limit on 1700000088.000100
    const otherThreadBotRes = await dispatchInboundChannelMessage({
      db: env.db,
      cfg,
      subscription: sub,
      account,
      provider: slackAdapter,
      msg: {
        messageId: '1700000555.000200',
        threadId: '1700000555.000100',
        channelId: 'C_CTRL_1',
        senderId: 'U_CI_BOT',
        botId: 'B_CI_BOT',
        isBot: true,
        text: '@Control ping from other thread',
      },
      nowMs: 26_000,
      execFn: mockExec,
      secretsPath: env.secretsPath,
    });
    assert.equal(otherThreadBotRes.matched, true);
  } finally {
    env.cleanup();
  }
});

// =====================================================================
// R3: Automatic Escalation / Completion Push & Dedup
// =====================================================================

test('R3.1 & R3.2: runTickOnce pushes escalation/completion summaries, anchors threads, respects notifyOnEscalation=false, dedups, and handles re-entry & stale claims', async () => {
  const env = makeTempEnv('gtd-r3-esc-');
  try {
    assert.deepEqual(
      Array.from(ESCALATION_STAGES).sort(),
      ['stage:blocked', 'stage:done', 'stage:human-gate']
    );

    const { cfg } = buildBaseSetup(env, {
      dispatchEnabled: true,
      notifyOnEscalation: true,
    });

    // Seed 3 items: open human-gate (unanchored), open blocked (pre-anchored), closed stage:done (unanchored)
    const scopeKey = 'github.com|default|acme/app';
    env.db.upsertRepoItem({
      scopeKey,
      repo: 'acme/app',
      number: 11,
      kind: 'pr',
      title: 'Add payment retry guard',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate'],
      html_url: 'https://github.com/acme/app/pull/11',
      updated_at_iso: '2026-12-17T01:00:00Z',
      updated_at_ms: 1000,
    });
    env.db.upsertRepoEvents(scopeKey, 11, [
      {
        event_uid: 'c1',
        event_type: 'comment',
        author_login: 'judge-bot',
        body: '<!-- hidden -->Ready for final human merge approval.',
        created_at_iso: '2026-12-17T01:00:00Z',
        created_at_ms: 1000,
      },
    ]);

    env.db.upsertRepoItem({
      scopeKey,
      repo: 'acme/app',
      number: 12,
      kind: 'issue',
      title: 'Database migration timeout',
      state: 'open',
      stage: 'stage:blocked',
      labels: ['stage:blocked'],
      html_url: 'https://github.com/acme/app/issues/12',
      updated_at_iso: '2026-12-17T01:01:00Z',
      updated_at_ms: 1001,
    });
    env.db.upsertTaskChannelThread({
      scopeKey,
      repo: 'acme/app',
      number: 12,
      subscriptionId: 'sub:acme__app:control',
      provider: 'slack',
      channelId: 'C_CTRL_1',
      threadId: '1700000012.000100',
    });

    env.db.upsertRepoItem({
      scopeKey,
      repo: 'acme/app',
      number: 13,
      kind: 'issue',
      title: 'Ship v2 config schema',
      state: 'closed',
      stage: 'stage:done',
      labels: ['stage:done'],
      html_url: 'https://github.com/acme/app/issues/13',
      updated_at_iso: '2026-12-17T01:02:00Z',
      updated_at_ms: 1002,
    });

    // Pure format check
    const formatted = formatControlEscalationMessage(
      env.db.getRepoItem(scopeKey, 11),
      { stage: 'stage:human-gate' },
      env.db.listRepoEvents(scopeKey, 11)
    );
    assert.match(formatted, /\[需要人工审批\] PR acme\/app #11/);
    assert.match(formatted, /Ready for final human merge approval\./);
    assert.equal(formatted.includes('<!-- hidden -->'), false);

    const posted = [];
    let msgSeq = 0;
    const mockFetch = async (url, init) => {
      const u = String(url);
      if (u.includes('chat.postMessage')) {
        msgSeq++;
        const payload = JSON.parse(init.body);
        posted.push(payload);
        return makeSlackResponse({
          ok: true,
          channel: payload.channel,
          ts: `170000030${msgSeq}.000100`,
          message: { thread_ts: payload.thread_ts || '' },
        });
      }
      if (u.includes('conversations.history')) {
        return makeSlackResponse({ ok: true, messages: [] });
      }
      throw new Error(`Unexpected fetch: ${u}`);
    };
    const mockExec = async (bin, args) => {
      if (args?.[0] === 'api' && args?.[1] === 'user') {
        return { stdout: JSON.stringify({ login: 'tester' }), stderr: '' };
      }
      return { stdout: 'ok', stderr: '' };
    };

    // Tick 1: pushes all 3
    await runTickOnce(env.db, cfg, {
      skipSync: true,
      includeChannels: false,
      nowMs: 50_000,
      execFn: mockExec,
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });
    assert.equal(posted.length, 3);

    const post11 = posted.find((p) => p.text.includes('#11'));
    const post12 = posted.find((p) => p.text.includes('#12'));
    const post13 = posted.find((p) => p.text.includes('#13'));
    assert.equal(post11.thread_ts, undefined);
    assert.equal(post12.thread_ts, '1700000012.000100');
    assert.equal(post13.thread_ts, undefined);

    // Top-level pushes anchored in task_channel_threads
    assert.ok(env.db.getTaskChannelThread({ scopeKey, repo: 'acme/app', number: 11 })?.thread_id);
    assert.ok(env.db.getTaskChannelThread({ scopeKey, repo: 'acme/app', number: 13 })?.thread_id);

    // Tick 2: comment update while staying in same stage must NOT duplicate push
    env.db.upsertRepoItem({
      ...env.db.getRepoItem(scopeKey, 11),
      updated_at_iso: '2026-12-17T01:05:00Z',
      updated_at_ms: 2000,
    });
    await runTickOnce(env.db, cfg, {
      skipSync: true,
      includeChannels: false,
      nowMs: 60_000,
      execFn: mockExec,
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });
    assert.equal(posted.length, 3);

    // Leave stage:human-gate -> stage:work, tick, then re-enter stage:human-gate -> pushes again into anchored thread
    env.db.upsertRepoItem({
      ...env.db.getRepoItem(scopeKey, 11),
      stage: 'stage:work',
      labels: ['stage:work'],
      updated_at_iso: '2026-12-17T01:06:00Z',
      updated_at_ms: 3000,
    });
    await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 70_000,
      execFn: mockExec,
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });
    assert.equal(posted.length, 3);

    env.db.upsertRepoItem({
      ...env.db.getRepoItem(scopeKey, 11),
      stage: 'stage:human-gate',
      labels: ['stage:human-gate'],
      updated_at_iso: '2026-12-17T01:07:00Z',
      updated_at_ms: 4000,
    });
    await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 80_000,
      execFn: mockExec,
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });
    assert.equal(posted.length, 4);
    assert.equal(
      posted[3].thread_ts,
      env.db.getTaskChannelThread({ scopeKey, repo: 'acme/app', number: 11 }).thread_id
    );

    // notifyOnEscalation === false skips all pushes
    const cfgOff = structuredClone(cfg);
    cfgOff.subscriptions[0].humanChannel.notifyOnEscalation = false;
    env.db.upsertRepoItem({
      scopeKey,
      repo: 'acme/app',
      number: 14,
      kind: 'issue',
      title: 'Blocked while muted',
      state: 'open',
      stage: 'stage:blocked',
      labels: ['stage:blocked'],
    });
    const skippedRes = await pushControlEscalationsForRepo(env.db, cfgOff, cfgOff.repos[0], {
      nowMs: 90_000,
      fetchFn: mockFetch,
      secretsPath: env.secretsPath,
    });
    assert.deepEqual(skippedRes, []);
    assert.equal(posted.length, 4);

    // Direct claimEscalationPush dedup + stale claim recovery + sent immutability
    const key = 'esc:sub:acme__app:control:github.com|default|acme/app#99:stage:blocked:e1:m1';
    assert.equal(
      env.db.claimEscalationPush({
        dedupKey: key,
        subscriptionId: 'sub:acme__app:control',
        scopeKey,
        repo: 'acme/app',
        number: 99,
        stage: 'stage:blocked',
        eventMarker: 'm1',
        staleClaimMs: 1000,
        nowMs: 100_000,
      }),
      true
    );
    assert.equal(
      env.db.claimEscalationPush({
        dedupKey: key,
        subscriptionId: 'sub:acme__app:control',
        scopeKey,
        repo: 'acme/app',
        number: 99,
        stage: 'stage:blocked',
        eventMarker: 'm1',
        staleClaimMs: 1000,
        nowMs: 100_500,
      }),
      false
    );
    // Stale claim reclaimed after staleClaimMs
    assert.equal(
      env.db.claimEscalationPush({
        dedupKey: key,
        subscriptionId: 'sub:acme__app:control',
        scopeKey,
        repo: 'acme/app',
        number: 99,
        stage: 'stage:blocked',
        eventMarker: 'm1',
        staleClaimMs: 1000,
        nowMs: 102_000,
      }),
      true
    );
    env.db.updateEscalationPushStatus(key, 'sent', { messageId: 'ts-99' }, 102_100);
    // Sent is never reclaimed even far in the future
    assert.equal(
      env.db.claimEscalationPush({
        dedupKey: key,
        subscriptionId: 'sub:acme__app:control',
        scopeKey,
        repo: 'acme/app',
        number: 99,
        stage: 'stage:blocked',
        eventMarker: 'm1',
        staleClaimMs: 1000,
        nowMs: 999_999,
      }),
      false
    );
  } finally {
    env.cleanup();
  }
});

test('R3.3: syncRepo refreshes closed/merged item labeled stage:done and triggers completion push', async () => {
  const env = makeTempEnv('gtd-r3-done-');
  try {
    const { cfg } = buildBaseSetup(env, { dispatchEnabled: true });

    // Seed locally-open #40
    env.db.upsertRepoItem({
      scopeKey: 'github.com|default|acme/app',
      repo: 'acme/app',
      number: 40,
      kind: 'pr',
      title: 'Implement feature X',
      state: 'open',
      stage: 'stage:human-gate',
      labels: ['stage:human-gate'],
      html_url: 'https://github.com/acme/app/pull/40',
      updated_at_iso: '2026-12-17T01:00:00Z',
      updated_at_ms: 1000,
      events_synced_at: 1000,
    });

    // Next poll: #40 is no longer in open list (it was merged & labeled stage:done)
    const mockExec = async (_bin, args) => {
      const endpoint = args.find((a) => String(a).startsWith('/repos/')) || '';
      if (endpoint.includes('/issues?state=open')) {
        return { stdout: 'HTTP/1.1 200 OK\nETag: "e2"\n\n[]', stderr: '' };
      }
      if (endpoint === '/repos/acme/app/issues/40') {
        return {
          stdout: JSON.stringify({
            number: 40,
            title: 'Implement feature X',
            state: 'closed',
            html_url: 'https://github.com/acme/app/pull/40',
            pull_request: { merged_at: '2026-12-17T02:00:00Z' },
            labels: [{ name: 'stage:done' }],
            updated_at: '2026-12-17T02:00:00Z',
          }),
          stderr: '',
        };
      }
      if (endpoint.includes('/comments') || endpoint.includes('/reviews')) {
        return { stdout: 'HTTP/1.1 200 OK\n\n[]', stderr: '' };
      }
      throw new Error(`Unexpected gh call: ${args.join(' ')}`);
    };

    const syncRes = await syncRepo(env.db, cfg.repos[0], { nowMs: 20_000, execFn: mockExec });
    assert.equal(syncRes.detailFetched, 1);

    const updated = env.db.getRepoItem('github.com|default|acme/app', 40);
    assert.equal(updated.state, 'closed');
    assert.equal(updated.is_merged, true);
    assert.equal(updated.stage, 'stage:done');

    const posted = [];
    const evalRes = await evaluateAndDispatchRepo(env.db, cfg, cfg.repos[0], {
      nowMs: 21_000,
      execFn: mockExec,
      fetchFn: async (_url, init) => {
        const body = JSON.parse(init.body);
        posted.push(body);
        return makeSlackResponse({ ok: true, channel: body.channel, ts: '1700000040.000100' });
      },
      secretsPath: env.secretsPath,
    });
    assert.equal(evalRes.escalations.length, 1);
    assert.equal(evalRes.escalations[0].stage, 'stage:done');
    assert.equal(posted.length, 1);
    assert.match(posted[0].text, /\[任务已完成\] PR acme\/app #40/);
  } finally {
    env.cleanup();
  }
});

// =====================================================================
// R4 & R5: Wizard Defaults, resolveActiveRepo, ui_set_active_repo & conversationId Switch
// =====================================================================

test('R4 & R5.1: Slack UI splits into 2-step setup + immediate-apply manage view, and resolveActiveRepo follows exact priority', async () => {
  const legacyDialogFile = ['Control', 'Channel', 'Dialog.tsx'].join('');
  const legacyDialogPath = path.join(PROJECT_ROOT, 'src', 'ui', 'components', legacyDialogFile);
  assert.equal(fs.existsSync(legacyDialogPath), false);

  const slackDir = path.join(PROJECT_ROOT, 'src', 'ui', 'components', 'slack');
  const slackFiles = fs
    .readdirSync(slackDir)
    .filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'))
    .map((f) => ({
      name: f,
      content: fs.readFileSync(path.join(slackDir, f), 'utf8'),
    }));
  assert.ok(slackFiles.length >= 7);

  const byName = Object.fromEntries(slackFiles.map((f) => [f.name, f.content]));
  assert.ok(byName['SlackChannelPanel.tsx'].includes('连接机器人'));
  assert.ok(byName['SlackChannelPanel.tsx'].includes('频道与规则'));
  assert.equal(byName['SlackChannelPanel.tsx'].includes('仅本地对话'), false);
  assert.equal(byName['SlackChannelPanel.tsx'].includes('保存修改'), false);

  assert.equal(byName['BotConnectStep.tsx'].includes('Socket Mode'), false);
  assert.ok(byName['AdvancedSettings.tsx'].includes('Socket Mode'));
  assert.ok(byName['AdvancedSettings.tsx'].includes('轮询间隔'));
  assert.ok(byName['ChannelPickStep.tsx'].includes('专属私有频道'));
  assert.ok(byName['ChannelPickStep.tsx'].includes('(1v1 DM)'));

  const ctlSrc = byName['useSlackChannelController.ts'];
  assert.ok(ctlSrc.includes("const subscriptionId = subscription?.id || '';"));
  assert.match(ctlSrc, /const sub = subscriptionRef\.current;[\s\S]*?\},\s*\[subscriptionId\]\);/);
  assert.match(
    ctlSrc,
    /if\s*\(!subscriptionId\s*\|\|\s*!oauthWaiting\)\s*return;[\s\S]*?\},\s*\[subscriptionId,\s*oauthWaiting,\s*callUiTool,\s*onStateUpdated\]\);/
  );

  for (const file of slackFiles) {
    assert.equal(
      /\}\s*,\s*\[subscription\b/.test(file.content),
      false,
      `${file.name} must not use [subscription] in effect deps`
    );
    assert.equal(
      file.content.includes('\u00b7'),
      false,
      `${file.name} must not contain U+00B7`
    );
  }

  // Dynamically load resolveActiveRepo from src/ui/lib/status.ts (bundled so @/lib/scope resolves)
  const uiRoot = path.join(PROJECT_ROOT, 'src', 'ui');
  const bundled = await esbuild.build({
    entryPoints: [path.join(uiRoot, 'lib', 'status.ts')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    plugins: [
      {
        name: 'ui-alias',
        setup(build) {
          build.onResolve({ filter: /^@\// }, (args) => {
            const sub = args.path.slice(2);
            const tsCandidate = path.join(uiRoot, `${sub}.ts`);
            const tsxCandidate = path.join(uiRoot, `${sub}.tsx`);
            return {
              path: fs.existsSync(tsCandidate) ? tsCandidate : tsxCandidate,
            };
          });
        },
      },
    ],
  });
  const modUrl = `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text, 'utf8').toString('base64')}`;
  const { resolveActiveRepo } = await import(modUrl);

  const repos = [
    { repo: 'acme/first' },
    { repo: 'acme/second' },
    { repo: 'acme/third' },
    { repo: 'acme/fourth' },
    { repo: 'acme/fifth' },
  ];
  const base = {
    config: {
      repos,
      subscriptions: [
        { repo: 'acme/fourth', routeMode: 'per-role', conversationId: 'conv-4' },
      ],
    },
  };

  // Priority (strict session isolation): initialFocus > currentActiveRepo > sessionRepo > boundSubRepo > (convId ? workspaceContext : '')
  // Never falls back to global state or repos[0].
  assert.equal(
    resolveActiveRepo(
      {
        ...base,
        currentConversationId: 'conv-4',
        sessionRepo: 'acme/fifth',
        initialFocus: { repo: 'acme/second' },
        workspaceContext: { repo: 'acme/first' },
      },
      'acme/third'
    ),
    'acme/second'
  );
  assert.equal(
    resolveActiveRepo(
      {
        ...base,
        currentConversationId: 'conv-4',
        sessionRepo: 'acme/fifth',
        initialFocus: { repo: 'acme/missing' },
        workspaceContext: { repo: 'acme/first' },
      },
      'acme/third'
    ),
    'acme/third'
  );
  assert.equal(
    resolveActiveRepo(
      {
        ...base,
        currentConversationId: 'conv-4',
        sessionRepo: 'acme/fifth',
        initialFocus: { repo: '' },
        workspaceContext: { repo: 'acme/first' },
      },
      'acme/deleted'
    ),
    'acme/fifth'
  );
  assert.equal(
    resolveActiveRepo(
      {
        ...base,
        currentConversationId: 'conv-4',
        sessionRepo: '',
        initialFocus: { repo: '' },
        workspaceContext: { repo: 'acme/first' },
      },
      ''
    ),
    'acme/fourth'
  );
  assert.equal(
    resolveActiveRepo(
      {
        ...base,
        currentConversationId: 'conv-unbound',
        sessionRepo: '',
        workspaceContext: { repo: 'acme/first' },
      },
      ''
    ),
    'acme/first'
  );
  // Without currentConversationId (and no initialFocus/currentActiveRepo), must stay isolated ('') even when workspaceContext exists
  assert.equal(
    resolveActiveRepo(
      {
        ...base,
        currentConversationId: '',
        sessionRepo: '',
        workspaceContext: { repo: 'acme/fourth' },
      },
      ''
    ),
    ''
  );
});

test('R5.2 & R5.3: stdio MCP ui_bind_conversation_repo / ui_delete_repo isolate sessionRepo, and conversationId switch preserves Slack config/cursors/inbox/anchors & drains waiting_target', async () => {
  const env = makeTempEnv('gtd-r5-mcp-');
  const agentLogPath = path.join(env.dir, 'agentapi.jsonl');
  const fakeAgentBin = path.join(env.dir, 'fake-agentapi.mjs');

  fs.writeFileSync(
    fakeAgentBin,
    `#!/usr/bin/env node
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(agentLogPath)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write(JSON.stringify({ ok: true }));
`
  );
  fs.chmodSync(fakeAgentBin, 0o755);

  const { cfg, sub } = buildBaseSetup(env, {
    repo: 'acme/alpha',
    conversationId: 'conv-old',
    dispatchEnabled: true,
  });
  cfg.repos.push({ repo: 'acme/beta', alias: 'beta', enabled: true });
  saveConfig(cfg, env.cfgPath);

  // Seed cursor, waiting_target inbox item, and task_channel_threads anchor
  env.db.upsertChannelCursor(sub.id, 'slack', 'C_CTRL_1', { cursor: '1700000050.000100' }, 1000);
  env.db.upsertTaskChannelThread(
    {
      scopeKey: 'github.com|default|acme/alpha',
      repo: 'acme/alpha',
      number: 91,
      subscriptionId: sub.id,
      provider: 'slack',
      channelId: 'C_CTRL_1',
      threadId: '1700000091.000100',
    },
    1000
  );
  env.db.enqueueChannelInbox(
    {
      eventKey: 'ch:slack:sub:acme__alpha:control:C_CTRL_1:1700000091.000200',
      subscriptionId: sub.id,
      provider: 'slack',
      channelId: 'C_CTRL_1',
      messageId: '1700000091.000200',
      threadId: '1700000091.000100',
      senderId: 'U_ALICE',
      senderName: 'Alice',
      textPreview: 'Pending message before rebind',
      matchedReason: 'thread_continuation',
      prompt: 'Anchored prompt for #91',
      status: 'waiting_target',
      lastError: 'Waiting for Control window binding',
    },
    1000
  );
  env.db.close();

  let lsAvailable = true;
  const lsServer = http.createServer((req, res) => {
    req.resume();
    if (!lsAvailable) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'unavailable', message: 'LS unavailable' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ conversations: [] }));
  });
  await new Promise((resolve) => lsServer.listen(0, '127.0.0.1', resolve));
  const lsAddr = `127.0.0.1:${lsServer.address().port}`;
  const lsEnv = {
    ANTIGRAVITY_LS_ADDRESS: lsAddr,
    ANTIGRAVITY_CSRF_TOKEN: 'mock-ls-csrf',
  };

  const client = startMcpStdioClient({
    dataDir: env.dir,
    extraEnv: { GITHUB_TASK_DISPATCH_AGENTAPI_BIN: fakeAgentBin, ...lsEnv },
  });
  try {
    await client.init();

    // 1. ui_bind_conversation_repo binds conv-r5 to acme/beta while bare ui_get_state remains isolated & omits legacy lastActiveRepo
    const bindRes = await client.rpc(2, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_bind_conversation_repo',
        conversationId: 'conv-r5',
        params: { repo: 'acme/beta' },
      },
    });
    assert.equal(bindRes.result?.structuredContent?.sessionRepo, 'acme/beta');
    assert.equal(bindRes.result?.structuredContent?.state?.sessionRepo, 'acme/beta');

    const bareRes = await client.rpc(3, 'tools/call', {
      name: 'ui_get_state',
      arguments: {},
    });
    assert.equal(bareRes.result?.structuredContent?.sessionRepo, '');
    assert.equal(bareRes.result?.structuredContent?.lastActiveRepo, undefined);

    const convRes = await client.rpc(4, 'tools/call', {
      name: 'ui_get_state',
      arguments: { conversationId: 'conv-r5' },
    });
    assert.equal(convRes.result?.structuredContent?.sessionRepo, 'acme/beta');

    // 2. ui_delete_repo on acme/beta clears conv-r5 binding without disturbing acme/alpha
    const delRes = await client.rpc(5, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_delete_repo',
        conversationId: 'conv-r5',
        params: { repo: 'acme/beta' },
      },
    });
    assert.equal(delRes.result?.structuredContent?.state?.sessionRepo, '');

    // 3. Switch Control conversationId via CLI window bind -> preserves everything & drains waiting_target
    const binPath = path.join(PROJECT_ROOT, 'bin', 'dispatch.mjs');
    await execFileAsync(
      process.execPath,
      [binPath, 'window', 'bind', '--sub', sub.id, '--mode', 'unbind'],
      {
        env: { ...process.env, ...lsEnv, GITHUB_TASK_DISPATCH_DATA_DIR: env.dir },
        encoding: 'utf8',
      }
    );
    const { stdout: bindOut } = await execFileAsync(
      process.execPath,
      [binPath, 'window', 'bind', '--sub', sub.id, '--conversation', 'conv-new-takeover'],
      {
        env: {
          ...process.env,
          ...lsEnv,
          GITHUB_TASK_DISPATCH_DATA_DIR: env.dir,
          GITHUB_TASK_DISPATCH_AGENTAPI_BIN: fakeAgentBin,
        },
        encoding: 'utf8',
      }
    );
    assert.equal(JSON.parse(bindOut).conversationId, 'conv-new-takeover');

    // Allow background non-blocking inbox drain (or inspect DB after brief check)
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !fs.existsSync(agentLogPath)) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(fs.existsSync(agentLogPath), 'expected waiting_target message to drain to new conversationId');
    const calls = fs
      .readFileSync(agentLogPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.ok(calls.some((args) => args.includes('conv-new-takeover')));

    // Also verify config & SQLite state remain intact
    const savedCfg = loadConfig(env.cfgPath);
    const savedSub = savedCfg.subscriptions.find((s) => s.id === sub.id);
    assert.equal(savedSub.conversationId, 'conv-new-takeover');
    assert.equal(savedSub.humanChannel.enabled, true);
    assert.equal(savedSub.humanChannel.channelId, 'C_CTRL_1');

    const checkDb = new DispatchDb(env.dbPath);
    try {
      assert.equal(
        checkDb.getChannelCursor(sub.id, 'slack', 'C_CTRL_1').cursor,
        '1700000050.000100'
      );
      assert.equal(
        checkDb.getTaskChannelThread({ scopeKey: 'github.com|default|acme/alpha', repo: 'acme/alpha', number: 91, subscriptionId: sub.id })
          ?.thread_id,
        '1700000091.000100'
      );
    } finally {
      checkDb.close();
    }

    // 4. Also verify ui_bind_conversation via stdio MCP drains waiting_target and preserves anchors
    const dbForUiBind = new DispatchDb(env.dbPath);
    try {
      dbForUiBind.enqueueChannelInbox(
        {
          eventKey: 'ch:slack:sub:acme__alpha:control:C_CTRL_1:1700000091.000300',
          subscriptionId: sub.id,
          provider: 'slack',
          channelId: 'C_CTRL_1',
          messageId: '1700000091.000300',
          threadId: '1700000091.000100',
          senderId: 'U_ALICE',
          senderName: 'Alice',
          textPreview: 'Pending before ui_bind_conversation',
          matchedReason: 'thread_continuation',
          prompt: 'Anchored prompt for #91 (ui_bind)',
          status: 'waiting_target',
          lastError: 'Waiting for Control window binding',
        },
        2000
      );
    } finally {
      dbForUiBind.close();
    }
    await client.rpc(60, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_bind_conversation',
        params: { subscriptionId: sub.id, windowMode: 'unbind' },
      },
    });
    const uiBindRes = await client.rpc(6, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_bind_conversation',
        params: {
          subscriptionId: sub.id,
          conversationId: 'conv-ui-takeover',
        },
      },
    });
    assert.equal(uiBindRes.result?.structuredContent?.boundConversationId, 'conv-ui-takeover');

    const deadline2 = Date.now() + 3000;
    while (Date.now() < deadline2) {
      const logLines = fs
        .readFileSync(agentLogPath, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      if (logLines.some((args) => args.includes('conv-ui-takeover'))) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const finalCalls = fs
      .readFileSync(agentLogPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.ok(finalCalls.some((args) => args.includes('conv-ui-takeover')));

    const unboundForSwitch = bindConversation(loadConfig(env.cfgPath), {
      subscriptionId: sub.id,
      windowMode: 'unbind',
    });
    const switched = bindConversation(unboundForSwitch.config, {
      subscriptionId: sub.id,
      conversationId: 'conv-third',
    });
    assert.equal(switched.subscription.humanChannel.channelId, 'C_CTRL_1');

    // 5. Unavailable Antigravity LS queues unbind pendingRebind, and subsequent idle apply completes unbind
    lsAvailable = false;
    const queuedRes = await client.rpc(7, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_bind_conversation',
        params: {
          subscriptionId: sub.id,
          windowMode: 'unbind',
        },
      },
    });
    assert.equal(queuedRes.result?.structuredContent?.pending, true);
    assert.equal(queuedRes.result?.structuredContent?.boundConversationId, '');
    assert.equal(
      loadConfig(env.cfgPath).subscriptions.find((s) => s.id === sub.id)?.conversationId,
      'conv-ui-takeover'
    );

    lsAvailable = true;
    const applyRes = await client.rpc(8, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_pending_rebind',
        params: {
          subscriptionId: sub.id,
          action: 'apply',
        },
      },
    });
    assert.equal(applyRes.result?.structuredContent?.applied, true);
    assert.equal(applyRes.result?.structuredContent?.pendingRebind, null);
    assert.equal(
      loadConfig(env.cfgPath).subscriptions.find((s) => s.id === sub.id)?.conversationId,
      ''
    );
  } finally {
    await client.close();
    await new Promise((resolve) => lsServer.close(resolve));
    env.cleanup();
  }
});

// =====================================================================
// R6: Static Hygiene & Dependencies Guardrails
// =====================================================================

test('R6: static hygiene scan finds zero U+00B7, zero forbidden keywords, zero real Slack tokens, and strict 3 dependencies', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}).sort(), [
    '@modelcontextprotocol/ext-apps',
    '@modelcontextprotocol/sdk',
    'zod',
  ]);

  const forbiddenTerms = [
    ['hi', 'weixiu'].join(''),
    ['cookie', 'zisk'].join(''),
    '\u4e00\u516d\u516b',
    ['U0C', 'QB9'].join(''),
    ['C0C', 'QB9'].join(''),
  ];
  const middleDot = '\u00b7';
  const realTokenRe = /(xoxb|xapp|xoxe-1)-[0-9]{6,}/;

  const filesToScan = [];
  const walk = (targetPath) => {
    if (!fs.existsSync(targetPath)) return;
    const st = fs.statSync(targetPath);
    if (st.isFile()) {
      filesToScan.push(targetPath);
      return;
    }
    if (st.isDirectory()) {
      for (const entry of fs.readdirSync(targetPath)) {
        walk(path.join(targetPath, entry));
      }
    }
  };

  for (const rel of ['bin', 'src', 'test', 'rules', 'skills', 'README.md', path.join('dist', 'app.html')]) {
    walk(path.join(PROJECT_ROOT, rel));
  }

  assert.ok(filesToScan.length > 0);
  const violations = [];
  for (const filePath of filesToScan) {
    const text = fs.readFileSync(filePath, 'utf8');
    const rel = path.relative(PROJECT_ROOT, filePath);
    if (text.includes(middleDot)) {
      violations.push(`${rel}: contains U+00B7`);
    }
    const lower = text.toLowerCase();
    for (const term of forbiddenTerms) {
      if (lower.includes(term.toLowerCase())) {
        violations.push(`${rel}: contains forbidden keyword (${term})`);
      }
    }
    if (realTokenRe.test(text)) {
      violations.push(`${rel}: matches real Slack token pattern`);
    }
  }

  assert.deepEqual(violations, []);
});
