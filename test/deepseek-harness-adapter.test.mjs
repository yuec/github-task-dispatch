import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { CLI_COMMANDS } from '../src/cli/run-cli.mjs';
import { bindConversation, normalizeConfig, saveConfig } from '../src/shared/config.mjs';
import {
  relayAssistantChannelReply,
  setChannelSecret,
} from '../src/shared/channels/index.mjs';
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
  uiSurface: 'native-sidebar',
  lifecycleHooks: 'none',
  sidecarHost: 'managed-child',
  sidecarControl: 'panel-managed',
  receiptProbe: 'none',
  replyRelay: 'bridge-event',
  sessionCleanup: 'none',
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
      false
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
    'sidecars',
    'scripts/workspace-hook.mjs',
  ]) {
    assert.equal(manifest.includeItems.includes(excluded), false, `Must exclude: ${excluded}`);
  }
  assert.ok(manifest.includeItems.includes('rules'));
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
      'sidecars',
      'scripts/workspace-hook.mjs',
    ]) {
      assert.equal(
        fs.existsSync(path.join(tmpInstall, excluded)),
        false,
        `Installed bundle must omit ${excluded}`
      );
    }
    assert.equal(fs.existsSync(path.join(tmpInstall, 'rules', 'AGENTS.md')), true);
    assert.equal(
      fs.readFileSync(path.join(tmpInstall, 'rules', 'AGENTS.md'), 'utf8'),
      fs.readFileSync(path.join(PROJECT_ROOT, 'rules', 'AGENTS.md'), 'utf8')
    );
    for (const skillName of ['dispatch-setup', 'dispatch-roles', 'dispatch-tasks', 'dispatch-channel', 'dispatch-diagnostics']) {
      const skillText = fs.readFileSync(path.join(tmpInstall, 'skills', skillName, 'SKILL.md'), 'utf8');
      assert.doesNotMatch(skillText, /\.gemini\/config\/plugins\/github-task-dispatch\/bin\/dispatch\.mjs|\$GTD /);
      assert.match(skillText, new RegExp(`${tmpInstall.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*bin[\\\\/]dispatch\\.mjs`));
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
  const opsSubmodules = fs
    .readdirSync(path.join(PROJECT_ROOT, 'src', 'shared', 'operations'))
    .filter((f) => f.endsWith('.mjs'))
    .map((f) => path.posix.join('src/shared/operations', f));
  for (const coreRel of [
    'src/shared/dispatcher.mjs',
    'src/sidecar/daemon.mjs',
    'src/server/mcp-server.mjs',
    'src/shared/operations.mjs',
    ...opsSubmodules,
    'src/shared/hosts/registry.mjs',
  ]) {
    const coreCode = stripComments(fs.readFileSync(path.join(PROJECT_ROOT, coreRel), 'utf8'));
    assert.equal(
      coreCode.includes('deepseek-harness'),
      false,
      `${coreRel} must not hardcode deepseek-harness`
    );
  }

  // Production dependencies strictly 3 & CLI command count strictly 36
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}).sort(), [
    '@modelcontextprotocol/ext-apps',
    '@modelcontextprotocol/sdk',
    'zod',
  ]);
  assert.equal(CLI_COMMANDS.length, 36);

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

