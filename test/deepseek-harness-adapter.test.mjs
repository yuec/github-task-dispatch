import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CLI_COMMANDS } from '../src/cli/run-cli.mjs';
import { normalizeConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { getDataDir, getToolchainStatus } from '../src/shared/paths.mjs';
import { createSidecarRunner } from '../src/sidecar/daemon.mjs';
import { assertHostAdapterContract } from './helpers/host-contract.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

const CLEAN_ENV_KEYS = [
  'GTD_HOST_ID',
  'GTD_HOST',
  'PLUGIN_DATA',
  'GITHUB_TASK_DISPATCH_DATA_DIR',
  'GITHUB_TASK_DISPATCH_INSTALL_DIR',
  'GITHUB_TASK_DISPATCH_DSH_BIN',
  'GITHUB_TASK_DISPATCH_CODEX_BIN',
  'GITHUB_TASK_DISPATCH_OPENCODE_BIN',
  'DSH_HOME',
  'DSH_DESKTOP_NODE_EXECUTABLE',
  'DSH_WEB_URL',
  'DSH_SESSION_ID',
  'GTD_CODEX_APP_SERVER_URL',
  'GTD_CODEX_APP_SERVER_TOKEN',
  'OPENCODE_SERVER_URL',
  'GTD_OPENCODE_SERVER_URL',
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_CSRF_TOKEN',
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_THREAD_ID',
  'GTD_CONVERSATION_ID',
  'MCP_CONVERSATION_ID',
];

const EXPECTED_CAPABILITIES = Object.freeze({
  dispatchTransport: 'pull-only',
  livenessProbe: 'none',
  uiSurface: 'external-or-none',
  lifecycleHooks: 'none',
  sidecarHost: 'managed-child',
});

const DSH_PREFERRED_PATHS = Object.freeze([
  '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
  '/opt/homebrew/bin/dsh',
  '/usr/local/bin/dsh',
]);

function makeTempDir(prefix = 'gtd-dsh-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors
  }
}

