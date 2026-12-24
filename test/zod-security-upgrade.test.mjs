import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { opUpsertRole } from '../src/shared/operations.mjs';
import { buildScopeId } from '../src/shared/scope-key.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function parseSemver(ver) {
  const clean = String(ver || '').trim().replace(/^[~^]/, '');
  const m = clean.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function isAtLeastSemver(ver, minTuple) {
  const parsed = parseSemver(ver);
  if (!parsed) return false;
  for (let i = 0; i < 3; i++) {
    if (parsed[i] > minTuple[i]) return true;
    if (parsed[i] < minTuple[i]) return false;
  }
  return true;
}

function startMcpStdioClient(dataDir) {
  const serverPath = path.join(PROJECT_ROOT, 'src', 'server', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
      GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN: '1',
      GITHUB_TASK_DISPATCH_DISABLE_OSASCRIPT: '1',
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
    rpc,
    async init() {
      const res = await rpc(1, 'initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'zod-upgrade-test', version: '1.0.0' },
      });
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`
      );
      return res;
    },
    async close() {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        child.once('exit', resolve);
        setTimeout(resolve, 1500);
      });
    },
  };
}

test('GHSA-mrhx-c7xc-m3w5: package.json and package-lock.json resolve zod >= 4.6.6 with strictly 3 production deps', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package-lock.json'), 'utf8'));

  assert.deepEqual(Object.keys(pkg.dependencies || {}).sort(), [
    '@modelcontextprotocol/ext-apps',
    '@modelcontextprotocol/sdk',
    'zod',
  ]);
  assert.ok(
    isAtLeastSemver(pkg.dependencies.zod, [4, 6, 6]),
    `package.json zod range (${pkg.dependencies.zod}) must require >= 4.6.6`
  );

  const resolvedZod = lock.packages?.['node_modules/zod']?.version;
  assert.ok(
    isAtLeastSemver(resolvedZod, [4, 6, 6]),
    `package-lock.json zod version (${resolvedZod}) must be >= 4.6.6`
  );
  assert.equal(
    lock.packages?.['node_modules/@modelcontextprotocol/sdk/node_modules/zod'],
    undefined,
    'zod must be deduped across MCP SDK and root package'
  );
});

test('Zod v4 compatibility: roleSubscriptionInputSchema validates nested fields, passthrough, and rejects invalid enums', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-zod-ops-'));
  const cfgPath = path.join(dir, 'config.json');
  try {
    const created = opUpsertRole(
      {},
      {
        repo: 'acme/demo',
        unit: 'Control',
        role: 'control',
        routeMode: 'per-role',
        rules: {
          itemKinds: ['issue', 'pr'],
          allLabels: ['stage:spec'],
        },
        poolMembers: [
          {
            unit: 'Control',
            windowMode: 'bound',
            fallbackModels: ['flash'],
            maxConcurrent: 1,
            enabled: true,
          },
        ],
        humanChannel: {
          enabled: true,
          triggerMode: 'mention',
          extraFieldPreserved: 'ok',
        },
      },
      { configPath: cfgPath }
    );
    assert.equal(created.subscription.id, `sub:${buildScopeId('github.com|default|acme/demo')}:control`);
    assert.equal(created.subscription.role, 'control');
    assert.equal(created.subscription.humanChannel.triggerMode, 'mention');

    assert.throws(
      () =>
        opUpsertRole(
          {},
          { repo: 'acme/demo', unit: 'Worker-A', role: 'not-a-valid-role' },
          { configPath: cfgPath }
        ),
      /control|worker|invalid/i
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Zod v4 compatibility: MCP stdio initialize, tools/list (5 tools), and parameter validation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-zod-mcp-'));
  const client = startMcpStdioClient(dir);
  try {
    const initRes = await client.init();
    assert.equal(initRes.result?.serverInfo?.name, 'github-task-dispatch');

    const listRes = await client.rpc(2, 'tools/list');
    const toolNames = (listRes.result?.tools || []).map((t) => t.name);
    assert.deepEqual(toolNames, [
      'open_task_dispatch',
      'window_handshake',
      'ui_get_state',
      'ui_action',
      'ui_channel_action',
    ]);
    for (const tool of listRes.result.tools) {
      assert.ok(tool.name.length <= 30, `Tool name too long: ${tool.name}`);
      assert.equal(tool.inputSchema?.type, 'object');
    }

    const badView = await client.rpc(3, 'tools/call', {
      name: 'open_task_dispatch',
      arguments: { view: 'invalid-tab' },
    });
    assert.equal(badView.result?.isError, true);

    const badRecord = await client.rpc(4, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_save_subscription',
        params: { subscription: 'not-an-object' },
      },
    });
    assert.equal(badRecord.result?.isError, true);

    const badCreds = await client.rpc(5, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_save_account',
        params: {
          provider: 'slack',
          credentials: { botToken: 12345 },
        },
      },
    });
    assert.equal(badCreds.result?.isError, true);

    const validUiAction = await client.rpc(6, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_save_subscription',
        params: {
          subscription: {
            repo: 'acme/demo',
            unit: 'Worker-A',
            role: 'worker',
            routeMode: 'ephemeral',
          },
          syncMissingLabels: false,
        },
      },
    });
    assert.notEqual(validUiAction.result?.isError, true);
    const payload = JSON.parse(validUiAction.result?.content?.[0]?.text || '{}');
    assert.equal(payload.subscription?.id, `sub:${buildScopeId('github.com|default|acme/demo')}:worker-a`);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