test('pull-only pane dispatch is atomically claimed, injected, acknowledged, and heartbeated', async t => {
  const tmpHome = makeTempDir('gtd-dsh-pane-home-');
  const tmpData = path.join(tmpHome, '.github-task-dispatch', 'hosts', 'deepseek-harness');
  const repoDir = path.join(tmpHome, 'acme-app');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  const cfg = normalizeConfig({
    dispatchEnabled: true,
    repos: [{ repo: 'acme/app', alias: 'app', localPath: repoDir, enabled: true }],
    subscriptions: [
      {
        id: 'sub:acme__app:control',
        repo: 'acme/app',
        name: 'Control',
        unit: 'Control',
        role: 'control',
        enabled: true,
        routeMode: 'per-role',
        conversationId: 'dsh-conversation-1',
      },
    ],
  });
  const cfgPath = path.join(tmpData, 'config.json');
  fs.mkdirSync(tmpData, { recursive: true });
  saveConfig(cfg, cfgPath);

  const db = new DispatchDb(path.join(tmpData, 'dispatch.db'));
  db.claimDispatchEvent({
    eventKey: 'pane-event-1',
    subscriptionId: 'sub:acme__app:control',
    repo: 'acme/app',
    number: 0,
    unit: 'Control',
    slot: 'channel',
    routeMode: 'per-role',
    ruleReason: 'channel:slack:all_messages',
    promptPreview: '---\ngtd: channel | to: Control | sender: Alice\nsub: sub:acme__app:control\nch: C_ENG | th: 1700.1\n---\nhello from Slack',
  });
  db.updateDispatchStatus('pane-event-1', 'pending_pane', {
    detail: 'Host "deepseek-harness" uses pull-only dispatchTransport; queued for pane pull',
  });
  db.close();

  const client = startMcpStdioClient({
    serverPath: path.join(PROJECT_ROOT, 'src', 'server', 'mcp-server.mjs'),
    dataDir: tmpData,
    extraEnv: {
      HOME: tmpHome,
      GTD_HOST_ID: 'deepseek-harness',
      GITHUB_TASK_DISPATCH_CONFIG_PATH: cfgPath,
    },
  });
  t.after(async () => {
    await client.close();
    cleanupTempDir(tmpHome);
    cleanupTempDir(tmpData);
  });

  await client.init();
  const stateRes = await client.rpc(2, 'tools/call', {
    name: 'ui_get_state',
    arguments: { conversationId: 'dsh-conversation-1' },
  });
  assert.equal(stateRes.result?.structuredContent?.hostInfo?.id, 'deepseek-harness');
  assert.equal(stateRes.result?.structuredContent?.pendingPaneCount, 1);

  const ownerDb = new DispatchDb(path.join(tmpData, 'dispatch.db'));
  const owners = ownerDb.getKv('active_pane_owners', {});
  assert.equal(
    owners['acme/app:conversation:dsh-conversation-1']?.conversationId,
    'dsh-conversation-1'
  );
  ownerDb.close();

  const claimRes = await client.rpc(3, 'tools/call', {
    name: 'ui_action',
    arguments: {
      action: 'ui_claim_pending_dispatch',
      params: { repo: 'acme/app' },
      conversationId: 'dsh-conversation-1',
    },
  });
  const claimed = claimRes.result?.structuredContent;
  assert.equal(claimed?.ok, true);
  assert.equal(claimed?.dispatches?.length, 1);
  assert.match(claimed.dispatches[0].prompt, /hello from Slack/);

  const claimDb = new DispatchDb(path.join(tmpData, 'dispatch.db'));
  assert.equal(claimDb.getDispatchByEventKey('pane-event-1')?.status, 'pane_claimed');
  claimDb.close();

  const completeRes = await client.rpc(4, 'tools/call', {
    name: 'ui_action',
    arguments: {
      action: 'ui_complete_pending_dispatch',
      params: {
        eventKey: 'pane-event-1',
        success: true,
        detail: 'DeepSeek 侧栏已注入当前会话',
      },
      conversationId: 'dsh-conversation-1',
    },
  });
  assert.equal(completeRes.result?.structuredContent?.ok, true);
  assert.equal(completeRes.result?.structuredContent?.status, 'sent');

  const heartbeatRes = await client.rpc(5, 'tools/call', {
    name: 'ui_action',
    arguments: {
      action: 'ui_heartbeat',
      params: { repo: 'acme/app' },
      conversationId: 'dsh-conversation-1',
    },
  });
  assert.equal(heartbeatRes.result?.structuredContent?.ok, true);
  assert.equal(heartbeatRes.result?.structuredContent?.pendingPaneCount, 0);
});

test('DeepSeek native sidebar injects ui/message into the retained current session', async () => {
  const source = fs.readFileSync(path.join(PROJECT_ROOT, 'dsh', 'client.js'), 'utf8');
  let moduleDefinition;
  let messageHandler;
  let frameWindow;
  const posted = [];
  const promptCalls = [];
  const session = {
    id: 'dsh-session-1',
    retainedBy: { mainView: 1 },
  };
  const sessions = {
    list: {
      getSnapshot: () => ({ byId: { [session.id]: session } }),
      subscribe: () => () => {},
    },
    binding: id =>
      id === session.id
        ? {
            session: {
              prompt: async (content, mode) => {
                promptCalls.push({ content, mode });
                return { ok: true, value: { accepted: true } };
              },
            },
          }
        : undefined,
  };
  const fakeWindow = {
    __ModuleLoader__: {
      load(definition) {
        moduleDefinition = definition;
      },
    },
    addEventListener(type, handler) {
      if (type === 'message') messageHandler = handler;
    },
    removeEventListener() {},
  };
  const React = {
    createElement(type, props, ...children) {
      if (typeof type === 'function') return type(props || {});
      if (type === 'iframe') {
        frameWindow = { postMessage: value => posted.push(value) };
        props?.ref && (props.ref.current = { contentWindow: frameWindow });
      }
      return { type, props, children };
    },
    useRef(initialValue) {
      return { current: initialValue };
    },
    useState(initialValue) {
      return [initialValue, () => {}];
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      return getSnapshot();
    },
    useEffect(effect) {
      effect();
    },
  };
  const context = vm.createContext({
    window: fakeWindow,
    setInterval,
    clearInterval,
    fetch: async () => {
      throw new Error('ui/message should be handled by the native session bridge');
    },
  });
  vm.runInContext(source, context, { filename: 'dsh/client.js' });
  assert.ok(moduleDefinition, 'DeepSeek client module should register');
  const plugin = moduleDefinition.factory(name => {
    assert.equal(name, 'react');
    return React;
  });

  let renderPanel;
  const sidebarRight = {
    mounted: {
      getSnapshot: () => session.id,
      subscribe: () => () => {},
    },
    openTab() {},
  };
  const ctx = {
    get(name) {
      if (name === 'sessions') return sessions;
      if (name === 'sidebarRightTabs') return { register: () => () => {} };
      if (name === 'sidebarRight') return sidebarRight;
      return undefined;
    },
    slots: {
      inject(_name, factory) {
        factory();
      },
      register(_definition, render) {
        renderPanel = render;
        return {};
      },
    },
  };
  plugin.apply(ctx);
  assert.equal(typeof renderPanel, 'function');
  renderPanel();
  assert.equal(typeof messageHandler, 'function');

  await messageHandler({
    source: frameWindow,
    data: {
      jsonrpc: '2.0',
      id: 7,
      method: 'ui/message',
      params: { role: 'user', content: [{ type: 'text', text: '来自 Slack 的待投递消息' }] },
    },
  });

  assert.deepEqual(JSON.parse(JSON.stringify(promptCalls)), [
    {
      content: [{ type: 'text', text: '来自 Slack 的待投递消息' }],
      mode: 'queue',
    },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(posted)), [
    { jsonrpc: '2.0', id: 7, result: { isError: false } },
  ]);
  assert.match(
    fs.readFileSync(path.join(PROJECT_ROOT, 'dsh', 'index.mjs'), 'utf8'),
    /hostCapabilities:\s*\{\s*message:\s*\{\s*text:\s*\{\}\s*\}\s*\}/
  );
});

