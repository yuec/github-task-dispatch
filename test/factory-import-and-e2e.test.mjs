import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { listLocalConversations } from '../src/shared/antigravity.mjs';
import { runWorkspaceHook } from '../scripts/workspace-hook.mjs';
import { bindConversation, createDefaultConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import {
  applyRepoPreset,
  initFactoryRepository,
  STANDARD_FACTORY_LABELS,
} from '../src/shared/factory-init.mjs';
import { parseFactoryConfigToSubscriptions } from '../src/shared/factory-protocol.mjs';
import { checkGhAuth, fetchRemoteFactoryConfig, listAccessibleRepos, syncRepo } from '../src/shared/github-sync.mjs';
import { runTickOnce } from '../src/shared/orchestrator.mjs';
import {
  connectRepoSmart,
  detectWorkspaceRepo,
  findLocalRepoPath,
  importFactoryConfig,
  pickLocalDirectory,
} from '../src/shared/workspace.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

test('imports Factory v3 config.json with all 5 roles and preserves conversation bindings on re-import', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-factory-import-'));
  const cfgPath = path.join(dir, 'config.json');
  const fixtureRepoDir = path.join(dir, 'sample-repo');
  fs.mkdirSync(path.join(fixtureRepoDir, 'factory'), { recursive: true });
  fs.writeFileSync(
    path.join(fixtureRepoDir, 'factory', 'config.json'),
    JSON.stringify({
      version: '3.0.0',
      repo: 'acme/factory-platform',
      units: {
        control: { id: 'Control', github: 'alice' },
        planner: { id: 'Planner', github: 'alice' },
        sensor: { id: 'Sensor', github: 'alice' },
        workers: [
          {
            id: 'Worker-A',
            github: 'alice',
            modelFamily: 'gemini',
            capabilities: ['cap:worker-a', 'fullstack'],
          },
          {
            id: 'Worker-B',
            github: 'alice',
            modelFamily: 'claude-or-codex',
            capabilities: ['cap:worker-b', 'fullstack'],
          },
        ],
        judges: [
          {
            id: 'Judge',
            github: 'alice',
            modelFamily: 'heterogeneous',
            requireDifferentModelFromAuthor: true,
          },
        ],
      },
    }),
    'utf8'
  );

  try {
    const initial = await importFactoryConfig(createDefaultConfig(), {
      localPath: fixtureRepoDir,
      configPath: cfgPath,
    });
    assert.equal(initial.applied, true);
    assert.equal(initial.identityMode, 'single-account');
    assert.equal(initial.repo.repo, 'acme/factory-platform');
    assert.equal(initial.subscriptions.length, 5);

    const workerPool = initial.subscriptions.find((s) => s.role === 'worker');
    assert.equal(workerPool.routeMode, 'pool');
    assert.equal(workerPool.poolMembers.length, 2);
    assert.equal(workerPool.poolMembers[0].unit, 'Worker-A');
    assert.ok(workerPool.poolMembers[0].capabilities.includes('cap:worker-a'));
    assert.equal(workerPool.poolMembers[1].unit, 'Worker-B');
    assert.ok(workerPool.poolMembers[1].capabilities.includes('cap:worker-b'));

    // Bind a conversationId and re-import; binding must survive!
    const bound = bindConversation(initial.config, {
      subscriptionId: workerPool.id,
      memberId: 'worker-a',
      conversationId: 'conv-keep-me',
    });
    saveConfig(bound.config, cfgPath);

    const reimported = await importFactoryConfig(bound.config, {
      localPath: fixtureRepoDir,
      configPath: cfgPath,
    });
    const rePool = reimported.subscriptions.find((s) => s.role === 'worker');
    assert.equal(rePool.poolMembers[0].conversationId, 'conv-keep-me');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runTickOnce respects dispatchEnabled=false safety default and executes full ETag/304 + Judge rejection cycle when enabled', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-e2e-cycle-'));
  const db = new DispatchDb(path.join(dir, 'dispatch.db'));
  const cfgPath = path.join(dir, 'config.json');
  try {
    let cfg = createDefaultConfig();
    cfg.repos.push({
      id: 'repo:acme/v3',
      repo: 'acme/v3',
      alias: 'v3',
      localPath: '',
      enabled: true,
      factoryConfigPath: 'factory/config.json',
      allowSelfWakeMarkers: true,
    });
    cfg.subscriptions.push(
      {
        id: 'sub:worker',
        repo: 'acme/v3',
        name: 'Worker Pool',
        unit: 'Worker',
        role: 'worker',
        enabled: true,
        routeMode: 'pool',
        cooldownSec: 0,
        rules: { itemKinds: ['issue'], allLabels: ['stage:work'], excludeLabels: ['stage:blocked'] },
        poolMembers: [{ memberId: 'wa', unit: 'Worker-A', conversationId: 'conv-wa', maxConcurrent: 1 }],
      },
      {
        id: 'sub:judge',
        repo: 'acme/v3',
        name: 'Judge',
        unit: 'Judge',
        role: 'judge',
        enabled: true,
        routeMode: 'per-role',
        conversationId: 'conv-judge',
        cooldownSec: 0,
        rules: { itemKinds: ['issue'], allLabels: ['stage:judge'], excludeLabels: ['stage:blocked'] },
      }
    );

    let remoteStage = 'stage:work';
    let etagVal = '"etag-1"';
    const agentApiCalls = [];

    const mockExec = async (bin, args) => {
      if (bin.endsWith('gh') || bin === 'gh') {
        if (args[0] === 'api' && args[1] === 'user') {
          return { stdout: JSON.stringify({ login: 'yuec', name: 'yuec' }), stderr: '' };
        }
        if (args.includes('-i') && args[2].includes('/issues?state=open')) {
          if (args.includes(`If-None-Match: ${etagVal}`)) {
            return { stdout: 'HTTP/2 304 Not Modified\r\n\r\n', stderr: '' };
          }
          const payload = [
            {
              number: 501,
              title: 'Factory v3 E2E pipeline',
              body: 'Acceptance tests required',
              state: 'open',
              user: { login: 'yuec' },
              labels: [{ name: remoteStage }, { name: 'P0' }],
              updated_at: `2026-12-16T10:0${etagVal.slice(-2, -1)}:00Z`,
              html_url: 'https://github.com/acme/v3/issues/501',
            },
          ];
          return {
            stdout: `HTTP/2 200 OK\r\nETag: ${etagVal}\r\n\r\n${JSON.stringify(payload)}`,
            stderr: '',
          };
        }
        if (args.includes('-i') && (args[2].includes('/comments') || args[2].includes('/dependencies/blocked_by'))) {
          return { stdout: 'HTTP/2 200 OK\r\n\r\n[]', stderr: '' };
        }
      }
      // agentapi call
      agentApiCalls.push(args);
      return { stdout: 'dispatched', stderr: '' };
    };

    // 1. Safe default dispatchEnabled=false: syncs task to Layer 1, sends ZERO agentapi wakeups!
    await runTickOnce(db, cfg, { nowMs: 1_000_000, execFn: mockExec });
    assert.equal(db.listRepoItems({ scopeKey: 'github.com|default|acme/v3' }).length, 1);
    assert.equal(agentApiCalls.length, 0);

    // 2. Enable dispatch -> immediately dispatches the previously synced stage:work issue to Worker-A!
    cfg = saveConfig({ ...cfg, dispatchEnabled: true }, cfgPath);
    await runTickOnce(db, cfg, { nowMs: 1_005_000, execFn: mockExec });
    assert.equal(agentApiCalls.length, 1);
    assert.equal(agentApiCalls[0].includes('conv-wa'), true);

    // 3. Move to stage:judge -> frees stage:work epoch & occupancy, wakes Judge!
    remoteStage = 'stage:judge';
    etagVal = '"etag-2"';
    await runTickOnce(db, cfg, { nowMs: 1_010_000, execFn: mockExec });
    assert.equal(agentApiCalls.length, 2);
    assert.equal(agentApiCalls[1].includes('conv-judge'), true);

    // 4. 304 Not Modified sends ZERO extra wakeups
    await runTickOnce(db, cfg, { nowMs: 1_020_000, execFn: mockExec });
    assert.equal(agentApiCalls.length, 2);

    // 5. Judge rejects back to stage:work -> re-entry epoch=2 wakes Worker-A again cleanly!
    remoteStage = 'stage:work';
    etagVal = '"etag-3"';
    await runTickOnce(db, cfg, { nowMs: 1_030_000, execFn: mockExec });
    assert.equal(agentApiCalls.length, 3);
    assert.equal(agentApiCalls[2].includes('conv-wa'), true);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP server stdio JSON-RPC handshake serves strictly 4 tools and CLI writes state read by ui_get_state', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-mcp-smoke-'));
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

  try {
    const initRes = await rpc(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-harness', version: '1.0.0' },
    });
    assert.equal(initRes.result.serverInfo.name, 'github-task-dispatch');

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

    const toolsRes = await rpc(2, 'tools/list', {});
    const toolNames = toolsRes.result.tools.map((t) => t.name);
    assert.deepEqual(
      [...toolNames].sort(),
      ['open_task_dispatch', 'ui_action', 'ui_channel_action', 'ui_get_state', 'window_handshake']
    );

    const openTool = toolsRes.result.tools.find((t) => t.name === 'open_task_dispatch');
    assert.equal(openTool._meta.ui.resourceUri, 'ui://task-dispatch/app.html');
    assert.equal(openTool._meta['com.google.antigravity/ui'].entrypoints.length, 2);

    const resRead = await rpc(3, 'resources/read', { uri: 'ui://task-dispatch/app.html' });
    const html = resRead.result.contents[0].text;
    assert.equal(resRead.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(html.includes('<script>') && html.includes('<style>'));
    assert.equal(html.includes('\u00b7'), false);

    // Calling open_task_dispatch with empty {} must succeed cleanly
    const openCall = await rpc(4, 'tools/call', { name: 'open_task_dispatch', arguments: {} });
    assert.equal(openCall.result.isError, undefined);
    assert.equal(openCall.result.structuredContent.config.dispatchEnabled, false);
    assert.equal(typeof openCall.result.structuredContent.conversationTitles, 'object');
    assert.ok(
      openCall.result.structuredContent.channelProviders.some((p) => p.id === 'slack')
    );

    // CLI preset + window bind updates lastBindEvent reflected in ui_get_state
    const binPath = path.join(PROJECT_ROOT, 'bin', 'dispatch.mjs');
    execFileSync(
      process.execPath,
      [binPath, 'factory', 'preset', '--repo', 'acme/smoke-bind', '--preset', 'factory-v3'],
      { env: { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: dataDir }, encoding: 'utf8' }
    );
    execFileSync(
      process.execPath,
      [binPath, 'window', 'bind', '--sub', 'sub:acme__smoke-bind:control', '--conversation', 'conv-smoke-bound-1'],
      { env: { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: dataDir }, encoding: 'utf8' }
    );

    const stateCall = await rpc(7, 'tools/call', { name: 'ui_get_state', arguments: {} });
    assert.equal(
      stateCall.result.structuredContent.lastBindEvent?.conversationId,
      'conv-smoke-bound-1'
    );
    assert.equal(
      stateCall.result.structuredContent.lastBindEvent?.subscriptionId,
      'sub:acme__smoke-bind:control'
    );
  } finally {
    child.kill('SIGTERM');
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('CLI window identify with nonce records identifiedSession and ui_get_state exposes it', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-mcp-identify-'));
  const serverPath = path.join(PROJECT_ROOT, 'src', 'server', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
      GTD_NO_SIDECAR_AUTOSTART: '1',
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

  try {
    await rpc(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-harness', version: '1.0.0' },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

    const targetUuid = '11111111-2222-3333-4444-555555555555';
    const identifyNonce = 'pane_cli_identify_1';
    const binPath = path.join(PROJECT_ROOT, 'bin', 'dispatch.mjs');
    const identifyOut = execFileSync(
      process.execPath,
      [binPath, 'window', 'identify', '--conversation', targetUuid, '--nonce', identifyNonce],
      { env: { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: dataDir }, encoding: 'utf8' }
    );
    assert.equal(JSON.parse(identifyOut).conversationId, targetUuid);
    assert.equal(JSON.parse(identifyOut).nonce, identifyNonce);

    const bareStateCall = await rpc(2, 'tools/call', {
      name: 'ui_get_state',
      arguments: {},
    });
    assert.equal(bareStateCall.result.isError, undefined);
    assert.equal(bareStateCall.result.structuredContent.identifiedSession, null);
    assert.equal(bareStateCall.result.structuredContent.identifiedWindow, undefined);

    const stateCall = await rpc(3, 'tools/call', {
      name: 'ui_get_state',
      arguments: { identifyNonce },
    });
    assert.equal(stateCall.result.isError, undefined);
    assert.equal(stateCall.result.structuredContent.identifiedSession?.conversationId, targetUuid);
    assert.equal(stateCall.result.structuredContent.identifiedSession?.nonce, identifyNonce);
    assert.ok(Number(stateCall.result.structuredContent.identifiedSession?.identifiedAt) > 0);
  } finally {
    child.kill('SIGTERM');
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('GitHub account reads recover from EOF once and keep the same request and time budget', async () => {
  const calls = [];
  const repos = await listAccessibleRepos({
    limit: 30,
    execFn: async (_bin, args, options) => {
      calls.push({ args, timeout: options.timeout });
      if (calls.length === 1) throw new Error('Get "https://api.github.com/user/repos": EOF');
      return { stdout: JSON.stringify([{ full_name: 'example/board' }]) };
    },
  });
  assert.equal(calls.length, 2);
  assert.match(calls[0].args[1], /per_page=30$/);
  assert.deepEqual(calls[1].args, calls[0].args);
  assert.ok(calls[1].timeout > 0 && calls[1].timeout < calls[0].timeout);
  assert.equal(repos[0].nameWithOwner, 'example/board');
});

test('GitHub account reads hide CLI details and never replay rejected requests', async () => {
  for (const [detail, attempts, hint] of [
    ['unexpected EOF', 2, /连接中断/],
    ['HTTP 401', 1, /gh auth login/],
    ['HTTP 403', 1, /权限/],
    ['API rate limit exceeded (HTTP 403)', 1, /上限/],
    ['HTTP 429', 1, /上限/],
    ['some other failure', 1, /稍后重试/],
  ]) {
    let count = 0;
    const execFn = async () => {
      count++;
      throw new Error('Command failed: /opt/bin/gh api /user/repos?per_page=30 ' + detail);
    };
    await assert.rejects(listAccessibleRepos({ execFn }), (err) => {
      assert.match(err.message, hint);
      assert.doesNotMatch(err.message, /Command failed|\/opt|\/user\/repos|EOF/);
      return true;
    });
    assert.equal(count, attempts);
  }
  const auth = await checkGhAuth({ execFn: async () => {
    throw Object.assign(new Error('Command failed: gh api user'), { stderr: 'connection reset by peer' });
  } });
  assert.equal(auth.ok, false);
  assert.match(auth.error, /连接中断/);
  assert.doesNotMatch(auth.error, /gh auth login|Command failed/);
});

test('listAccessibleRepos fetches owner/collaborator/org repos and workspace-hook parses stdin JSON', async () => {
  let calledArgs = [];
  const repos = await listAccessibleRepos({
    limit: 25,
    execFn: async (_bin, args) => {
      calledArgs = args;
      return {
        stdout: JSON.stringify([
          {
            full_name: 'partner-org/shared-service',
            description: 'Collaborator repo',
            private: true,
            pushed_at: '2026-12-16T10:00:00Z',
          },
        ]),
        stderr: '',
      };
    },
  });
  assert.ok(calledArgs[1].includes('affiliation=owner,collaborator,organization_member'));
  assert.deepEqual(repos, [
    {
      nameWithOwner: 'partner-org/shared-service',
      description: 'Collaborator repo',
      isPrivate: true,
      updatedAt: '2026-12-16T10:00:00Z',
    },
  ]);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-hook-test-'));
  const repoDir = path.join(tmpDir, 'my-repo');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'factory'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, '.git', 'config'),
    '[remote "origin"]\n\turl = git@github.com:partner-org/shared-service.git\n',
    'utf8'
  );
  fs.writeFileSync(path.join(repoDir, 'factory', 'config.json'), '{}', 'utf8');
  const db = new DispatchDb(path.join(tmpDir, 'dispatch.db'));
  try {
    const detected = await runWorkspaceHook({
      rawStdin: JSON.stringify({
        conversationId: 'conv-hook-1',
        workspacePaths: [repoDir],
      }),
      fallbackCwd: tmpDir,
      db,
    });
    assert.equal(detected.repo, 'partner-org/shared-service');
    assert.equal(detected.hasFactoryConfig, true);
    const saved = db.getKv('workspace_context');
    assert.equal(saved.conversationId, 'conv-hook-1');
    assert.equal(saved.repo, 'partner-org/shared-service');
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('fetchRemoteFactoryConfig maps 404 to friendly message and detectWorkspaceRepo marks plain repos false', async () => {
  await assert.rejects(
    () =>
      fetchRemoteFactoryConfig('acme/no-factory', 'factory/config.json', {
        execFn: async () => {
          const err = new Error('gh: Not Found (HTTP 404)');
          err.stderr = 'gh: Not Found (HTTP 404)';
          throw err;
        },
      }),
    /未找到 factory\/config\.json（HTTP 404）/
  );

  const plainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-plain-ws-'));
  try {
    fs.mkdirSync(path.join(plainDir, '.git'), { recursive: true });
    fs.writeFileSync(
      path.join(plainDir, '.git', 'config'),
      '[remote "origin"]\n\turl = git@github.com:acme/plain-ws.git\n',
      'utf8'
    );
    const info = await detectWorkspaceRepo(plainDir);
    assert.equal(info.repo, 'acme/plain-ws');
    assert.equal(info.hasFactoryConfig, false);
  } finally {
    fs.rmSync(plainDir, { recursive: true, force: true });
  }
});

test('connectRepoSmart connects plain repos gracefully on 404 without throwing and syncs items', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-smart-connect-'));
  const db = new DispatchDb(path.join(dir, 'dispatch.db'));
  const cfgPath = path.join(dir, 'config.json');
  try {
    const res = await connectRepoSmart(db, createDefaultConfig(), {
      repo: 'acme/plain-repo',
      configPath: cfgPath,
      sync: true,
      execFn: async (_bin, args) => {
        const endpoint = String(args.find((a) => String(a).includes('/repos/')) || '');
        if (endpoint.includes('/contents/factory/config.json')) {
          const err = new Error('gh: Not Found (HTTP 404)');
          err.stderr = 'gh: Not Found (HTTP 404)';
          throw err;
        }
        if (endpoint.includes('/issues?state=open')) {
          return {
            stdout: `HTTP/2 200 OK\r\nETag: "p1"\r\n\r\n${JSON.stringify([
              {
                number: 1,
                title: 'Plain repo first issue',
                body: 'details',
                state: 'open',
                user: { login: 'alice' },
                labels: [],
                updated_at: '2026-12-16T10:00:00Z',
                html_url: 'https://github.com/acme/plain-repo/issues/1',
              },
            ])}`,
            stderr: '',
          };
        }
        if (endpoint.includes('/comments')) {
          return { stdout: 'HTTP/2 200 OK\r\n\r\n[]', stderr: '' };
        }
        return { stdout: '{}', stderr: '' };
      },
    });

    assert.equal(res.mode, 'plain');
    assert.equal(res.importedSubscriptions.length, 0);
    assert.equal(res.repo.repo, 'acme/plain-repo');
    assert.equal(db.listRepoItems({ scopeKey: 'github.com|default|acme/plain-repo' }).length, 1);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('multi-account factory config disables allowSelfWakeMarkers and syncRepo paginates past 100 open items', async () => {
  const parsed = parseFactoryConfigToSubscriptions(
    {
      repo: 'acme/multi-acct',
      units: {
        control: { id: 'Control', github: 'bot-control' },
        workers: [{ id: 'Worker-A', github: 'bot-worker-a' }],
        judges: [{ id: 'Judge', github: 'bot-judge' }],
      },
    },
    { repo: 'acme/multi-acct' }
  );
  assert.equal(parsed.identityMode, 'multi-account');
  assert.equal(parsed.repo.allowSelfWakeMarkers, false);
  for (const sub of parsed.subscriptions) {
    assert.equal(sub.rules.allowSelfWakeMarkers, false);
  }

  // Test pagination beyond 100 open items doesn't close items from page 2
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-paginate-'));
  const db = new DispatchDb(path.join(dir, 'dispatch.db'));
  try {
    const mkItem = (n) => ({
      number: n,
      title: `Issue ${n}`,
      state: 'open',
      user: { login: 'alice' },
      labels: [],
      updated_at: '2026-12-16T08:00:00Z',
      html_url: `https://github.com/acme/big/issues/${n}`,
    });
    const page1 = Array.from({ length: 100 }, (_, i) => mkItem(i + 1));
    const page2 = [mkItem(101), mkItem(102)];
    const res = await syncRepo(
      db,
      { repo: 'acme/big', enabled: true },
      {
        execFn: async (_bin, args) => {
          const url = String(args[2] || '');
          if (url.includes('&page=2')) {
            return { stdout: `HTTP/2 200 OK\r\n\r\n${JSON.stringify(page2)}`, stderr: '' };
          }
          if (url.includes('/issues?state=open')) {
            return { stdout: `HTTP/2 200 OK\r\nETag: "big1"\r\n\r\n${JSON.stringify(page1)}`, stderr: '' };
          }
          return { stdout: 'HTTP/2 200 OK\r\n\r\n[]', stderr: '' };
        },
      }
    );
    assert.equal(res.syncedCount, 102);
    assert.equal(db.listRepoItems({ scopeKey: 'github.com|default|acme/big', state: 'open', limit: 200 }).length, 102);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('imported roles carry Chinese capability descriptions, default unbound ephemeral flow, and toggleable windowMode', async () => {
  const parsed = parseFactoryConfigToSubscriptions(
    {
      repo: 'acme/ux-check',
      units: {
        control: { id: 'Control', github: 'alice' },
        planner: { id: 'Planner', github: 'alice' },
        sensor: { id: 'Sensor', github: 'alice' },
        workers: [{ id: 'Worker-A', github: 'alice', modelFamily: 'gemini' }],
        judges: [{ id: 'Judge', github: 'alice' }],
      },
    },
    { repo: 'acme/ux-check' }
  );

  for (const sub of parsed.subscriptions) {
    assert.ok(sub.description && sub.description.length >= 10);
  }
  assert.equal(parsed.subscriptions.find((s) => s.role === 'control').routeMode, 'per-role');
  assert.equal(parsed.subscriptions.find((s) => s.role === 'planner').routeMode, 'ephemeral');
  assert.equal(parsed.subscriptions.find((s) => s.role === 'sensor').routeMode, 'ephemeral');
  assert.equal(parsed.subscriptions.find((s) => s.role === 'judge').routeMode, 'ephemeral');
  assert.equal(
    parsed.subscriptions.find((s) => s.role === 'worker').poolMembers[0].windowMode,
    'ephemeral'
  );

  // Bind then switch back to ephemeral
  const cfgWithSubs = { ...createDefaultConfig(), subscriptions: parsed.subscriptions };
  const bound = bindConversation(cfgWithSubs, {
    subscriptionId: 'sub:acme__ux-check:planner',
    conversationId: 'conv-planner-99',
  });
  assert.equal(bound.subscription.routeMode, 'per-role');
  assert.equal(bound.subscription.conversationId, 'conv-planner-99');

  const reverted = bindConversation(bound.config, {
    subscriptionId: 'sub:acme__ux-check:planner',
    windowMode: 'ephemeral',
  });
  assert.equal(reverted.subscription.routeMode, 'ephemeral');
  assert.equal(reverted.subscription.conversationId, '');

  // Test listLocalConversations title resolution
  process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:9999';
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf';
  try {
    const convRes = await listLocalConversations({
      fetchFn: async () => ({
        ok: true,
        json: async () => ({
          conversations: [
            { id: 'c1', annotations: { title: '项目总控' }, state: { runState: 'idle' } },
          ],
        }),
      }),
    });
    assert.equal(convRes.available, true);
    assert.equal(convRes.conversations[0].title, '项目总控');
  } finally {
    delete process.env.ANTIGRAVITY_LS_ADDRESS;
    delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  }
});

test('Tier A presets: simple dispatches label-less open Issue/PR without duplicate polls, and factory-v3 creates 5 roles', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-preset-e2e-'));
  const db = new DispatchDb(path.join(dir, 'dispatch.db'));
  const cfgPath = path.join(dir, 'config.json');
  try {
    const simpleRes = applyRepoPreset(createDefaultConfig(), {
      repo: 'acme/small-app',
      preset: 'simple',
      configPath: cfgPath,
    });
    assert.equal(simpleRes.subscriptions.length, 2);
    const coderSub = simpleRes.subscriptions.find((s) => s.unit === 'Coder');
    const reviewerSub = simpleRes.subscriptions.find((s) => s.unit === 'Reviewer');
    assert.equal(coderSub.rules.matchAllOpen, true);
    assert.equal(coderSub.routeMode, 'ephemeral');
    assert.equal(reviewerSub.rules.matchAllOpen, true);
    assert.equal(reviewerSub.routeMode, 'ephemeral');

    const enabledCfg = saveConfig({ ...simpleRes.config, dispatchEnabled: true }, cfgPath);
    const agentApiCalls = [];
    const mockExec = async (bin, args) => {
      if (bin.endsWith('gh') || bin === 'gh') {
        if (args[0] === 'api' && args[1] === 'user') {
          return { stdout: JSON.stringify({ login: 'alice', name: 'alice' }), stderr: '' };
        }
        if (args.includes('-i') && args[2].includes('/issues?state=open')) {
          return {
            stdout: `HTTP/2 200 OK\r\nETag: "s1"\r\n\r\n${JSON.stringify([
              {
                number: 11,
                title: 'Add dark mode toggle',
                body: 'No labels at all',
                state: 'open',
                user: { login: 'alice' },
                labels: [],
                updated_at: '2026-12-16T10:00:00Z',
                html_url: 'https://github.com/acme/small-app/issues/11',
              },
              {
                number: 12,
                title: 'Fix typo in README',
                body: 'PR without labels',
                state: 'open',
                pull_request: { url: 'https://api.github.com/repos/acme/small-app/pulls/12' },
                user: { login: 'bob' },
                labels: [],
                updated_at: '2026-12-16T10:05:00Z',
                html_url: 'https://github.com/acme/small-app/pull/12',
              },
            ])}`,
            stderr: '',
          };
        }
        return { stdout: 'HTTP/2 200 OK\r\n\r\n[]', stderr: '' };
      }
      agentApiCalls.push(args);
      return { stdout: JSON.stringify({ conversationId: `conv-${agentApiCalls.length}` }), stderr: '' };
    };

    const tick1 = await runTickOnce(db, enabledCfg, { nowMs: 1_000_000, execFn: mockExec });
    assert.equal(tick1.dispatchResults.filter((r) => r.status === 'sent').length, 2);
    assert.equal(agentApiCalls.length, 2);
    assert.ok(agentApiCalls.every((a) => a[0] === 'new-conversation'));
    assert.ok(agentApiCalls.some((a) => a.includes('--title=[Coder] acme/small-app#11')));
    assert.ok(agentApiCalls.some((a) => a.includes('--title=[Reviewer] acme/small-app#12')));

    // Second tick must NOT re-dispatch the already-active open items
    const tick2 = await runTickOnce(db, enabledCfg, { nowMs: 1_040_000, execFn: mockExec });
    assert.equal(tick2.dispatchResults.filter((r) => r.status === 'sent').length, 0);
    assert.equal(agentApiCalls.length, 2);

    // Factory v3 preset creates all 5 roles
    const v3Res = applyRepoPreset(enabledCfg, {
      repo: 'acme/small-app',
      preset: 'factory-v3',
      replaceExisting: true,
      configPath: cfgPath,
    });
    assert.equal(v3Res.subscriptions.length, 5);
    assert.ok(v3Res.subscriptions.some((s) => s.role === 'control'));
    assert.ok(v3Res.subscriptions.some((s) => s.role === 'worker'));
    assert.ok(v3Res.subscriptions.some((s) => s.role === 'judge'));
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Tier B initFactoryRepository previews, creates 23 labels + 8 standalone files without push, skips existing on re-run, and passes lease --self-test', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-factory-init-'));
  const repoDir = path.join(dir, 'target-repo');
  const cfgPath = path.join(dir, 'config.json');
  fs.mkdirSync(repoDir, { recursive: true });

  try {
    const labelCalls = [];
    const gitCalls = [];
    const mockExec = async (bin, args) => {
      if (bin.endsWith('git') || bin === 'git') {
        gitCalls.push(args);
        throw new Error('no git calls expected during initFactoryRepository');
      }
      if (args[0] === 'label' && args[1] === 'create') {
        labelCalls.push(args);
        return { stdout: '', stderr: '' };
      }
      throw new Error(`Unexpected command: ${bin} ${args.join(' ')}`);
    };

    // 1. Dry-run preview writes zero files and executes zero commands
    const dry = await initFactoryRepository(createDefaultConfig(), {
      repo: 'acme/new-project',
      localPath: repoDir,
      authLogin: 'alice',
      dryRun: true,
      configPath: cfgPath,
      execFn: mockExec,
    });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.localPathValid, true);
    assert.equal(dry.labelsPlan.length, STANDARD_FACTORY_LABELS.length);
    assert.equal(STANDARD_FACTORY_LABELS.length, 23);
    assert.equal(dry.filesPlan.length, 8);
    assert.ok(dry.filesPlan.every((f) => f.action === 'create'));
    assert.equal(labelCalls.length, 0);
    assert.equal(fs.existsSync(path.join(repoDir, 'factory', 'config.json')), false);

    // 2. Execute initialization -> 23 labels (--force) + 8 local files + 5 imported roles, zero git push
    const init1 = await initFactoryRepository(createDefaultConfig(), {
      repo: 'acme/new-project',
      localPath: repoDir,
      authLogin: 'alice',
      dryRun: false,
      configPath: cfgPath,
      execFn: mockExec,
    });
    assert.equal(init1.applied, true);
    assert.equal(init1.gitPush, false);
    assert.equal(gitCalls.length, 0);
    assert.equal(labelCalls.length, 23);
    assert.ok(labelCalls.every((a) => a.includes('--force')));
    assert.equal(init1.labelResult.syncedCount, 23);
    assert.equal(init1.labelResult.failedCount, 0);
    assert.equal(init1.fileResults.length, 8);
    assert.ok(init1.fileResults.every((f) => f.action === 'created'));
    assert.equal(init1.importedSubscriptions.length, 5);

    const leaseScriptPath = path.join(repoDir, 'factory', 'runner', 'lease.mjs');
    assert.equal(fs.existsSync(leaseScriptPath), true);
    // Standalone lease.mjs must pass its own --self-test without repo dependencies
    const selfTestOut = execFileSync(process.execPath, [leaseScriptPath, '--self-test'], {
      encoding: 'utf8',
    });
    assert.match(selfTestOut, /passed/);

    // 3. Re-run with overwrite=false must NOT clobber customized advisories.md
    const advisoriesPath = path.join(repoDir, 'factory', 'advisories.md');
    fs.writeFileSync(advisoriesPath, '# Custom Advisories\nKeep me!\n', 'utf8');
    const init2 = await initFactoryRepository(init1.config, {
      repo: 'acme/new-project',
      localPath: repoDir,
      authLogin: 'alice',
      overwrite: false,
      dryRun: false,
      configPath: cfgPath,
      execFn: mockExec,
    });
    assert.ok(init2.fileResults.every((f) => f.action === 'skipped_exists'));
    assert.match(fs.readFileSync(advisoriesPath, 'utf8'), /Keep me!/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('findLocalRepoPath discovers local git checkouts, caches repo_local_paths, and pickLocalDirectory parses macOS chooser output', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-find-local-'));
  const db = new DispatchDb(path.join(dir, 'dispatch.db'));
  try {
    const searchRoot = path.join(dir, 'projects');
    const nestedRepo = path.join(searchRoot, 'owner', 'my-repo');
    fs.mkdirSync(path.join(nestedRepo, '.git'), { recursive: true });
    fs.writeFileSync(
      path.join(nestedRepo, '.git', 'config'),
      '[remote "origin"]\n\turl = git@github.com:owner/my-repo.git\n',
      'utf8'
    );

    const found = findLocalRepoPath('owner/my-repo', { searchRoots: [searchRoot], db });
    assert.equal(found, nestedRepo);
    assert.equal(db.getKv('repo_local_paths', {})['github.com|default|owner/my-repo'], nestedRepo);

    const selfFound = findLocalRepoPath('yuec/github-task-dispatch', {
      searchRoots: [path.dirname(path.dirname(PROJECT_ROOT))],
    });
    assert.equal(fs.realpathSync(selfFound), fs.realpathSync(PROJECT_ROOT));

    const okPick = await pickLocalDirectory({
      platform: 'darwin',
      execFn: async () => ({ stdout: '/Users/demo/repo/\n', stderr: '' }),
    });
    assert.deepEqual(okPick, { ok: true, canceled: false, path: '/Users/demo/repo' });

    const cancelPick = await pickLocalDirectory({
      platform: 'darwin',
      execFn: async () => {
        const err = new Error('User canceled. (-128)');
        err.stderr = 'execution error: User canceled. (-128)';
        throw err;
      },
    });
    assert.deepEqual(cancelPick, { ok: false, canceled: true, path: '' });
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bindConversation enforces one conversation per role across roles and pool members', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-exclusive-'));
  const cfgPath = path.join(dir, 'config.json');
  try {
    const { config: initial } = applyRepoPreset(createDefaultConfig(), {
      repo: 'acme/exclusive',
      preset: 'factory-v3',
      configPath: cfgPath,
    });
    const convX = 'conv-exclusive-123';

    const step1 = bindConversation(initial, {
      subscriptionId: 'sub:acme__exclusive:control',
      conversationId: convX,
    });
    assert.deepEqual(step1.displaced, []);
    assert.equal(
      step1.config.subscriptions.find((s) => s.id === 'sub:acme__exclusive:control')?.conversationId,
      convX
    );

    // Attempting to bind convX onto Planner while Control holds convX must throw 409 ROLE_ALREADY_BOUND
    assert.throws(
      () =>
        bindConversation(step1.config, {
          subscriptionId: 'sub:acme__exclusive:planner',
          conversationId: convX,
        }),
      (err) => err?.code === 'ROLE_ALREADY_BOUND' && err?.subscriptionId === 'sub:acme__exclusive:control'
    );

    // Explicit unbind clears Control (conversationId/nodeId/hostId) and allows Planner to bind convX
    const unboundCtrl = bindConversation(step1.config, {
      subscriptionId: 'sub:acme__exclusive:control',
      windowMode: 'unbind',
    });
    const ctrlAfterUnbind = unboundCtrl.config.subscriptions.find((s) => s.id === 'sub:acme__exclusive:control');
    assert.equal(ctrlAfterUnbind?.conversationId, '');
    assert.equal(ctrlAfterUnbind?.nodeId, '');
    assert.equal(ctrlAfterUnbind?.hostId, '');
    assert.equal(ctrlAfterUnbind?.routeMode, 'per-role');

    const step2 = bindConversation(unboundCtrl.config, {
      subscriptionId: 'sub:acme__exclusive:planner',
      conversationId: convX,
    });
    assert.equal(
      step2.config.subscriptions.find((s) => s.id === 'sub:acme__exclusive:planner')?.conversationId,
      convX
    );

    // Pool member cannot displace bound per-role Planner until Planner is unbound; pool->pool still displaces
    assert.throws(
      () =>
        bindConversation(step2.config, {
          subscriptionId: 'sub:acme__exclusive:worker-pool',
          memberId: 'worker-a',
          conversationId: convX,
        }),
      (err) => err?.code === 'ROLE_ALREADY_BOUND' && err?.subscriptionId === 'sub:acme__exclusive:planner'
    );
    const unboundPlanner = bindConversation(step2.config, {
      subscriptionId: 'sub:acme__exclusive:planner',
      windowMode: 'unbind',
    });
    const step3 = bindConversation(unboundPlanner.config, {
      subscriptionId: 'sub:acme__exclusive:worker-pool',
      memberId: 'worker-a',
      conversationId: convX,
    });
    const poolAfter3 = step3.config.subscriptions.find((s) => s.id === 'sub:acme__exclusive:worker-pool');
    assert.equal(poolAfter3?.poolMembers.find((m) => m.memberId === 'worker-a')?.conversationId, convX);

    const step4 = bindConversation(step3.config, {
      subscriptionId: 'sub:acme__exclusive:worker-pool',
      memberId: 'worker-b',
      conversationId: convX,
    });
    const poolAfter4 = step4.config.subscriptions.find((s) => s.id === 'sub:acme__exclusive:worker-pool');
    assert.equal(poolAfter4?.poolMembers.find((m) => m.memberId === 'worker-a')?.conversationId, '');
    assert.equal(poolAfter4?.poolMembers.find((m) => m.memberId === 'worker-b')?.conversationId, convX);
    assert.equal(step4.displaced.length, 1);
    assert.equal(step4.displaced[0].memberId, 'worker-a');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