function writeStubExecutable(dir, name, content) {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  return filePath;
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function waitForCondition(fn, { timeoutMs = 5000, intervalMs = 50, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

function runIsolatedNode(code, { env = {}, cwd = PROJECT_ROOT } = {}) {
  const cleanEnv = { ...process.env };
  for (const key of CLEAN_ENV_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(env, key)) {
      delete cleanEnv[key];
    }
  }
  return execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd,
    env: { ...cleanEnv, ...env },
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function startMcpStdioClient({ serverPath, dataDir, extraEnv = {} }) {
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
  for (const key of CLEAN_ENV_KEYS) {
    if (key === 'GITHUB_TASK_DISPATCH_DATA_DIR') continue;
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
      const t = setTimeout(
        () => reject(new Error(`RPC timeout for ${method} (stderr: ${stderrBuf})`)),
        8000
      );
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
        clientInfo: { name: 'deepseek-harness-adapter-test', version: '1.0.0' },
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

function unquoteYamlScalar(raw) {
  const trimmed = String(raw || '').trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed.replace(/\s+#.*$/, '').trim();
}

function parseMinimalCordisPatchYaml(raw) {
  const lines = String(raw || '').split(/\r?\n/);
  const result = {
    hasTabs: false,
    id: '',
    transport: '',
    command: '',
    args: [],
    enabled: '',
    env: {},
    hasServerBlock: false,
  };

  let inConfig = false;
  let inServers = false;
  let inGtdServer = false;
  let inArgs = false;
  let argsIndent = -1;
  let inEnv = false;
  let envIndent = -1;
  let serverIndent = -1;

  for (const line of lines) {
    if (/^\s*#/.test(line) || !line.trim()) continue;
    if (/^\t/.test(line) || /^ +\t/.test(line)) {
      result.hasTabs = true;
    }
    const indent = (line.match(/^ */) || [''])[0].length;
    const trimmed = line.trim();

    if (/^-\s*id\s*:/.test(trimmed)) {
      result.id = unquoteYamlScalar(trimmed.replace(/^-\s*id\s*:/, ''));
      inConfig = false;
      inServers = false;
      inGtdServer = false;
      inArgs = false;
      inEnv = false;
      serverIndent = -1;
      continue;
    }

    if (indent === 0 && /^id\s*:/.test(trimmed)) {
      result.id = unquoteYamlScalar(trimmed.replace(/^id\s*:/, ''));
      continue;
    }
    if (trimmed === 'config:') {
      inConfig = true;
      inServers = false;
      inGtdServer = false;
      inArgs = false;
      inEnv = false;
      serverIndent = -1;
      continue;
    }
    if (inConfig && trimmed === 'servers:') {
      inServers = true;
      inGtdServer = false;
      inArgs = false;
      inEnv = false;
      serverIndent = -1;
      continue;
    }
    if (inServers && trimmed === 'github-task-dispatch:') {
      inGtdServer = true;
      serverIndent = indent;
      result.hasServerBlock = true;
      inArgs = false;
      inEnv = false;
      continue;
    }

    if (!inGtdServer) continue;
    if (indent <= serverIndent) {
      inGtdServer = false;
      inArgs = false;
      inEnv = false;
      continue;
    }

    if (inArgs) {
      if (indent >= argsIndent && trimmed.startsWith('- ')) {
        result.args.push(unquoteYamlScalar(trimmed.slice(2)));
        continue;
      }
      inArgs = false;
    }

    if (inEnv) {
      if (indent > envIndent) {
        const kv = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/);
        if (kv) {
          result.env[kv[1]] = unquoteYamlScalar(kv[2]);
          continue;
        }
      }
      inEnv = false;
    }

    if (trimmed === 'args:') {
      inArgs = true;
      argsIndent = indent;
      continue;
    }
    if (trimmed === 'env:') {
      inEnv = true;
      envIndent = indent;
      continue;
    }

    const fieldMatch = trimmed.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/);
    if (fieldMatch) {
      const [, key, val] = fieldMatch;
      const cleanVal = unquoteYamlScalar(val);
      if (key === 'transport') result.transport = cleanVal;
      else if (key === 'command') result.command = cleanVal;
      else if (key === 'enabled') result.enabled = cleanVal;
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// 1. Contract, static registration, pull-only / no-probe capability boundary
// ---------------------------------------------------------------------------

test('deepseekHarnessAdapter satisfies host contract with pull-only capabilities and static registration', async () => {
  const mod = await import('../src/shared/hosts/adapters/deepseek-harness-adapter.mjs');
  const hosts = await import('../src/shared/hosts/index.mjs');

  assert.ok(mod.deepseekHarnessAdapter, 'Expected named export deepseekHarnessAdapter');
  assertHostAdapterContract(mod.deepseekHarnessAdapter);

  assert.equal(mod.deepseekHarnessAdapter.id, 'deepseek-harness');
  assert.equal(mod.deepseekHarnessAdapter.name, 'DeepSeek Harness');
  assert.deepEqual(mod.deepseekHarnessAdapter.capabilities, EXPECTED_CAPABILITIES);

  // Honest pull-only / livenessProbe=none omission: no fabricated CLI or probe APIs
  assert.equal(mod.deepseekHarnessAdapter.createSession, undefined, 'Must not implement createSession');
  assert.equal(mod.deepseekHarnessAdapter.sendMessage, undefined, 'Must not implement sendMessage');
  assert.equal(mod.deepseekHarnessAdapter.listSessions, undefined, 'Must not implement listSessions');

  // Static registration in src/shared/hosts/index.mjs
  assert.equal(hosts.deepseekHarnessAdapter?.id, 'deepseek-harness');
  assert.equal(hosts.getHostAdapter('deepseek-harness')?.id, 'deepseek-harness');
  const listed = hosts.listHostAdapters();
  for (const hostId of ['antigravity', 'opencode', 'codex', 'deepseek-harness']) {
    assert.ok(listed.some((h) => h.id === hostId), `listHostAdapters must include ${hostId}`);
  }
  assert.equal(hosts.resolveActiveHostAdapter({}).id, 'antigravity');
  assert.equal(
    hosts.resolveActiveHostAdapter({ GTD_HOST_ID: 'deepseek-harness' }).id,
    'deepseek-harness'
  );
});

// ---------------------------------------------------------------------------
// 2. Dual-dir isolation (DSH_HOME vs dataDir), runtime lookup, honest stubs
// ---------------------------------------------------------------------------

test('deepseekHarnessAdapter isolates dataDir from DSH_HOME and other hosts, resolves dsh binary, and keeps honest stubs', async () => {
  const { deepseekHarnessAdapter } = await import(
    '../src/shared/hosts/adapters/deepseek-harness-adapter.mjs'
  );
  const { antigravityAdapter } = await import('../src/shared/hosts/adapters/antigravity-adapter.mjs');
  const { opencodeAdapter } = await import('../src/shared/hosts/adapters/opencode-adapter.mjs');
  const { codexAdapter } = await import('../src/shared/hosts/adapters/codex-adapter.mjs');

  const home = makeTempDir('gtd-dsh-home-');
  const binDir = makeTempDir('gtd-dsh-bin-');
  const prevBinLeak = process.env.GITHUB_TASK_DISPATCH_DSH_BIN;
  try {
    const expectedDir = path.join(home, '.github-task-dispatch', 'hosts', 'deepseek-harness');
    const resolvedDir = deepseekHarnessAdapter.resolveDataDir({ homeDir: home });
    assert.equal(resolvedDir, expectedDir);
    assert.notEqual(resolvedDir, antigravityAdapter.resolveDataDir({ homeDir: home }));
    assert.notEqual(resolvedDir, opencodeAdapter.resolveDataDir({ homeDir: home }));
    assert.notEqual(resolvedDir, codexAdapter.resolveDataDir({ homeDir: home }));
    assert.notEqual(resolvedDir, path.join(home, '.dsh'));

    // isOwnPluginDataDir positive cases
    assert.equal(deepseekHarnessAdapter.isOwnPluginDataDir(expectedDir), true);
    assert.equal(deepseekHarnessAdapter.isOwnPluginDataDir(`${expectedDir}${path.sep}`), true);
    assert.equal(
      deepseekHarnessAdapter.isOwnPluginDataDir(path.join(home, 'github-task-dispatch-deepseek-harness')),
      true
    );

    // isOwnPluginDataDir negative guards against empty, foreign host, and DSH_HOME paths
    for (const foreign of [
      '',
      '   ',
      null,
      undefined,
      path.join(home, '.gemini'),
      path.join(home, '.gemini', 'antigravity', 'plugin_data', 'github-task-dispatch'),
      path.join(home, '.gemini', 'config', 'plugin-data', 'github-task-dispatch'),
      path.join(home, '.gemini', 'hosts', 'deepseek-harness'),
      path.join(home, '.codex'),
      path.join(home, '.codex', 'hosts', 'deepseek-harness'),
      path.join(home, '.dsh'),
      path.join(home, '.dsh', 'hosts', 'deepseek-harness'),
      path.join(home, '.github-task-dispatch', 'hosts', 'opencode'),
      path.join(home, '.github-task-dispatch', 'hosts', 'codex'),
      path.join(home, 'other-plugin'),
    ]) {
      assert.equal(
        deepseekHarnessAdapter.isOwnPluginDataDir(foreign),
        false,
        `Must reject foreign path: ${String(foreign)}`
      );
    }

    // paths.mjs ignores foreign PLUGIN_DATA and DSH_HOME when GTD_HOST_ID=deepseek-harness
    assert.equal(
      getDataDir({
        homeDir: home,
        env: {
          GTD_HOST_ID: 'deepseek-harness',
          DSH_HOME: path.join(home, '.dsh'),
          PLUGIN_DATA: path.join(home, '.gemini', 'antigravity', 'plugin_data', 'github-task-dispatch'),
        },
      }),
      expectedDir
    );
    assert.equal(
      getDataDir({
        homeDir: home,
        env: {
          GTD_HOST_ID: 'deepseek-harness',
          PLUGIN_DATA: path.join(home, '.dsh', 'hosts', 'deepseek-harness'),
        },
      }),
      expectedDir
    );

    // Explicit GITHUB_TASK_DISPATCH_DATA_DIR override still wins
    const explicitDir = path.join(home, 'explicit-dsh-data');
    assert.equal(
      getDataDir({
        homeDir: home,
        env: { GTD_HOST_ID: 'deepseek-harness', GITHUB_TASK_DISPATCH_DATA_DIR: explicitDir },
      }),
      explicitDir
    );

    // getRuntimeStatus honors explicit env without leaking process.env
    const stubBin = writeStubExecutable(binDir, 'dsh', '#!/bin/sh\necho 0.2.2-rc.2\n');
    process.env.GITHUB_TASK_DISPATCH_DSH_BIN = stubBin;

    const fromExplicit = deepseekHarnessAdapter.getRuntimeStatus({
      homeDir: home,
      env: { GITHUB_TASK_DISPATCH_DSH_BIN: stubBin },
    });
    assert.equal(fromExplicit.id, 'deepseek-harness');
    assert.equal(fromExplicit.label, 'dsh');
    assert.equal(fromExplicit.bin, stubBin);
    assert.equal(fromExplicit.found, true);
    assert.equal(fromExplicit.source, 'env');

    const missingOverride = path.join(binDir, 'missing-dsh');
    const fromMissingEnv = deepseekHarnessAdapter.getRuntimeStatus({
      homeDir: home,
      env: { GITHUB_TASK_DISPATCH_DSH_BIN: missingOverride },
    });
    assert.equal(fromMissingEnv.bin, missingOverride);
    assert.equal(fromMissingEnv.found, false);
    assert.equal(fromMissingEnv.source, 'env');

    const tc = getToolchainStatus({
      homeDir: home,
      env: { GTD_HOST_ID: 'deepseek-harness', GITHUB_TASK_DISPATCH_DSH_BIN: stubBin },
    });
    assert.equal(tc.hostRuntime?.id, 'deepseek-harness');
    assert.equal(tc.hostRuntime?.label, 'dsh');
    assert.equal(tc.hostRuntime?.found, true);
    assert.deepEqual(tc.agentapi, { bin: '', found: false, source: 'unsupported' });

    // No leak from global process.env when explicit env omits GITHUB_TASK_DISPATCH_DSH_BIN
    const withoutEnvVar = deepseekHarnessAdapter.getRuntimeStatus({
      homeDir: home,
      env: { PATH: '' },
    });
    assert.notEqual(withoutEnvVar.source, 'env');
    assert.notEqual(withoutEnvVar.bin, stubBin);
    if (withoutEnvVar.found) {
      assert.equal(withoutEnvVar.source, 'preferred_path');
      assert.ok(
        DSH_PREFERRED_PATHS.includes(withoutEnvVar.bin),
        `Unexpected preferred dsh path: ${withoutEnvVar.bin}`
      );
    } else {
      assert.equal(withoutEnvVar.source, 'fallback');
      assert.equal(withoutEnvVar.bin, 'dsh');
    }

    // PATH fallback works when preferred paths are absent or overridden by PATH
    const fromPath = deepseekHarnessAdapter.getRuntimeStatus({
      homeDir: home,
      env: { PATH: binDir },
    });
    assert.equal(fromPath.found, true);
    assert.ok(['preferred_path', 'path'].includes(fromPath.source));

    // getCliCommand default and override
    const defaultCli = deepseekHarnessAdapter.getCliCommand({ env: {} });
    assert.match(defaultCli, /\.github-task-dispatch\/installs\/deepseek-harness\/bin\/dispatch\.mjs/);
    for (const foreignDir of ['.gemini', '.codex', '.dsh']) {
      assert.equal(defaultCli.includes(foreignDir), false, `CLI command must not reference ${foreignDir}`);
    }
    assert.match(
      deepseekHarnessAdapter.getCliCommand({ env: { GITHUB_TASK_DISPATCH_INSTALL_DIR: '/opt/dsh-install' } }),
      /\/opt\/dsh-install\/bin\/dispatch\.mjs/
    );

    // isActiveInEnv positive & negative guards (must never key solely on DSH_HOME)
    assert.equal(deepseekHarnessAdapter.isActiveInEnv({ GTD_HOST_ID: 'deepseek-harness' }), true);
    assert.equal(
      deepseekHarnessAdapter.isActiveInEnv({ GTD_HOST_ID: '  DeepSeek-Harness  ' }),
      true
    );
    assert.equal(
      deepseekHarnessAdapter.isActiveInEnv({ DSH_DESKTOP_NODE_EXECUTABLE: '/path/to/node' }),
      true
    );
    assert.equal(
      deepseekHarnessAdapter.isActiveInEnv({ DSH_WEB_URL: 'http://127.0.0.1:3080' }),
      true
    );
    for (const inactiveEnv of [
      {},
      { DSH_HOME: path.join(home, '.dsh') },
      { DSH_HOME: path.join(home, '.dsh'), GTD_HOST_ID: 'antigravity' },
      { DSH_DESKTOP_NODE_EXECUTABLE: '   ', DSH_WEB_URL: '' },
      { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:4096', ANTIGRAVITY_CSRF_TOKEN: 'tok' },
      { OPENCODE_SERVER_URL: 'http://127.0.0.1:4096' },
      { GTD_CODEX_APP_SERVER_URL: 'ws://127.0.0.1:49321' },
    ]) {
      assert.equal(
        deepseekHarnessAdapter.isActiveInEnv(inactiveEnv),
        false,
        `Must not activate for env: ${JSON.stringify(inactiveEnv)}`
      );
    }

    // Honest no-hook / external-or-none stubs
    assert.equal(
      deepseekHarnessAdapter.detectSessionId({
        ANTIGRAVITY_CONVERSATION_ID: 'agy-1',
        CLAUDE_CODE_SESSION_ID: 'cl-1',
        CODEX_THREAD_ID: 'cx-1',
        DSH_SESSION_ID: 'dsh-1',
      }),
      ''
    );
    assert.equal(
      deepseekHarnessAdapter.extractMetaConversationId({
        'com.google.antigravity/conversationId': 'agy-1',
      }),
      ''
    );
    assert.deepEqual(deepseekHarnessAdapter.getUiToolMeta(), {});
    const hint = deepseekHarnessAdapter.getHandshakeFallbackHint();
    assert.equal(typeof hint, 'string');
    assert.ok(hint.trim().length > 0);
    assert.equal(hint.includes('\u00b7'), false);
    assert.match(hint, /deepseek/i);
    assert.match(hint, /conversationId|nonce/i);
  } finally {
    if (prevBinLeak === undefined) delete process.env.GITHUB_TASK_DISPATCH_DSH_BIN;
    else process.env.GITHUB_TASK_DISPATCH_DSH_BIN = prevBinLeak;
    cleanupTempDir(home);
    cleanupTempDir(binDir);
  }
});

// ---------------------------------------------------------------------------
// 3. dispatcher.mjs pull-only degradation & daemon.mjs skipping livenessProbe
// ---------------------------------------------------------------------------

test('dispatcher.mjs degrades pool, per-role, and ephemeral routes to pending_pane under GTD_HOST_ID=deepseek-harness', () => {
  const out = runIsolatedNode(
    `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import os from 'node:os';
    import path from 'node:path';
    import { normalizeConfig } from './src/shared/config.mjs';
    import { DispatchDb } from './src/shared/db.mjs';
    import { executeDispatchTarget } from './src/shared/dispatcher.mjs';

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-dsh-disp-'));
    const db = new DispatchDb(path.join(dir, 'dispatch.db'));
    try {
      const cfg = normalizeConfig({ dispatchEnabled: true, notifyDesktop: true });
      const item = {
        repo: 'acme/app',
        number: 45,
        kind: 'issue',
        title: 'DSH pull-only dispatch',
        state: 'open',
        labels: ['stage:work'],
      };

      // dryRun degrades CLI routes to pending_pane with degradedReason
      for (const routeMode of ['pool', 'per-role', 'ephemeral']) {
        const dry = await executeDispatchTarget(db, cfg, {
          subscription: { id: 'sub:dsh:dry:' + routeMode, repo: 'acme/app', unit: 'Worker', role: 'worker', routeMode, cooldownSec: 0 },
          target: { status: 'ready', slot: 'default', routeMode, isEphemeral: routeMode === 'ephemeral', unit: 'Worker', conversationId: routeMode === 'ephemeral' ? '' : 'conv_1' },
          item,
          eventKey: 'rule:dsh:dry:' + routeMode,
          dryRun: true,
        });
        assert.equal(dry.dispatched, false);
        assert.equal(dry.dryRun, true);
        assert.equal(dry.routeMode, routeMode);
        assert.equal(dry.effectiveRouteMode, 'pending_pane');
        assert.match(String(dry.degradedReason || ''), /deepseek-harness/i);
        assert.match(String(dry.degradedReason || ''), /pull-only/i);
      }

      // dryRun for active-pane and notify-only does not emit pull-only degradation
      for (const routeMode of ['active-pane', 'notify-only']) {
        const dry = await executeDispatchTarget(db, cfg, {
          subscription: { id: 'sub:dsh:native:' + routeMode, repo: 'acme/app', unit: 'Control', role: 'control', routeMode, cooldownSec: 0 },
          target: { status: 'ready', slot: 'default', routeMode, unit: 'Control' },
          item,
          eventKey: 'rule:dsh:native:' + routeMode,
          dryRun: true,
        });
        assert.equal(dry.effectiveRouteMode, undefined);
        assert.equal(dry.degradedReason, undefined);
      }

      // Real dispatch writes pending_pane, notifies desktop, and never invokes execFn
      let execCalls = 0;
      const notifications = [];
      for (const routeMode of ['ephemeral', 'per-role', 'pool']) {
        const eventKey = 'rule:dsh:real:' + routeMode;
        const res = await executeDispatchTarget(db, cfg, {
          subscription: { id: 'sub:dsh:real:' + routeMode, repo: 'acme/app', unit: 'Worker', role: 'worker', routeMode, cooldownSec: 0 },
          target: { status: 'ready', slot: 'default', routeMode, isEphemeral: routeMode === 'ephemeral', unit: 'Worker' },
          item,
          eventKey,
          execFn: async () => {
            execCalls++;
            throw new Error('execFn must not be invoked for pull-only host');
          },
          notifyFn: async (title, body) => {
            notifications.push({ title, body });
            return true;
          },
        });
        assert.equal(res.dispatched, true);
        assert.equal(res.status, 'pending_pane');
        assert.equal(res.effectiveRouteMode, 'pending_pane');
        const logged = db.getDispatchByEventKey(eventKey);
        assert.equal(logged?.status, 'pending_pane');
        assert.match(String(logged?.detail || ''), /pull-only/i);
      }
      assert.equal(execCalls, 0);
      assert.equal(notifications.length, 3);
      console.log('OK');
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    `,
    {
      env: {
        GTD_HOST_ID: 'deepseek-harness',
      },
    }
  );
  assert.equal(out.trim(), 'OK');
});

test('daemon.mjs createSidecarRunner skips livenessProbe and Antigravity fallback for deepseekHarnessAdapter', async () => {
  const { deepseekHarnessAdapter } = await import(
    '../src/shared/hosts/adapters/deepseek-harness-adapter.mjs'
  );
  const cfgDir = makeTempDir('gtd-dsh-daemon-');
  const db = new DispatchDb(path.join(cfgDir, 'dispatch.db'));
  const cfgPath = path.join(cfgDir, 'config.json');
  try {
    const cfg = normalizeConfig({ dispatchEnabled: false, pollIntervalSec: 60, repos: [], subscriptions: [] });
    fs.writeFileSync(cfgPath, JSON.stringify(cfg));
    const captured = [];
    let fetchCalls = 0;
    let execCalls = 0;
    const runner = createSidecarRunner({
      configPath: cfgPath,
      loadConfigFn: () => cfg,
      getDbFn: () => db,
      closeDbFn: () => {},
      configWatchIntervalMs: 0,
      sleepWatchIntervalMs: 0,
      hostAdapter: deepseekHarnessAdapter,
      fetchFn: async () => {
        fetchCalls++;
        throw new Error('Must not probe Antigravity or external HTTP API');
      },
      execFn: async () => {
        execCalls++;
        throw new Error('Must not spawn host CLI for livenessProbe=none');
      },
      runTickFn: async (_db, _cfg, opts) => {
        captured.push(opts.localConversations);
        return {};
      },
      unrefTimers: true,
    });
    runner.start();
    await new Promise((r) => setTimeout(r, 40));
    await runner.stop();
    assert.ok(captured.length >= 1, 'Expected at least one tick');
    assert.deepEqual(captured[0], []);
    assert.equal(fetchCalls, 0);
    assert.equal(execCalls, 0);
  } finally {
    db.close();
    cleanupTempDir(cfgDir);
  }
});

// ---------------------------------------------------------------------------
// 4. adapters/deepseek-harness/ manifests, install-local.mjs & MCP smoke
// ---------------------------------------------------------------------------

test('adapters/deepseek-harness manifests are valid and install-local.mjs --host deepseek-harness installs isolated bundle passing MCP smoke', async () => {
  const manifestPath = path.join(PROJECT_ROOT, 'adapters', 'deepseek-harness', 'adapter.json');
  const mcpTplPath = path.join(
    PROJECT_ROOT,
    'adapters',
    'deepseek-harness',
    'deepseek-harness-mcp.template.yml'
  );
  const sidecarCtlPath = path.join(PROJECT_ROOT, 'adapters', 'deepseek-harness', 'sidecar-ctl.mjs');

  assert.equal(fs.existsSync(manifestPath), true, 'Expected adapters/deepseek-harness/adapter.json');
  assert.equal(
    fs.existsSync(mcpTplPath),
    true,
    'Expected adapters/deepseek-harness/deepseek-harness-mcp.template.yml'
  );
  assert.equal(
    fs.existsSync(sidecarCtlPath),
    true,
    'Expected adapters/deepseek-harness/sidecar-ctl.mjs'
  );

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.id, 'deepseek-harness');
  assert.equal(manifest.sidecarHost, 'managed-child');
  assert.match(manifest.defaultInstallDir, /deepseek-harness/i);
  assert.match(manifest.defaultDataDir, /hosts\/deepseek-harness/);
  for (const forbiddenDir of ['.gemini', '.codex', '.dsh']) {
    assert.equal(manifest.defaultInstallDir.includes(forbiddenDir), false);
    assert.equal(manifest.defaultDataDir.includes(forbiddenDir), false);
  }
  assert.ok(manifest.includeItems.includes('adapters/deepseek-harness'));
  assert.ok(manifest.includeItems.includes('dist'));
  assert.ok(Array.isArray(manifest.cleanDirs) && manifest.cleanDirs.includes('adapters'));
  for (const excluded of [
    'adapters/opencode',
    'adapters/codex',
    'hooks.json',
    'mcp_config.json',
    'rules',
    'sidecars',
    'scripts/workspace-hook.mjs',
  ]) {
    assert.equal(manifest.includeItems.includes(excluded), false, `Must exclude: ${excluded}`);
  }
  assert.ok(manifest.executableItems.includes('bin/dispatch.mjs'));
  assert.ok(manifest.executableItems.includes('adapters/deepseek-harness/sidecar-ctl.mjs'));

  // Cordis patch YAML template validation
  const yamlRaw = fs.readFileSync(mcpTplPath, 'utf8');
  const parsedYaml = parseMinimalCordisPatchYaml(yamlRaw);
  assert.equal(parsedYaml.hasTabs, false, 'YAML template must use spaces instead of tabs');
  assert.equal(parsedYaml.id, 'mcp-manager');
  assert.equal(parsedYaml.hasServerBlock, true, 'Expected servers.github-task-dispatch block');
  assert.equal(parsedYaml.transport, 'stdio');
  assert.equal(parsedYaml.command, 'node');
  assert.ok(
    parsedYaml.args.some((a) => a.includes('src/server/mcp-server.mjs')),
    'Expected args entry referencing src/server/mcp-server.mjs'
  );
  assert.equal(parsedYaml.enabled, 'true');
  assert.equal(parsedYaml.env.GTD_HOST_ID, 'deepseek-harness');
  assert.match(String(parsedYaml.env.GITHUB_TASK_DISPATCH_DATA_DIR || ''), /hosts\/deepseek-harness/);
  assert.match(
    yamlRaw,
    /(merge|合并|overwrite|覆盖|replaces?\s+the\s+whole)/i,
    'YAML template must warn users to merge servers instead of overwriting existing MCP servers'
  );
  assert.match(
    yamlRaw,
    /\$HOME|absolute|绝对路径/i,
    'YAML template must note expanding ~/$HOME to an absolute path'
  );

  // Install into isolated temp dirs with stub npm and mock home sentinels
  const tmpHome = makeTempDir('gtd-dsh-install-home-');
  const tmpInstall = makeTempDir('gtd-dsh-install-dir-');
  const tmpData = path.join(tmpHome, '.github-task-dispatch', 'hosts', 'deepseek-harness');
  const stubBinDir = makeTempDir('gtd-dsh-stub-npm-');
  const npmLogPath = path.join(stubBinDir, 'npm-args.log');
  try {
    const userDshCreds = path.join(tmpHome, '.dsh', '.credentials.yaml');
    const userDshPatch = path.join(tmpHome, '.dsh', 'cordis.patch.yml');
    const userCodexCfg = path.join(tmpHome, '.codex', 'config.toml');
    const userOcCfg = path.join(tmpHome, '.config', 'opencode', 'opencode.json');
    const mockAgyDb = path.join(
      tmpHome,
      '.gemini',
      'antigravity',
      'plugin_data',
      'github-task-dispatch',
      'dispatch.db'
    );
    for (const [p, data] of [
      [userDshCreds, 'sentinel: dsh-creds\n'],
      [userDshPatch, '# keep-existing-patch\n'],
      [userCodexCfg, 'model = "keep"\n'],
      [userOcCfg, '{"keep":"oc-config"}'],
      [mockAgyDb, 'keep-agy-db'],
    ]) {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, data);
    }

    writeStubExecutable(
      stubBinDir,
      'npm',
      `#!/bin/sh\nprintf '%s\\n' "$*" > ${JSON.stringify(npmLogPath)}\nexit 0\n`
    );

    const installOut = execFileSync(
      process.execPath,
      [path.join(PROJECT_ROOT, 'scripts', 'install-local.mjs'), '--host', 'deepseek-harness'],
      {
        cwd: PROJECT_ROOT,
        env: {
          ...process.env,
          HOME: tmpHome,
          PATH: `${stubBinDir}${path.delimiter}${process.env.PATH || ''}`,
          GITHUB_TASK_DISPATCH_INSTALL_DIR: tmpInstall,
          GITHUB_TASK_DISPATCH_DATA_DIR: tmpData,
        },
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );

    assert.match(installOut, /deepseek-harness-mcp\.template\.yml/);
    assert.match(installOut, /cordis\.patch\.yml|servers/i);
    assert.match(installOut, /merge|合并|覆盖|overwrite/i);
    assert.match(
      installOut,
      /\/Applications\/DeepSeek Harness\.app\/Contents\/Resources\/runtime\/cli\/bin\/dsh/
    );
    assert.match(installOut, /sidecar-ctl\.mjs/);
    assert.equal(fs.readFileSync(npmLogPath, 'utf8').trim(), 'ci --omit=dev');

    // Bundle contents
    assert.equal(
      fs.existsSync(path.join(tmpInstall, 'adapters', 'deepseek-harness', 'adapter.json')),
      true
    );
    assert.equal(
      fs.existsSync(
        path.join(tmpInstall, 'adapters', 'deepseek-harness', 'deepseek-harness-mcp.template.yml')
      ),
      true
    );
    assert.equal(
      fs.existsSync(path.join(tmpInstall, 'adapters', 'deepseek-harness', 'sidecar-ctl.mjs')),
      true
    );
    assert.equal(fs.existsSync(path.join(tmpInstall, 'dist', 'app.html')), true);
    assert.equal(fs.existsSync(path.join(tmpInstall, 'src', 'server', 'mcp-server.mjs')), true);
    for (const excluded of [
      'adapters/opencode',
      'adapters/codex',
      'hooks.json',
      'mcp_config.json',
      'rules',
      'sidecars',
      'scripts/workspace-hook.mjs',
    ]) {
      assert.equal(
        fs.existsSync(path.join(tmpInstall, excluded)),
        false,
        `Installed bundle must omit ${excluded}`
      );
    }
    assert.ok((fs.statSync(path.join(tmpInstall, 'bin', 'dispatch.mjs')).mode & 0o111) !== 0);
    assert.ok(
      (fs.statSync(path.join(tmpInstall, 'adapters', 'deepseek-harness', 'sidecar-ctl.mjs')).mode &
        0o111) !==
        0
    );

    // Sentinels untouched
    assert.equal(fs.readFileSync(userDshCreds, 'utf8'), 'sentinel: dsh-creds\n');
    assert.equal(fs.readFileSync(userDshPatch, 'utf8'), '# keep-existing-patch\n');
    assert.equal(fs.readFileSync(userCodexCfg, 'utf8'), 'model = "keep"\n');
    assert.equal(fs.readFileSync(userOcCfg, 'utf8'), '{"keep":"oc-config"}');
    assert.equal(fs.readFileSync(mockAgyDb, 'utf8'), 'keep-agy-db');

    // Symlink node_modules for stdio MCP smoke check & installed sidecar-ctl.mjs status check
    fs.symlinkSync(path.join(PROJECT_ROOT, 'node_modules'), path.join(tmpInstall, 'node_modules'));
    const installedCtlStatus = JSON.parse(
      execFileSync(
        process.execPath,
        [path.join(tmpInstall, 'adapters', 'deepseek-harness', 'sidecar-ctl.mjs'), 'status', '--data-dir', tmpData],
        {
          cwd: tmpInstall,
          env: { ...process.env, HOME: tmpHome, GTD_HOST_ID: 'deepseek-harness' },
          encoding: 'utf8',
        }
      )
    );
    assert.equal(installedCtlStatus.ok, true);
    assert.equal(installedCtlStatus.action, 'status');
    assert.equal(installedCtlStatus.running, false);
    assert.equal(installedCtlStatus.paused, false);
    assert.equal(installedCtlStatus.dataDir, tmpData);

    const dshStubBin = writeStubExecutable(stubBinDir, 'dsh', '#!/bin/sh\necho 0.2.2-rc.2\n');
    const client = startMcpStdioClient({
      serverPath: path.join(tmpInstall, 'src', 'server', 'mcp-server.mjs'),
      dataDir: tmpData,
      extraEnv: {
        HOME: tmpHome,
        GTD_HOST_ID: 'deepseek-harness',
        GITHUB_TASK_DISPATCH_DSH_BIN: dshStubBin,
      },
    });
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
      assert.equal(openTool?._meta?.['com.google.antigravity/ui'], undefined);

      const stateRes = await client.rpc(3, 'tools/call', { name: 'ui_get_state', arguments: {} });
      const state = stateRes.result?.structuredContent;
      assert.equal(state?.hostInfo?.id, 'deepseek-harness');
      assert.equal(state?.hostInfo?.name, 'DeepSeek Harness');
      assert.deepEqual(state?.hostInfo?.capabilities, EXPECTED_CAPABILITIES);
      assert.equal(state?.toolchain?.hostRuntime?.id, 'deepseek-harness');
      assert.equal(state?.toolchain?.hostRuntime?.label, 'dsh');
      assert.deepEqual(state?.toolchain?.agentapi, { bin: '', found: false, source: 'unsupported' });

      const listConvRes = await client.rpc(4, 'tools/call', {
        name: 'ui_action',
        arguments: { action: 'ui_list_conversations', params: {} },
      });
      assert.deepEqual(listConvRes.result?.structuredContent, {
        available: false,
        conversations: [],
      });

      const hsNonce = await client.rpc(5, 'tools/call', {
        name: 'window_handshake',
        arguments: { action: 'identify', nonce: 'dsh_nonce_1' },
      });
      assert.equal(hsNonce.result?.structuredContent?.ok, true);
      assert.equal(hsNonce.result?.structuredContent?.conversationId, 'session:dsh_nonce_1');

      const hsExplicit = await client.rpc(6, 'tools/call', {
        name: 'window_handshake',
        arguments: { action: 'identify', conversationId: 'dsh_explicit_1' },
      });
      assert.equal(hsExplicit.result?.structuredContent?.ok, true);
      assert.equal(hsExplicit.result?.structuredContent?.conversationId, 'dsh_explicit_1');
    } finally {
      await client.close();
    }
  } finally {
    cleanupTempDir(tmpHome);
    cleanupTempDir(tmpInstall);
    cleanupTempDir(tmpData);
    cleanupTempDir(stubBinDir);
  }
});

// ---------------------------------------------------------------------------
// 5. sidecar-ctl.mjs lifecycle, crash/uninstall isolation, and safety guards
// ---------------------------------------------------------------------------

test('sidecar-ctl.mjs and install-local.mjs --uninstall manage DeepSeek Harness lifecycle without affecting other hosts', async () => {
  const sidecarCtl = path.join(PROJECT_ROOT, 'adapters', 'deepseek-harness', 'sidecar-ctl.mjs');
  const installScript = path.join(PROJECT_ROOT, 'scripts', 'install-local.mjs');
  assert.equal(fs.existsSync(sidecarCtl), true, 'Expected adapters/deepseek-harness/sidecar-ctl.mjs');

  const tmpHome = makeTempDir('gtd-dsh-life-home-');
  const dshInstall = makeTempDir('gtd-dsh-life-install-');
  const dshData = path.join(tmpHome, '.github-task-dispatch', 'hosts', 'deepseek-harness');
  const ocData = path.join(tmpHome, '.github-task-dispatch', 'hosts', 'opencode');
  const cxData = path.join(tmpHome, '.github-task-dispatch', 'hosts', 'codex');
  const agyData = path.join(tmpHome, '.gemini', 'antigravity', 'plugin_data', 'github-task-dispatch');
  const userDshDir = path.join(tmpHome, '.dsh');
  const stubBinDir = makeTempDir('gtd-dsh-life-stub-');
  const mockAgyProc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  const mockOcProc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  const mockCxProc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  let dshDaemonPid = null;
  try {
    for (const d of [dshData, ocData, cxData, agyData, userDshDir]) {
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    }
    fs.writeFileSync(path.join(agyData, 'dispatch.db'), 'agy-sqlite-sentinel');
    fs.writeFileSync(path.join(ocData, 'dispatch.db'), 'oc-sqlite-sentinel');
    fs.writeFileSync(path.join(cxData, 'dispatch.db'), 'cx-sqlite-sentinel');
    fs.writeFileSync(path.join(userDshDir, '.credentials.yaml'), 'dsh-creds-sentinel');
    fs.writeFileSync(path.join(userDshDir, 'cordis.patch.yml'), '# dsh-patch-sentinel\n');
    for (const [dataDir, proc] of [
      [agyData, mockAgyProc],
      [ocData, mockOcProc],
      [cxData, mockCxProc],
    ]) {
      fs.writeFileSync(
        path.join(dataDir, 'sidecar.lock'),
        JSON.stringify({ pid: proc.pid, startedAt: Date.now(), dataDir }),
        { mode: 0o600 }
      );
    }
    fs.writeFileSync(path.join(dshData, 'preserve-sentinel.txt'), 'dsh-data-keep');

    const dshStubBin = writeStubExecutable(stubBinDir, 'dsh', '#!/bin/sh\necho 0.2.2-rc.2\n');
    const ctlEnv = {
      ...process.env,
      HOME: tmpHome,
      GTD_HOST_ID: 'deepseek-harness',
      GITHUB_TASK_DISPATCH_DSH_BIN: dshStubBin,
      GITHUB_TASK_DISPATCH_GH_BIN: '/nonexistent/gh',
      GITHUB_TASK_DISPATCH_DISABLE_OSASCRIPT: '1',
    };
    for (const k of [
      'ANTIGRAVITY_LS_ADDRESS',
      'ANTIGRAVITY_CSRF_TOKEN',
      'PLUGIN_DATA',
      'OPENCODE_SERVER_URL',
      'GTD_OPENCODE_SERVER_URL',
      'GTD_CODEX_APP_SERVER_URL',
    ]) {
      delete ctlEnv[k];
    }

    // 5a. start -> wait for lock -> status (explicit & tilde) -> idempotent start -> crash (SIGKILL)
    execFileSync(process.execPath, [sidecarCtl, 'start', '--data-dir', dshData], {
      cwd: PROJECT_ROOT,
      env: ctlEnv,
      encoding: 'utf8',
    });
    const lockPath = path.join(dshData, 'sidecar.lock');
    const waitLock = () =>
      waitForCondition(
        () => {
          if (!fs.existsSync(lockPath)) return null;
          try {
            const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
            return parsed?.pid && isPidAlive(parsed.pid) ? parsed : null;
          } catch {
            return null;
          }
        },
        { label: 'DeepSeek Harness sidecar.lock' }
      );
    const lockMeta = await waitLock();
    dshDaemonPid = lockMeta.pid;
    assert.notEqual(dshDaemonPid, mockAgyProc.pid);
    assert.notEqual(dshDaemonPid, mockOcProc.pid);
    assert.notEqual(dshDaemonPid, mockCxProc.pid);

    const statusRunning = execFileSync(process.execPath, [sidecarCtl, 'status', '--data-dir', dshData], {
      cwd: PROJECT_ROOT,
      env: ctlEnv,
      encoding: 'utf8',
    });
    assert.match(statusRunning, new RegExp(String(dshDaemonPid)));

    const statusTilde = JSON.parse(
      execFileSync(
        process.execPath,
        [sidecarCtl, 'status', '--data-dir', '~/.github-task-dispatch/hosts/deepseek-harness'],
        { cwd: PROJECT_ROOT, env: ctlEnv, encoding: 'utf8' }
      )
    );
    assert.equal(statusTilde.ok, true);
    assert.equal(statusTilde.action, 'status');
    assert.equal(statusTilde.dataDir, dshData);
    assert.equal(statusTilde.lockPath, lockPath);
    assert.equal(statusTilde.running, true);
    assert.equal(statusTilde.paused, false);
    assert.equal(statusTilde.lifecyclePaused, false);
    assert.equal(statusTilde.pid, dshDaemonPid);

    execFileSync(process.execPath, [sidecarCtl, 'start', '--data-dir', dshData], {
      cwd: PROJECT_ROOT,
      env: ctlEnv,
      encoding: 'utf8',
    });
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, dshDaemonPid);

    process.kill(dshDaemonPid, 'SIGKILL');
    await waitForCondition(() => !isPidAlive(dshDaemonPid), {
      label: 'DeepSeek Harness sidecar crash',
    });
    dshDaemonPid = null;
    assert.equal(isPidAlive(mockAgyProc.pid), true);
    assert.equal(isPidAlive(mockOcProc.pid), true);
    assert.equal(isPidAlive(mockCxProc.pid), true);

    // 5b. Restart -> stop cleanly (verifying sidecar.paused isolation) -> restart -> --uninstall
    execFileSync(process.execPath, [sidecarCtl, 'start', '--data-dir', dshData], {
      cwd: PROJECT_ROOT,
      env: ctlEnv,
      encoding: 'utf8',
    });
    dshDaemonPid = (await waitLock()).pid;
    const lifecycleMarker = path.join(dshData, 'sidecar.lifecycle.paused');
    const pausedMarker = path.join(dshData, 'sidecar.paused');
    fs.writeFileSync(lifecycleMarker, '', { mode: 0o600 });

    execFileSync(process.execPath, [sidecarCtl, 'stop', '--data-dir', dshData], {
      cwd: PROJECT_ROOT,
      env: ctlEnv,
      encoding: 'utf8',
    });
    await waitForCondition(() => !isPidAlive(dshDaemonPid), {
      label: 'DeepSeek Harness sidecar stop',
    });
    dshDaemonPid = null;
    assert.equal(fs.existsSync(pausedMarker), true, 'DeepSeek Harness stop must write sidecar.paused');
    assert.equal(fs.existsSync(lifecycleMarker), true, 'DeepSeek Harness stop must preserve sidecar.lifecycle.paused');

    execFileSync(process.execPath, [sidecarCtl, 'start', '--data-dir', dshData], {
      cwd: PROJECT_ROOT,
      env: ctlEnv,
      encoding: 'utf8',
    });
    assert.equal(fs.existsSync(pausedMarker), false, 'DeepSeek Harness start must clear sidecar.paused');
    assert.equal(fs.existsSync(lifecycleMarker), true, 'DeepSeek Harness start must NOT clear sidecar.lifecycle.paused');
    fs.rmSync(lifecycleMarker, { force: true });
    dshDaemonPid = (await waitLock()).pid;
    fs.writeFileSync(path.join(dshInstall, 'bundle-marker.txt'), 'installed');

    const uninstallOut = execFileSync(
      process.execPath,
      [installScript, '--host', 'deepseek-harness', '--uninstall'],
      {
        cwd: PROJECT_ROOT,
        env: {
          ...ctlEnv,
          GITHUB_TASK_DISPATCH_INSTALL_DIR: dshInstall,
          GITHUB_TASK_DISPATCH_DATA_DIR: dshData,
        },
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );
    assert.match(uninstallOut, new RegExp(dshData.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    await waitForCondition(() => !isPidAlive(dshDaemonPid), {
      label: 'DeepSeek Harness sidecar stopped by uninstall',
    });
    dshDaemonPid = null;

    assert.equal(fs.existsSync(dshInstall), false, 'Install dir must be removed by --uninstall');
    assert.equal(fs.readFileSync(path.join(dshData, 'preserve-sentinel.txt'), 'utf8'), 'dsh-data-keep');
    assert.equal(fs.existsSync(path.join(dshData, 'dispatch.db')), true, 'DSH SQLite DB must be preserved');
    assert.equal(isPidAlive(mockAgyProc.pid), true, 'Antigravity sidecar must stay alive');
    assert.equal(isPidAlive(mockOcProc.pid), true, 'OpenCode sidecar must stay alive');
    assert.equal(isPidAlive(mockCxProc.pid), true, 'Codex sidecar must stay alive');
    assert.equal(fs.readFileSync(path.join(agyData, 'dispatch.db'), 'utf8'), 'agy-sqlite-sentinel');
    assert.equal(fs.readFileSync(path.join(ocData, 'dispatch.db'), 'utf8'), 'oc-sqlite-sentinel');
    assert.equal(fs.readFileSync(path.join(cxData, 'dispatch.db'), 'utf8'), 'cx-sqlite-sentinel');
    assert.equal(
      fs.readFileSync(path.join(userDshDir, '.credentials.yaml'), 'utf8'),
      'dsh-creds-sentinel'
    );
    assert.equal(
      fs.readFileSync(path.join(userDshDir, 'cordis.patch.yml'), 'utf8'),
      '# dsh-patch-sentinel\n'
    );

    // Idempotent second uninstall
    execFileSync(process.execPath, [installScript, '--host', 'deepseek-harness', '--uninstall'], {
      cwd: PROJECT_ROOT,
      env: {
        ...ctlEnv,
        GITHUB_TASK_DISPATCH_INSTALL_DIR: dshInstall,
        GITHUB_TASK_DISPATCH_DATA_DIR: dshData,
      },
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } finally {
    if (dshDaemonPid && isPidAlive(dshDaemonPid)) {
      try {
        process.kill(dshDaemonPid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
    for (const proc of [mockAgyProc, mockOcProc, mockCxProc]) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    cleanupTempDir(tmpHome);
    cleanupTempDir(dshInstall);
    cleanupTempDir(stubBinDir);
  }

  // 5c. Safety guards: refuse /, fake homedir, fake SRC_ROOT, ancestor, dataDir same/parent
  const sandbox = makeTempDir('gtd-dsh-uninstall-guard-');
  try {
    const fakeHome = path.join(sandbox, 'home');
    const fakeParent = path.join(sandbox, 'workspace');
    const fakeRepo = path.join(fakeParent, 'repo');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, 'adapters', 'deepseek-harness'), { recursive: true });
    fs.copyFileSync(installScript, path.join(fakeRepo, 'scripts', 'install-local.mjs'));
    fs.copyFileSync(
      path.join(PROJECT_ROOT, 'adapters', 'deepseek-harness', 'adapter.json'),
      path.join(fakeRepo, 'adapters', 'deepseek-harness', 'adapter.json')
    );
    fs.symlinkSync(path.join(PROJECT_ROOT, 'src'), path.join(fakeRepo, 'src'));

    fs.writeFileSync(path.join(fakeHome, 'keep.txt'), 'keep-home');
    fs.writeFileSync(path.join(fakeRepo, 'keep.txt'), 'keep-repo');
    fs.writeFileSync(path.join(fakeParent, 'keep.txt'), 'keep-parent');

    for (const [label, target] of [
      ['root', '/'],
      ['homedir', fakeHome],
      ['src_root', fakeRepo],
      ['src_root_ancestor', fakeParent],
      ['data_dir_same', path.join(sandbox, 'isolated-data')],
      ['data_dir_parent', sandbox],
    ]) {
      let failed = false;
      try {
        execFileSync(
          process.execPath,
          [
            path.join(fakeRepo, 'scripts', 'install-local.mjs'),
            '--host',
            'deepseek-harness',
            '--uninstall',
          ],
          {
            cwd: fakeRepo,
            env: {
              ...process.env,
              HOME: fakeHome,
              GITHUB_TASK_DISPATCH_INSTALL_DIR: target,
              GITHUB_TASK_DISPATCH_DATA_DIR: path.join(sandbox, 'isolated-data'),
            },
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'pipe'],
          }
        );
      } catch {
        failed = true;
      }
      assert.equal(failed, true, `--uninstall must reject dangerous target (${label}): ${target}`);
    }
    assert.equal(fs.readFileSync(path.join(fakeHome, 'keep.txt'), 'utf8'), 'keep-home');
    assert.equal(fs.readFileSync(path.join(fakeRepo, 'keep.txt'), 'utf8'), 'keep-repo');
    assert.equal(fs.readFileSync(path.join(fakeParent, 'keep.txt'), 'utf8'), 'keep-parent');
  } finally {
    cleanupTempDir(sandbox);
  }
});

// ---------------------------------------------------------------------------
// 6. Documentation & static hygiene gates
// ---------------------------------------------------------------------------

test('README documents DeepSeek Harness pull-only boundary and static gates stay clean', () => {
  const readme = fs.readFileSync(path.join(PROJECT_ROOT, 'README.md'), 'utf8');
  const sectionMatch = readme.match(/^##\s+.*DeepSeek\s+Harness[\s\S]*$/im);
  assert.ok(sectionMatch, 'README.md must include a dedicated DeepSeek Harness section');
  const section = sectionMatch[0];

  assert.match(section, /pull-only/);
  assert.match(section, /livenessProbe|none/);
  assert.match(section, /DSH_HOME/);
  assert.match(section, /hosts\/deepseek-harness/);
  assert.match(section, /cordis\.patch\.yml/);
  assert.match(section, /desktop/i);
  assert.match(section, /web/i);
  assert.match(section, /headless/i);
  assert.match(section, /acp/i);
  assert.match(section, /sdk/i);
  assert.match(section, /sidecar-ctl\.mjs/);
  assert.match(section, /--uninstall/);
  assert.match(section, /双开|同时开启|勿.*自动派发|do not enable auto.?dispatch/i);

  const adapterPath = path.join(
    PROJECT_ROOT,
    'src',
    'shared',
    'hosts',
    'adapters',
    'deepseek-harness-adapter.mjs'
  );
  assert.equal(fs.existsSync(adapterPath), true, 'Expected deepseek-harness-adapter.mjs');
  const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\/|(^|\s)\/\/.*$/gm, '$1');
  const adapterCode = stripComments(fs.readFileSync(adapterPath, 'utf8'));

  // Zero business module imports & zero private credential/session/IPC references
  const forbiddenImportRe =
    /from\s+['"][^'"]*(paths\.mjs|config\.mjs|db\.mjs|operations\.mjs|dispatcher\.mjs|orchestrator\.mjs|channels\/)/;
  assert.equal(
    forbiddenImportRe.test(adapterCode),
    false,
    'deepseek-harness-adapter.mjs must not import business modules'
  );
  for (const forbiddenRef of ['.credentials.yaml', 'service.json', 'auth.json', 'ipc.sock', '/sessions']) {
    assert.equal(
      adapterCode.includes(forbiddenRef),
      false,
      `deepseek-harness-adapter.mjs must never reference ${forbiddenRef}`
    );
  }

  const sidecarCtlPath = path.join(PROJECT_ROOT, 'adapters', 'deepseek-harness', 'sidecar-ctl.mjs');
  assert.equal(fs.existsSync(sidecarCtlPath), true, 'Expected adapters/deepseek-harness/sidecar-ctl.mjs');
  const sidecarCtlCode = stripComments(fs.readFileSync(sidecarCtlPath, 'utf8'));
  for (const forbiddenDir of ['.dsh', '.gemini', '.codex', 'hosts/opencode', 'hosts/codex']) {
    assert.equal(
      sidecarCtlCode.includes(forbiddenDir),
      false,
      `sidecar-ctl.mjs must never reference ${forbiddenDir}`
    );
  }

  // Core orchestration files must remain host-agnostic (zero deepseek-harness hardcoding)
  for (const coreRel of [
    'src/shared/dispatcher.mjs',
    'src/sidecar/daemon.mjs',
    'src/server/mcp-server.mjs',
    'src/shared/operations.mjs',
    'src/shared/hosts/registry.mjs',
  ]) {
    const coreCode = stripComments(fs.readFileSync(path.join(PROJECT_ROOT, coreRel), 'utf8'));
    assert.equal(
      coreCode.includes('deepseek-harness'),
      false,
      `${coreRel} must not hardcode deepseek-harness`
    );
  }

  // Production dependencies strictly 3 & CLI command count strictly 26
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}).sort(), [
    '@modelcontextprotocol/ext-apps',
    '@modelcontextprotocol/sdk',
    'zod',
  ]);
  assert.equal(CLI_COMMANDS.length, 26);

  // Zero U+00B7 and zero real token fixtures across Phase 3 files
  const middleDot = '\u00b7';
  const tokenRe = /(xoxb|xapp|xoxe-1)-[0-9]{6,}/;
  const checkFiles = [
    adapterPath,
    path.join(PROJECT_ROOT, 'src', 'shared', 'hosts', 'index.mjs'),
    path.join(PROJECT_ROOT, 'scripts', 'install-local.mjs'),
    path.join(PROJECT_ROOT, 'README.md'),
    path.join(PROJECT_ROOT, 'test', 'deepseek-harness-adapter.test.mjs'),
  ];
  const dshAdaptersDir = path.join(PROJECT_ROOT, 'adapters', 'deepseek-harness');
  if (fs.existsSync(dshAdaptersDir)) {
    for (const entry of fs.readdirSync(dshAdaptersDir)) {
      const full = path.join(dshAdaptersDir, entry);
      if (fs.statSync(full).isFile()) checkFiles.push(full);
    }
  }
  const distHtmlPath = path.join(PROJECT_ROOT, 'dist', 'app.html');
  if (fs.existsSync(distHtmlPath)) checkFiles.push(distHtmlPath);

  for (const file of checkFiles) {
    const txt = fs.readFileSync(file, 'utf8');
    assert.equal(txt.includes(middleDot), false, `${path.relative(PROJECT_ROOT, file)} must not contain U+00B7`);
    assert.equal(tokenRe.test(txt), false, `${path.relative(PROJECT_ROOT, file)} must not contain real token patterns`);
  }
});