test('DeepSeek native bridge uses the current anonymous WebServer route contract', () => {
  const source = fs.readFileSync(path.join(PROJECT_ROOT, 'dsh', 'index.mjs'), 'utf8');
  assert.doesNotMatch(source, /requestRejection\s*\(/);
  assert.match(
    source,
    /webServer\.register\(\{\s*kind:\s*['"]prefix['"],\s*path:\s*ROUTE_PREFIX,\s*auth:\s*['"]anonymous['"],\s*handler\s*\}\)/s,
  );
});

test('DeepSeek native plugin loads the canonical Agent Rules through systemPrompt', () => {
  const source = fs.readFileSync(path.join(PROJECT_ROOT, 'dsh', 'index.mjs'), 'utf8');
  assert.match(source, /export const inject = \['webServer', 'connection', 'systemPrompt'\]/);
  assert.match(source, /ctx\.systemPrompt\.section\(/);
  assert.match(source, /readAgentRules\(ROOT\)/);
  assert.doesNotMatch(source, /CONTROL_CHANNEL_REPLY_CONTRACT/);
});

test('DeepSeek native plugin binds managed Sidecar lifecycle to plugin reload', () => {
  const source = fs.readFileSync(path.join(PROJECT_ROOT, 'dsh', 'index.mjs'), 'utf8');
  assert.match(source, /setSidecarLifecyclePaused/);
  assert.match(source, /stopManagedSidecar/);
  assert.match(source, /waitForManagedSidecarStopped/);
  assert.match(source, /prepareSidecarForPluginStart\(\)/);
  assert.match(source, /stopSidecarForPluginLifecycle\(\)/);
});

test('DeepSeek binding validates the model declaration and preserves fallbacks', () => {
  const cfg = normalizeConfig({
    repos: [{ repo: 'acme/app', enabled: true }],
    subscriptions: [{
      id: 'sub:acme__app:control',
      repo: 'acme/app',
      name: 'Control',
      unit: 'Control',
      role: 'control',
      enabled: true,
      routeMode: 'per-role',
    }],
  });
  const bound = bindConversation(cfg, {
    subscriptionId: 'sub:acme__app:control',
    conversationId: 'dsh-session-1',
    model: 'deepseek-official/deepseek-flash',
    fallbackModels: ['deepseek-official/deepseek-chat'],
  });
  assert.equal(bound.subscription.model, 'deepseek-official/deepseek-flash');
  assert.deepEqual(bound.subscription.fallbackModels, ['deepseek-official/deepseek-chat']);
  assert.throws(
    () => bindConversation(cfg, {
      subscriptionId: 'sub:acme__app:control',
      conversationId: 'dsh-session-2',
      model: 'deepseek flash',
    }),
    /Invalid model declaration/
  );
});

test('DeepSeek native sidebar relays a completed Control answer once with the original Slack ref', async () => {
  const source = fs.readFileSync(path.join(PROJECT_ROOT, 'dsh', 'client.js'), 'utf8');
  let moduleDefinition;
  let messageHandler;
  let frameWindow;
  let eventListener;
  let snapshot = { entries: [] };
  const posted = [];
  const relayRequests = [];
  const session = {
    id: 'dsh-session-control-1',
    retainedBy: { mainView: 1 },
  };
  const sessions = {
    list: {
      getSnapshot: () => ({ byId: { [session.id]: session } }),
      subscribe: () => () => {},
    },
    binding: id => id === session.id
      ? {
          eventSource: {
            getSnapshot: () => snapshot,
            subscribe(listener) {
              eventListener = listener;
              return () => {
                if (eventListener === listener) eventListener = null;
              };
            },
          },
          session: {
            prompt: async () => ({ ok: true, value: { accepted: true } }),
          },
        }
      : undefined,
  };
  const fakeWindow = {
    __ModuleLoader__: {
      load(definition) {
        moduleDefinition = definition;
      },
    },
    addEventListener(type, handler) {
      if (type === 'message') messageHandler = handler;
    },
    removeEventListener() {},
  };
  const React = {
    createElement(type, props, ...children) {
      if (typeof type === 'function') return type(props || {});
      if (type === 'iframe') {
        frameWindow = { postMessage: value => posted.push(value) };
        props?.ref && (props.ref.current = { contentWindow: frameWindow });
      }
      return { type, props, children };
    },
    useRef(initialValue) {
      return { current: initialValue };
    },
    useState(initialValue) {
      return [initialValue, () => {}];
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      return getSnapshot();
    },
    useEffect(effect) {
      effect();
    },
  };
  const context = vm.createContext({
    window: fakeWindow,
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    fetch: async (_url, init) => {
      relayRequests.push(JSON.parse(init.body));
      return { ok: true, json: async () => ({ result: { isError: false } }) };
    },
  });
  vm.runInContext(source, context, { filename: 'dsh/client.js' });
  const plugin = moduleDefinition.factory(name => {
    assert.equal(name, 'react');
    return React;
  });
  const sidebarRight = {
    mounted: {
      getSnapshot: () => session.id,
      subscribe: () => () => {},
    },
    openTab() {},
  };
  const ctx = {
    get(name) {
      if (name === 'sessions') return sessions;
      if (name === 'sidebarRightTabs') return { register: () => () => {} };
      if (name === 'sidebarRight') return sidebarRight;
      return undefined;
    },
    slots: {
      inject(_name, factory) {
        factory();
      },
      register(_definition, render) {
        return render;
      },
    },
  };
  plugin.apply(ctx);
  // The panel render installs the iframe message bridge and captures its source window.
  const renderPanel = ctx.slots.register({}, () => {});
  assert.equal(typeof renderPanel, 'function');
  // Re-register with a real render callback because the host slot mock above is intentionally minimal.
  let panelRender;
  ctx.slots.register = (_definition, render) => {
    panelRender = render;
    return {};
  };
  plugin.apply(ctx);
  panelRender();
  assert.equal(typeof messageHandler, 'function');

  const prompt = [
    '---',
    'gtd: channel | to: Control | sender: Bob',
    'sub: sub:acme__app:control',
    'ch: C_ENG | th: 1700000004.000000',
    '---',
    'please review',
  ].join('\n');
  await messageHandler({
    source: frameWindow,
    data: {
      jsonrpc: '2.0',
      id: 8,
      method: 'ui/message',
      params: { role: 'user', content: [{ type: 'text', text: prompt }] },
    },
  });
  snapshot = {
    entries: [{
      type: 'event',
      event: {
        seq: 1,
        type: 'turn/start',
        data: { turn: 1 },
      },
    }, {
      type: 'event',
      event: {
        seq: 2,
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          message: { content: [{ type: 'text', text: '中间规划内容，不应回传。' }] },
        },
      },
    }],
  };
  eventListener?.();
  await new Promise(resolve => setTimeout(resolve, 900));
  assert.equal(relayRequests.length, 0);

  snapshot = {
    entries: [{
      type: 'event',
      event: {
        seq: 1,
        type: 'turn/start',
        data: { turn: 1 },
      },
    }, {
      type: 'event',
      event: {
        seq: 2,
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          message: { content: [{ type: 'text', text: '中间规划内容，不应回传。' }] },
        },
      },
    }, {
      type: 'event',
      event: {
        seq: 3,
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 2,
          message: { content: [{ type: 'text', text: '已完成审查并回传。' }] },
        },
      },
    }, {
      type: 'event',
      event: {
        seq: 4,
        type: 'turn/end',
        data: { turn: 1 },
      },
    }],
  };
  eventListener?.();
  await new Promise(resolve => setTimeout(resolve, 900));

  assert.equal(relayRequests.length, 1);
  const relay = relayRequests[0];
  assert.equal(relay.params.name, 'ui_channel_action');
  assert.equal(relay.params.arguments.action, 'ui_channel_relay_assistant');
  assert.deepEqual(relay.params.arguments.params, {
    subscriptionId: 'sub:acme__app:control',
    channelId: 'C_ENG',
    threadId: '1700000004.000000',
    messageId: '1700000004.000000',
    text: '已完成审查并回传。',
    replyKey: 'deepseek:dsh-session-control-1:1700000004.000000',
  });
  assert.deepEqual(JSON.parse(JSON.stringify(posted)), [
    { jsonrpc: '2.0', id: 8, result: { isError: false } },
  ]);
});

test('assistant relay sends one Slack reply and deduplicates an existing bot thread reply', async () => {
  const dir = makeTempDir('gtd-dsh-relay-');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  const db = new DispatchDb(path.join(dir, 'dispatch.db'));
  try {
    setChannelSecret('acct-ctrl', { botToken: 'xoxb-mock-relay-token' }, secretsPath);
    const cfg = normalizeConfig({
      channelAccounts: [{
        id: 'acct-ctrl',
        provider: 'slack',
        accountId: 'U_BOT',
        botId: 'B_BOT',
        accountName: 'control-bot',
      }],
      subscriptions: [{
        id: 'sub:acme__app:control',
        repo: 'acme/app',
        name: 'Control',
        unit: 'Control',
        role: 'control',
        enabled: true,
        routeMode: 'per-role',
        humanChannel: {
          enabled: true,
          provider: 'slack',
          accountId: 'acct-ctrl',
          channelId: 'C_ENG',
        },
      }],
    });
    const posted = [];
    const fetchFn = async (_url, init) => {
      posted.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({ ok: true, channel: 'C_ENG', ts: '1700000004.000001' }) };
    };
    const first = await relayAssistantChannelReply(db, cfg, {
      subscriptionId: 'sub:acme__app:control',
      provider: 'slack',
      channelId: 'C_ENG',
      threadId: '1700000004.000000',
      text: '已完成审查并回传。',
      replyKey: 'deepseek:dsh-session-control-1:1700000004.000000',
      fetchFn,
      sleepFn: async () => {},
      secretsPath,
    });
    const second = await relayAssistantChannelReply(db, cfg, {
      subscriptionId: 'sub:acme__app:control',
      provider: 'slack',
      channelId: 'C_ENG',
      threadId: '1700000004.000000',
      text: '重复回传不应发送。',
      replyKey: 'deepseek:dsh-session-control-1:1700000004.000000',
      fetchFn,
      sleepFn: async () => {},
      secretsPath,
    });
    assert.equal(first.ok, true);
    assert.equal(first.duplicate, false);
    assert.equal(second.duplicate, true);
    assert.equal(posted.filter((body) => body.channel).length, 1);
    assert.equal(posted[0].thread_ts, '1700000004.000000');

    db.upsertChannelMessages('sub:acme__app:control', 'slack', 'C_ENG', [{
      messageId: '1700000005.000001',
      threadId: '1700000005.000000',
      channelId: 'C_ENG',
      senderId: 'U_BOT',
      senderName: 'control-bot',
      botId: 'B_BOT',
      isBot: true,
      direction: 'outbound',
      text: '已通过 agent_sent 发送。',
      createdAtMs: Date.now(),
      raw: { source: 'agent_sent' },
    }]);
    const agentSentDuplicate = await relayAssistantChannelReply(db, cfg, {
      subscriptionId: 'sub:acme__app:control',
      provider: 'slack',
      channelId: 'C_ENG',
      threadId: '1700000005.000000',
      text: 'agent_sent 发送后不应再次回传。',
      replyKey: 'deepseek:agent-sent-dedupe:1700000005.000000',
      fetchFn,
      sleepFn: async () => {},
      secretsPath,
    });
    assert.equal(agentSentDuplicate.duplicate, true);
    assert.equal(posted.filter((body) => body.channel).length, 1);

    // Human UI send (ui_sent) must NOT suppress subsequent assistant relay in the same thread
    db.upsertChannelMessages('sub:acme__app:control', 'slack', 'C_ENG', [{
      messageId: '1700000006.000001',
      threadId: '1700000006.000000',
      channelId: 'C_ENG',
      senderId: 'U_HUMAN',
      senderName: 'Alice',
      botId: '',
      isBot: false,
      direction: 'inbound',
      text: '人类在侧栏发送的追问',
      createdAtMs: Date.now(),
      raw: { source: 'ui_sent' },
    }]);
    const afterHumanUiSent = await relayAssistantChannelReply(db, cfg, {
      subscriptionId: 'sub:acme__app:control',
      provider: 'slack',
      channelId: 'C_ENG',
      threadId: '1700000006.000000',
      text: 'Control 正常回传此线程。',
      replyKey: 'deepseek:ui-sent-not-deduped:1700000006.000000',
      fetchFn,
      sleepFn: async () => {},
      secretsPath,
    });
    assert.equal(afterHumanUiSent.duplicate, false);
    assert.equal(posted.filter((body) => body.channel).length, 2);

    const stored = db.listChannelMessages({
      subscriptionId: 'sub:acme__app:control',
      channelId: 'C_ENG',
      threadId: '1700000004.000000',
    });
    assert.equal(stored.filter(item => item.is_bot && item.direction === 'outbound').length, 1);
  } finally {
    db.close();
    cleanupTempDir(dir);
  }
});

test('DeepSeek Harness panel-managed Sidecar auto-starts, respects manual stop/paused, and resumes via ui_check_health', async () => {
  const home = makeTempDir('gtd-dsh-panel-sidecar-');
  const dataDir = path.join(home, '.github-task-dispatch', 'hosts', 'deepseek-harness');
  fs.mkdirSync(dataDir, { recursive: true });
  const cfgPath = path.join(dataDir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ dispatchEnabled: true, notifyDesktop: false }));
  const mockGh = writeStubExecutable(home, 'gh', '#!/bin/sh\necho \'{"login":"octocat"}\'\n');
  const serverPath = path.join(PROJECT_ROOT, 'src', 'server', 'mcp-server.mjs');
  const sidecarCtlPath = path.join(PROJECT_ROOT, 'adapters', 'deepseek-harness', 'sidecar-ctl.mjs');
  const connect = () =>
    startMcpStdioClient({
      serverPath,
      dataDir,
      extraEnv: {
        HOME: home,
        GTD_HOST_ID: 'deepseek-harness',
        GTD_NO_SIDECAR_AUTOSTART: '0',
        GITHUB_TASK_DISPATCH_GH_BIN: mockGh,
        GITHUB_TASK_DISPATCH_DISABLE_OSASCRIPT: '1',
      },
    });
  const lockPath = path.join(dataDir, 'sidecar.lock');
  const readOwnerPid = () => {
    if (!fs.existsSync(lockPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid || null;
    } catch {
      return null;
    }
  };
  const health = async (client, id, params = {}) => {
    const res = await client.rpc(id, 'tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_check_health', params },
    });
    return res.result.structuredContent;
  };
  const clients = [];
  try {
    const firstClient = connect();
    clients.push(firstClient);
    await firstClient.init();
    const firstPid = await waitForCondition(
      () => {
        const pid = readOwnerPid();
        return pid && isPidAlive(pid) ? pid : null;
      },
      { label: 'DeepSeek Harness automatic Sidecar start', timeoutMs: 10_000 }
    );
    const aliveHealth = await waitForCondition(
      async () => {
        const h = await health(firstClient, 2);
        return h?.sidecar?.running && h?.sidecar?.pid === firstPid ? h : null;
      },
      { label: 'DeepSeek Harness Sidecar heartbeat', timeoutMs: 8_000 }
    );
    assert.equal(aliveHealth.sidecar.running, true);
    assert.equal(aliveHealth.state.hostInfo.capabilities.sidecarControl, 'panel-managed');
    assert.equal(typeof aliveHealth.schemaVersion, 'number');
    assert.deepEqual(aliveHealth.sidecarPause, { paused: false, lifecyclePaused: false });
    assert.equal(aliveHealth.unconfirmedDeliveries, 0);
    assert.deepEqual(aliveHealth.state.hostInfo.capabilities, EXPECTED_CAPABILITIES);

    // Manual stop writes sidecar.paused so a newly opened MCP client does not auto-restart it.
    execFileSync(process.execPath, [sidecarCtlPath, 'stop', '--data-dir', dataDir], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, HOME: home, GTD_HOST_ID: 'deepseek-harness' },
      encoding: 'utf8',
    });
    await waitForCondition(() => !isPidAlive(firstPid), {
      label: 'DeepSeek Harness manual Sidecar stop',
    });
    assert.equal(fs.existsSync(path.join(dataDir, 'sidecar.paused')), true);
    await firstClient.close();

    const reopenedClient = connect();
    clients.push(reopenedClient);
    await reopenedClient.init();
    const pausedHealth = await health(reopenedClient, 2);
    assert.equal(pausedHealth.state.sidecar.running, false);
    assert.equal(pausedHealth.state.sidecar.status, 'paused');
    assert.deepEqual(pausedHealth.sidecarPause, { paused: true, lifecyclePaused: false });
    assert.deepEqual(pausedHealth.state.sidecarPause, { paused: true, lifecyclePaused: false });

    // ui_check_health({ startSidecar: true }) clears sidecar.paused and starts a new Sidecar.
    const resumed = await health(reopenedClient, 3, { startSidecar: true });
    assert.equal(resumed.sidecar.running, true);
    assert.equal(resumed.state.sidecar.running, true);
    const secondPid = readOwnerPid();
    assert.ok(secondPid && isPidAlive(secondPid));
    assert.equal(resumed.sidecar.pid, secondPid);
    assert.equal(resumed.state.sidecar.pid, secondPid);
    assert.equal(fs.existsSync(path.join(dataDir, 'sidecar.paused')), false);
  } finally {
    await Promise.all(clients.map((c) => c.close()));
    const ownerPid = readOwnerPid();
    if (ownerPid && isPidAlive(ownerPid)) {
      try {
        process.kill(ownerPid, 'SIGTERM');
      } catch {
        // ignore
      }
      await waitForCondition(() => !isPidAlive(ownerPid), {
        label: 'DeepSeek Harness test Sidecar cleanup',
      });
    }
    cleanupTempDir(home);
  }
});

