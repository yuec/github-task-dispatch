import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CLI_COMMANDS } from '../src/cli/run-cli.mjs';
import { listLocalConversations, openInSystemBrowser, validateExternalHttpUrl } from '../src/shared/antigravity.mjs';
import { normalizeConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { executeDispatchTarget } from '../src/shared/dispatcher.mjs';
import { buildFactoryScaffoldFiles } from '../src/shared/factory-init.mjs';
import { detectHostConversationFromEnv, opStatus } from '../src/shared/operations.mjs';
import { getDataDir, getToolchainStatus } from '../src/shared/paths.mjs';
import {
  acquireSidecarLock,
  createSidecarRunner,
  getSidecarLockPath,
  releaseSidecarLock,
} from '../src/sidecar/daemon.mjs';
import {
  assertHostAdapterContract,
  assertHostAdapterManifestConsistency,
} from './helpers/host-contract.mjs';
import { createUiTestHarness } from './helpers/ui-harness.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'gtd-hosts-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createTempDb() {
  const dir = makeTempDir('gtd-hosts-db-');
  const db = new DispatchDb(path.join(dir, 'dispatch.db'));
  return {
    dir,
    db,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeFakeAdapter(overrides = {}) {
  const id = overrides.id ?? 'fake-host';
  const baseCaps = {
    dispatchTransport: 'cli-session',
    livenessProbe: 'api',
    uiSurface: 'external-or-none',
    lifecycleHooks: 'none',
    sidecarHost: 'managed-child',
    sidecarControl: 'external-managed',
    receiptProbe: 'none',
    replyRelay: 'none',
    sessionCleanup: 'none',
  };
  const capabilities = { ...baseCaps, ...(overrides.capabilities || {}) };
  const adapter = {
    id,
    name: `Fake Host (${id})`,
    capabilities,
    resolveDataDir: ({ homeDir = os.homedir(), pluginDirName = 'github-task-dispatch' } = {}) =>
      path.join(homeDir, `.${id}`, 'plugin_data', pluginDirName),
    isOwnPluginDataDir: (candidatePath) =>
      Boolean(candidatePath) && path.basename(path.resolve(String(candidatePath))).toLowerCase() === 'github-task-dispatch',
    getRuntimeStatus: ({ env = {} } = {}) => ({
      id,
      label: `${id}-cli`,
      bin: env.FAKE_HOST_BIN || `${id}-cli`,
      found: Boolean(env.FAKE_HOST_BIN),
      source: env.FAKE_HOST_BIN ? 'env' : 'fallback',
    }),
    getCliCommand: () => `node /opt/${id}/dispatch.mjs`,
    isActiveInEnv: (env = {}) => Boolean(env.FAKE_HOST_ACTIVE),
    detectSessionId: (env = {}) => String(env.FAKE_HOST_SESSION_ID || '').trim(),
    extractMetaConversationId: (meta) => String(meta?.[`${id}/conversationId`] || '').trim(),
    getUiToolMeta: () => ({}),
    getHandshakeFallbackHint: () => `Run ${id} fallback CLI`,
    getDefaultView: () => '',
    getToolchainExtras: () => ({ agentapi: { bin: '', found: false, source: 'unsupported' } }),
    getConversationEnvVar: () => `${id.toUpperCase().replaceAll('-', '_')}_SESSION_ID`,
    ...(capabilities.dispatchTransport === 'cli-session'
      ? {
          createSession: async ({ execFn, prompt, model, title }) => {
            const args = ['new', ...(model && model !== 'inherit' ? [`--model=${model}`] : []), '--title', title, prompt];
            const res = await execFn(`${id}-cli`, args);
            return { stdout: res?.stdout || '', stderr: res?.stderr || '', sessionId: 'fake-conv-1' };
          },
          sendMessage: async ({ execFn, conversationId, prompt, model }) => {
            const args = ['send', ...(model && model !== 'inherit' ? [`--model=${model}`] : []), conversationId, prompt];
            const res = await execFn(`${id}-cli`, args);
            return { stdout: res?.stdout || '', stderr: res?.stderr || '' };
          },
        }
      : {}),
    ...(capabilities.livenessProbe === 'api'
      ? {
          listSessions: async () => ({ available: true, sessions: [] }),
        }
      : {}),
    ...(capabilities.receiptProbe === 'api'
      ? {
          checkDeliveries: async () => new Map(),
        }
      : {}),
    ...overrides,
  };
  if (overrides.capabilities) {
    adapter.capabilities = capabilities;
  }
  return adapter;
}

function runIsolatedNode(code, { env = {} } = {}) {
  const cleanEnv = { ...process.env };
  for (const key of [
    'GTD_HOST_ID',
    'GTD_HOST',
    'PLUGIN_DATA',
    'GITHUB_TASK_DISPATCH_DATA_DIR',
    'GITHUB_TASK_DISPATCH_INSTALL_DIR',
    'ANTIGRAVITY_CONVERSATION_ID',
    'ANTIGRAVITY_PROJECT_ID',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'CLAUDE_CODE_SESSION_ID',
    'CODEX_THREAD_ID',
    'GTD_CONVERSATION_ID',
    'MCP_CONVERSATION_ID',
  ]) {
    if (!Object.prototype.hasOwnProperty.call(env, key)) {
      delete cleanEnv[key];
    }
  }
  return execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: PROJECT_ROOT,
    env: { ...cleanEnv, ...env },
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function startMcpStdioClient({ dataDir, extraEnv = {} }) {
  const serverPath = path.join(PROJECT_ROOT, 'src', 'server', 'mcp-server.mjs');
  const env = {
    ...process.env,
    GTD_NO_SIDECAR_AUTOSTART: '1',
    ...extraEnv,
  };
  if (dataDir) {
    env.GITHUB_TASK_DISPATCH_DATA_DIR = dataDir;
  } else if (!Object.prototype.hasOwnProperty.call(extraEnv, 'GITHUB_TASK_DISPATCH_DATA_DIR')) {
    delete env.GITHUB_TASK_DISPATCH_DATA_DIR;
  }
  for (const key of [
    'PLUGIN_DATA',
    'GTD_HOST_ID',
    'GTD_HOST',
    'ANTIGRAVITY_CONVERSATION_ID',
    'ANTIGRAVITY_PROJECT_ID',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'CLAUDE_CODE_SESSION_ID',
    'CODEX_THREAD_ID',
    'GTD_CONVERSATION_ID',
    'MCP_CONVERSATION_ID',
  ]) {
    if (!Object.prototype.hasOwnProperty.call(extraEnv, key)) {
      delete env[key];
    }
  }
  const child = spawn(process.execPath, [serverPath], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  let stderrBuf = '';
  const pending = new Map();
  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
  });
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`RPC timeout for ${method} (stderr: ${stderrBuf})`)), 8000);
      pending.set(id, (msg) => {
        clearTimeout(t);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal, stderr: stderrBuf }));
  });

  return {
    child,
    rpc,
    exitPromise,
    getStderr: () => stderrBuf,
    async init() {
      const res = await rpc(1, 'initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'hosts-adapter-test', version: '1.0.0' },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      return res;
    },
    async close() {
      try {
        child.stdin.end();
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 2000))]);
    },
  };
}

function makeSub(repo, overrides = {}) {
  return {
    id: overrides.id || `sub:${repo.replace('/', '__')}:worker`,
    repo,
    name: overrides.name || 'Worker',
    unit: overrides.unit || 'Worker-A',
    role: overrides.role || 'worker',
    enabled: true,
    routeMode: overrides.routeMode || 'pool',
    conversationId: overrides.conversationId || '',
    maxConcurrent: 1,
    model: overrides.model || 'pro',
    fallbackModels: overrides.fallbackModels || ['flash'],
    playbookPath: 'factory/playbooks/worker.md',
    promptTemplate: '',
    cooldownSec: 0,
    rules: {
      itemKinds: ['issue'],
      matchAllOpen: false,
      allLabels: ['stage:work'],
      anyLabels: [],
      excludeLabels: [],
      wakeAgentIds: ['worker'],
      watchMentions: [],
      allowSelfWakeMarkers: true,
      respectLeases: false,
      bestOf2Enabled: false,
      bestOf2Slots: [],
      ...(overrides.rules || {}),
    },
    poolMembers: overrides.poolMembers || [],
    ...overrides,
  };
}

function makeItem(repo, number = 42) {
  return {
    repo,
    number,
    kind: 'issue',
    title: 'Host adapter contract verification',
    state: 'open',
    html_url: `https://github.com/${repo}/issues/${number}`,
    labels: ['stage:work', 'P1'],
  };
}