test('DeepSeek native bridge enforces loopback Origin/Host checks and returns semantic 400/413/403 responses', async () => {
  const tmpDir = makeTempDir('gtd-dsh-bridge-sec-');
  const dataDir = path.join(tmpDir, 'data');
  const appHtmlPath = path.join(tmpDir, 'app.html');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(appHtmlPath, '<!doctype html><html><body>ok</body></html>', 'utf8');

  const http = await import('node:http');
  const { createBridgeHandler, isLoopbackHostHeader, isLoopbackOriginHeader } = await import('../dsh/index.mjs');

  assert.equal(isLoopbackHostHeader(undefined), true);
  assert.equal(isLoopbackHostHeader('127.0.0.1:3080'), true);
  assert.equal(isLoopbackHostHeader('localhost:3080'), true);
  assert.equal(isLoopbackHostHeader('[::1]:3080'), true);
  assert.equal(isLoopbackHostHeader('::1'), true);
  assert.equal(isLoopbackHostHeader('evil.example:3080'), false);
  assert.equal(isLoopbackHostHeader('127.0.0.1@evil.example'), false);
  assert.equal(isLoopbackHostHeader(''), false);

  assert.equal(isLoopbackOriginHeader(undefined), true);
  assert.equal(isLoopbackOriginHeader('http://127.0.0.1:3080'), true);
  assert.equal(isLoopbackOriginHeader('http://localhost:3080'), true);
  assert.equal(isLoopbackOriginHeader('http://[::1]:3080'), true);
  assert.equal(isLoopbackOriginHeader('http://127.0.0.1:3080', '127.0.0.1:3080'), true);
  assert.equal(isLoopbackOriginHeader('http://localhost:3080', '127.0.0.1:3080'), true);
  assert.equal(isLoopbackOriginHeader('http://[::1]:3080', 'localhost:3080'), true);
  assert.equal(isLoopbackOriginHeader('http://127.0.0.1', '127.0.0.1:80'), true);
  assert.equal(isLoopbackOriginHeader('https://127.0.0.1', '127.0.0.1:443'), true);
  assert.equal(isLoopbackOriginHeader('http://127.0.0.1:9999', '127.0.0.1:3080'), false);
  assert.equal(isLoopbackOriginHeader('http://localhost:5173', 'localhost:3080'), false);
  assert.equal(isLoopbackOriginHeader('http://127.0.0.1', '127.0.0.1:3080'), false);
  assert.equal(isLoopbackOriginHeader('https://evil.example'), false);
  assert.equal(isLoopbackOriginHeader('http://localhost.evil.example'), false);
  assert.equal(isLoopbackOriginHeader('null'), false);
  assert.equal(isLoopbackOriginHeader('file://'), false);

  const calls = [];
  const handler = createBridgeHandler({
    appHtmlPath,
    bridge: {
      async call(message) {
        calls.push(message);
        if (message?.method === 'explode') {
          throw new Error('bridge boom');
        }
        return { jsonrpc: '2.0', id: message?.id, result: { ok: true, echo: message?.method || '' } };
      },
    },
  });

  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const rawRequest = ({ method = 'GET', reqPath = '/github-task-dispatch/api/app', headers = {}, body = null }) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method,
          path: reqPath,
          headers,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            resolve({
              status: res.statusCode,
              headers: res.headers,
              text: Buffer.concat(chunks).toString('utf8'),
            });
          });
        }
      );
      req.on('error', reject);
      if (body !== null) req.write(body);
      req.end();
    });

  try {
    // 1. Cross-site & cross-port loopback Origin & non-loopback Host rejected with 403
    for (const badOrigin of [
      'https://evil.example',
      'http://localhost.evil.example:3080',
      'http://127.0.0.1.nip.io:3080',
      `http://127.0.0.1:${port + 1}`,
      `http://localhost:${port + 2}`,
      'http://127.0.0.1',
      'null',
      'file://',
    ]) {
      const resGet = await rawRequest({
        method: 'GET',
        reqPath: '/github-task-dispatch/api/app',
        headers: { host: `127.0.0.1:${port}`, origin: badOrigin },
      });
      assert.equal(resGet.status, 403, `GET /app must reject Origin ${badOrigin}`);
      assert.equal(JSON.parse(resGet.text).ok, false);

      const resPost = await rawRequest({
        method: 'POST',
        reqPath: '/github-task-dispatch/api/call',
        headers: {
          host: `127.0.0.1:${port}`,
          origin: badOrigin,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ui/initialize' }),
      });
      assert.equal(resPost.status, 403, `POST /call must reject Origin ${badOrigin}`);
    }

    for (const badHost of ['evil.example:3080', '192.168.1.5:3080', 'localhost.evil.example', '127.0.0.1@evil.example']) {
      const res = await rawRequest({
        method: 'GET',
        reqPath: '/github-task-dispatch/api/app',
        headers: { host: badHost },
      });
      assert.equal(res.status, 403, `Must reject Host ${badHost}`);
    }
    assert.equal(calls.length, 0);

    // 2. Valid loopback origins & missing Origin same-host requests succeed
    for (const origin of [
      undefined,
      `http://127.0.0.1:${port}`,
      `http://localhost:${port}`,
      `http://[::1]:${port}`,
    ]) {
      const headers = {
        host: `localhost:${port}`,
        'content-type': 'application/json',
        ...(origin ? { origin } : {}),
      };
      const res = await rawRequest({
        method: 'POST',
        reqPath: '/github-task-dispatch/api/call',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'ui/initialize' }),
      });
      assert.equal(res.status, 200);
      assert.equal(JSON.parse(res.text).result.ok, true);
    }

    const appRes = await rawRequest({
      method: 'GET',
      reqPath: '/github-task-dispatch/api/app',
      headers: { host: `127.0.0.1:${port}` },
    });
    assert.equal(appRes.status, 200);
    assert.match(appRes.text, /<body>ok<\/body>/);

    // 3. Semantic 400 (non-JSON Content-Type, malformed JSON, non-object JSON) & 413 (oversized body)
    const badCt = await rawRequest({
      method: 'POST',
      reqPath: '/github-task-dispatch/api/call',
      headers: { host: `127.0.0.1:${port}`, 'content-type': 'text/plain' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ui/initialize' }),
    });
    assert.equal(badCt.status, 400);

    const badJson = await rawRequest({
      method: 'POST',
      reqPath: '/github-task-dispatch/api/call',
      headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      body: '{invalid json',
    });
    assert.equal(badJson.status, 400);

    const nonObjectJson = await rawRequest({
      method: 'POST',
      reqPath: '/github-task-dispatch/api/call',
      headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      body: JSON.stringify(['not', 'an', 'object']),
    });
    assert.equal(nonObjectJson.status, 400);

    const oversized = await rawRequest({
      method: 'POST',
      reqPath: '/github-task-dispatch/api/call',
      headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 12, pad: 'x'.repeat(520 * 1024) }),
    });
    assert.equal(oversized.status, 413);

    // 4. Bridge invocation errors still map to JSON-RPC 200 error payload
    const rpcErr = await rawRequest({
      method: 'POST',
      reqPath: '/github-task-dispatch/api/call',
      headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'explode' }),
    });
    assert.equal(rpcErr.status, 200);
    assert.equal(JSON.parse(rpcErr.text).error.message, 'bridge boom');

    // 5. Verify apply(ctx) wires the hardened handler under isolated dataDir
    const applyOut = runIsolatedNode(
      `
      import assert from 'node:assert/strict';
      import { Readable } from 'node:stream';
      import { apply } from './dsh/index.mjs';

      let registered = null;
      const dispose = apply({
        webServer: {
          register(entry) {
            registered = entry;
            return () => {};
          },
        },
        connection: {},
        systemPrompt: {
          getSectionOrder: () => 2000,
          section: () => () => {},
        },
        effect(fn) {
          fn();
        },
      });
      assert.equal(registered?.auth, 'anonymous');
      assert.equal(registered?.path, '/github-task-dispatch/api');

      const invoke = async ({ method, url, headers, body = '' }) => {
        const req = Readable.from(body ? [Buffer.from(body)] : []);
        req.method = method;
        req.url = url;
        req.headers = headers;
        let status = 0;
        let out = '';
        const res = {
          writeHead(code) { status = code; },
          end(chunk) { out = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || ''); },
        };
        await registered.handler(req, res);
        return { status, body: out };
      };

      const rejected = await invoke({
        method: 'POST',
        url: '/github-task-dispatch/api/call',
        headers: { host: '127.0.0.1:3080', origin: 'https://evil.example', 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(rejected.status, 403);

      const allowed = await invoke({
        method: 'POST',
        url: '/github-task-dispatch/api/call',
        headers: { host: '127.0.0.1:3080', origin: 'http://localhost:3080', 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ui/initialize' }),
      });
      assert.equal(allowed.status, 200);
      assert.equal(JSON.parse(allowed.body).result.hostInfo.name, 'DeepSeek Harness');

      dispose();
      console.log('OK');
      `,
      { env: { GITHUB_TASK_DISPATCH_DATA_DIR: dataDir } }
    );
    assert.equal(applyOut.trim(), 'OK');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    cleanupTempDir(tmpDir);
  }
});

test('deepseekHarnessAdapter declares sessionCleanup=none and returns unsupported honestly for all cleanup calls', async () => {
  const { deepseekHarnessAdapter } = await import('../src/shared/hosts/adapters/deepseek-harness-adapter.mjs');
  assert.equal(deepseekHarnessAdapter.capabilities.sessionCleanup, 'none');

  for (const method of ['getSessionStatus', 'archiveSession', 'deleteSession']) {
    const res = await deepseekHarnessAdapter[method]({ sessionId: 'dsh-sess-1' });
    assert.equal(res.ok, false);
    assert.equal(res.status, 'unsupported');
    assert.ok(typeof res.error === 'string' && res.error.length > 0);
  }
});