function makeRepoSwitcherState(overrides = {}) {
  return {
    version: '1.0.0',
    config: {
      dispatchEnabled: true,
      pollIntervalSec: 30,
      channelPollIntervalSec: 3,
      defaultModel: 'inherit',
      defaultFallbackModels: ['flash'],
      defaultOccupancyTtlMin: 45,
      notifyDesktop: false,
      repos: [{ id: 'r1', repo: 'acme/app', alias: 'app', localPath: '/tmp/acme-app', enabled: true }],
      subscriptions: [makeSub('acme/app')],
      channelAccounts: [],
    },
    currentConversationId: 'conv-1',
    workspaceContext: null,
    sidecar: { running: true, status: 'ok', lastTickAt: Date.now(), updatedAt: Date.now(), stale: false },
    auth: { ok: true, login: 'octocat', error: '' },
    toolchain: {
      gh: { bin: '/usr/bin/gh', found: true },
      git: { bin: '/usr/bin/git', found: true },
      agentapi: { bin: '/usr/local/bin/agentapi', found: true },
    },
    syncStates: {},
    tasks: [],
    occupancies: [],
    dispatchLogs: [],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. HostAdapter contract helper & registry
// ---------------------------------------------------------------------------

test('assertHostAdapterContract accepts valid adapters and rejects invalid ids, enums, and capability mismatches', () => {
  assert.equal(assertHostAdapterContract(makeFakeAdapter()), true);
  assert.equal(
    assertHostAdapterContract(
      makeFakeAdapter({
        id: 'pull-only-host',
        capabilities: {
          dispatchTransport: 'pull-only',
          livenessProbe: 'none',
          uiSurface: 'external-or-none',
          lifecycleHooks: 'none',
          sidecarHost: 'managed-child',
        },
      })
    ),
    true
  );

  // Missing / invalid id
  assert.throws(() => assertHostAdapterContract(null));
  assert.throws(() => assertHostAdapterContract(makeFakeAdapter({ id: '' })));
  assert.throws(() => assertHostAdapterContract(makeFakeAdapter({ id: '../evil' })));
  assert.throws(() => assertHostAdapterContract(makeFakeAdapter({ id: 'UpperCase' })));

  // Invalid capability enums across all 9 orthogonal axes
  for (const capKey of [
    'dispatchTransport',
    'livenessProbe',
    'uiSurface',
    'lifecycleHooks',
    'sidecarHost',
    'sidecarControl',
    'receiptProbe',
    'replyRelay',
    'sessionCleanup',
  ]) {
    assert.throws(
      () => assertHostAdapterContract(makeFakeAdapter({ capabilities: { [capKey]: 'bogus-value' } })),
      `Expected invalid ${capKey} to fail contract assertion`
    );
  }

  // Capability/method mismatches
  const noCreate = makeFakeAdapter({ capabilities: { dispatchTransport: 'cli-session' } });
  delete noCreate.createSession;
  assert.throws(() => assertHostAdapterContract(noCreate));

  const noSend = makeFakeAdapter({ capabilities: { dispatchTransport: 'cli-session' } });
  delete noSend.sendMessage;
  assert.throws(() => assertHostAdapterContract(noSend));

  const noList = makeFakeAdapter({ capabilities: { livenessProbe: 'api' } });
  delete noList.listSessions;
  assert.throws(() => assertHostAdapterContract(noList));

  const noCheckDeliveries = makeFakeAdapter({ capabilities: { receiptProbe: 'api' } });
  delete noCheckDeliveries.checkDeliveries;
  assert.throws(() => assertHostAdapterContract(noCheckDeliveries));

  const badCheckDeliveries = makeFakeAdapter({ capabilities: { receiptProbe: 'none' }, checkDeliveries: 'nope' });
  assert.throws(() => assertHostAdapterContract(badCheckDeliveries));

  const noArchive = makeFakeAdapter({
    capabilities: { sessionCleanup: 'archive-and-delete' },
    deleteSession: async () => ({ ok: true, status: 'deleted' }),
    getSessionStatus: async () => ({ ok: true, status: 'idle' }),
  });
  assert.throws(() => assertHostAdapterContract(noArchive));

  const noDelete = makeFakeAdapter({
    capabilities: { sessionCleanup: 'archive-and-delete' },
    archiveSession: async () => ({ ok: true, status: 'archived' }),
    getSessionStatus: async () => ({ ok: true, status: 'idle' }),
  });
  assert.throws(() => assertHostAdapterContract(noDelete));

  const archiveOnlyMissingStatus = makeFakeAdapter({
    capabilities: { sessionCleanup: 'archive-only' },
    archiveSession: async () => ({ ok: true, status: 'archived' }),
  });
  assert.throws(() => assertHostAdapterContract(archiveOnlyMissingStatus));

  assert.equal(
    assertHostAdapterContract(
      makeFakeAdapter({
        capabilities: { sessionCleanup: 'archive-only' },
        archiveSession: async () => ({ ok: true, status: 'archived' }),
        getSessionStatus: async () => ({ ok: true, status: 'idle' }),
      })
    ),
    true
  );
});

test('src/shared/hosts registry statically registers antigravity, ignores legacy GTD_HOST, and rejects unknown GTD_HOST_ID', async () => {
  const hosts = await import('../src/shared/hosts/index.mjs');
  const registryMod = await import('../src/shared/hosts/registry.mjs');

  assert.equal(typeof registryMod.HostAdapterRegistry, 'function');
  assert.equal(typeof registryMod.validateHostAdapterContract, 'function');
  assert.equal(typeof hosts.registerHostAdapter, 'function');
  assert.equal(typeof hosts.getHostAdapter, 'function');
  assert.equal(typeof hosts.listHostAdapters, 'function');
  assert.equal(typeof hosts.resolveActiveHostAdapter, 'function');

  assert.equal(registryMod.DEFAULT_HOST_ID, 'antigravity');
  assert.equal(hosts.DEFAULT_HOST_ID, 'antigravity');
  assert.equal(typeof hosts.getHostAdapters, 'function');
  assert.ok(hosts.getHostAdapters().some((h) => h.id === 'antigravity'));

  // Default & explicit antigravity
  const defaultAdapter = hosts.resolveActiveHostAdapter({});
  assert.equal(defaultAdapter.id, 'antigravity');
  assertHostAdapterContract(defaultAdapter);
  assert.equal(hosts.resolveActiveHostAdapter({ GTD_HOST_ID: 'antigravity' }).id, 'antigravity');

  // Legacy GTD_HOST must NOT change adapter selection
  assert.equal(hosts.resolveActiveHostAdapter({ GTD_HOST: 'codex' }).id, 'antigravity');

  // Registered list includes antigravity
  const listed = hosts.listHostAdapters();
  assert.ok(listed.some((h) => h.id === 'antigravity'));

  // Unknown or traversal GTD_HOST_ID throws explicitly listing registered hosts
  assert.throws(
    () => hosts.resolveActiveHostAdapter({ GTD_HOST_ID: 'unknown-host' }),
    /antigravity/i
  );
  assert.throws(
    () => hosts.resolveActiveHostAdapter({ GTD_HOST_ID: '../evil' }),
    /(invalid|unknown|unsupported|antigravity)/i
  );

  // Isolated registry accepts custom adapter without mutating default registry
  const isolated = new registryMod.HostAdapterRegistry();
  const fake = makeFakeAdapter({ id: 'custom-cli' });
  hosts.registerHostAdapter(fake, isolated);
  assert.equal(hosts.getHostAdapter('custom-cli', isolated)?.id, 'custom-cli');
  assert.equal(hosts.getHostAdapter('custom-cli'), null);
  assert.equal(hosts.resolveActiveHostAdapter({ GTD_HOST_ID: 'custom-cli' }, isolated).id, 'custom-cli');

  // validateHostAdapterContract mirrors negative cases
  const bad = makeFakeAdapter({ capabilities: { dispatchTransport: 'cli-session' } });
  delete bad.sendMessage;
  assert.throws(() => registryMod.validateHostAdapterContract(bad));
  assert.throws(() => registryMod.validateHostAdapterContract(makeFakeAdapter({ id: '../bad' })));
});

test('all built-in host adapters satisfy the unified capability contract', async () => {
  const hosts = await import('../src/shared/hosts/index.mjs');
  assert.equal(Object.keys(hosts.HOST_CAPABILITY_ENUMS).length, 9);
  assert.deepEqual(hosts.HOST_CAPABILITY_ENUMS.receiptProbe, ['api', 'none']);
  assert.deepEqual(hosts.HOST_CAPABILITY_ENUMS.replyRelay, ['bridge-event', 'none']);
  assert.deepEqual(hosts.HOST_CAPABILITY_ENUMS.sessionCleanup, ['archive-and-delete', 'archive-only', 'none']);
  assert.ok(hosts.HOST_CAPABILITY_ENUMS.uiSurface.includes('external-or-none'));
  assert.ok(hosts.HOST_CAPABILITY_ENUMS.sidecarControl.includes('external-managed'));

  assert.equal(hosts.opencodeAdapter, undefined);
  assert.equal(hosts.getHostAdapter('opencode'), null);
  assert.deepEqual(
    hosts.listHostAdapters().map((h) => h.id).sort(),
    ['antigravity', 'codex', 'deepseek-harness']
  );
  assert.throws(
    () => hosts.resolveActiveHostAdapter({ GTD_HOST_ID: 'opencode' }),
    /(unknown|unsupported|antigravity)/i
  );

  const adapters = [
    hosts.antigravityAdapter,
    hosts.codexAdapter,
    hosts.deepseekHarnessAdapter,
  ];
  const expected = new Map([
    ['antigravity', { sidecarControl: 'native', receiptProbe: 'none', replyRelay: 'none', sessionCleanup: 'archive-and-delete', defaultView: '' }],
    ['codex', { sidecarControl: 'panel-managed', receiptProbe: 'api', replyRelay: 'none', sessionCleanup: 'archive-and-delete', defaultView: 'board' }],
    ['deepseek-harness', { sidecarControl: 'panel-managed', receiptProbe: 'none', replyRelay: 'bridge-event', sessionCleanup: 'none', defaultView: '' }],
  ]);

  assert.equal(new Set(adapters.map((adapter) => adapter.id)).size, adapters.length);
  for (const adapter of adapters) {
    assertHostAdapterContract(adapter);
    const expectedAdapter = expected.get(adapter.id);
    assert.ok(expectedAdapter, `Missing expectations for ${adapter.id}`);
    assert.equal(adapter.capabilities.sidecarControl, expectedAdapter.sidecarControl);
    assert.equal(adapter.capabilities.receiptProbe, expectedAdapter.receiptProbe);
    assert.equal(adapter.capabilities.replyRelay, expectedAdapter.replyRelay);
    assert.equal(adapter.capabilities.sessionCleanup, expectedAdapter.sessionCleanup);
    assert.equal(adapter.getDefaultView(), expectedAdapter.defaultView);
    assert.deepEqual(
      adapter.getToolchainExtras({ hostRuntime: { bin: '/bin/test', found: true, source: 'test' } }),
      adapter.id === 'antigravity'
        ? { agentapi: { bin: '/bin/test', found: true, source: 'test' } }
        : { agentapi: { bin: '', found: false, source: 'unsupported' } }
    );
    assert.match(adapter.getConversationEnvVar(), /^[A-Z][A-Z0-9_]*$/);
  }
});

test('runtime host orchestration branches on capabilities instead of concrete host IDs', () => {
  const opsSubmodules = fs
    .readdirSync(path.join(PROJECT_ROOT, 'src', 'shared', 'operations'))
    .filter((f) => f.endsWith('.mjs'))
    .map((f) => path.posix.join('src/shared/operations', f));
  const runtimeFiles = [
    'src/server/mcp-server.mjs',
    'src/server/managed-sidecar.mjs',
    'src/shared/paths.mjs',
    'src/shared/operations.mjs',
    ...opsSubmodules,
    'src/sidecar/daemon.mjs',
    'src/ui/App.tsx',
  ];
  for (const rel of runtimeFiles) {
    const source = fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');
    assert.doesNotMatch(source, /host(?:Adapter)?\.id\s*===\s*['"](?:codex|antigravity|deepseek-harness|opencode)['"]/);
    assert.doesNotMatch(source, /process\.env\.GTD_HOST_ID\s*===\s*['"](?:codex|antigravity|deepseek-harness|opencode)['"]/);
  }
});

// ---------------------------------------------------------------------------
// 2. Shared cli-runtime.mjs primitives
// ---------------------------------------------------------------------------

test('cli-runtime.mjs provides execHostCli, resolveBinary with explicit env, output parsing, quota check, and browser helpers', async () => {
  const cli = await import('../src/shared/hosts/cli-runtime.mjs');

  // execHostCli success
  const okRes = await cli.execHostCli(process.execPath, ['-e', 'console.log("  hello  ")'], { timeoutMs: 3000 });
  assert.equal(okRes.stdout, 'hello');

  // execHostCli non-zero exit with stderr
  await assert.rejects(
    () => cli.execHostCli(process.execPath, ['-e', 'console.error("boom-stderr"); process.exit(2);'], { timeoutMs: 3000 }),
    /boom-stderr/
  );

  // execHostCli timeout kills hung child process
  const startMs = Date.now();
  await assert.rejects(
    () => cli.execHostCli(process.execPath, ['-e', 'setTimeout(() => {}, 10000);'], { timeoutMs: 150 }),
    /(timed? ?out|killed|SIGTERM|SIGKILL)/i
  );
  assert.ok(Date.now() - startMs < 4000, 'execHostCli timeout should abort promptly');

  // resolveBinary respects explicit env (does not leak global process.env)
  const tmpBinDir = makeTempDir('gtd-bin-');
  const prevLeak = process.env.GTD_TEST_CUSTOM_BIN;
  try {
    const fakeBin = path.join(tmpBinDir, 'myhost');
    fs.writeFileSync(fakeBin, '#!/bin/sh\necho ok\n', { mode: 0o755 });
    process.env.GTD_TEST_CUSTOM_BIN = fakeBin;

    const fromEmptyEnv = cli.resolveBinary('myhost', {
      envVar: 'GTD_TEST_CUSTOM_BIN',
      preferredPaths: [],
      env: { PATH: '' },
    });
    assert.equal(fromEmptyEnv.found, false);
    assert.equal(fromEmptyEnv.source, 'fallback');

    const fromExplicitEnv = cli.resolveBinary('myhost', {
      envVar: 'GTD_TEST_CUSTOM_BIN',
      preferredPaths: [],
      env: { GTD_TEST_CUSTOM_BIN: fakeBin },
    });
    assert.equal(fromExplicitEnv.found, true);
    assert.equal(fromExplicitEnv.bin, fakeBin);
    assert.equal(fromExplicitEnv.source, 'env');

    const fromPath = cli.resolveBinary('myhost', {
      envVar: 'GTD_TEST_CUSTOM_BIN',
      preferredPaths: [],
      env: { PATH: tmpBinDir },
    });
    assert.equal(fromPath.found, true);
    assert.equal(fromPath.bin, fakeBin);
    assert.equal(fromPath.source, 'path');
  } finally {
    if (prevLeak === undefined) delete process.env.GTD_TEST_CUSTOM_BIN;
    else process.env.GTD_TEST_CUSTOM_BIN = prevLeak;
    fs.rmSync(tmpBinDir, { recursive: true, force: true });
  }

  // extractSessionIdFromOutput
  assert.equal(cli.extractSessionIdFromOutput('{"conversationId":"conv-json-1"}'), 'conv-json-1');
  assert.equal(cli.extractSessionIdFromOutput('{"conversation_id":"conv-json-2"}'), 'conv-json-2');
  assert.equal(cli.extractSessionIdFromOutput('{"id":"conv-json-3"}'), 'conv-json-3');
  assert.equal(
    cli.extractSessionIdFromOutput(
      JSON.stringify({
        response: {
          id: 'wrapper-resp-id',
          newConversation: {
            prompt:
              'Watchdog retry (conversation=d4d7b4b5-af6a-4a3e-b2c8-facf4eb091ba, runState=RUN_STATE_IDLE)',
            conversationId: '019d14c5-256a-4637-8f88-bb16f9246eb5',
          },
        },
      })
    ),
    '019d14c5-256a-4637-8f88-bb16f9246eb5'
  );
  assert.equal(
    cli.extractSessionIdFromOutput(
      JSON.stringify({
        response: {
          newConversation: {
            prompt: 'conversation=d4d7b4b5-af6a-4a3e-b2c8-facf4eb091ba',
          },
        },
      })
    ),
    ''
  );
  assert.equal(
    cli.extractSessionIdFromOutput('created 11111111-2222-3333-4444-555555555555 ok'),
    '11111111-2222-3333-4444-555555555555'
  );
  assert.equal(cli.extractSessionIdFromOutput('conversation_id=kv_abc-1'), 'kv_abc-1');
  assert.equal(cli.extractSessionIdFromOutput(''), '');
  assert.equal(cli.extractSessionIdFromOutput('{broken-json'), '');
  assert.equal(cli.extractSessionIdFromOutput('no session here'), '');

  // isQuotaOrCapacityError
  assert.equal(cli.isQuotaOrCapacityError('429 RESOURCE_EXHAUSTED'), true);
  assert.equal(cli.isQuotaOrCapacityError('rate limit exceeded'), true);
  assert.equal(cli.isQuotaOrCapacityError('model foo not found'), true);
  assert.equal(cli.isQuotaOrCapacityError('401 Unauthorized bad credentials'), false);
  assert.equal(cli.isQuotaOrCapacityError('SyntaxError: unexpected token'), false);
  assert.equal(cli.isQuotaOrCapacityError('ENOENT: command not found'), false);

  // Browser helpers moved to cli-runtime.mjs and re-exported by antigravity.mjs
  assert.equal(cli.validateExternalHttpUrl('https://example.com/auth?a=1'), 'https://example.com/auth?a=1');
  assert.equal(cli.validateExternalHttpUrl('javascript:alert(1)'), '');
  assert.equal(cli.validateExternalHttpUrl('https://user:pass@example.com/'), '');
  assert.equal(validateExternalHttpUrl('https://example.com/'), 'https://example.com/');

  const opened = [];
  const runFileFn = async (bin, args) => { opened.push({ bin, args }); };
  assert.equal(await cli.openInSystemBrowser('https://example.com/oauth', { platform: 'darwin', runFileFn }), true);
  assert.equal(opened[0]?.bin, '/usr/bin/open');
  assert.equal(await openInSystemBrowser('https://example.com/oauth', { platform: 'linux', runFileFn }), true);
  assert.equal(opened[1]?.bin, 'xdg-open');
  assert.equal(await cli.openInSystemBrowser('javascript:alert(1)', { platform: 'darwin', runFileFn }), false);
});

// ---------------------------------------------------------------------------
// 3. Shared sidecar-launcher.mjs primitives (managed-child)
// ---------------------------------------------------------------------------

test('sidecar-launcher.mjs enforces atomic lock, inode reclaim, backoff caps, isolated dataDirs, and PID+startedAt stop safety', async () => {
  const launcher = await import('../src/shared/hosts/sidecar-launcher.mjs');
  const dirA = makeTempDir('gtd-sc-a-');
  const dirB = makeTempDir('gtd-sc-b-');
  try {
    // Daemon continues to re-export lock helpers
    assert.equal(typeof getSidecarLockPath, 'function');
    assert.equal(typeof acquireSidecarLock, 'function');
    assert.equal(typeof releaseSidecarLock, 'function');

    // Lock metadata { pid, startedAt, dataDir } and 0o600 permissions
    const lockA = path.join(dirA, 'sidecar.lock');
    const h1 = launcher.acquireManagedSidecarLock(lockA, {
      pid: 1001,
      dataDir: dirA,
      isPidAlive: () => true,
    });
    assert.equal(h1.acquired, true);
    const stat = fs.statSync(lockA);
    assert.equal(stat.mode & 0o777, 0o600);
    const meta = JSON.parse(fs.readFileSync(lockA, 'utf8'));
    assert.equal(meta.pid, 1001);
    assert.equal(meta.dataDir, path.resolve(dirA));
    assert.equal(typeof meta.startedAt, 'number');

    // Live PID contention
    const h2 = launcher.acquireManagedSidecarLock(lockA, {
      pid: 1002,
      dataDir: dirA,
      isPidAlive: (p) => p === 1001,
    });
    assert.equal(h2.acquired, false);

    // Wrong PID cannot release
    assert.equal(launcher.releaseManagedSidecarLock({ acquired: true, lockPath: lockA, pid: 9999 }), false);
    assert.equal(fs.existsSync(lockA), true);

    // Dead PID stale reclaim leaves no stray temp/reclaim files
    const h3 = launcher.acquireManagedSidecarLock(lockA, {
      pid: 1003,
      dataDir: dirA,
      isPidAlive: () => false,
    });
    assert.equal(h3.acquired, true);
    const leftover = fs.readdirSync(dirA).filter((f) => f.includes('.tmp.') || f.endsWith('.reclaim'));
    assert.deepEqual(leftover, []);
    assert.equal(launcher.releaseManagedSidecarLock(h3), true);

    // Backoff delay bounds and invalid input guards
    assert.equal(launcher.computeBackoffDelayMs(0, { baseMs: 100, maxMs: 1000, factor: 2 }), 100);
    assert.equal(launcher.computeBackoffDelayMs(2, { baseMs: 100, maxMs: 1000, factor: 2 }), 400);
    assert.equal(launcher.computeBackoffDelayMs(10, { baseMs: 100, maxMs: 1000, factor: 2 }), 1000);
    assert.equal(launcher.computeBackoffDelayMs(-5, { baseMs: 100, maxMs: 1000, factor: 2 }), 100);
    const nanDelay = launcher.computeBackoffDelayMs(Number.NaN, { baseMs: 100, maxMs: 1000, factor: 2 });
    assert.ok(Number.isFinite(nanDelay) && nanDelay >= 100 && nanDelay <= 1000);

    // Two isolated dataDirs launch concurrently with explicit dataDir & stripped PLUGIN_DATA
    const spawns = [];
    const spawnFn = (bin, args, opts) => {
      const pid = 5000 + spawns.length;
      spawns.push({ bin, args, opts, pid });
      fs.writeFileSync(
        path.join(opts.env.GITHUB_TASK_DISPATCH_DATA_DIR, 'sidecar.lock'),
        JSON.stringify({ pid, startedAt: 10000 + spawns.length, dataDir: opts.env.GITHUB_TASK_DISPATCH_DATA_DIR }),
        { mode: 0o600 }
      );
      return { pid, unref() {} };
    };
    const alive = new Set([5000, 5001]);
    const isPidAliveFn = (p) => alive.has(Number(p));

    const resA = await launcher.ensureManagedSidecarRunning({
      dataDir: dirA,
      hostId: 'host-a',
      daemonScript: '/fake/daemon.mjs',
      nodeBin: process.execPath,
      env: { PLUGIN_DATA: '/other/plugin', FOO: 'bar' },
      spawnFn,
      isPidAliveFn,
    });
    const resB = await launcher.ensureManagedSidecarRunning({
      dataDir: dirB,
      hostId: 'host-b',
      daemonScript: '/fake/daemon.mjs',
      nodeBin: process.execPath,
      env: { PLUGIN_DATA: '/other/plugin', FOO: 'baz' },
      spawnFn,
      isPidAliveFn,
    });

    assert.equal(spawns.length, 2);
    assert.equal(spawns[0].opts.env.GITHUB_TASK_DISPATCH_DATA_DIR, path.resolve(dirA));
    assert.equal(spawns[0].opts.env.PLUGIN_DATA, undefined);
    assert.equal(spawns[1].opts.env.GITHUB_TASK_DISPATCH_DATA_DIR, path.resolve(dirB));
    assert.equal(spawns[1].opts.env.PLUGIN_DATA, undefined);
    assert.ok(resA && resB);

    // Stopping A does not signal B
    const killed = [];
    const killFn = (pid, sig) => {
      killed.push({ pid, sig });
      alive.delete(Number(pid));
    };

    // PID reuse guard: mismatched startedAt does nothing
    const wrongStart = launcher.stopManagedSidecar({
      dataDir: dirA,
      expectedStartedAt: 999999,
      signal: 'SIGTERM',
      killFn,
      isPidAliveFn,
    });
    assert.equal(wrongStart?.stopped ?? false, false);
    assert.equal(killed.length, 0);

    // Matching stop on A leaves B alive
    const stoppedA = launcher.stopManagedSidecar({
      dataDir: dirA,
      signal: 'SIGTERM',
      killFn,
      isPidAliveFn,
    });
    assert.equal(stoppedA?.stopped ?? true, true);
    assert.deepEqual(killed, [{ pid: 5000, sig: 'SIGTERM' }]);
    assert.equal(alive.has(5001), true);

    // Already-dead PID is a safe no-op
    const deadAgain = launcher.stopManagedSidecar({
      dataDir: dirA,
      signal: 'SIGTERM',
      killFn,
      isPidAliveFn,
    });
    assert.equal(deadAgain?.stopped ?? false, false);
    assert.equal(killed.length, 1);

    // Pause markers stay independent (sidecar.paused vs sidecar.lifecycle.paused)
    assert.equal(launcher.sidecarPaused(dirA), false);
    assert.equal(launcher.sidecarLifecyclePaused(dirA), false);
    launcher.setSidecarPaused(dirA, true);
    launcher.setSidecarLifecyclePaused(dirA, true);
    assert.equal(launcher.sidecarPaused(dirA), true);
    assert.equal(launcher.sidecarLifecyclePaused(dirA), true);
    launcher.setSidecarPaused(dirA, false);
    assert.equal(launcher.sidecarPaused(dirA), false);
    assert.equal(launcher.sidecarLifecyclePaused(dirA), true);
    launcher.setSidecarLifecyclePaused(dirA, false);
    assert.equal(launcher.sidecarLifecyclePaused(dirA), false);
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('sidecar lifecycle pause is isolated from manual pause and waits for graceful shutdown', async () => {
  const launcher = await import('../src/shared/hosts/sidecar-launcher.mjs');
  const dataDir = makeTempDir('gtd-sidecar-lifecycle-');
  try {
    assert.equal(launcher.sidecarPaused(dataDir), false);
    assert.equal(launcher.sidecarLifecyclePaused(dataDir), false);

    launcher.setSidecarPaused(dataDir, true);
    launcher.setSidecarLifecyclePaused(dataDir, true);
    assert.equal(launcher.sidecarPaused(dataDir), true);
    assert.equal(launcher.sidecarLifecyclePaused(dataDir), true);

    launcher.setSidecarLifecyclePaused(dataDir, false);
    assert.equal(launcher.sidecarPaused(dataDir), true);
    assert.equal(launcher.sidecarLifecyclePaused(dataDir), false);

    const lockPath = path.join(dataDir, 'sidecar.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 7001 }), { mode: 0o600 });
    let alive = true;
    const stopped = await launcher.waitForManagedSidecarStopped({
      dataDir,
      timeoutMs: 100,
      intervalMs: 10,
      isPidAliveFn: () => alive,
      sleepFn: async () => {
        alive = false;
      },
    });
    assert.equal(stopped, true);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('panel-managed Sidecar owner leases stop only after the last plugin process exits', async () => {
  const launcher = await import('../src/shared/hosts/sidecar-launcher.mjs');
  const dataDir = makeTempDir('gtd-sidecar-owners-');
  const alive = new Set([8101, 8102]);
  const isPidAliveFn = (pid) => alive.has(Number(pid));
  try {
    const first = launcher.registerManagedSidecarOwner(dataDir, {
      hostId: 'codex',
      pid: 8101,
      token: 'owner-a',
      isPidAliveFn,
    });
    assert.equal(first.hadActiveOwners, false);
    assert.equal(first.activeCount, 1);

    const second = launcher.registerManagedSidecarOwner(dataDir, {
      hostId: 'codex',
      pid: 8102,
      token: 'owner-b',
      isPidAliveFn,
    });
    assert.equal(second.hadActiveOwners, true);
    assert.equal(second.activeCount, 2);
    assert.equal(launcher.listManagedSidecarOwners(dataDir, { isPidAliveFn }).length, 2);

    const releasedFirst = launcher.releaseManagedSidecarOwner(first, { isPidAliveFn });
    assert.equal(releasedFirst.lastOwner, false);
    assert.equal(releasedFirst.activeCount, 1);

    alive.delete(8102);
    const releasedSecond = launcher.releaseManagedSidecarOwner(second, { isPidAliveFn });
    assert.equal(releasedSecond.lastOwner, true);
    assert.equal(releasedSecond.activeCount, 0);
    assert.equal(launcher.listManagedSidecarOwners(dataDir, { isPidAliveFn }).length, 0);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('shared sidecar-ctl.mjs unifies start/stop/status, pause marker isolation, and host validation', async () => {
  const ctl = await import('../src/shared/hosts/sidecar-ctl.mjs');
  const launcher = await import('../src/shared/hosts/sidecar-launcher.mjs');
  const tmpHome = makeTempDir('gtd-sc-ctl-home-');
  const tmpData = makeTempDir('gtd-sc-ctl-data-');
  try {
    // Rejects native-sidecar (antigravity) and unknown host IDs
    assert.throws(() => ctl.parseSidecarCtlArgs(['status'], { hostId: 'antigravity' }), /native-sidecar|cannot be controlled/i);
    assert.throws(() => ctl.parseSidecarCtlArgs(['status'], { hostId: 'unknown-host' }), /unknown host/i);
    assert.throws(() => ctl.parseSidecarCtlArgs(['status'], { hostId: 'opencode' }), /unknown host/i);
    assert.throws(() => ctl.parseSidecarCtlArgs(['--data-dir'], { hostId: 'codex' }), /Missing value/);
    assert.throws(() => ctl.parseSidecarCtlArgs(['status', '--bogus'], { hostId: 'codex' }), /Unknown argument/);
    assert.throws(() => ctl.parseSidecarCtlArgs(['restart'], { hostId: 'deepseek-harness' }), /Usage:/);

    // Resolves default dataDir via each managed-child host adapter, env override, and tilde expansion
    for (const hostId of ['codex', 'deepseek-harness']) {
      const parsedDefault = ctl.parseSidecarCtlArgs(['status'], {
        hostId,
        env: {},
        homeDir: tmpHome,
      });
      assert.equal(parsedDefault.command, 'status');
      assert.equal(parsedDefault.dataDir, path.join(tmpHome, '.github-task-dispatch', 'hosts', hostId));

      const parsedEnv = ctl.parseSidecarCtlArgs(['start'], {
        hostId,
        env: { GITHUB_TASK_DISPATCH_DATA_DIR: '~/custom-env-dir' },
        homeDir: tmpHome,
      });
      assert.equal(parsedEnv.dataDir, path.join(tmpHome, 'custom-env-dir'));

      const parsedCli = ctl.parseSidecarCtlArgs(['stop', `--data-dir=${tmpData}`], {
        hostId,
        env: { GITHUB_TASK_DISPATCH_DATA_DIR: '~/custom-env-dir' },
        homeDir: tmpHome,
      });
      assert.equal(parsedCli.dataDir, path.resolve(tmpData));
    }

    // Thin proxy check on managed-child adapter entrypoints
    for (const hostId of ['codex', 'deepseek-harness']) {
      const wrapperSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'adapters', hostId, 'sidecar-ctl.mjs'), 'utf8');
      assert.match(wrapperSrc, /src\/shared\/hosts\/sidecar-ctl\.mjs/);
      assert.ok(wrapperSrc.split(/\r?\n/).length <= 20, `adapters/${hostId}/sidecar-ctl.mjs should be a thin proxy`);
    }

    // Consistent status schema and paused vs lifecycle.paused isolation across managed-child hosts
    for (const hostId of ['codex', 'deepseek-harness']) {
      const hostDir = path.join(tmpData, hostId);
      fs.mkdirSync(hostDir, { recursive: true });
      launcher.setSidecarLifecyclePaused(hostDir, true);

      const stopRes = await ctl.runSidecarCtl({
        hostId,
        command: 'stop',
        dataDir: hostDir,
        stopSidecarFn: ({ dataDir }) => ({ stopped: false, reason: 'no_lock', dataDir }),
      });
      assert.equal(stopRes.ok, true);
      assert.equal(stopRes.action, 'stop');
      assert.equal(launcher.sidecarPaused(hostDir), true);
      assert.equal(launcher.sidecarLifecyclePaused(hostDir), true);

      const statusPaused = await ctl.runSidecarCtl({
        hostId,
        command: 'status',
        dataDir: hostDir,
      });
      assert.deepEqual(Object.keys(statusPaused).sort(), [
        'action',
        'dataDir',
        'lifecyclePaused',
        'lockPath',
        'ok',
        'paused',
        'pid',
        'running',
        'startedAt',
      ]);
      assert.equal(statusPaused.ok, true);
      assert.equal(statusPaused.action, 'status');
      assert.equal(statusPaused.running, false);
      assert.equal(statusPaused.paused, true);
      assert.equal(statusPaused.lifecyclePaused, true);
      assert.equal(statusPaused.pid, null);
      assert.equal(statusPaused.startedAt, null);
      assert.equal(statusPaused.dataDir, path.resolve(hostDir));
      assert.equal(statusPaused.lockPath, path.join(path.resolve(hostDir), 'sidecar.lock'));

      const startRes = await ctl.runSidecarCtl({
        hostId,
        command: 'start',
        dataDir: hostDir,
        ensureRunningFn: async ({ dataDir }) => ({
          started: true,
          alreadyRunning: false,
          pid: 4242,
          lockPath: path.join(dataDir, 'sidecar.lock'),
          dataDir,
        }),
      });
      assert.equal(startRes.ok, true);
      assert.equal(startRes.action, 'start');
      assert.equal(launcher.sidecarPaused(hostDir), false);
      assert.equal(launcher.sidecarLifecyclePaused(hostDir), true, `${hostId} start must not clear sidecar.lifecycle.paused`);

      const statusCleared = await ctl.runSidecarCtl({
        hostId,
        command: 'status',
        dataDir: hostDir,
      });
      assert.equal(statusCleared.paused, false);
      assert.equal(statusCleared.lifecyclePaused, true);
    }

    // Shared resolveSidecarDataDir helper matches parseSidecarCtlArgs and runSidecarCtl
    const codexAdapter = (await import('../src/shared/hosts/index.mjs')).codexAdapter;
    assert.equal(
      ctl.resolveSidecarDataDir(codexAdapter, { dataDir: '~/cli-dir', env: { GITHUB_TASK_DISPATCH_DATA_DIR: '~/env-dir' }, homeDir: tmpHome }),
      path.join(tmpHome, 'cli-dir')
    );
    assert.equal(
      ctl.resolveSidecarDataDir(codexAdapter, { dataDir: '', env: { GITHUB_TASK_DISPATCH_DATA_DIR: '~/env-dir' }, homeDir: tmpHome }),
      path.join(tmpHome, 'env-dir')
    );
    assert.equal(
      ctl.resolveSidecarDataDir(codexAdapter, { dataDir: '', env: {}, homeDir: tmpHome }),
      path.join(tmpHome, '.github-task-dispatch', 'hosts', 'codex')
    );

    // daemon.mjs exits immediately if sidecar.paused is present for managed-child host
    const pausedDaemonDir = path.join(tmpData, 'daemon-paused');
    fs.mkdirSync(pausedDaemonDir, { recursive: true });
    launcher.setSidecarPaused(pausedDaemonDir, true);
    const daemonPath = path.join(PROJECT_ROOT, 'src', 'sidecar', 'daemon.mjs');
    execFileSync(process.execPath, [daemonPath], {
      cwd: PROJECT_ROOT,
      env: {
        ...process.env,
        GTD_HOST_ID: 'codex',
        GITHUB_TASK_DISPATCH_DATA_DIR: pausedDaemonDir,
      },
      encoding: 'utf8',
    });
    assert.equal(fs.existsSync(path.join(pausedDaemonDir, 'sidecar.lock')), false);

    // daemon.mjs resolves host adapter BEFORE acquiring lock (invalid GTD_HOST_ID leaves no lock)
    const invalidHostDir = path.join(tmpData, 'daemon-invalid-host');
    fs.mkdirSync(invalidHostDir, { recursive: true });
    assert.throws(
      () =>
        execFileSync(process.execPath, [daemonPath], {
          cwd: PROJECT_ROOT,
          env: {
            ...process.env,
            GTD_HOST_ID: 'unknown-host-x',
            GITHUB_TASK_DISPATCH_DATA_DIR: invalidHostDir,
          },
          encoding: 'utf8',
          stdio: 'pipe',
        }),
      /Unknown or unsupported GTD_HOST_ID/
    );
    assert.equal(fs.existsSync(path.join(invalidHostDir, 'sidecar.lock')), false);

    // startDaemonProcess releases sidecar.lock if initialization throws after lock acquisition
    const { startDaemonProcess } = await import('../src/sidecar/daemon.mjs');
    const releasedHandles = [];
    const fakeLock = { acquired: true, lockPath: path.join(invalidHostDir, 'sidecar.lock') };
    assert.throws(
      () =>
        startDaemonProcess({
          env: { GTD_HOST_ID: 'codex' },
          acquireLockFn: () => fakeLock,
          releaseLockFn: (handle) => releasedHandles.push(handle),
          isPausedFn: () => false,
          getDataDirFn: () => invalidHostDir,
          createRunnerFn: () => {
            throw new Error('runner init boom');
          },
        }),
      /runner init boom/
    );
    assert.deepEqual(releasedHandles, [fakeLock]);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. AntigravityAdapter, paths.mjs guards, and antigravity.mjs compat
// ---------------------------------------------------------------------------

test('antigravityAdapter satisfies contract, preserves 4-tier dataDir, scopes detectSessionId, and maps listSessions compat', async () => {
  const { antigravityAdapter } = await import('../src/shared/hosts/adapters/antigravity-adapter.mjs');
  assertHostAdapterContract(antigravityAdapter);
  assert.equal(antigravityAdapter.id, 'antigravity');
  assert.deepEqual(antigravityAdapter.capabilities, {
    dispatchTransport: 'cli-session',
    livenessProbe: 'api',
    uiSurface: 'mcp-apps-sidebar',
    lifecycleHooks: 'native-hook',
    sidecarHost: 'native-sidecar',
    sidecarControl: 'native',
    receiptProbe: 'none',
    replyRelay: 'none',
    sessionCleanup: 'archive-and-delete',
  });

  // Only ANTIGRAVITY_CONVERSATION_ID is matched
  assert.equal(
    antigravityAdapter.detectSessionId({ CLAUDE_CODE_SESSION_ID: 'cl-1', CODEX_THREAD_ID: 'cx-1' }),
    ''
  );
  assert.equal(
    antigravityAdapter.detectSessionId({ ANTIGRAVITY_CONVERSATION_ID: 'agy-1' }),
    'agy-1'
  );

  // isActiveInEnv requires both LS address and CSRF token
  assert.equal(antigravityAdapter.isActiveInEnv({ ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1234' }), false);
  assert.equal(
    antigravityAdapter.isActiveInEnv({
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1234',
      ANTIGRAVITY_CSRF_TOKEN: 'tok',
    }),
    true
  );

  // getUiToolMeta preserves dual entrypoints
  const uiMeta = antigravityAdapter.getUiToolMeta();
  assert.equal(uiMeta?.['com.google.antigravity/ui']?.entrypoints?.length, 2);

  // getCliCommand honors default & GITHUB_TASK_DISPATCH_INSTALL_DIR
  assert.match(antigravityAdapter.getCliCommand({ env: {} }), /\.gemini\/config\/plugins\/github-task-dispatch\/bin\/dispatch\.mjs/);
  assert.match(
    antigravityAdapter.getCliCommand({ env: { GITHUB_TASK_DISPATCH_INSTALL_DIR: '/custom/install' } }),
    /\/custom\/install\/bin\/dispatch\.mjs/
  );

  // listSessions normalizes runState and antigravity.mjs listLocalConversations maps to conversations
  const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  try {
    process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:41234';
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf';
    const mockFetch = async () => ({
      ok: true,
      json: async () => ({
        conversations: [
          {
            id: 'conv-abc',
            annotations: { title: 'Test Session' },
            state: { runState: 'RUNNING', updateTime: '2026-12-19T00:00:00Z' },
          },
        ],
      }),
    });
    const hostRes = await antigravityAdapter.listSessions({ fetchFn: mockFetch, pageSize: 10 });
    assert.equal(hostRes.available, true);
    assert.equal(hostRes.sessions.length, 1);
    assert.equal(hostRes.sessions[0].id, 'conv-abc');
    assert.equal(hostRes.sessions[0].runState, 'RUNNING');

    const compatRes = await listLocalConversations({ fetchFn: mockFetch, pageSize: 10 });
    assert.equal(compatRes.available, true);
    assert.equal(compatRes.conversations.length, 1);
    assert.equal(compatRes.conversations[0].id, 'conv-abc');
  } finally {
    if (prevAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
    if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
  }

  // resolveDataDir always points to ~/.gemini/antigravity/plugin_data/<pluginDirName>
  const home = makeTempDir('gtd-agy-dir-');
  try {
    const agyParent = path.join(home, '.gemini', 'antigravity', 'plugin_data');
    const agyDir = path.join(agyParent, 'github-task-dispatch');
    const legacyDir = path.join(home, '.gemini', 'config', 'plugin-data', 'github-task-dispatch');

    assert.equal(antigravityAdapter.resolveDataDir({ homeDir: home, env: {} }), agyDir);

    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'config.json'), '{}');
    assert.equal(antigravityAdapter.resolveDataDir({ homeDir: home, env: {} }), agyDir);

    fs.mkdirSync(agyDir, { recursive: true });
    fs.writeFileSync(path.join(agyDir, 'dispatch.db'), '');
    assert.equal(antigravityAdapter.resolveDataDir({ homeDir: home, env: {} }), agyDir);

    const freshHome = makeTempDir('gtd-agy-fresh-');
    try {
      fs.mkdirSync(path.join(freshHome, '.gemini', 'antigravity', 'plugin_data'), { recursive: true });
      assert.equal(
        antigravityAdapter.resolveDataDir({ homeDir: freshHome, env: {} }),
        path.join(freshHome, '.gemini', 'antigravity', 'plugin_data', 'github-task-dispatch')
      );
    } finally {
      fs.rmSync(freshHome, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('paths.mjs rejects unknown GTD_HOST_ID before mkdirSync, keeps NODE_TEST_CONTEXT guard for custom hosts, and avoids fake agentapi status', () => {
  const freshHome = makeTempDir('gtd-paths-guard-');
  const nonexistentSub = path.join(freshHome, 'should-not-exist');
  try {
    // Unknown GTD_HOST_ID must throw BEFORE creating any directory
    assert.throws(
      () => getDataDir({ homeDir: nonexistentSub, env: { GTD_HOST_ID: 'unknown-host' } }),
      /(unknown|unsupported|antigravity)/i
    );
    assert.equal(fs.existsSync(nonexistentSub), false);

    // NODE_TEST_CONTEXT rejects realHome even for a custom registered host & ignores foreign PLUGIN_DATA
    const guardOut = runIsolatedNode(
      `
      import assert from 'node:assert/strict';
      import os from 'node:os';
      import path from 'node:path';
      import fs from 'node:fs';
      import { registerHostAdapter } from './src/shared/hosts/index.mjs';
      import { getDataDir, getToolchainStatus } from './src/shared/paths.mjs';

      const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-fake-realhome-'));
      const neighborHome = fakeHome + '-other';
      const origUserInfo = os.userInfo;
      os.userInfo = () => ({ homedir: fakeHome });
      try {
        registerHostAdapter({
          id: 'custom-x',
          name: 'Custom X',
          capabilities: {
            dispatchTransport: 'pull-only',
            livenessProbe: 'none',
            uiSurface: 'external-or-none',
            lifecycleHooks: 'none',
            sidecarHost: 'managed-child',
            sidecarControl: 'external-managed',
            receiptProbe: 'none',
            replyRelay: 'none',
            sessionCleanup: 'none',
          },
          resolveDataDir: ({ homeDir }) => path.join(homeDir, '.custom-x', 'github-task-dispatch'),
          isOwnPluginDataDir: (p) => Boolean(p) && path.basename(path.resolve(String(p))).toLowerCase() === 'github-task-dispatch',
          getRuntimeStatus: ({ env = {} } = {}) => ({
            id: 'custom-x',
            label: 'custom-x-bin',
            bin: env.CUSTOM_X_BIN || 'custom-x-bin',
            found: true,
            source: 'env',
          }),
          getCliCommand: () => 'custom-x-dispatch',
          isActiveInEnv: () => false,
          detectSessionId: () => '',
          extractMetaConversationId: () => '',
          getUiToolMeta: () => ({}),
          getHandshakeFallbackHint: () => '',
          getDefaultView: () => '',
          getToolchainExtras: () => ({ agentapi: { bin: '', found: false, source: 'unsupported' } }),
          getConversationEnvVar: () => 'CUSTOM_X_SESSION_ID',
        });

        assert.throws(() =>
          getDataDir({ homeDir: fakeHome, env: { GTD_HOST_ID: 'custom-x', NODE_TEST_CONTEXT: 'child-v8' } })
        );
        assert.throws(() =>
          getDataDir({
            homeDir: fakeHome,
            env: { GTD_HOST_ID: 'custom-x', NODE_TEST_CONTEXT: 'child-v8', PLUGIN_DATA: path.join(fakeHome, 'other-plugin') },
          })
        );

        // Prefix neighbor must NOT be falsely rejected by naive startsWith(realHome)
        const neighborDir = getDataDir({
          homeDir: neighborHome,
          env: { GTD_HOST_ID: 'custom-x', NODE_TEST_CONTEXT: 'child-v8' },
        });
        assert.equal(neighborDir, path.join(neighborHome, '.custom-x', 'github-task-dispatch'));

        const tc = getToolchainStatus({ homeDir: neighborHome, env: { GTD_HOST_ID: 'custom-x', CUSTOM_X_BIN: '/bin/echo' } });
        assert.equal(tc.hostRuntime?.id, 'custom-x');
        assert.equal(tc.hostRuntime?.found, true);
        assert.deepEqual(tc.agentapi, { bin: '', found: false, source: 'unsupported' });

        console.log('OK');
      } finally {
        os.userInfo = origUserInfo;
        fs.rmSync(fakeHome, { recursive: true, force: true });
        fs.rmSync(neighborHome, { recursive: true, force: true });
      }
      `,
      { env: { NODE_TEST_CONTEXT: 'child-v8' } }
    );
    assert.equal(guardOut.trim(), 'OK');

    // Antigravity toolchain includes both hostRuntime and compat agentapi
    const agyTc = getToolchainStatus({ homeDir: freshHome, env: {} });
    assert.equal(agyTc.hostRuntime?.id, 'antigravity');
    assert.equal(typeof agyTc.agentapi?.found, 'boolean');
    assert.equal(agyTc.hostRuntime?.found, agyTc.agentapi?.found);
  } finally {
    fs.rmSync(freshHome, { recursive: true, force: true });
  }
});

test('isSafeHostDataDir and 3x3 cross-host matrix isolate default, compat, protected home, and dynamic /hosts/<otherId> dirs', async () => {
  const hosts = await import('../src/shared/hosts/index.mjs');
  const registryMod = await import('../src/shared/hosts/registry.mjs');

  const home = makeTempDir('gtd-matrix-home-');
  try {
    const adapters = [
      hosts.antigravityAdapter,
      hosts.codexAdapter,
      hosts.deepseekHarnessAdapter,
    ];

    const defaultDirs = Object.fromEntries(
      adapters.map((adapter) => [adapter.id, adapter.resolveDataDir({ homeDir: home })])
    );

    const compatDirs = {
      antigravity: [
        path.join(home, '.gemini', 'antigravity', 'plugin_data', 'github-task-dispatch'),
        path.join(home, '.gemini', 'config', 'plugin-data', 'github-task-dispatch'),
        path.join(home, 'custom', 'github-task-dispatch'),
        path.join(home, '.gemini-backup', 'github-task-dispatch'),
        path.join(home, 'my-hosts', 'github-task-dispatch'),
      ],
      codex: [
        path.join(home, '.github-task-dispatch', 'hosts', 'codex'),
      ],
      'deepseek-harness': [
        path.join(home, '.github-task-dispatch', 'hosts', 'deepseek-harness'),
      ],
    };

    const alwaysProtectedPaths = [
      path.join(home, '.codex'),
      path.join(home, '.codex', 'github-task-dispatch'),
      path.join(home, '.codex', 'hosts', 'codex'),
      path.join(home, '.codex', 'hosts', 'opencode'),
      path.join(home, '.dsh'),
      path.join(home, '.dsh', 'github-task-dispatch'),
      path.join(home, '.dsh', 'hosts', 'deepseek-harness'),
      path.join(home, '.opencode', 'github-task-dispatch'),
      path.join(home, '.config', 'opencode', 'github-task-dispatch'),
      path.join(home, '.config', 'opencode', 'hosts', 'opencode'),
      path.join(home, '.local', 'share', 'opencode', 'github-task-dispatch'),
      path.join(home, '.local', 'share', 'opencode', 'hosts', 'opencode'),
    ];

    const invalidInputs = [
      '',
      '   ',
      '.',
      '..',
      '/',
      null,
      undefined,
      123,
      {},
      '/tmp/github-task-dispatch\0evil',
      '/tmp/github-task-dispatch\n',
    ];

    // 4x4 cross-host matrix + getDataDir PLUGIN_DATA guard
    for (const adapter of adapters) {
      // Accepts own default and compatible directories
      assert.equal(
        adapter.isOwnPluginDataDir(defaultDirs[adapter.id]),
        true,
        `${adapter.id} must accept its own default data dir`
      );
      for (const ownDir of compatDirs[adapter.id]) {
        assert.equal(
          adapter.isOwnPluginDataDir(ownDir),
          true,
          `${adapter.id} must accept compatible dir: ${ownDir}`
        );
      }

      // Rejects invalid / empty / control-char inputs
      for (const badInput of invalidInputs) {
        assert.equal(
          adapter.isOwnPluginDataDir(badInput),
          false,
          `${adapter.id} must reject invalid input: ${String(badInput)}`
        );
        assert.equal(
          hosts.isSafeHostDataDir(adapter.id, badInput),
          false,
          `isSafeHostDataDir(${adapter.id}) must reject invalid input: ${String(badInput)}`
        );
      }

      // Rejects protected home/config dirs (.codex, .dsh, .opencode, .config/opencode, .local/share/opencode)
      for (const protectedPath of alwaysProtectedPaths) {
        assert.equal(
          adapter.isOwnPluginDataDir(protectedPath),
          false,
          `${adapter.id} must reject protected path: ${protectedPath}`
        );
        assert.equal(
          hosts.isSafeHostDataDir(adapter.id, protectedPath),
          false,
          `isSafeHostDataDir(${adapter.id}) must reject protected path: ${protectedPath}`
        );
      }

      // Rejects .gemini for all non-Antigravity hosts, and rejects foreign /hosts/<otherId> even inside .gemini
      const geminiPaths = [
        path.join(home, '.gemini'),
        path.join(home, '.gemini', 'antigravity', 'plugin_data', 'github-task-dispatch'),
        path.join(home, '.gemini', 'config', 'plugin-data', 'github-task-dispatch'),
        path.join(home, '.gemini', 'hosts', adapter.id),
      ];
      if (adapter.id !== 'antigravity') {
        for (const gp of geminiPaths) {
          assert.equal(
            adapter.isOwnPluginDataDir(gp),
            false,
            `${adapter.id} must reject .gemini path: ${gp}`
          );
          assert.equal(
            hosts.isSafeHostDataDir(adapter.id, gp),
            false,
            `isSafeHostDataDir(${adapter.id}) must reject .gemini path: ${gp}`
          );
        }
      } else {
        assert.equal(adapter.isOwnPluginDataDir(path.join(home, '.gemini')), false);
        assert.equal(
          adapter.isOwnPluginDataDir(path.join(home, '.gemini', 'hosts', 'codex')),
          false,
          'antigravity must reject .gemini/hosts/codex'
        );
      }

      // Rejects all other 3 hosts' default, compat, and nested /hosts/<otherId> dirs
      for (const other of adapters) {
        if (other.id === adapter.id) continue;
        const foreignCandidates = [
          defaultDirs[other.id],
          ...compatDirs[other.id],
          path.join(home, '.github-task-dispatch', 'hosts', other.id, 'github-task-dispatch'),
          path.join(home, '.github-task-dispatch', 'hosts', adapter.id, '..', other.id),
        ];
        for (const foreignDir of foreignCandidates) {
          assert.equal(
            adapter.isOwnPluginDataDir(foreignDir),
            false,
            `${adapter.id} must reject ${other.id} dir: ${foreignDir}`
          );
          assert.equal(
            getDataDir({
              homeDir: home,
              env: { GTD_HOST_ID: adapter.id, PLUGIN_DATA: foreignDir },
            }),
            defaultDirs[adapter.id],
            `getDataDir(${adapter.id}) must ignore foreign PLUGIN_DATA from ${other.id}: ${foreignDir}`
          );
        }
      }
    }

    // Dynamic / simulated host adapter: automatically rejects unknown /hosts/<otherId> without editing blacklists
    const isolatedRegistry = new registryMod.HostAdapterRegistry();
    for (const adapter of adapters) {
      isolatedRegistry.register(adapter);
    }
    const simAdapter = makeFakeAdapter({
      id: 'sim-host',
      resolveDataDir: ({ homeDir }) => path.join(homeDir, '.github-task-dispatch', 'hosts', 'sim-host'),
      isOwnPluginDataDir: (candidatePath, pluginDirName) =>
        hosts.isManagedHostPluginDataDir('sim-host', candidatePath, {
          pluginDirName,
          registry: isolatedRegistry,
        }),
    });
    isolatedRegistry.register(simAdapter);

    const simDefaultDir = simAdapter.resolveDataDir({ homeDir: home });
    const unknownFutureDir = path.join(home, '.github-task-dispatch', 'hosts', 'future-host');
    assert.equal(simAdapter.isOwnPluginDataDir(simDefaultDir), true);
    assert.equal(simAdapter.isOwnPluginDataDir(path.join(home, 'github-task-dispatch-sim-host')), false);
    assert.equal(simAdapter.isOwnPluginDataDir(unknownFutureDir), false);

    for (const adapter of adapters) {
      assert.equal(
        adapter.isOwnPluginDataDir(simDefaultDir),
        false,
        `${adapter.id} must automatically reject /hosts/sim-host`
      );
      assert.equal(
        adapter.isOwnPluginDataDir(path.join(simDefaultDir, 'github-task-dispatch')),
        false,
        `${adapter.id} must automatically reject /hosts/sim-host/github-task-dispatch`
      );
      assert.equal(
        adapter.isOwnPluginDataDir(unknownFutureDir),
        false,
        `${adapter.id} must automatically reject unknown /hosts/future-host`
      );
      assert.equal(
        hosts.isSafeHostDataDir(adapter.id, path.join(home, 'github-task-dispatch-sim-host'), {
          registry: isolatedRegistry,
        }),
        false,
        `isSafeHostDataDir(${adapter.id}) must reject registered sim-host compat dir`
      );
      assert.equal(
        simAdapter.isOwnPluginDataDir(defaultDirs[adapter.id]),
        false,
        `sim-host must reject ${adapter.id} default dir`
      );
    }

    // Static guard: all 3 built-in adapters delegate to data-dir-guard.mjs without inline blacklists
    assert.equal(
      fs.existsSync(path.join(PROJECT_ROOT, 'src', 'shared', 'hosts', 'adapters', 'opencode-adapter.mjs')),
      false
    );
    for (const adapterFile of [
      'antigravity-adapter.mjs',
      'codex-adapter.mjs',
      'deepseek-harness-adapter.mjs',
    ]) {
      const src = fs.readFileSync(
        path.join(PROJECT_ROOT, 'src', 'shared', 'hosts', 'adapters', adapterFile),
        'utf8'
      );
      assert.match(src, /data-dir-guard\.mjs/, `${adapterFile} must delegate to data-dir-guard.mjs`);
      assert.equal(src.includes('.codex'), false, `${adapterFile} must not hardcode .codex blacklist`);
      assert.equal(src.includes('.dsh'), false, `${adapterFile} must not hardcode .dsh blacklist`);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. dispatcher.mjs delegation & pull-only degradation
// ---------------------------------------------------------------------------

test('dispatcher.mjs delegates cli-session hosts with quota fallback and honestly degrades pull-only hosts to pending_pane', async () => {
  // 5a. Existing Antigravity execFn + fallbackModels regression guard
  const { db, cleanup } = createTempDb();
  try {
    const cfg = normalizeConfig({ dispatchEnabled: true });
    const sub = makeSub('acme/app', { routeMode: 'ephemeral', model: 'pro', fallbackModels: ['flash'] });
    const calls = [];
    const execFn = async (bin, args) => {
      calls.push({ bin, args });
      if (args.includes('--model=pro')) {
        const err = new Error('429 RESOURCE_EXHAUSTED');
        err.stderr = '429 RESOURCE_EXHAUSTED';
        throw err;
      }
      return { stdout: '{"conversationId":"agy-new-1"}', stderr: '' };
    };
    const res = await executeDispatchTarget(db, cfg, {
      subscription: sub,
      target: { status: 'ready', slot: 'default', routeMode: 'ephemeral', isEphemeral: true, unit: 'Worker-A', model: 'pro', fallbackModels: ['flash'] },
      item: makeItem('acme/app', 42),
      eventKey: 'rule:agy:42:e1',
      execFn,
    });
    assert.equal(res.dispatched, true);
    assert.equal(res.status, 'sent');
    assert.equal(res.modelUsed, 'flash');
    assert.equal(res.conversationId, 'agy-new-1');
    assert.equal(calls.length, 2);
  } finally {
    cleanup();
  }

  // 5b. Custom cli-session host adapter works without modifying dispatcher.mjs
  const cliOut = runIsolatedNode(`
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import os from 'node:os';
    import path from 'node:path';
    import { registerHostAdapter } from './src/shared/hosts/index.mjs';
    import { normalizeConfig } from './src/shared/config.mjs';
    import { DispatchDb } from './src/shared/db.mjs';
    import { executeDispatchTarget } from './src/shared/dispatcher.mjs';

    const seen = [];
    registerHostAdapter({
      id: 'fake-cli',
      name: 'Fake CLI',
      capabilities: {
        dispatchTransport: 'cli-session',
        livenessProbe: 'none',
        uiSurface: 'external-or-none',
        lifecycleHooks: 'none',
        sidecarHost: 'managed-child',
        sidecarControl: 'external-managed',
        receiptProbe: 'none',
        replyRelay: 'none',
        sessionCleanup: 'none',
      },
      resolveDataDir: ({ homeDir }) => path.join(homeDir, '.fake-cli', 'github-task-dispatch'),
      isOwnPluginDataDir: () => false,
      getRuntimeStatus: () => ({ id: 'fake-cli', label: 'fake-cli', bin: 'fake-cli', found: true, source: 'env' }),
      getCliCommand: () => 'fake-cli dispatch',
      isActiveInEnv: () => false,
      detectSessionId: () => '',
      extractMetaConversationId: () => '',
      getUiToolMeta: () => ({}),
      getHandshakeFallbackHint: () => '',
      getDefaultView: () => '',
      getToolchainExtras: () => ({ agentapi: { bin: '', found: false, source: 'unsupported' } }),
      getConversationEnvVar: () => 'FAKE_CLI_SESSION_ID',
      createSession: async ({ model, execFn, prompt }) => {
        seen.push({ op: 'create', model, promptLen: prompt.length });
        const r = await execFn('fake-cli', ['spawn', '--model=' + model]);
        return { stdout: r.stdout, stderr: r.stderr, sessionId: 'fc-session-9' };
      },
      sendMessage: async ({ conversationId, model, execFn }) => {
        seen.push({ op: 'send', conversationId, model });
        return await execFn('fake-cli', ['send', conversationId]);
      },
    });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-disp-fake-cli-'));
    const db = new DispatchDb(path.join(dir, 'dispatch.db'));
    try {
      const cfg = normalizeConfig({ dispatchEnabled: true });
      const res = await executeDispatchTarget(db, cfg, {
        subscription: { id: 'sub:fc', repo: 'acme/app', unit: 'Worker', role: 'worker', routeMode: 'ephemeral', cooldownSec: 0, model: 'pro', fallbackModels: ['flash'] },
        target: { status: 'ready', slot: 'default', routeMode: 'ephemeral', isEphemeral: true, unit: 'Worker', model: 'pro', fallbackModels: ['flash'] },
        item: { repo: 'acme/app', number: 7, kind: 'issue', title: 'Custom CLI', state: 'open', labels: ['stage:work'] },
        eventKey: 'rule:fc:7:e1',
        execFn: async (_bin, args) => {
          if (args.includes('--model=pro')) {
            const err = new Error('rate limit 429');
            err.stderr = 'rate limit 429';
            throw err;
          }
          return { stdout: '{"conversationId":"fc-session-9"}', stderr: '' };
        },
      });
      assert.equal(res.dispatched, true);
      assert.equal(res.status, 'sent');
      assert.equal(res.modelUsed, 'flash');
      assert.equal(seen.length, 2);
      assert.equal(seen[0].op, 'create');
      assert.equal(seen[1].model, 'flash');
      console.log('OK');
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  `, { env: { GTD_HOST_ID: 'fake-cli' } });
  assert.equal(cliOut.trim(), 'OK');

  // 5c. Custom pull-only host adapter degrades pool/per-role/ephemeral to pending_pane with 0 execFn, 0 occupancy, 0 retries
  const pullOut = runIsolatedNode(`
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import os from 'node:os';
    import path from 'node:path';
    import { registerHostAdapter } from './src/shared/hosts/index.mjs';
    import { normalizeConfig } from './src/shared/config.mjs';
    import { DispatchDb } from './src/shared/db.mjs';
    import { executeDispatchTarget } from './src/shared/dispatcher.mjs';

    registerHostAdapter({
      id: 'pull-host',
      name: 'Pull Only Host',
      capabilities: {
        dispatchTransport: 'pull-only',
        livenessProbe: 'none',
        uiSurface: 'external-or-none',
        lifecycleHooks: 'none',
        sidecarHost: 'managed-child',
        sidecarControl: 'external-managed',
        receiptProbe: 'none',
        replyRelay: 'none',
        sessionCleanup: 'none',
      },
      resolveDataDir: ({ homeDir }) => path.join(homeDir, '.pull-host', 'github-task-dispatch'),
      isOwnPluginDataDir: () => false,
      getRuntimeStatus: () => ({ id: 'pull-host', label: 'pull-host', bin: '', found: false, source: 'none' }),
      getCliCommand: () => 'pull-host dispatch',
      isActiveInEnv: () => false,
      detectSessionId: () => '',
      extractMetaConversationId: () => '',
      getUiToolMeta: () => ({}),
      getHandshakeFallbackHint: () => '',
      getDefaultView: () => '',
      getToolchainExtras: () => ({ agentapi: { bin: '', found: false, source: 'unsupported' } }),
      getConversationEnvVar: () => 'PULL_HOST_SESSION_ID',
    });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-disp-pull-'));
    const db = new DispatchDb(path.join(dir, 'dispatch.db'));
    try {
      const cfg = normalizeConfig({ dispatchEnabled: true, notifyDesktop: false });
      let execCalls = 0;
      const execFn = async () => { execCalls++; return { stdout: '', stderr: '' }; };

      for (const mode of ['pool', 'per-role', 'ephemeral']) {
        const eventKey = 'rule:pull:' + mode;
        const dry = await executeDispatchTarget(db, cfg, {
          subscription: { id: 'sub:p:' + mode, repo: 'acme/app', unit: 'Worker', role: 'worker', routeMode: mode, cooldownSec: 0 },
          target: { status: 'ready', slot: 'default', routeMode: mode, isEphemeral: mode === 'ephemeral', unit: 'Worker', conversationId: 'c-1' },
          item: { repo: 'acme/app', number: 12, kind: 'issue', title: 'Pull test', state: 'open', labels: ['stage:work'] },
          eventKey,
          dryRun: true,
          execFn,
        });
        assert.equal(dry.effectiveRouteMode, 'pending_pane');
        assert.ok(String(dry.degradedReason || '').includes('pull-only'));

        const res = await executeDispatchTarget(db, cfg, {
          subscription: { id: 'sub:p:' + mode, repo: 'acme/app', unit: 'Worker', role: 'worker', routeMode: mode, cooldownSec: 0 },
          target: { status: 'ready', slot: 'default', routeMode: mode, isEphemeral: mode === 'ephemeral', unit: 'Worker', conversationId: 'c-1' },
          item: { repo: 'acme/app', number: 12, kind: 'issue', title: 'Pull test', state: 'open', labels: ['stage:work'] },
          eventKey,
          execFn,
        });
        assert.equal(res.dispatched, true);
        assert.equal(res.status, 'pending_pane');

        const log = db.getDispatchByEventKey(eventKey);
        assert.equal(log.status, 'pending_pane');
        assert.equal(log.retry_count, 0);
        assert.equal(log.next_retry_at, 0);
        assert.ok(String(log.detail || '').includes('pull-host'));
        assert.ok(String(log.detail || '').includes('pull-only'));

        const subItem = db.getSubscriptionItem('sub:p:' + mode, 'github.com|default|acme/app', 12);
        assert.equal(subItem?.pending_dispatch, 1);
      }
      assert.equal(execCalls, 0);
      assert.equal(db.listActiveOccupancy().length, 0);
      console.log('OK');
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  `, { env: { GTD_HOST_ID: 'pull-host' } });
  assert.equal(pullOut.trim(), 'OK');
});

// ---------------------------------------------------------------------------
// 6. operations.mjs & factory-init.mjs
// ---------------------------------------------------------------------------

test('operations.mjs preserves multi-host env detection and opStatus returns hostInfo + hostRuntime', async () => {
  assert.deepEqual(
    detectHostConversationFromEnv({ ANTIGRAVITY_CONVERSATION_ID: 'agy-conv' }),
    { conversationId: 'agy-conv', host: 'antigravity', envVar: 'ANTIGRAVITY_CONVERSATION_ID' }
  );
  assert.deepEqual(
    detectHostConversationFromEnv({ CLAUDE_CODE_SESSION_ID: 'cl-conv' }),
    { conversationId: 'cl-conv', host: 'claude-code', envVar: 'CLAUDE_CODE_SESSION_ID' }
  );
  assert.deepEqual(
    detectHostConversationFromEnv({ CODEX_THREAD_ID: 'cx-conv' }),
    { conversationId: 'cx-conv', host: 'codex', envVar: 'CODEX_THREAD_ID' }
  );
  assert.deepEqual(
    detectHostConversationFromEnv({ GTD_CONVERSATION_ID: 'gen-1', GTD_HOST: 'codex' }),
    { conversationId: 'gen-1', host: 'codex', envVar: 'GTD_CONVERSATION_ID' }
  );

  const { db, cleanup } = createTempDb();
  const prevGh = process.env.GITHUB_TASK_DISPATCH_GH_BIN;
  try {
    process.env.GITHUB_TASK_DISPATCH_GH_BIN = '/nonexistent/gh';
    const cfg = normalizeConfig({ dispatchEnabled: true, repos: [], subscriptions: [] });
    const status = await opStatus(db, cfg);
    assert.equal(status.hostInfo?.id, 'antigravity');
    assert.ok(status.hostInfo?.capabilities);
    assert.equal(status.hostInfo.capabilities.receiptProbe, 'none');
    assert.equal(status.hostInfo.capabilities.replyRelay, 'none');
    assert.equal(status.toolchain?.hostRuntime?.id, 'antigravity');
    assert.equal(typeof status.toolchain?.agentapi?.found, 'boolean');
  } finally {
    if (prevGh === undefined) delete process.env.GITHUB_TASK_DISPATCH_GH_BIN;
    else process.env.GITHUB_TASK_DISPATCH_GH_BIN = prevGh;
    cleanup();
  }

  // Dynamic adapter registration drives both detectHostConversationFromEnv and error hints
  const hostsMod = await import('../src/shared/hosts/index.mjs');
  const opsMod = await import('../src/shared/operations.mjs');
  const customAdapter = makeFakeAdapter({
    id: 'dyn-host',
    detectSessionId: (env = {}) => String(env.DYN_HOST_CONV_ID || '').trim(),
    getConversationEnvVar: () => 'DYN_HOST_CONV_ID',
  });
  const defaultReg = hostsMod.getDefaultHostRegistry();
  hostsMod.registerHostAdapter(customAdapter, defaultReg);
  try {
    assert.deepEqual(
      detectHostConversationFromEnv({ DYN_HOST_CONV_ID: 'dyn-conv-42' }),
      { conversationId: 'dyn-conv-42', host: 'dyn-host', envVar: 'DYN_HOST_CONV_ID' }
    );
    const { db: errDb, cleanup: errCleanup } = createTempDb();
    try {
      await assert.rejects(
        () => opsMod.opIdentifyWindow(errDb, { conversationId: '' }),
        /DYN_HOST_CONV_ID/
      );
      await assert.rejects(
        () => opsMod.opBindConversation(errDb, normalizeConfig({ repos: [], subscriptions: [] }), { subscriptionId: 'sub-1' }),
        /DYN_HOST_CONV_ID/
      );
    } finally {
      errCleanup();
    }
  } finally {
    defaultReg.adapters.delete('dyn-host');
  }
});

test('managed-sidecar.mjs hosts watchManagedSidecar and legacy codex-sidecar.mjs is removed', async () => {
  const managed = await import('../src/server/managed-sidecar.mjs');
  assert.equal(typeof managed.watchManagedSidecar, 'function');
  assert.equal(typeof managed.SIDECAR_BOOT_MS, 'number');
  assert.equal(fs.existsSync(path.join(PROJECT_ROOT, 'src', 'server', 'codex-sidecar.mjs')), false);
});

test('factory-init.mjs injects cliCommand into playbooks instead of hardcoding ~/.gemini path', () => {
  const defaultFiles = buildFactoryScaffoldFiles('acme/app');
  const defaultControl = defaultFiles.find((f) => f.relPath === 'factory/playbooks/control.md')?.content || '';
  const defaultPlanner = defaultFiles.find((f) => f.relPath === 'factory/playbooks/planner.md')?.content || '';
  assert.match(defaultControl, /~\/\.gemini\/config\/plugins\/github-task-dispatch\/bin\/dispatch\.mjs/);
  assert.match(defaultPlanner, /~\/\.gemini\/config\/plugins\/github-task-dispatch\/bin\/dispatch\.mjs/);

  const customFiles = buildFactoryScaffoldFiles('acme/app', { cliCommand: 'node /opt/custom/bin/dispatch.mjs' });
  const customControl = customFiles.find((f) => f.relPath === 'factory/playbooks/control.md')?.content || '';
  const customPlanner = customFiles.find((f) => f.relPath === 'factory/playbooks/planner.md')?.content || '';
  assert.match(customControl, /node \/opt\/custom\/bin\/dispatch\.mjs/);
  assert.match(customPlanner, /node \/opt\/custom\/bin\/dispatch\.mjs/);
  assert.equal(customControl.includes('~/.gemini/config/plugins/github-task-dispatch/bin/dispatch.mjs'), false);
  assert.equal(customPlanner.includes('~/.gemini/config/plugins/github-task-dispatch/bin/dispatch.mjs'), false);
});

// ---------------------------------------------------------------------------
// 7. MCP server stdio checks (5 tools, hostInfo, window_handshake matrix)
// ---------------------------------------------------------------------------

test('mcp-server.mjs exposes 5 tools <= 30 chars, hostInfo/hostRuntime, and preserves window_handshake matrix across hosts', async () => {
  const dataDir = makeTempDir('gtd-mcp-hosts-');
  const client = startMcpStdioClient({ dataDir });
  try {
    await client.init();
    const listRes = await client.rpc(2, 'tools/list');
    const tools = listRes.result?.tools || [];
    assert.equal(tools.length, 5);
    for (const tool of tools) {
      assert.ok(tool.name.length <= 30, `Tool "${tool.name}" exceeds 30 chars`);
      assert.ok(`mcp_github-task-dispatch_dispatch_${tool.name}`.length <= 64);
    }
    const openTool = tools.find((t) => t.name === 'open_task_dispatch');
    assert.equal(openTool?._meta?.['com.google.antigravity/ui']?.entrypoints?.length, 2);

    const stateRes = await client.rpc(3, 'tools/call', { name: 'ui_get_state', arguments: {} });
    const state = stateRes.result?.structuredContent;
    assert.equal(state?.hostInfo?.id, 'antigravity');
    assert.ok(state?.hostInfo?.capabilities);
    assert.equal(state?.hostInfo?.capabilities?.receiptProbe, 'none');
    assert.equal(state?.hostInfo?.capabilities?.replyRelay, 'none');
    assert.equal(state?.toolchain?.hostRuntime?.id, 'antigravity');
    assert.equal(typeof state?.toolchain?.agentapi?.found, 'boolean');

    // No LS env -> session:<nonce> + host: 'mcp'
    const mcpHs = await client.rpc(4, 'tools/call', {
      name: 'window_handshake',
      arguments: { action: 'identify', nonce: 'nonce_generic_1' },
    });
    assert.equal(mcpHs.result?.structuredContent?.ok, true);
    assert.equal(mcpHs.result?.structuredContent?.conversationId, 'session:nonce_generic_1');
    assert.equal(mcpHs.result?.structuredContent?.host, 'mcp');

    // _meta['com.google.antigravity/conversationId'] -> host: 'antigravity'
    const metaHs = await client.rpc(5, 'tools/call', {
      name: 'window_handshake',
      arguments: { action: 'identify', nonce: 'nonce_meta_1' },
      _meta: { 'com.google.antigravity/conversationId': 'conv-meta-1' },
    });
    assert.equal(metaHs.result?.structuredContent?.ok, true);
    assert.equal(metaHs.result?.structuredContent?.host, 'antigravity');
    assert.equal(metaHs.result?.structuredContent?.identitySource, 'meta');
  } finally {
    await client.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  // With LS env and no hook -> needsCliFallback: true
  const agyDir = makeTempDir('gtd-mcp-agy-');
  const agyClient = startMcpStdioClient({
    dataDir: agyDir,
    extraEnv: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41999', ANTIGRAVITY_CSRF_TOKEN: 'tok-test' },
  });
  try {
    await agyClient.init();
    const res = await agyClient.rpc(2, 'tools/call', {
      name: 'window_handshake',
      arguments: { action: 'identify', nonce: 'nonce_agy_miss' },
    });
    assert.equal(res.result?.structuredContent?.ok, false);
    assert.equal(res.result?.structuredContent?.needsCliFallback, true);
  } finally {
    await agyClient.close();
    fs.rmSync(agyDir, { recursive: true, force: true });
  }

  // CLAUDE_CODE_SESSION_ID / CODEX_THREAD_ID / legacy GTD_HOST
  for (const [envObj, expectedHost, expectedConv] of [
    [{ CLAUDE_CODE_SESSION_ID: 'cl-sess-1' }, 'claude-code', 'cl-sess-1'],
    [{ CODEX_THREAD_ID: 'cx-thread-1' }, 'codex', 'cx-thread-1'],
    [{ GTD_HOST: 'codex' }, 'mcp', 'session:nonce_legacy_host'],
  ]) {
    const tmp = makeTempDir('gtd-mcp-env-');
    const c = startMcpStdioClient({ dataDir: tmp, extraEnv: envObj });
    try {
      await c.init();
      const res = await c.rpc(2, 'tools/call', {
        name: 'window_handshake',
        arguments: { action: 'identify', nonce: 'nonce_legacy_host' },
      });
      assert.equal(res.result?.structuredContent?.ok, true);
      assert.equal(res.result?.structuredContent?.host, expectedHost);
      assert.equal(res.result?.structuredContent?.conversationId, expectedConv);
    } finally {
      await c.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // Non-default active host still infers host from registered adapters' _meta extractors
  const metaCrossDir = makeTempDir('gtd-mcp-crossmeta-');
  const metaCrossClient = startMcpStdioClient({
    dataDir: metaCrossDir,
    extraEnv: { GTD_HOST_ID: 'codex' },
  });
  try {
    await metaCrossClient.init();
    const res = await metaCrossClient.rpc(2, 'tools/call', {
      name: 'window_handshake',
      arguments: { action: 'identify', nonce: 'nonce_cross_meta' },
      _meta: { 'com.google.antigravity/conversationId': 'conv-cross-meta-1' },
    });
    assert.equal(res.result?.structuredContent?.ok, true);
    assert.equal(res.result?.structuredContent?.host, 'antigravity');
    assert.equal(res.result?.structuredContent?.identitySource, 'meta');
  } finally {
    await metaCrossClient.close();
    fs.rmSync(metaCrossDir, { recursive: true, force: true });
  }

  // Unknown GTD_HOST_ID exits non-zero / refuses to start silently
  const badDir = makeTempDir('gtd-mcp-badhost-');
  const badClient = startMcpStdioClient({ dataDir: badDir, extraEnv: { GTD_HOST_ID: 'unknown-host' } });
  try {
    const outcome = await Promise.race([
      badClient.exitPromise,
      badClient.rpc(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'x', version: '1' } })
        .then((res) => ({ code: res.error ? 1 : 0, stderr: badClient.getStderr(), rpc: res })),
    ]);
    assert.notEqual(outcome.code, 0, 'MCP server must reject unknown GTD_HOST_ID');
  } finally {
    await badClient.close();
    fs.rmSync(badDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 8. daemon.mjs liveness probe delegation & graceful degradation
// ---------------------------------------------------------------------------

test('createSidecarRunner skips session_dead for livenessProbe=none, respects explicit listLocalConversationsFn, and degrades on listSessions error', async () => {
  const { db, cleanup } = createTempDb();
  const cfgDir = makeTempDir('gtd-daemon-cfg-');
  const cfgPath = path.join(cfgDir, 'config.json');
  const cfg = normalizeConfig({ dispatchEnabled: false, pollIntervalSec: 60, repos: [], subscriptions: [] });
  fs.writeFileSync(cfgPath, JSON.stringify(cfg));
  const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  try {
    process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:41999';
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-should-not-probe';

    const captured = [];
    const runTickFn = async (_db, _cfg, opts) => {
      captured.push(opts.localConversations);
      return {};
    };
    const runOnce = async (runnerOpts) => {
      const idx = captured.length;
      const runner = createSidecarRunner({
        configPath: cfgPath,
        loadConfigFn: () => cfg,
        getDbFn: () => db,
        closeDbFn: () => {},
        configWatchIntervalMs: 0,
        sleepWatchIntervalMs: 0,
        runTickFn,
        unrefTimers: true,
        ...runnerOpts,
      });
      runner.start();
      await new Promise((r) => setTimeout(r, 40));
      await runner.stop();
      return captured[idx];
    };

    // 8a. livenessProbe: 'none' must NOT call hostAdapter.listSessions OR fall back to Antigravity fetchFn
    let listCalled = 0;
    let fetchCalled = 0;
    const snapA = await runOnce({
      fetchFn: async () => {
        fetchCalled++;
        return { ok: true, json: async () => ({ conversations: [{ id: 'agy-leak' }] }) };
      },
      hostAdapter: makeFakeAdapter({
        id: 'no-probe',
        capabilities: { dispatchTransport: 'pull-only', livenessProbe: 'none' },
        listSessions: async () => {
          listCalled++;
          return { available: true, sessions: [{ id: 'should-not-use' }] };
        },
      }),
    });
    assert.equal(listCalled, 0);
    assert.equal(fetchCalled, 0, 'livenessProbe=none must not fall back to Antigravity listLocalConversations');
    assert.deepEqual(snapA, []);

    // 8b. Explicit listLocalConversationsFn is still respected ({ sessions } and { conversations })
    const snapB1 = await runOnce({
      hostAdapter: makeFakeAdapter({ id: 'no-probe-2', capabilities: { dispatchTransport: 'pull-only', livenessProbe: 'none' } }),
      listLocalConversationsFn: async () => ({ sessions: [{ id: 'exp-1', runState: 'RUNNING' }] }),
    });
    assert.equal(snapB1?.[0]?.id, 'exp-1');

    const snapB2 = await runOnce({
      hostAdapter: makeFakeAdapter({ id: 'no-probe-3', capabilities: { dispatchTransport: 'pull-only', livenessProbe: 'none' } }),
      listLocalConversationsFn: async () => ({ conversations: [{ id: 'exp-2', runState: 'IDLE' }] }),
    });
    assert.equal(snapB2?.[0]?.id, 'exp-2');

    // 8c. livenessProbe: 'api' normalizes sessions and degrades to [] on throw / unavailable
    const snapC1 = await runOnce({
      hostAdapter: makeFakeAdapter({
        id: 'api-probe',
        capabilities: { dispatchTransport: 'cli-session', livenessProbe: 'api' },
        listSessions: async () => ({ available: true, sessions: [{ id: 'api-1', runState: 'IDLE' }] }),
      }),
    });
    assert.equal(snapC1?.[0]?.id, 'api-1');

    const snapC2 = await runOnce({
      hostAdapter: makeFakeAdapter({
        id: 'api-probe-err',
        capabilities: { dispatchTransport: 'cli-session', livenessProbe: 'api' },
        listSessions: async () => {
          throw new Error('LS offline');
        },
      }),
    });
    assert.deepEqual(snapC2, []);

    const snapC3 = await runOnce({
      hostAdapter: makeFakeAdapter({
        id: 'api-probe-unavail',
        capabilities: { dispatchTransport: 'cli-session', livenessProbe: 'api' },
        listSessions: async () => ({ available: false, sessions: [{ id: 'ignored' }] }),
      }),
    });
    assert.deepEqual(snapC3, []);
  } finally {
    if (prevAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
    if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
    cleanup();
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 9. UI: RepoSwitcher, RoleSettingsForm, RoleDetailSheet, App.tsx passthrough
// ---------------------------------------------------------------------------

test('UI components prioritize hostRuntime, gate cli-session options on pull-only without clearing saved routeMode, and forward hostInfo', async (t) => {
  const harness = createUiTestHarness({ t });
  const ui = await harness.loadBundle({
    exports: [
      `export { RepoSwitcher } from '@/components/RepoSwitcher';`,
      `export { RoleSettingsForm } from '@/components/RoleSettingsForm';`,
      `export { RoleDetailSheet } from '@/components/RoleDetailSheet';`,
    ],
  });

  // 9a. RepoSwitcher prefers toolchain.hostRuntime
  const modernState = makeRepoSwitcherState({
    toolchain: {
      gh: { bin: '/usr/bin/gh', found: true },
      git: { bin: '/usr/bin/git', found: true },
      agentapi: { bin: '', found: false, source: 'unsupported' },
      hostRuntime: { id: 'custom-cli', label: 'CustomCLI', bin: '/bin/custom', found: true, source: 'env' },
    },
  });
  const m1 = await harness.mount(
    (props) => ui.createElement(ui.RepoSwitcher, props),
    {
      state: modernState,
      activeRepo: 'acme/app',
      activeSubs: modernState.config.subscriptions,
      busy: false,
      onSyncNow: () => {},
    },
    { ui }
  );
  const t1 = m1.textOf();
  assert.ok(t1.includes('CustomCLI'), `Expected RepoSwitcher to render hostRuntime label, got: ${t1}`);
  assert.ok(t1.includes('可用'), `Expected RepoSwitcher to render found=true status, got: ${t1}`);
  m1.unmount();

  // 9b. RepoSwitcher falls back to neutral host-runtime placeholder when hostRuntime is absent
  const legacyState = makeRepoSwitcherState();
  const m2 = await harness.mount(
    (props) => ui.createElement(ui.RepoSwitcher, props),
    {
      state: legacyState,
      activeRepo: 'acme/app',
      activeSubs: legacyState.config.subscriptions,
      busy: false,
      onSyncNow: () => {},
    },
    { ui }
  );
  const t2 = m2.textOf();
  assert.ok(t2.includes('host-runtime'), `Expected neutral host-runtime fallback label, got: ${t2}`);
  assert.equal(t2.includes('agentapi'), false, `RepoSwitcher must not fall back to agentapi, got: ${t2}`);
  assert.equal(t2.includes('antigravity'), false, `RepoSwitcher must not fall back to antigravity, got: ${t2}`);
  assert.ok(t2.includes('可用'));
  m2.unmount();

  // 9c. RoleSettingsForm disables/warns cli-session route modes for pull-only without clearing saved 'pool'
  const saved = [];
  const pullHostInfo = {
    id: 'pull-host',
    name: 'Pull Host',
    capabilities: {
      dispatchTransport: 'pull-only',
      livenessProbe: 'none',
      uiSurface: 'external-or-none',
      lifecycleHooks: 'none',
      sidecarHost: 'managed-child',
    },
  };
  const m3 = await harness.mount(
    (props) => ui.createElement(ui.RoleSettingsForm, props),
    {
      sub: makeSub('acme/app', { routeMode: 'pool' }),
      repos: ['acme/app'],
      hostInfo: pullHostInfo,
      onSave: async (payload) => { saved.push(payload); },
      onDelete: async () => {},
    },
    { ui }
  );
  const optionButtons = m3.findAll((el) => el.tag === 'button' && el.props?.['data-value']);
  const byValue = Object.fromEntries(optionButtons.map((b) => [b.props['data-value'], b]));
  assert.equal(Boolean(byValue.pool?.props?.disabled), true, 'pool should be disabled for pull-only host');
  assert.equal(Boolean(byValue['per-role']?.props?.disabled), true, 'per-role should be disabled for pull-only host');
  assert.equal(Boolean(byValue.ephemeral?.props?.disabled), true, 'ephemeral should be disabled for pull-only host');
  assert.equal(Boolean(byValue['active-pane']?.props?.disabled), false, 'active-pane remains enabled');
  assert.equal(Boolean(byValue['notify-only']?.props?.disabled), false, 'notify-only remains enabled');
  assert.match(m3.textOf(), /pull-only|仅拉取|不支持/);

  const formEl = m3.findAll((el) => el.tag === 'form')[0];
  assert.ok(formEl, 'Expected RoleSettingsForm to render a <form>');
  m3.submitForm(formEl);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(saved[0]?.routeMode, 'pool', 'Saved historical routeMode must not be silently cleared');
  m3.unmount();

  // 9d. RoleDetailSheet forwards hostInfo to RoleSettingsForm (runtime + App.tsx passthrough)
  const m4 = await harness.mount(
    (props) => ui.createElement(ui.RoleDetailSheet, props),
    {
      sub: makeSub('acme/app', { routeMode: 'pool' }),
      repos: ['acme/app'],
      occupancies: [],
      conversationTitles: {},
      bindingWait: null,
      hostInfo: pullHostInfo,
      activeTab: 'settings',
      onTabChange: () => {},
      onClose: () => {},
      onOpenBindDialog: () => {},
      onUnbind: () => {},
      onOpenHumanChannel: () => {},
      onSaveSub: async () => {},
      onDeleteSub: async () => {},
    },
    { ui }
  );
  const sheetOptionButtons = m4.findAll((el) => el.tag === 'button' && el.props?.['data-value']);
  const sheetByValue = Object.fromEntries(sheetOptionButtons.map((b) => [b.props['data-value'], b]));
  assert.equal(Boolean(sheetByValue.pool?.props?.disabled), true, 'RoleDetailSheet must forward hostInfo to RoleSettingsForm');
  m4.unmount();

  const sheetSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'src/ui/components/RoleDetailSheet.tsx'), 'utf8');
  assert.match(sheetSrc, /hostInfo\?:/);
  const appSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'src/ui/App.tsx'), 'utf8');
  assert.match(appSrc, /hostInfo=\{state\.hostInfo\}/);
});

// ---------------------------------------------------------------------------
// 10. Thin installer descriptor & scripts/install-local.mjs --host validation
// ---------------------------------------------------------------------------

test('adapters/antigravity/adapter.json exists, all adapter.json manifests match registered adapters, and install-local.mjs rejects invalid --host before touching target dir', async () => {
  const hosts = await import('../src/shared/hosts/index.mjs');
  const manifestPath = path.join(PROJECT_ROOT, 'adapters', 'antigravity', 'adapter.json');
  assert.equal(fs.existsSync(manifestPath), true, 'Expected adapters/antigravity/adapter.json to exist');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.id, 'antigravity');
  assert.equal(manifest.sidecarHost, 'native-sidecar');
  assert.equal(manifest.defaultDataDir, '~/.gemini/antigravity/plugin_data/github-task-dispatch');
  assert.ok(typeof manifest.defaultInstallDir === 'string' && manifest.defaultInstallDir.length > 0);
  assert.ok(Array.isArray(manifest.includeItems) && manifest.includeItems.length > 0);
  assert.ok(Array.isArray(manifest.cleanDirs) && manifest.cleanDirs.length > 0);
  assert.ok(Array.isArray(manifest.executableItems) && manifest.executableItems.length > 0);

  const registeredAdapters = hosts.getHostAdapters();
  const adaptersRoot = path.join(PROJECT_ROOT, 'adapters');
  const manifestDirs = fs
    .readdirSync(adaptersRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  assert.deepEqual(
    manifestDirs,
    ['antigravity', 'codex', 'deepseek-harness'],
    'adapters/* directories must match the 3 active HostAdapters 1:1'
  );
  assert.deepEqual(
    manifestDirs,
    registeredAdapters.map((a) => a.id).sort(),
    'adapters/* directories must match registered HostAdapters 1:1'
  );
  for (const adapter of registeredAdapters) {
    const adapterManifest = JSON.parse(
      fs.readFileSync(path.join(adaptersRoot, adapter.id, 'adapter.json'), 'utf8')
    );
    assertHostAdapterManifestConsistency(adapterManifest, adapter);
  }

  const installScript = path.join(PROJECT_ROOT, 'scripts', 'install-local.mjs');
  for (const args of [['--host'], ['--host', 'unknown-host'], ['--host', 'opencode'], ['--host', '../evil']]) {
    const tmpTarget = makeTempDir('gtd-install-reject-');
    const sentinel = path.join(tmpTarget, 'sentinel.txt');
    fs.writeFileSync(sentinel, 'keep');
    try {
      let failed = false;
      let errText = '';
      try {
        execFileSync(process.execPath, [installScript, ...args], {
          cwd: PROJECT_ROOT,
          env: { ...process.env, GITHUB_TASK_DISPATCH_INSTALL_DIR: tmpTarget },
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        failed = true;
        errText = `${err?.stderr || ''}\n${err?.stdout || ''}\n${err?.message || ''}`;
      }
      assert.equal(failed, true, `Expected install-local.mjs ${args.join(' ')} to exit non-zero`);
      assert.match(errText, /(host|adapter|invalid|unknown|missing)/i);
      assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep', 'Target dir must stay untouched on invalid --host');
    } finally {
      fs.rmSync(tmpTarget, { recursive: true, force: true });
    }
  }
});

// ---------------------------------------------------------------------------
// 11. Static architecture & hygiene gates
// ---------------------------------------------------------------------------

test('static boundaries: hosts layer has zero business imports, mcp-server drops antigravity.mjs, deps=3, CLI=26, zero U+00B7', () => {
  const hostsDir = path.join(PROJECT_ROOT, 'src', 'shared', 'hosts');
  assert.equal(fs.existsSync(hostsDir), true, 'Expected src/shared/hosts directory');

  const walk = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walk(full));
      else if (entry.name.endsWith('.mjs')) out.push(full);
    }
    return out;
  };

  const forbiddenRe = /from\s+['"][^'"]*(paths\.mjs|config\.mjs|db\.mjs|operations\.mjs|channels\/)/;
  for (const file of walk(hostsDir)) {
    const content = fs.readFileSync(file, 'utf8');
    assert.equal(forbiddenRe.test(content), false, `${path.relative(PROJECT_ROOT, file)} must not import business modules`);
  }

  const serverDir = path.join(PROJECT_ROOT, 'src', 'server');
  const serverFiles = walk(serverDir);
  for (const file of serverFiles) {
    const src = fs.readFileSync(file, 'utf8');
    assert.equal(
      /from\s+['"][^'"]*antigravity\.mjs['"]/.test(src),
      false,
      `${path.relative(PROJECT_ROOT, file)} must not import src/shared/antigravity.mjs directly`
    );
  }
  const zRecordCalls = serverFiles.flatMap((file) => {
    const src = fs.readFileSync(file, 'utf8');
    return Array.from(src.matchAll(/z\.record\(/g)).map((m) => src.slice(m.index, m.index + 40));
  });
  assert.ok(zRecordCalls.length >= 5, `Expected at least 5 z.record calls in src/server, got ${zRecordCalls.length}`);
  for (const call of zRecordCalls) {
    assert.match(call, /^z\.record\(z\.string\(\),\s*z\./, `z.record must use two-argument form: ${call}`);
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(
    Object.keys(pkg.dependencies || {}).sort(),
    ['@modelcontextprotocol/ext-apps', '@modelcontextprotocol/sdk', 'zod']
  );

  assert.equal(CLI_COMMANDS.length, 55);
  assert.equal(CLI_COMMANDS.includes('control init'), true);

  // Zero U+00B7 in src/ and new test files
  const middleDot = '\u00b7';
  const scanFiles = [
    path.join(PROJECT_ROOT, 'test', 'helpers', 'host-contract.mjs'),
    path.join(PROJECT_ROOT, 'test', 'hosts-adapter.test.mjs'),
  ];
  const walkAll = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkAll(full);
      else if (/\.(mjs|js|ts|tsx|css|html|json|md)$/.test(entry.name)) scanFiles.push(full);
    }
  };
  walkAll(path.join(PROJECT_ROOT, 'src'));
  const adaptersDir = path.join(PROJECT_ROOT, 'adapters');
  if (fs.existsSync(adaptersDir)) walkAll(adaptersDir);
  for (const file of scanFiles) {
    const txt = fs.readFileSync(file, 'utf8');
    assert.equal(txt.includes(middleDot), false, `${path.relative(PROJECT_ROOT, file)} must not contain U+00B7`);
  }
});

test('antigravityAdapter.createSession isolates parent env, injects target projectId, sets cwd, and handshake/CLI persist hostProjectId', async () => {
  const { antigravityAdapter } = await import('../src/shared/hosts/adapters/antigravity-adapter.mjs');
  const { bindConversation, loadConfig, saveConfig, upsertRepo } = await import('../src/shared/config.mjs');
  const { opBindConversation, opIdentifyWindow, resolveHostProjectId } = await import('../src/shared/operations/session.mjs');
  const { runCli } = await import('../src/cli/run-cli.mjs');

  assert.equal(antigravityAdapter.detectProjectId({ ANTIGRAVITY_PROJECT_ID: '  proj-xyz  ' }), 'proj-xyz');
  assert.equal(antigravityAdapter.detectProjectId({}), '');

  const repoDir = makeTempDir('gtd-agy-repo-');
  const prevParentProj = process.env.ANTIGRAVITY_PROJECT_ID;
  const prevParentConv = process.env.ANTIGRAVITY_CONVERSATION_ID;
  process.env.ANTIGRAVITY_PROJECT_ID = 'proj-parent-should-not-leak';
  process.env.ANTIGRAVITY_CONVERSATION_ID = 'conv-parent-should-not-leak';

  try {
    const parentEnvSnapshot = {
      PATH: process.env.PATH || '',
      ANTIGRAVITY_CONVERSATION_ID: 'conv-parent-1',
      ANTIGRAVITY_ROOT_CONVERSATION_ID: 'conv-root-1',
      ANTIGRAVITY_SOURCE_METADATA: '{"parent":"meta"}',
      ANTIGRAVITY_TRAJECTORY_ID: 'traj-1',
      ANTIGRAVITY_PROJECT_ID: 'proj-sidecar-default',
      CUSTOM_KEEP_VAR: 'keep-me',
    };

    const calls = [];
    await antigravityAdapter.createSession({
      prompt: 'Work on #116',
      model: 'pro',
      title: '[Worker-A] yuec/github-task-dispatch#116',
      repoPath: repoDir,
      projectId: 'proj-target-116',
      env: parentEnvSnapshot,
      execFn: async (bin, args, opts) => {
        calls.push({ bin, args, opts });
        return { stdout: JSON.stringify({ conversationId: 'conv-new-1' }), stderr: '' };
      },
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.cwd, repoDir);
    assert.equal(calls[0].opts.env.ANTIGRAVITY_PROJECT_ID, 'proj-target-116');
    assert.equal(calls[0].opts.env.CUSTOM_KEEP_VAR, 'keep-me');
    for (const strippedKey of [
      'ANTIGRAVITY_CONVERSATION_ID',
      'ANTIGRAVITY_ROOT_CONVERSATION_ID',
      'ANTIGRAVITY_SOURCE_METADATA',
      'ANTIGRAVITY_TRAJECTORY_ID',
    ]) {
      assert.equal(calls[0].opts.env[strippedKey], undefined, `${strippedKey} must be stripped`);
    }
    // Never mutate parent process.env or input env snapshot
    assert.equal(process.env.ANTIGRAVITY_PROJECT_ID, 'proj-parent-should-not-leak');
    assert.equal(process.env.ANTIGRAVITY_CONVERSATION_ID, 'conv-parent-should-not-leak');
    assert.equal(parentEnvSnapshot.ANTIGRAVITY_PROJECT_ID, 'proj-sidecar-default');
    assert.equal(parentEnvSnapshot.ANTIGRAVITY_CONVERSATION_ID, 'conv-parent-1');

    // Without projectId, parent ANTIGRAVITY_PROJECT_ID must not pass through; non-existent repoPath omits cwd
    await antigravityAdapter.createSession({
      prompt: 'No project id',
      repoPath: path.join(repoDir, 'does-not-exist'),
      env: parentEnvSnapshot,
      execFn: async (bin, args, opts) => {
        calls.push({ bin, args, opts });
        return { stdout: JSON.stringify({ conversationId: 'conv-new-2' }), stderr: '' };
      },
    });
    assert.equal(calls[1].opts.cwd, undefined);
    assert.equal(calls[1].opts.env.ANTIGRAVITY_PROJECT_ID, undefined);
    assert.equal(calls[1].opts.env.ANTIGRAVITY_CONVERSATION_ID, undefined);

    // Config & bindConversation & handshake/CLI persistence of hostProjectId
    let cfg = normalizeConfig({
      repos: [{ repo: 'acme/app', localPath: repoDir, hostProjectId: '  proj-initial  ', enabled: true }],
      subscriptions: [
        {
          id: 'sub:acme__app:control',
          repo: 'acme/app',
          unit: 'Control',
          role: 'control',
          routeMode: 'per-role',
        },
      ],
    });
    assert.equal(cfg.repos[0].hostProjectId, 'proj-initial');

    cfg = upsertRepo(cfg, { repo: 'acme/app', alias: 'app-renamed' }).config;
    assert.equal(cfg.repos[0].hostProjectId, 'proj-initial');

    const boundCfg = bindConversation(cfg, {
      subscriptionId: 'sub:acme__app:control',
      conversationId: 'conv-bind-1',
      hostProjectId: 'proj-from-bind',
    }).config;
    assert.equal(boundCfg.repos[0].hostProjectId, 'proj-from-bind');

    // resolveHostProjectId prefers listSessions() for matching conversationId over mismatched env projectId
    const resolvedFromLs = await resolveHostProjectId({
      hostAdapter: antigravityAdapter,
      conversationId: 'conv-target-2',
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41234',
        ANTIGRAVITY_CSRF_TOKEN: 'tok',
        ANTIGRAVITY_CONVERSATION_ID: 'conv-other',
        ANTIGRAVITY_PROJECT_ID: 'proj-other',
      },
      fetchFn: async () => ({
        ok: true,
        json: async () => ({
          conversations: [
            { id: 'conv-other', metadata: { projectId: 'proj-other' } },
            { id: 'conv-target-2', metadata: { projectId: 'proj-exact-from-ls' } },
          ],
        }),
      }),
    });
    assert.equal(resolvedFromLs, 'proj-exact-from-ls');

    // Regression: when listSessions() hits conversationId with empty projectId, do not fall back to env projectId
    const resolvedEmptyFromLs = await resolveHostProjectId({
      hostAdapter: antigravityAdapter,
      conversationId: 'conv-ungrouped-1',
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41234',
        ANTIGRAVITY_CSRF_TOKEN: 'tok',
        ANTIGRAVITY_CONVERSATION_ID: 'conv-ungrouped-1',
        ANTIGRAVITY_PROJECT_ID: 'proj-sidecar-default',
      },
      fetchFn: async () => ({
        ok: true,
        json: async () => ({
          conversations: [{ id: 'conv-ungrouped-1', metadata: { projectId: '' } }],
        }),
      }),
    });
    assert.equal(resolvedEmptyFromLs, '');

    // Regression: when conversationId is non-empty and env lacks matching ANTIGRAVITY_CONVERSATION_ID,
    // never fall back to host env ANTIGRAVITY_PROJECT_ID (whether listSessions is unavailable or misses convId)
    const resolvedWhenLsUnavailable = await resolveHostProjectId({
      hostAdapter: antigravityAdapter,
      conversationId: 'conv-target-3',
      env: {
        ANTIGRAVITY_PROJECT_ID: 'proj-sidecar-default',
      },
    });
    assert.equal(resolvedWhenLsUnavailable, '');

    const resolvedWhenLsMissesConv = await resolveHostProjectId({
      hostAdapter: antigravityAdapter,
      conversationId: 'conv-target-4',
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41234',
        ANTIGRAVITY_CSRF_TOKEN: 'tok',
        ANTIGRAVITY_PROJECT_ID: 'proj-sidecar-default',
      },
      fetchFn: async () => ({
        ok: true,
        json: async () => ({
          conversations: [{ id: 'conv-other', metadata: { projectId: 'proj-other' } }],
        }),
      }),
    });
    assert.equal(resolvedWhenLsMissesConv, '');

    // opBindConversation, opIdentifyWindow, and CLI repo upsert --project-id / --clear-project-id
    const { db, dir: dataDir, cleanup } = createTempDb();
    const { closeSharedDb } = await import('../src/shared/db.mjs');
    const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dataDir;
    try {
      const cfgPath = path.join(dataDir, 'config.json');
      saveConfig(cfg, cfgPath);

      await opBindConversation(db, cfg, {
        subscriptionId: 'sub:acme__app:control',
        conversationId: 'conv-cli-bind-1',
        host: 'antigravity',
        env: { ANTIGRAVITY_CONVERSATION_ID: 'conv-cli-bind-1', ANTIGRAVITY_PROJECT_ID: 'proj-env-bind-1' },
        configPath: cfgPath,
      });
      assert.equal(loadConfig(cfgPath).repos[0].hostProjectId, 'proj-env-bind-1');

      // Explicit unbind before binding a different conversationId on per-role Control
      await opBindConversation(db, loadConfig(cfgPath), {
        subscriptionId: 'sub:acme__app:control',
        windowMode: 'unbind',
        host: 'antigravity',
        livenessProbe: 'none',
        configPath: cfgPath,
      });
      // Regression: opBindConversation with non-empty conversationId and missing ANTIGRAVITY_CONVERSATION_ID
      // must NOT overwrite existing repo.hostProjectId with host default ANTIGRAVITY_PROJECT_ID
      await opBindConversation(db, loadConfig(cfgPath), {
        subscriptionId: 'sub:acme__app:control',
        conversationId: 'conv-cli-bind-2',
        host: 'antigravity',
        env: { ANTIGRAVITY_PROJECT_ID: 'proj-sidecar-default-should-not-overwrite' },
        configPath: cfgPath,
      });
      assert.equal(loadConfig(cfgPath).repos[0].hostProjectId, 'proj-env-bind-1');

      const gitRepoDir = path.join(repoDir, 'git-ws');
      fs.mkdirSync(gitRepoDir, { recursive: true });
      execFileSync('git', ['init'], { cwd: gitRepoDir, stdio: 'ignore' });
      execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/app.git'], {
        cwd: gitRepoDir,
        stdio: 'ignore',
      });

      // Regression: opIdentifyWindow without matching ANTIGRAVITY_CONVERSATION_ID must NOT overwrite hostProjectId
      await opIdentifyWindow(db, {
        conversationId: 'conv-id-win-no-env-conv',
        workspacePath: gitRepoDir,
        host: 'antigravity',
        env: { ANTIGRAVITY_PROJECT_ID: 'proj-sidecar-default-should-not-overwrite' },
        configPath: cfgPath,
      });
      assert.equal(loadConfig(cfgPath).repos[0].hostProjectId, 'proj-env-bind-1');

      await opIdentifyWindow(db, {
        conversationId: 'conv-id-win-1',
        workspacePath: gitRepoDir,
        host: 'antigravity',
        env: { ANTIGRAVITY_CONVERSATION_ID: 'conv-id-win-1', ANTIGRAVITY_PROJECT_ID: 'proj-env-identify-2' },
        configPath: cfgPath,
      });
      assert.equal(loadConfig(cfgPath).repos[0].hostProjectId, 'proj-env-identify-2');

      // Explicit unbind before testing MCP window_handshake bind on per-role Control
      await opBindConversation(db, loadConfig(cfgPath), {
        subscriptionId: 'sub:acme__app:control',
        windowMode: 'unbind',
        host: 'antigravity',
        livenessProbe: 'none',
        configPath: cfgPath,
      });

      // MCP window_handshake handler smoke test:
      // 1) _meta convId without matching env ANTIGRAVITY_CONVERSATION_ID must NOT pollute repo.hostProjectId
      // 2) matching env ANTIGRAVITY_CONVERSATION_ID + ANTIGRAVITY_PROJECT_ID persists repo.hostProjectId
      const mcpClientMismatch = startMcpStdioClient({
        dataDir,
        extraEnv: {
          ANTIGRAVITY_PROJECT_ID: 'proj-mcp-default-should-not-pollute',
        },
      });
      try {
        await mcpClientMismatch.init();
        const hsMismatch = await mcpClientMismatch.rpc(2, 'tools/call', {
          name: 'window_handshake',
          arguments: {
            action: 'bind',
            subscriptionId: 'sub:acme__app:control',
            workspacePath: gitRepoDir,
          },
          _meta: { 'com.google.antigravity/conversationId': 'conv-mcp-meta-1' },
        });
        assert.equal(hsMismatch.result?.structuredContent?.ok, true);
        assert.equal(loadConfig(cfgPath).repos[0].hostProjectId, 'proj-env-identify-2');
      } finally {
        await mcpClientMismatch.close();
      }

      const mcpClientMatch = startMcpStdioClient({
        dataDir,
        extraEnv: {
          ANTIGRAVITY_CONVERSATION_ID: 'conv-mcp-match-1',
          ANTIGRAVITY_PROJECT_ID: 'proj-mcp-exact-4',
        },
      });
      try {
        await mcpClientMatch.init();
        const hsMatch = await mcpClientMatch.rpc(2, 'tools/call', {
          name: 'window_handshake',
          arguments: {
            action: 'identify',
            workspacePath: gitRepoDir,
          },
        });
        assert.equal(hsMatch.result?.structuredContent?.ok, true);
        assert.equal(hsMatch.result?.structuredContent?.hostProjectId, 'proj-mcp-exact-4');
        assert.equal(loadConfig(cfgPath).repos[0].hostProjectId, 'proj-mcp-exact-4');
      } finally {
        await mcpClientMatch.close();
      }

      await runCli(
        ['repo', 'upsert', '--repo', 'acme/app', '--project-id', 'proj-cli-explicit-3'],
        { configPath: cfgPath }
      );
      assert.equal(loadConfig(cfgPath).repos[0].hostProjectId, 'proj-cli-explicit-3');

      await runCli(
        ['repo', 'upsert', '--repo', 'acme/app', '--clear-project-id'],
        { configPath: cfgPath }
      );
      assert.equal(loadConfig(cfgPath).repos[0].hostProjectId, '');
    } finally {
      closeSharedDb();
      if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
      else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
      cleanup();
    }
  } finally {
    if (prevParentProj === undefined) delete process.env.ANTIGRAVITY_PROJECT_ID;
    else process.env.ANTIGRAVITY_PROJECT_ID = prevParentProj;
    if (prevParentConv === undefined) delete process.env.ANTIGRAVITY_CONVERSATION_ID;
    else process.env.ANTIGRAVITY_CONVERSATION_ID = prevParentConv;
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('workspace-hook, MCP explicit projectId without LS env, and Sidecar Tick exact hostProjectId backfill', async () => {
  const { antigravityAdapter } = await import('../src/shared/hosts/adapters/antigravity-adapter.mjs');
  const { executeWorkspaceHook } = await import('../scripts/workspace-hook.mjs');
  const { loadConfig, saveConfig } = await import('../src/shared/config.mjs');
  const { runTickOnce } = await import('../src/shared/orchestrator.mjs');
  const { createSidecarRunner } = await import('../src/sidecar/daemon.mjs');
  const { closeSharedDb } = await import('../src/shared/db.mjs');

  const tmpRoot = makeTempDir('gtd-projid-e2e-');
  const repoADir = path.join(tmpRoot, 'repo-a');
  const repoBDir = path.join(tmpRoot, 'repo-b');
  const repoCDir = path.join(tmpRoot, 'repo-c');
  for (const [dir, slug] of [
    [repoADir, 'acme/repo-a'],
    [repoBDir, 'acme/repo-b'],
    [repoCDir, 'acme/repo-c'],
  ]) {
    fs.mkdirSync(dir, { recursive: true });
    execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['remote', 'add', 'origin', `https://github.com/${slug}.git`], {
      cwd: dir,
      stdio: 'ignore',
    });
  }

  const { db, dir: dataDir, cleanup } = createTempDb();
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dataDir;

  try {
    // 1. workspace-hook.mjs PreToolUse injects projectId for direct window_handshake and call_mcp_tool
    const directPayloadRes = await executeWorkspaceHook({
      rawStdin: JSON.stringify({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-hook-p1',
        projectId: 'proj-from-payload',
        workspacePaths: [repoADir],
        toolCall: {
          name: 'mcp_github-task-dispatch_dispatch_window_handshake',
          args: { action: 'identify', nonce: 'pane_p1' },
        },
      }),
      fallbackCwd: repoADir,
      db,
      env: { ANTIGRAVITY_PROJECT_ID: 'proj-from-env-fallback' },
    });
    assert.deepEqual(directPayloadRes.hookOutput, {
      decision: 'allow',
      overwrite: {
        conversationId: 'conv-hook-p1',
        workspacePath: repoADir,
        projectId: 'proj-from-payload',
      },
    });

    const lazyEnvRes = await executeWorkspaceHook({
      rawStdin: JSON.stringify({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-hook-p2',
        workspacePaths: [repoADir],
        toolCall: {
          name: 'call_mcp_tool',
          args: {
            ServerName: 'github-task-dispatch_dispatch',
            ToolName: 'window_handshake',
            Arguments: { action: 'bind', subscriptionId: 'sub:acme__repo-a:control' },
          },
        },
      }),
      fallbackCwd: repoADir,
      db,
      env: { ANTIGRAVITY_PROJECT_ID: 'proj-from-env-fallback' },
    });
    assert.deepEqual(lazyEnvRes.hookOutput, {
      decision: 'allow',
      overwrite: {
        Arguments: {
          action: 'bind',
          subscriptionId: 'sub:acme__repo-a:control',
          conversationId: 'conv-hook-p2',
          workspacePath: repoADir,
          projectId: 'proj-from-env-fallback',
        },
      },
    });

    // open_task_dispatch must NOT receive projectId overwrite
    const openToolRes = await executeWorkspaceHook({
      rawStdin: JSON.stringify({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-hook-p3',
        projectId: 'proj-open-skip',
        workspacePaths: [repoADir],
        toolCall: {
          name: 'mcp_github-task-dispatch_dispatch_open_task_dispatch',
          args: {},
        },
      }),
      fallbackCwd: repoADir,
      db,
      env: {},
    });
    assert.deepEqual(openToolRes.hookOutput, {
      decision: 'allow',
      overwrite: {
        conversationId: 'conv-hook-p3',
        workspacePath: repoADir,
      },
    });

    // 2. MCP subprocess WITHOUT ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN / ANTIGRAVITY_PROJECT_ID
    //    persists repo.hostProjectId when explicit projectId is passed to window_handshake
    const cfgPath = path.join(dataDir, 'config.json');
    saveConfig(
      normalizeConfig({
        dispatchEnabled: false,
        repos: [
          { repo: 'acme/repo-a', localPath: repoADir, enabled: true, hostProjectId: '' },
          { repo: 'acme/repo-b', localPath: repoBDir, enabled: true, hostProjectId: '' },
          { repo: 'acme/repo-c', localPath: repoCDir, enabled: true, hostProjectId: 'proj-c-existing' },
        ],
        subscriptions: [
          {
            id: 'sub:acme__repo-a:control',
            repo: 'acme/repo-a',
            unit: 'Control-A',
            role: 'control',
            routeMode: 'per-role',
            conversationId: '',
          },
          {
            id: 'sub:acme__repo-b:worker-pool',
            repo: 'acme/repo-b',
            unit: 'Worker',
            role: 'worker',
            routeMode: 'pool',
            poolMembers: [
              { memberId: 'worker-ephemeral', unit: 'Worker-E', windowMode: 'ephemeral', conversationId: 'conv-ephem-ignored' },
              { memberId: 'worker-bound', unit: 'Worker-B', windowMode: 'bound', conversationId: 'conv-b-bound-1' },
            ],
          },
          {
            id: 'sub:acme__repo-c:control',
            repo: 'acme/repo-c',
            unit: 'Control-C',
            role: 'control',
            routeMode: 'per-role',
            conversationId: 'conv-c-bound-1',
          },
        ],
      }),
      cfgPath
    );

    const mcpNoLsClient = startMcpStdioClient({
      dataDir,
      extraEnv: {
        ANTIGRAVITY_LS_ADDRESS: '',
        ANTIGRAVITY_CSRF_TOKEN: '',
        ANTIGRAVITY_PROJECT_ID: '',
        ANTIGRAVITY_CONVERSATION_ID: '',
      },
    });
    try {
      await mcpNoLsClient.init();
      const idRes = await mcpNoLsClient.rpc(2, 'tools/call', {
        name: 'window_handshake',
        arguments: {
          action: 'identify',
          conversationId: 'conv-mcp-nols-1',
          workspacePath: repoADir,
          projectId: 'proj-mcp-explicit-id-1',
          host: 'antigravity',
        },
      });
      assert.equal(idRes.result?.structuredContent?.ok, true);
      assert.equal(idRes.result?.structuredContent?.hostProjectId, 'proj-mcp-explicit-id-1');
      assert.equal(
        loadConfig(cfgPath).repos.find((r) => r.repo === 'acme/repo-a')?.hostProjectId,
        'proj-mcp-explicit-id-1'
      );

      const bindRes = await mcpNoLsClient.rpc(3, 'tools/call', {
        name: 'window_handshake',
        arguments: {
          action: 'bind',
          subscriptionId: 'sub:acme__repo-a:control',
          conversationId: 'conv-mcp-nols-2',
          workspacePath: repoADir,
          projectId: 'proj-mcp-explicit-bind-2',
          host: 'antigravity',
        },
      });
      assert.equal(bindRes.result?.structuredContent?.ok, true);
      assert.equal(bindRes.result?.structuredContent?.hostProjectId, 'proj-mcp-explicit-bind-2');
      assert.equal(
        loadConfig(cfgPath).repos.find((r) => r.repo === 'acme/repo-a')?.hostProjectId,
        'proj-mcp-explicit-bind-2'
      );
      // Other repos untouched
      assert.equal(loadConfig(cfgPath).repos.find((r) => r.repo === 'acme/repo-b')?.hostProjectId, '');
      assert.equal(
        loadConfig(cfgPath).repos.find((r) => r.repo === 'acme/repo-c')?.hostProjectId,
        'proj-c-existing'
      );
    } finally {
      await mcpNoLsClient.close();
    }

    // 3. Sidecar Tick (runTickOnce) backfills repo.hostProjectId strictly by exact bound conversationId:
    //    - Reset repo-a hostProjectId='', keep conv-mcp-nols-2 bound on Control-A
    //    - repo-b bound pool member conv-b-bound-1 matches LS session -> backfilled to proj-b-exact
    //    - repo-c already has proj-c-existing -> MUST NOT be overwritten even if LS session has proj-c-other
    //    - Sidecar env ANTIGRAVITY_PROJECT_ID='proj-sidecar-poison' MUST NEVER leak into unmatched repo-d
    const repoDDir = path.join(tmpRoot, 'repo-d');
    fs.mkdirSync(repoDDir, { recursive: true });
    const cfgForTick = normalizeConfig({
      dispatchEnabled: false,
      repos: [
        { repo: 'acme/repo-a', localPath: repoADir, enabled: true, hostProjectId: '' },
        { repo: 'acme/repo-b', localPath: repoBDir, enabled: true, hostProjectId: '' },
        { repo: 'acme/repo-c', localPath: repoCDir, enabled: true, hostProjectId: 'proj-c-existing' },
        { repo: 'acme/repo-d', localPath: repoDDir, enabled: true, hostProjectId: '' },
      ],
      subscriptions: [
        {
          id: 'sub:acme__repo-a:control',
          repo: 'acme/repo-a',
          unit: 'Control-A',
          role: 'control',
          routeMode: 'per-role',
          conversationId: 'conv-mcp-nols-2',
        },
        {
          id: 'sub:acme__repo-b:worker-pool',
          repo: 'acme/repo-b',
          unit: 'Worker',
          role: 'worker',
          routeMode: 'pool',
          poolMembers: [
            { memberId: 'worker-e', unit: 'Worker-E', windowMode: 'ephemeral', conversationId: 'conv-ephem-should-ignore' },
            { memberId: 'worker-b', unit: 'Worker-B', windowMode: 'bound', conversationId: 'conv-b-bound-1' },
          ],
        },
        {
          id: 'sub:acme__repo-c:control',
          repo: 'acme/repo-c',
          unit: 'Control-C',
          role: 'control',
          routeMode: 'per-role',
          conversationId: 'conv-c-bound-1',
        },
        {
          id: 'sub:acme__repo-d:control',
          repo: 'acme/repo-d',
          unit: 'Control-D',
          role: 'control',
          routeMode: 'per-role',
          conversationId: 'conv-d-missing-from-ls',
        },
      ],
    });
    saveConfig(cfgForTick, cfgPath);

    let listSessionsCalls = 0;
    const mockListFetch = async () => {
      listSessionsCalls += 1;
      return {
        ok: true,
        json: async () => ({
          conversations: [
            { id: 'conv-mcp-nols-2', metadata: { projectId: 'proj-a-backfilled' } },
            { id: 'conv-ephem-should-ignore', metadata: { projectId: 'proj-ephem-poison' } },
            { id: 'conv-b-bound-1', metadata: { projectId: 'proj-b-backfilled' } },
            { id: 'conv-c-bound-1', metadata: { projectId: 'proj-c-should-not-overwrite' } },
            { id: 'conv-unrelated-other', metadata: { projectId: 'proj-unrelated-poison' } },
          ],
        }),
      };
    };

    const tickRes = await runTickOnce(db, cfgForTick, {
      skipSync: true,
      skipProjectSync: true,
      includeChannels: false,
      configPath: cfgPath,
      fetchFn: mockListFetch,
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41234',
        ANTIGRAVITY_CSRF_TOKEN: 'tok-tick-1',
        ANTIGRAVITY_PROJECT_ID: 'proj-sidecar-poison',
      },
    });
    assert.equal(listSessionsCalls, 1, 'runTickOnce must query listSessions at most once across multiple repos');
    assert.equal(tickRes.backfilledHostProjectIds.length, 2);
    const cfgAfterTick = loadConfig(cfgPath);
    assert.equal(cfgAfterTick.repos.find((r) => r.repo === 'acme/repo-a')?.hostProjectId, 'proj-a-backfilled');
    assert.equal(cfgAfterTick.repos.find((r) => r.repo === 'acme/repo-b')?.hostProjectId, 'proj-b-backfilled');
    assert.equal(cfgAfterTick.repos.find((r) => r.repo === 'acme/repo-c')?.hostProjectId, 'proj-c-existing');
    assert.equal(cfgAfterTick.repos.find((r) => r.repo === 'acme/repo-d')?.hostProjectId, '');

    // When localConversations snapshot is already provided (as in createSidecarRunner), ZERO extra listSessions calls occur
    saveConfig(cfgForTick, cfgPath);
    listSessionsCalls = 0;
    const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
    const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    const prevProj = process.env.ANTIGRAVITY_PROJECT_ID;
    process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:41234';
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'tok-daemon-1';
    process.env.ANTIGRAVITY_PROJECT_ID = 'proj-sidecar-env-poison';
    try {
      const runner = createSidecarRunner({
        configPath: cfgPath,
        loadConfigFn: () => loadConfig(cfgPath),
        getDbFn: () => db,
        closeDbFn: () => {},
        configWatchIntervalMs: 0,
        sleepWatchIntervalMs: 0,
        fetchFn: mockListFetch,
        hostAdapter: antigravityAdapter,
        runTickFn: (d, c, opts) =>
          runTickOnce(d, c, {
            ...opts,
            skipSync: true,
            skipProjectSync: true,
            includeChannels: false,
          }),
        unrefTimers: true,
      });
      runner.start();
      await new Promise((r) => setTimeout(r, 60));
      await runner.stop();
      assert.equal(listSessionsCalls, 1, 'createSidecarRunner + runTickOnce must reuse single listSessions snapshot per tick');
      const cfgAfterDaemon = loadConfig(cfgPath);
      assert.equal(cfgAfterDaemon.repos.find((r) => r.repo === 'acme/repo-a')?.hostProjectId, 'proj-a-backfilled');
      assert.equal(cfgAfterDaemon.repos.find((r) => r.repo === 'acme/repo-b')?.hostProjectId, 'proj-b-backfilled');
      assert.equal(cfgAfterDaemon.repos.find((r) => r.repo === 'acme/repo-c')?.hostProjectId, 'proj-c-existing');
      assert.equal(cfgAfterDaemon.repos.find((r) => r.repo === 'acme/repo-d')?.hostProjectId, '');
    } finally {
      if (prevAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
      else process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
      if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
      else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
      if (prevProj === undefined) delete process.env.ANTIGRAVITY_PROJECT_ID;
      else process.env.ANTIGRAVITY_PROJECT_ID = prevProj;
    }
  } finally {
    closeSharedDb();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    cleanup();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('antigravityAdapter getSessionStatus, archiveSession, and deleteSession cover success, 404 idempotency, busy, and unavailable states', async () => {
  const { antigravityAdapter } = await import('../src/shared/hosts/adapters/antigravity-adapter.mjs');
  const lsEnv = {
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41999',
    ANTIGRAVITY_CSRF_TOKEN: 'csrf-cleanup-test',
  };

  // Missing LS env -> error (never fake success)
  assert.deepEqual(
    await antigravityAdapter.archiveSession({ sessionId: 'conv-1', env: {}, fetchFn: async () => ({ ok: true }) }),
    { ok: false, status: 'error', error: 'Antigravity Language Server is unavailable' }
  );
  assert.deepEqual(
    await antigravityAdapter.deleteSession({ sessionId: '', env: lsEnv, fetchFn: async () => ({ ok: true }) }),
    { ok: false, status: 'error', error: 'Missing sessionId' }
  );

  // getSessionStatus -> running / archived / idle / 404
  const seenCalls = [];
  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    seenCalls.push({ url, headers: init.headers, body });
    if (url.endsWith('/GetConversation')) {
      if (body.conversationId === 'conv-running') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ conversation: { id: 'conv-running', state: { runState: 'RUN_STATE_RUNNING' } } }),
        };
      }
      if (body.conversationId === 'conv-running-archived') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ conversation: { id: 'conv-running-archived', annotations: { archived: true }, state: { runState: 'RUN_STATE_RUNNING' } } }),
        };
      }
      if (body.conversationId === 'conv-archived') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ conversation: { id: 'conv-archived', annotations: { archived: true }, state: { runState: 'RUN_STATE_IDLE' } } }),
        };
      }
      if (body.conversationId === 'conv-missing') {
        return { ok: false, status: 404, text: async () => JSON.stringify({ code: 'not_found', message: 'conversation not found' }) };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ conversation: { id: body.conversationId, state: { runState: 'RUN_STATE_IDLE' } } }),
      };
    }
    if (url.endsWith('/UpdateConversation')) {
      if (body.conversationId === 'conv-missing') {
        return { ok: false, status: 404, text: async () => JSON.stringify({ code: 'not_found', message: 'not found' }) };
      }
      if (body.conversationId === 'conv-busy') {
        return { ok: false, status: 409, text: async () => JSON.stringify({ code: 'failed_precondition', message: 'subagent still running' }) };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    }
    if (url.endsWith('/DeleteConversation')) {
      if (body.conversationId === 'conv-missing') {
        return { ok: false, status: 404, text: async () => JSON.stringify({ code: 'not_found', message: 'not found' }) };
      }
      if (body.conversationId === 'conv-busy') {
        return { ok: false, status: 409, text: async () => JSON.stringify({ code: 'aborted', message: 'conversation active' }) };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    }
    return { ok: false, status: 500, text: async () => 'unexpected' };
  };

  assert.deepEqual(
    await antigravityAdapter.getSessionStatus({ sessionId: 'conv-running', env: lsEnv, fetchFn: mockFetch }),
    { ok: true, status: 'busy', runState: 'RUN_STATE_RUNNING', archived: false }
  );
  assert.deepEqual(
    await antigravityAdapter.getSessionStatus({ sessionId: 'conv-running-archived', env: lsEnv, fetchFn: mockFetch }),
    { ok: true, status: 'busy', runState: 'RUN_STATE_RUNNING', archived: true }
  );
  assert.deepEqual(
    await antigravityAdapter.getSessionStatus({ sessionId: 'conv-archived', env: lsEnv, fetchFn: mockFetch }),
    { ok: true, status: 'archived', runState: 'RUN_STATE_IDLE', archived: true }
  );
  assert.deepEqual(
    await antigravityAdapter.getSessionStatus({ sessionId: 'conv-idle', env: lsEnv, fetchFn: mockFetch }),
    { ok: true, status: 'idle', runState: 'RUN_STATE_IDLE', archived: false }
  );
  assert.deepEqual(
    await antigravityAdapter.getSessionStatus({ sessionId: 'conv-missing', env: lsEnv, fetchFn: mockFetch }),
    { ok: true, status: 'not_found' }
  );

  // archiveSession & deleteSession
  assert.deepEqual(
    await antigravityAdapter.archiveSession({ sessionId: 'conv-idle', env: lsEnv, fetchFn: mockFetch }),
    { ok: true, status: 'archived' }
  );
  assert.deepEqual(
    await antigravityAdapter.archiveSession({ sessionId: 'conv-missing', env: lsEnv, fetchFn: mockFetch }),
    { ok: true, status: 'not_found' }
  );
  const busyArchive = await antigravityAdapter.archiveSession({ sessionId: 'conv-busy', env: lsEnv, fetchFn: mockFetch });
  assert.equal(busyArchive.ok, false);
  assert.equal(busyArchive.status, 'busy');

  assert.deepEqual(
    await antigravityAdapter.deleteSession({ sessionId: 'conv-idle', env: lsEnv, fetchFn: mockFetch }),
    { ok: true, status: 'deleted' }
  );
  assert.deepEqual(
    await antigravityAdapter.deleteSession({ sessionId: 'conv-missing', env: lsEnv, fetchFn: mockFetch }),
    { ok: true, status: 'not_found' }
  );
  const busyDelete = await antigravityAdapter.deleteSession({ sessionId: 'conv-busy', env: lsEnv, fetchFn: mockFetch });
  assert.equal(busyDelete.ok, false);
  assert.equal(busyDelete.status, 'busy');

  const updateCall = seenCalls.find((c) => c.url.endsWith('/UpdateConversation'));
  assert.deepEqual(updateCall?.body, { conversationId: 'conv-idle', annotations: { archived: true } });
  assert.equal(updateCall?.headers?.['x-antigravity-csrf-token'], 'csrf-cleanup-test');
});
