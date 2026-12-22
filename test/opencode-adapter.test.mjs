import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CLI_COMMANDS } from '../src/cli/run-cli.mjs';
import { getDataDir, getToolchainStatus } from '../src/shared/paths.mjs';
import { assertHostAdapterContract } from './helpers/host-contract.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'gtd-opencode-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors
  }
}

function parseApiCall(args = []) {
  const out = {
    server: '',
    isServiceStatus: false,
    isApi: false,
    method: '',
    apiPath: '',
    rawData: undefined,
    data: undefined,
  };
  if (args[0] === 'service' && args[1] === 'status') {
    out.isServiceStatus = true;
    return out;
  }
  let idx = 0;
  if (args[idx] === '--server') {
    out.server = String(args[idx + 1] || '');
    idx += 2;
  }
  if (args[idx] === 'api') {
    out.isApi = true;
    out.method = String(args[idx + 1] || '').toUpperCase();
    out.apiPath = String(args[idx + 2] || '');
    for (let i = idx + 3; i < args.length; i++) {
      if (args[i] === '--data' || args[i] === '-d') {
        out.rawData = args[i + 1];
        if (typeof out.rawData === 'string') {
          out.data = JSON.parse(out.rawData);
        }
        i++;
      }
    }
  }
  return out;
}

function runIsolatedNode(code, { env = {}, cwd = PROJECT_ROOT } = {}) {
  const cleanEnv = { ...process.env };
  for (const key of [
    'GTD_HOST_ID',
    'GTD_HOST',
    'PLUGIN_DATA',
    'GITHUB_TASK_DISPATCH_DATA_DIR',
    'GITHUB_TASK_DISPATCH_INSTALL_DIR',
    'GITHUB_TASK_DISPATCH_OPENCODE_BIN',
    'OPENCODE_SERVER_URL',
    'GTD_OPENCODE_SERVER_URL',
    'ANTIGRAVITY_CONVERSATION_ID',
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
  for (const key of [
    'PLUGIN_DATA',
    'GTD_HOST_ID',
    'GTD_HOST',
    'OPENCODE_SERVER_URL',
    'GTD_OPENCODE_SERVER_URL',
    'ANTIGRAVITY_CONVERSATION_ID',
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
        clientInfo: { name: 'opencode-adapter-test', version: '1.0.0' },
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

// ---------------------------------------------------------------------------
// 1. Contract, registration, and orthogonal capability declarations
// ---------------------------------------------------------------------------

test('opencodeAdapter satisfies host contract and is statically registered in hosts registry', async () => {
  const mod = await import('../src/shared/hosts/adapters/opencode-adapter.mjs');
  const hosts = await import('../src/shared/hosts/index.mjs');

  assert.ok(mod.opencodeAdapter, 'Expected named export opencodeAdapter');
  assert.equal(typeof mod.parseOpenCodeModelRef, 'function', 'Expected named export parseOpenCodeModelRef');
  assertHostAdapterContract(mod.opencodeAdapter);

  assert.equal(mod.opencodeAdapter.id, 'opencode');
  assert.deepEqual(mod.opencodeAdapter.capabilities, {
    dispatchTransport: 'cli-session',
    livenessProbe: 'api',
    uiSurface: 'external-or-none',
    lifecycleHooks: 'none',
    sidecarHost: 'managed-child',
    sidecarControl: 'external-managed',
    receiptProbe: 'none',
    replyRelay: 'none',
    sessionCleanup: 'archive-and-delete',
  });

  // Static registration in src/shared/hosts/index.mjs
  assert.equal(hosts.opencodeAdapter?.id, 'opencode');
  assert.equal(hosts.getHostAdapter('opencode')?.id, 'opencode');
  const listed = hosts.listHostAdapters();
  assert.ok(listed.some((h) => h.id === 'opencode'), 'listHostAdapters must include opencode');
  assert.ok(listed.some((h) => h.id === 'antigravity'), 'listHostAdapters must keep antigravity');
  assert.equal(hosts.resolveActiveHostAdapter({}).id, 'antigravity');
  assert.equal(hosts.resolveActiveHostAdapter({ GTD_HOST_ID: 'opencode' }).id, 'opencode');
});

// ---------------------------------------------------------------------------
// 2. Model ref parsing, path isolation, runtime status, UI/hook honest stubs
// ---------------------------------------------------------------------------

test('opencodeAdapter parses provider/model[#variant], isolates dataDir, and keeps honest UI/hook stubs', async () => {
  const { opencodeAdapter, parseOpenCodeModelRef } = await import(
    '../src/shared/hosts/adapters/opencode-adapter.mjs'
  );
  const { antigravityAdapter } = await import(
    '../src/shared/hosts/adapters/antigravity-adapter.mjs'
  );

  // parseOpenCodeModelRef positive & edge cases
  const simpleRef = parseOpenCodeModelRef('openai/gpt-5.4');
  assert.equal(simpleRef?.providerID, 'openai');
  assert.equal(simpleRef?.id, 'gpt-5.4');
  assert.ok(!simpleRef?.variant);

  assert.deepEqual(parseOpenCodeModelRef('anthropic/claude-sonnet-4-5#high'), {
    providerID: 'anthropic',
    id: 'claude-sonnet-4-5',
    variant: 'high',
  });
  assert.deepEqual(parseOpenCodeModelRef('openrouter/meta-llama/llama-3.3-70b#low'), {
    providerID: 'openrouter',
    id: 'meta-llama/llama-3.3-70b',
    variant: 'low',
  });

  for (const invalid of ['', '   ', null, undefined, 'inherit', 'pro', 'flash', '/', 'openai/', '/gpt-5']) {
    assert.equal(parseOpenCodeModelRef(invalid), null, `Expected ${String(invalid)} to return null`);
  }

  // dataDir isolation from both Antigravity and OpenCode DB
  const home = makeTempDir('gtd-oc-home-');
  const binDir = makeTempDir('gtd-oc-bin-');
  const prevBinLeak = process.env.GITHUB_TASK_DISPATCH_OPENCODE_BIN;
  try {
    const expectedDir = path.join(home, '.github-task-dispatch', 'hosts', 'opencode');
    const resolvedDir = opencodeAdapter.resolveDataDir({ homeDir: home });
    assert.equal(resolvedDir, expectedDir);
    assert.notEqual(resolvedDir, antigravityAdapter.resolveDataDir({ homeDir: home }));
    assert.notEqual(resolvedDir, path.join(home, '.local', 'share', 'opencode'));

    // isOwnPluginDataDir positive & negative guards against .gemini bleed and legacy suffixes
    assert.equal(opencodeAdapter.isOwnPluginDataDir(expectedDir), true);
    assert.equal(opencodeAdapter.isOwnPluginDataDir(`${expectedDir}${path.sep}`), true);
    assert.equal(opencodeAdapter.isOwnPluginDataDir(path.join(home, 'github-task-dispatch-opencode')), false);
    for (const foreign of [
      '',
      null,
      path.join(home, '.gemini', 'antigravity', 'plugin_data', 'github-task-dispatch'),
      path.join(home, '.gemini', 'config', 'plugin-data', 'github-task-dispatch'),
      path.join(home, '.gemini', 'hosts', 'opencode'),
      path.join(home, '.local', 'share', 'opencode'),
      path.join(home, 'other-plugin'),
    ]) {
      assert.equal(opencodeAdapter.isOwnPluginDataDir(foreign), false, `Must reject foreign path: ${foreign}`);
    }

    // paths.mjs ignores foreign Antigravity PLUGIN_DATA when GTD_HOST_ID=opencode
    const isolatedDir = getDataDir({
      homeDir: home,
      env: {
        GTD_HOST_ID: 'opencode',
        PLUGIN_DATA: path.join(home, '.gemini', 'antigravity', 'plugin_data', 'github-task-dispatch'),
      },
    });
    assert.equal(isolatedDir, expectedDir);

    // Explicit GITHUB_TASK_DISPATCH_DATA_DIR override still works
    const explicitDir = path.join(home, 'explicit-oc-data');
    assert.equal(
      getDataDir({
        homeDir: home,
        env: { GTD_HOST_ID: 'opencode', GITHUB_TASK_DISPATCH_DATA_DIR: explicitDir },
      }),
      explicitDir
    );

    // getRuntimeStatus honors explicit env without leaking process.env
    const stubBin = writeStubExecutable(binDir, 'opencode-cli', '#!/bin/sh\necho opencode v2.6.4\n');
    process.env.GITHUB_TASK_DISPATCH_OPENCODE_BIN = stubBin;

    const fromExplicit = opencodeAdapter.getRuntimeStatus({
      homeDir: home,
      env: { GITHUB_TASK_DISPATCH_OPENCODE_BIN: stubBin },
    });
    assert.equal(fromExplicit.id, 'opencode');
    assert.equal(fromExplicit.label, 'opencode-cli');
    assert.equal(fromExplicit.bin, stubBin);
    assert.equal(fromExplicit.found, true);
    assert.equal(fromExplicit.source, 'env');

    const tc = getToolchainStatus({
      homeDir: home,
      env: { GTD_HOST_ID: 'opencode', GITHUB_TASK_DISPATCH_OPENCODE_BIN: stubBin },
    });
    assert.equal(tc.hostRuntime?.id, 'opencode');
    assert.equal(tc.hostRuntime?.label, 'opencode-cli');
    assert.equal(tc.hostRuntime?.found, true);
    assert.deepEqual(tc.agentapi, { bin: '', found: false, source: 'unsupported' });

    // Without env leak when explicit env is empty (may still find preferredPaths on macOS, so check source !== 'env')
    const withoutEnvVar = opencodeAdapter.getRuntimeStatus({
      homeDir: home,
      env: { PATH: '' },
    });
    assert.notEqual(withoutEnvVar.source, 'env');
    assert.notEqual(withoutEnvVar.bin, stubBin);

    // getCliCommand default and override
    const defaultCli = opencodeAdapter.getCliCommand({ env: {} });
    assert.match(defaultCli, /\.github-task-dispatch\/installs\/opencode\/bin\/dispatch\.mjs/);
    assert.equal(defaultCli.includes('.gemini'), false);
    assert.match(
      opencodeAdapter.getCliCommand({ env: { GITHUB_TASK_DISPATCH_INSTALL_DIR: '/opt/oc-install' } }),
      /\/opt\/oc-install\/bin\/dispatch\.mjs/
    );

    // isActiveInEnv
    assert.equal(opencodeAdapter.isActiveInEnv({ GTD_HOST_ID: 'opencode' }), true);
    assert.equal(opencodeAdapter.isActiveInEnv({ OPENCODE_SERVER_URL: 'http://127.0.0.1:4096' }), true);
    assert.equal(opencodeAdapter.isActiveInEnv({}), false);
    assert.equal(
      opencodeAdapter.isActiveInEnv({ ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:4096', ANTIGRAVITY_CSRF_TOKEN: 'tok' }),
      false
    );

    // Honest no-hook / external-or-none stubs
    assert.equal(
      opencodeAdapter.detectSessionId({
        ANTIGRAVITY_CONVERSATION_ID: 'agy-1',
        CLAUDE_CODE_SESSION_ID: 'cl-1',
        CODEX_THREAD_ID: 'cx-1',
      }),
      ''
    );
    assert.equal(
      opencodeAdapter.extractMetaConversationId({ 'com.google.antigravity/conversationId': 'agy-1' }),
      ''
    );
    assert.deepEqual(opencodeAdapter.getUiToolMeta(), {});
    const hint = opencodeAdapter.getHandshakeFallbackHint();
    assert.equal(typeof hint, 'string');
    assert.ok(hint.trim().length > 0);
    assert.equal(hint.includes('\u00b7'), false);
    assert.match(hint, /ses_|nonce/i);
  } finally {
    if (prevBinLeak === undefined) delete process.env.GITHUB_TASK_DISPATCH_OPENCODE_BIN;
    else process.env.GITHUB_TASK_DISPATCH_OPENCODE_BIN = prevBinLeak;
    cleanupTempDir(home);
    cleanupTempDir(binDir);
  }
});

// ---------------------------------------------------------------------------
// 3. createSession / sendMessage OpenAPI CLI contract & negative guards
// ---------------------------------------------------------------------------

test('opencodeAdapter createSession and sendMessage follow OpenAPI CLI contract and reject unsafe or offline calls', async () => {
  const { opencodeAdapter } = await import('../src/shared/hosts/adapters/opencode-adapter.mjs');

  // 3a. createSession with OPENCODE_SERVER_URL (trailing slash stripped), provider/model#variant, repoPath, no wildcard permissions
  const createCalls = [];
  const created = await opencodeAdapter.createSession({
    prompt: 'Implement phase 1',
    model: 'anthropic/claude-sonnet-4-5#high',
    title: '[Worker-A] acme/app#43',
    repoPath: '/tmp/acme-app',
    env: { OPENCODE_SERVER_URL: 'http://127.0.0.1:4096/', GITHUB_TASK_DISPATCH_OPENCODE_BIN: '/bin/opencode-cli' },
    execFn: async (bin, args) => {
      createCalls.push({ bin, parsed: parseApiCall(args), args });
      if (args.includes('/api/session')) {
        return {
          stdout: JSON.stringify({ data: { id: 'ses_0123456789abcdef0123456789' } }),
          stderr: '',
        };
      }
      return {
        stdout: JSON.stringify({ data: { id: 'msg_1' } }),
        stderr: '',
      };
    },
  });
  assert.equal(created.sessionId, 'ses_0123456789abcdef0123456789');
  assert.equal(createCalls.length, 2);
  assert.equal(createCalls[0].bin, '/bin/opencode-cli');
  assert.equal(createCalls[0].parsed.server, 'http://127.0.0.1:4096');
  assert.equal(createCalls[0].parsed.method, 'POST');
  assert.equal(createCalls[0].parsed.apiPath, '/api/session');
  assert.equal(createCalls[0].parsed.data?.title, '[Worker-A] acme/app#43');
  assert.deepEqual(createCalls[0].parsed.data?.model, {
    providerID: 'anthropic',
    id: 'claude-sonnet-4-5',
    variant: 'high',
  });
  assert.deepEqual(createCalls[0].parsed.data?.location, { directory: '/tmp/acme-app' });
  assert.equal(createCalls[0].parsed.data?.permissions, undefined, 'Must not inject wildcard permissions');

  assert.equal(createCalls[1].parsed.server, 'http://127.0.0.1:4096');
  assert.equal(createCalls[1].parsed.method, 'POST');
  assert.equal(createCalls[1].parsed.apiPath, '/api/session/ses_0123456789abcdef0123456789/prompt');
  assert.deepEqual(createCalls[1].parsed.data, { text: 'Implement phase 1', delivery: 'queue' });

  // 3b. Bare Antigravity aliases (inherit/pro/flash) are ignored on createSession, and legacy cwd is not used
  for (const alias of ['inherit', 'pro', 'flash']) {
    const aliasCalls = [];
    await opencodeAdapter.createSession({
      prompt: 'Alias check',
      model: alias,
      cwd: '/tmp/should-be-ignored',
      env: { GTD_OPENCODE_SERVER_URL: 'http://127.0.0.1:4097', GITHUB_TASK_DISPATCH_OPENCODE_BIN: '/bin/opencode-cli' },
      execFn: async (_bin, args) => {
        aliasCalls.push(parseApiCall(args));
        return { stdout: JSON.stringify({ data: { id: 'ses_alias_ok_1' } }), stderr: '' };
      },
    });
    assert.equal(aliasCalls[0].server, 'http://127.0.0.1:4097');
    assert.equal(aliasCalls[0].data?.model, undefined, `Alias "${alias}" must not be sent as Model.Ref`);
    assert.equal(aliasCalls[0].data?.location, undefined, 'createSession must only honor standard repoPath');
  }

  // 3c. Service discovery via `service status` when no server URL env is set (omits --server so opencode-cli uses its own service.json auth)
  const statusCalls = [];
  const discovered = await opencodeAdapter.createSession({
    prompt: 'Via service status',
    model: 'openai/gpt-5.4',
    env: { GITHUB_TASK_DISPATCH_OPENCODE_BIN: '/bin/opencode-cli' },
    execFn: async (_bin, args) => {
      const parsed = parseApiCall(args);
      statusCalls.push(parsed);
      if (parsed.isServiceStatus) return { stdout: 'http://127.0.0.1:4098\n', stderr: '' };
      if (parsed.apiPath === '/api/session') {
        return { stdout: JSON.stringify({ data: { id: 'ses_status_ok_2' } }), stderr: '' };
      }
      return { stdout: JSON.stringify({ data: { id: 'msg_2' } }), stderr: '' };
    },
  });
  assert.equal(discovered.sessionId, 'ses_status_ok_2');
  assert.equal(statusCalls.length, 3);
  assert.equal(statusCalls[0].isServiceStatus, true);
  assert.equal(statusCalls[1].isApi, true);
  assert.equal(statusCalls[1].server, '');
  assert.equal(statusCalls[1].apiPath, '/api/session');
  assert.equal(statusCalls[2].isApi, true);
  assert.equal(statusCalls[2].server, '');
  assert.equal(statusCalls[2].apiPath, '/api/session/ses_status_ok_2/prompt');

  // sendMessage via `service status` also omits --server
  const statusSendCalls = [];
  await opencodeAdapter.sendMessage({
    conversationId: 'ses_status_ok_2',
    prompt: 'Follow up via service',
    model: 'inherit',
    env: { GITHUB_TASK_DISPATCH_OPENCODE_BIN: '/bin/opencode-cli' },
    execFn: async (_bin, args) => {
      const parsed = parseApiCall(args);
      statusSendCalls.push(parsed);
      if (parsed.isServiceStatus) return { stdout: 'http://127.0.0.1:4098\n', stderr: '' };
      return { stdout: JSON.stringify({ data: { ok: true } }), stderr: '' };
    },
  });
  assert.equal(statusSendCalls.length, 2);
  assert.equal(statusSendCalls[0].isServiceStatus, true);
  assert.equal(statusSendCalls[1].isApi, true);
  assert.equal(statusSendCalls[1].server, '');
  assert.equal(statusSendCalls[1].apiPath, '/api/session/ses_status_ok_2/prompt');

  // 3d. Stopped server never calls api POST (never spawns background service)
  const stoppedCalls = [];
  await assert.rejects(
    () =>
      opencodeAdapter.createSession({
        prompt: 'Should fail cleanly',
        env: { GITHUB_TASK_DISPATCH_OPENCODE_BIN: '/bin/opencode-cli' },
        execFn: async (_bin, args) => {
          const parsed = parseApiCall(args);
          stoppedCalls.push(parsed);
          return { stdout: 'stopped', stderr: '' };
        },
      }),
    /(stopped|not running|offline|unavailable|server)/i
  );
  assert.equal(stoppedCalls.every((c) => c.isServiceStatus), true, 'Must not invoke api POST when stopped');

  // 3e. Invalid OPENCODE_SERVER_URL must not be forwarded to --server
  const badUrlCalls = [];
  await assert.rejects(() =>
    opencodeAdapter.createSession({
      prompt: 'Bad url test',
      env: {
        OPENCODE_SERVER_URL: 'http://user:secret@127.0.0.1:4096',
        GITHUB_TASK_DISPATCH_OPENCODE_BIN: '/bin/opencode-cli',
      },
      execFn: async (_bin, args) => {
        badUrlCalls.push(parseApiCall(args));
        return { stdout: 'stopped', stderr: '' };
      },
    })
  );
  assert.equal(badUrlCalls.length, 0, 'Invalid explicit server URL must not fall back to service status');
  assert.equal(badUrlCalls.some((c) => c.server.includes('secret')), false);

  // 3f. Invalid session ID returned by /api/session aborts before /prompt
  const badIdCalls = [];
  await assert.rejects(
    () =>
      opencodeAdapter.createSession({
        prompt: 'Invalid id test',
        env: { OPENCODE_SERVER_URL: 'http://127.0.0.1:4096', GITHUB_TASK_DISPATCH_OPENCODE_BIN: '/bin/opencode-cli' },
        execFn: async (_bin, args) => {
          badIdCalls.push(parseApiCall(args));
          return { stdout: JSON.stringify({ data: { id: 'not-a-ses-id' } }), stderr: '' };
        },
      }),
    /(session|id|ses)/i
  );
  assert.equal(badIdCalls.length, 1, 'Must abort before calling /prompt when session ID is invalid');

  // 3g. sendMessage updates model only for valid provider/model[#variant], skips for bare aliases
  const sendCalls = [];
  await opencodeAdapter.sendMessage({
    conversationId: 'ses_valid_99_ABC',
    prompt: 'Follow up',
    model: 'openai/gpt-5.4#medium',
    env: { OPENCODE_SERVER_URL: 'http://127.0.0.1:4096', GITHUB_TASK_DISPATCH_OPENCODE_BIN: '/bin/opencode-cli' },
    execFn: async (_bin, args) => {
      sendCalls.push(parseApiCall(args));
      return { stdout: JSON.stringify({ data: { ok: true } }), stderr: '' };
    },
  });
  assert.equal(sendCalls.length, 2);
  assert.equal(sendCalls[0].method, 'POST');
  assert.equal(sendCalls[0].apiPath, '/api/session/ses_valid_99_ABC/model');
  assert.deepEqual(sendCalls[0].data, {
    model: { providerID: 'openai', id: 'gpt-5.4', variant: 'medium' },
  });
  assert.equal(sendCalls[1].method, 'POST');
  assert.equal(sendCalls[1].apiPath, '/api/session/ses_valid_99_ABC/prompt');
  assert.deepEqual(sendCalls[1].data, { text: 'Follow up', delivery: 'queue' });

  const aliasSendCalls = [];
  await opencodeAdapter.sendMessage({
    conversationId: 'ses_valid_99_ABC',
    prompt: 'Keep model',
    model: 'pro',
    env: { OPENCODE_SERVER_URL: 'http://127.0.0.1:4096', GITHUB_TASK_DISPATCH_OPENCODE_BIN: '/bin/opencode-cli' },
    execFn: async (_bin, args) => {
      aliasSendCalls.push(parseApiCall(args));
      return { stdout: JSON.stringify({ data: { ok: true } }), stderr: '' };
    },
  });
  assert.equal(aliasSendCalls.length, 1);
  assert.equal(aliasSendCalls[0].apiPath, '/api/session/ses_valid_99_ABC/prompt');

  // 3h. sendMessage rejects empty and traversal conversationIds without calling api POST
  for (const badId of ['', '   ', '../mcp', 'ses_1/../evil', 'ses_1/prompt', '11111111-2222-3333-4444-555555555555']) {
    let called = 0;
    await assert.rejects(
      () =>
        opencodeAdapter.sendMessage({
          conversationId: badId,
          prompt: 'Blocked',
          env: { OPENCODE_SERVER_URL: 'http://127.0.0.1:4096', GITHUB_TASK_DISPATCH_OPENCODE_BIN: '/bin/opencode-cli' },
          execFn: async () => {
            called++;
            return { stdout: '{}', stderr: '' };
          },
        }),
      /(session|conversation|id|invalid|missing)/i
    );
    assert.equal(called, 0, `Must reject bad conversationId "${badId}" before execFn`);
  }
});

// ---------------------------------------------------------------------------
// 4. listSessions merging, archived filtering, runState mapping, degradation
// ---------------------------------------------------------------------------

test('opencodeAdapter listSessions merges active status, skips archived, maps runState, and degrades cleanly', async () => {
  const { opencodeAdapter } = await import('../src/shared/hosts/adapters/opencode-adapter.mjs');

  const res = await opencodeAdapter.listSessions({
    pageSize: 20,
    env: { OPENCODE_SERVER_URL: 'http://127.0.0.1:4096', GITHUB_TASK_DISPATCH_OPENCODE_BIN: '/bin/opencode-cli' },
    execFn: async (_bin, args) => {
      const parsed = parseApiCall(args);
      assert.equal(parsed.server, 'http://127.0.0.1:4096');
      if (parsed.apiPath.startsWith('/api/session/active')) {
        return {
          stdout: JSON.stringify({ data: { ses_run_1: { type: 'running' } } }),
          stderr: '',
        };
      }
      if (parsed.apiPath.startsWith('/api/session')) {
        return {
          stdout: JSON.stringify({
            data: [
              { id: 'ses_run_1', title: 'Active task', time: { created: 100, updated: 200 }, outcome: 'succeeded' },
              { id: 'ses_fail_2', title: 'Failed task', time: { created: 100, updated: 190 }, outcome: 'failed' },
              { id: 'ses_stop_3', title: 'Stopped task', time: { created: 100, updated: 180 }, outcome: 'interrupted' },
              { id: 'ses_idle_4', title: 'Idle task', time: { created: 100, updated: 170 }, outcome: 'succeeded' },
              { id: 'ses_arch_5', title: 'Archived task', time: { created: 100, updated: 160, archived: 165 } },
            ],
            cursor: null,
          }),
          stderr: '',
        };
      }
      throw new Error(`Unexpected path: ${parsed.apiPath}`);
    },
  });

  assert.equal(res.available, true);
  const byId = Object.fromEntries(res.sessions.map((s) => [s.id, s]));
  assert.equal(byId.ses_arch_5, undefined, 'Archived sessions must be filtered out');
  assert.equal(byId.ses_run_1?.runState, 'RUNNING');
  assert.equal(byId.ses_fail_2?.runState, 'FAILED');
  assert.equal(byId.ses_stop_3?.runState, 'STOPPED');
  assert.equal(byId.ses_idle_4?.runState, 'IDLE');
  assert.equal(byId.ses_run_1?.title, 'Active task');

  // Service discovery via `service status` omits --server for both /api/session and /api/session/active
  const serviceListCalls = [];
  const serviceListRes = await opencodeAdapter.listSessions({
    pageSize: 10,
    env: { GITHUB_TASK_DISPATCH_OPENCODE_BIN: '/bin/opencode-cli' },
    execFn: async (_bin, args) => {
      const parsed = parseApiCall(args);
      serviceListCalls.push(parsed);
      if (parsed.isServiceStatus) return { stdout: 'http://127.0.0.1:4098\n', stderr: '' };
      assert.equal(parsed.server, '', 'service status path must omit --server');
      if (parsed.apiPath.startsWith('/api/session/active')) {
        return { stdout: JSON.stringify({ data: { ses_svc_1: { type: 'running' } } }), stderr: '' };
      }
      return {
        stdout: JSON.stringify({
          data: [{ id: 'ses_svc_1', title: 'Service session', time: { updated: 300 } }],
        }),
        stderr: '',
      };
    },
  });
  assert.equal(serviceListRes.available, true);
  assert.equal(serviceListRes.sessions.length, 1);
  assert.equal(serviceListRes.sessions[0].runState, 'RUNNING');
  assert.equal(serviceListCalls.length, 3);
  assert.equal(serviceListCalls[0].isServiceStatus, true);
  assert.equal(serviceListCalls[1].server, '');
  assert.equal(serviceListCalls[2].server, '');

  // Stopped server -> unavailable, zero api calls
  const offlineCalls = [];
  const offlineRes = await opencodeAdapter.listSessions({
    env: { GITHUB_TASK_DISPATCH_OPENCODE_BIN: '/bin/opencode-cli' },
    execFn: async (_bin, args) => {
      offlineCalls.push(parseApiCall(args));
      return { stdout: 'stopped', stderr: '' };
    },
  });
  assert.deepEqual(offlineRes, { available: false, sessions: [] });
  assert.equal(offlineCalls.every((c) => c.isServiceStatus), true);

  // /api/session failure -> unavailable
  const listFailRes = await opencodeAdapter.listSessions({
    env: { OPENCODE_SERVER_URL: 'http://127.0.0.1:4096', GITHUB_TASK_DISPATCH_OPENCODE_BIN: '/bin/opencode-cli' },
    execFn: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  assert.deepEqual(listFailRes, { available: false, sessions: [] });

  // /api/session/active failure only -> degrades to empty activeMap without crashing
  const partialRes = await opencodeAdapter.listSessions({
    env: { OPENCODE_SERVER_URL: 'http://127.0.0.1:4096', GITHUB_TASK_DISPATCH_OPENCODE_BIN: '/bin/opencode-cli' },
    execFn: async (_bin, args) => {
      const parsed = parseApiCall(args);
      if (parsed.apiPath.startsWith('/api/session/active')) {
        throw new Error('active endpoint unavailable');
      }
      return {
        stdout: JSON.stringify({
          data: [{ id: 'ses_partial_1', title: 'Still visible', time: { updated: 100 } }],
        }),
        stderr: '',
      };
    },
  });
  assert.equal(partialRes.available, true);
  assert.equal(partialRes.sessions.length, 1);
  assert.equal(partialRes.sessions[0].id, 'ses_partial_1');
  assert.equal(partialRes.sessions[0].runState, 'IDLE');

  // Default execFn=null signature works with stub CLI binary (daemon.mjs / mcp-server.mjs compatibility)
  const stubDir = makeTempDir('gtd-oc-list-stub-');
  try {
    const stubBin = writeStubExecutable(stubDir, 'opencode-cli', '#!/bin/sh\necho stopped\n');
    const daemonCompatRes = await opencodeAdapter.listSessions({
      pageSize: 30,
      env: { GITHUB_TASK_DISPATCH_OPENCODE_BIN: stubBin },
    });
    assert.deepEqual(daemonCompatRes, { available: false, sessions: [] });
  } finally {
    cleanupTempDir(stubDir);
  }
});

// ---------------------------------------------------------------------------
// 5. dispatcher.mjs end-to-end with GTD_HOST_ID=opencode (zero dispatcher edits)
// ---------------------------------------------------------------------------

test('dispatcher.mjs routes ephemeral and per-role dispatches and quota fallbacks through opencodeAdapter', async () => {
  const out = runIsolatedNode(
    `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import os from 'node:os';
    import path from 'node:path';
    import { normalizeConfig } from './src/shared/config.mjs';
    import { DispatchDb } from './src/shared/db.mjs';
    import { executeDispatchTarget } from './src/shared/dispatcher.mjs';

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-oc-disp-'));
    const db = new DispatchDb(path.join(dir, 'dispatch.db'));
    try {
      const cfg = normalizeConfig({ dispatchEnabled: true, notifyDesktop: false });
      const item = { repo: 'acme/app', number: 43, kind: 'issue', title: 'OC dispatch', state: 'open', labels: ['stage:work'] };

      // Ephemeral with quota fallback
      const ephCalls = [];
      const ephRes = await executeDispatchTarget(db, cfg, {
        subscription: { id: 'sub:oc:eph', repo: 'acme/app', unit: 'Worker-A', role: 'worker', routeMode: 'ephemeral', cooldownSec: 0, model: 'openai/bad', fallbackModels: ['openai/good'] },
        target: { status: 'ready', slot: 'default', routeMode: 'ephemeral', isEphemeral: true, unit: 'Worker-A', model: 'openai/bad', fallbackModels: ['openai/good'] },
        item,
        eventKey: 'rule:oc:eph:43',
        execFn: async (_bin, args) => {
          ephCalls.push(args);
          if (args.includes('/api/session') && args.some((a) => String(a).includes('"id":"bad"'))) {
            const err = new Error('429 RESOURCE_EXHAUSTED');
            err.stderr = '429 RESOURCE_EXHAUSTED';
            throw err;
          }
          return { stdout: JSON.stringify({ data: { id: 'ses_disp_new_1' } }), stderr: '' };
        },
      });
      assert.equal(ephRes.dispatched, true);
      assert.equal(ephRes.status, 'sent');
      assert.equal(ephRes.modelUsed, 'openai/good');
      assert.equal(ephRes.conversationId, 'ses_disp_new_1');
      assert.equal(ephCalls.length, 3); // failed /api/session + ok /api/session + /prompt

      // per-role with bare alias ignores /model and sends /prompt once
      const roleAliasCalls = [];
      const roleAliasRes = await executeDispatchTarget(db, cfg, {
        subscription: { id: 'sub:oc:role1', repo: 'acme/app', unit: 'Control', role: 'control', routeMode: 'per-role', conversationId: 'ses_role_01', cooldownSec: 0, model: 'pro', fallbackModels: ['flash'] },
        target: { status: 'ready', slot: 'default', routeMode: 'per-role', unit: 'Control', conversationId: 'ses_role_01', model: 'pro', fallbackModels: ['flash'] },
        item,
        eventKey: 'rule:oc:role1:43',
        execFn: async (_bin, args) => {
          roleAliasCalls.push(args);
          return { stdout: JSON.stringify({ data: { ok: true } }), stderr: '' };
        },
      });
      assert.equal(roleAliasRes.status, 'sent');
      assert.equal(roleAliasRes.modelUsed, 'pro');
      assert.equal(roleAliasCalls.length, 1);
      assert.ok(roleAliasCalls[0].includes('/api/session/ses_role_01/prompt'));

      // per-role quota fallback on /model cascades to fallback model
      const roleFbCalls = [];
      const roleFbRes = await executeDispatchTarget(db, cfg, {
        subscription: { id: 'sub:oc:role2', repo: 'acme/app', unit: 'Control', role: 'control', routeMode: 'per-role', conversationId: 'ses_role_02', cooldownSec: 0, model: 'openai/quota-hit', fallbackModels: ['openai/ok-model'] },
        target: { status: 'ready', slot: 'default', routeMode: 'per-role', unit: 'Control', conversationId: 'ses_role_02', model: 'openai/quota-hit', fallbackModels: ['openai/ok-model'] },
        item,
        eventKey: 'rule:oc:role2:43',
        execFn: async (_bin, args) => {
          roleFbCalls.push(args);
          if (args.includes('/api/session/ses_role_02/model') && args.some((a) => String(a).includes('"id":"quota-hit"'))) {
            const err = new Error('rate limit 429');
            err.stderr = 'rate limit 429';
            throw err;
          }
          return { stdout: JSON.stringify({ data: { ok: true } }), stderr: '' };
        },
      });
      assert.equal(roleFbRes.status, 'sent');
      assert.equal(roleFbRes.modelUsed, 'openai/ok-model');
      assert.equal(roleFbCalls.length, 3); // failed /model + ok /model + /prompt
      console.log('OK');
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    `,
    {
      env: {
        GTD_HOST_ID: 'opencode',
        OPENCODE_SERVER_URL: 'http://127.0.0.1:4096',
        GITHUB_TASK_DISPATCH_OPENCODE_BIN: '/bin/opencode-cli',
      },
    }
  );
  assert.equal(out.trim(), 'OK');
});

test('opencodeAdapter classifies TOCTOU exit, explicit model/4xx rejections, and POST /prompt timeout into unconfirmed protection', async () => {
  const { opencodeAdapter } = await import('../src/shared/hosts/adapters/opencode-adapter.mjs');
  const envBase = { GITHUB_TASK_DISPATCH_OPENCODE_BIN: '/bin/opencode-cli' };

  // 1. Adapter-level TOCTOU: service status succeeds, then /api/session fails with ECONNREFUSED / EOF / service unavailable
  for (const [label, makeErr] of [
    ['ECONNREFUSED', () => Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:4098'), { code: 'ECONNREFUSED' })],
    ['unexpected EOF', () => Object.assign(new Error('Post "http://127.0.0.1:4098/api/session": unexpected EOF'), { stderr: 'unexpected EOF' })],
    ['service unavailable', () => Object.assign(new Error('503 Service Unavailable'), { stderr: '503 Service Unavailable' })],
  ]) {
    await assert.rejects(
      () =>
        opencodeAdapter.createSession({
          prompt: 'TOCTOU check',
          model: 'openai/gpt-5.4',
          env: envBase,
          execFn: async (_bin, args) => {
            const parsed = parseApiCall(args);
            if (parsed.isServiceStatus) return { stdout: 'http://127.0.0.1:4098\n', stderr: '' };
            throw makeErr();
          },
        }),
      (err) => {
        assert.equal(err.rejected, true, `${label}: expected rejected=true`);
        assert.equal(err.offline, true, `${label}: expected offline=true`);
        assert.equal(err.allowModelFallback, false, `${label}: expected allowModelFallback=false`);
        assert.match(err.message, /offline|TOCTOU/i);
        return true;
      }
    );
  }

  // 2. Adapter-level explicit model rejection vs non-model 4xx rejection
  await assert.rejects(
    () =>
      opencodeAdapter.sendMessage({
        conversationId: 'ses_oc_cls_1',
        prompt: 'Model check',
        model: 'openai/does-not-exist',
        env: { ...envBase, OPENCODE_SERVER_URL: 'http://127.0.0.1:4096' },
        execFn: async () => {
          const err = new Error('HTTP 400 Bad Request: unknown model openai/does-not-exist');
          err.stderr = 'HTTP 400 Bad Request: unknown model openai/does-not-exist';
          throw err;
        },
      }),
    (err) => {
      assert.equal(err.rejected, true);
      assert.equal(err.allowModelFallback, true);
      return true;
    }
  );

  await assert.rejects(
    () =>
      opencodeAdapter.sendMessage({
        conversationId: 'ses_oc_cls_1',
        prompt: 'Auth check',
        model: 'openai/gpt-5.4',
        env: { ...envBase, OPENCODE_SERVER_URL: 'http://127.0.0.1:4096' },
        execFn: async () => {
          const err = new Error('HTTP 401 Unauthorized');
          err.stderr = 'HTTP 401 Unauthorized';
          throw err;
        },
      }),
    (err) => {
      assert.equal(err.rejected, true);
      assert.equal(err.allowModelFallback, false);
      return true;
    }
  );

  // 3. Adapter-level POST /prompt timeout, 5xx, bare unavailable, or mid-flight drop returns status='unconfirmed' + ambiguous=true
  for (const makePromptErr of [
    () => Object.assign(new Error('Host CLI timed out / killed (SIGTERM)'), { killed: true, signal: 'SIGTERM' }),
    () => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET', stderr: 'ECONNRESET' }),
    () => Object.assign(new Error('unexpected EOF'), { stderr: 'unexpected EOF' }),
    () =>
      Object.assign(new Error('HTTP 500 Internal Server Error: backend unavailable'), {
        stderr: 'HTTP 500 Internal Server Error: backend unavailable',
      }),
    () => Object.assign(new Error('HTTP 502 Bad Gateway'), { stderr: 'HTTP 502 Bad Gateway' }),
    () => Object.assign(new Error('HTTP 504 Gateway Timeout'), { stderr: 'HTTP 504 Gateway Timeout' }),
    () => Object.assign(new Error('backend unavailable'), { stderr: 'backend unavailable' }),
    () =>
      Object.assign(
        new Error(
          'Host CLI timed out / killed (SIGTERM): Command failed: /bin/opencode-cli api POST /api/session/ses_oc_unconfirmed_1/prompt --data {"text":"Issue #64 mentions 429 quota unknown model ECONNREFUSED service unavailable 400 bad request","delivery":"queue"}'
        ),
        { killed: true, signal: 'SIGTERM', stdout: '', stderr: '' }
      ),
    () =>
      Object.assign(
        new Error(
          'Command failed: /bin/opencode-cli api POST /api/session/ses_oc_unconfirmed_1/prompt --data {"text":"429 quota unknown model ECONNREFUSED service unavailable 400 bad request","delivery":"queue"}'
        ),
        { code: 1, killed: false, signal: null, stdout: '', stderr: '' }
      ),
  ]) {
    const createUnconfirmed = await opencodeAdapter.createSession({
      prompt: 'Prompt timeout create',
      env: { ...envBase, OPENCODE_SERVER_URL: 'http://127.0.0.1:4096' },
      execFn: async (_bin, args) => {
        const parsed = parseApiCall(args);
        if (parsed.apiPath === '/api/session') {
          return { stdout: JSON.stringify({ data: { id: 'ses_oc_unconfirmed_1' } }), stderr: '' };
        }
        throw makePromptErr();
      },
    });
    assert.equal(createUnconfirmed.status, 'unconfirmed');
    assert.equal(createUnconfirmed.ambiguous, true);
    assert.equal(createUnconfirmed.sessionId, 'ses_oc_unconfirmed_1');

    const sendUnconfirmed = await opencodeAdapter.sendMessage({
      conversationId: 'ses_oc_unconfirmed_1',
      prompt: 'Prompt timeout send',
      env: { ...envBase, OPENCODE_SERVER_URL: 'http://127.0.0.1:4096' },
      execFn: async () => {
        throw makePromptErr();
      },
    });
    assert.equal(sendUnconfirmed.status, 'unconfirmed');
    assert.equal(sendUnconfirmed.ambiguous, true);
  }

  // 3b. POST /prompt still classifies 503 as offline and explicit 429 / model_not_found as model_rejected
  await assert.rejects(
    () =>
      opencodeAdapter.sendMessage({
        conversationId: 'ses_oc_cls_1',
        prompt: '503 check',
        env: { ...envBase, OPENCODE_SERVER_URL: 'http://127.0.0.1:4096' },
        execFn: async () => {
          throw Object.assign(new Error('503 Service Unavailable'), { stderr: '503 Service Unavailable' });
        },
      }),
    (err) => err.offline === true && err.allowModelFallback === false && err.classification === 'offline'
  );
  await assert.rejects(
    () =>
      opencodeAdapter.sendMessage({
        conversationId: 'ses_oc_cls_1',
        prompt: '429 check',
        env: { ...envBase, OPENCODE_SERVER_URL: 'http://127.0.0.1:4096' },
        execFn: async () => {
          throw Object.assign(new Error('HTTP 429 Too Many Requests'), { stderr: 'HTTP 429 Too Many Requests' });
        },
      }),
    (err) => err.rejected === true && err.allowModelFallback === true && err.classification === 'model_rejected'
  );

  // 3c. Real execHostCli timeout (empty stdout/stderr) with poisoned prompt payloads must return unconfirmed
  const timeoutStubDir = makeTempDir('gtd-oc-real-timeout-');
  try {
    const timeoutBin = writeStubExecutable(
      timeoutStubDir,
      'opencode-cli',
      '#!/bin/sh\nsleep 2\n'
    );
    const poisonedPrompts = [
      'Issue #64 mentions 429 and ECONNREFUSED',
      'Handle 429 quota fallback',
      'Classify unknown model error',
      'Check service unavailable handling',
      'Validate 400 bad request rejection',
    ];
    for (const poisonedPrompt of poisonedPrompts) {
      const realTimeoutRes = await opencodeAdapter.sendMessage({
        conversationId: 'ses_oc_real_timeout_1',
        prompt: poisonedPrompt,
        timeoutMs: 80,
        env: {
          OPENCODE_SERVER_URL: 'http://127.0.0.1:4096',
          GITHUB_TASK_DISPATCH_OPENCODE_BIN: timeoutBin,
        },
      });
      assert.equal(realTimeoutRes.status, 'unconfirmed', `Failed for prompt: ${poisonedPrompt}`);
      assert.equal(realTimeoutRes.ambiguous, true, `Failed for prompt: ${poisonedPrompt}`);
      assert.equal(realTimeoutRes.detail.includes(poisonedPrompt), false, 'Must strip --data command echo from detail');
    }
  } finally {
    cleanupTempDir(timeoutStubDir);
  }

  // 4. End-to-end dispatcher.mjs behavior under GTD_HOST_ID=opencode
  const out = runIsolatedNode(
    `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import os from 'node:os';
    import path from 'node:path';
    import { normalizeConfig } from './src/shared/config.mjs';
    import { DispatchDb } from './src/shared/db.mjs';
    import { executeDispatchTarget } from './src/shared/dispatcher.mjs';

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-oc-toctou-'));
    const db = new DispatchDb(path.join(dir, 'dispatch.db'));
    try {
      const cfg = normalizeConfig({ dispatchEnabled: true, notifyDesktop: false });
      const item = { repo: 'acme/app', number: 64, kind: 'issue', title: 'TOCTOU + unconfirmed', state: 'open', labels: ['stage:work'] };

      // 4a. TOCTOU exit (service status ok -> /api/session fails with 503 Service Unavailable):
      //     must NOT trigger fallbackModels storm (only 1 model attempted), marks failed with retry scheduled.
      const toctouModels = [];
      const toctouRes = await executeDispatchTarget(db, cfg, {
        subscription: { id: 'sub:oc:toctou', repo: 'acme/app', unit: 'Worker-A', role: 'worker', routeMode: 'ephemeral', cooldownSec: 0, model: 'openai/m1', fallbackModels: ['openai/m2', 'openai/m3'] },
        target: { status: 'ready', slot: 'default', routeMode: 'ephemeral', isEphemeral: true, unit: 'Worker-A', model: 'openai/m1', fallbackModels: ['openai/m2', 'openai/m3'] },
        item,
        eventKey: 'rule:oc:toctou:64',
        execFn: async (_bin, args) => {
          if (args[0] === 'service' && args[1] === 'status') {
            return { stdout: 'http://127.0.0.1:4098\\n', stderr: '' };
          }
          toctouModels.push(args);
          const err = new Error('503 Service Unavailable');
          err.stderr = '503 Service Unavailable';
          throw err;
        },
      });
      assert.equal(toctouRes.dispatched, false);
      assert.equal(toctouRes.status, 'failed');
      assert.equal(toctouRes.scheduled, true);
      assert.equal(toctouModels.length, 1, 'TOCTOU offline must not cascade through fallbackModels');
      assert.equal(toctouRes.fallbackAttempts.length, 1);

      // 4b. Explicit unknown model rejection on /model safely cascades to fallbackModels
      const unknownModelCalls = [];
      const unknownModelRes = await executeDispatchTarget(db, cfg, {
        subscription: { id: 'sub:oc:model', repo: 'acme/app', unit: 'Control', role: 'control', routeMode: 'per-role', conversationId: 'ses_role_64', cooldownSec: 0, model: 'openai/unknown-x', fallbackModels: ['openai/good-y'] },
        target: { status: 'ready', slot: 'default', routeMode: 'per-role', unit: 'Control', conversationId: 'ses_role_64', model: 'openai/unknown-x', fallbackModels: ['openai/good-y'] },
        item,
        eventKey: 'rule:oc:unknown-model:64',
        execFn: async (_bin, args) => {
          if (args[0] === 'service' && args[1] === 'status') {
            return { stdout: 'http://127.0.0.1:4098\\n', stderr: '' };
          }
          unknownModelCalls.push(args);
          if (args.includes('/api/session/ses_role_64/model') && args.some((a) => String(a).includes('"unknown-x"'))) {
            const err = new Error('HTTP 400 Bad Request: unknown model openai/unknown-x');
            err.stderr = 'HTTP 400 Bad Request: unknown model openai/unknown-x';
            throw err;
          }
          return { stdout: JSON.stringify({ data: { ok: true } }), stderr: '' };
        },
      });
      assert.equal(unknownModelRes.dispatched, true);
      assert.equal(unknownModelRes.status, 'sent');
      assert.equal(unknownModelRes.modelUsed, 'openai/good-y');
      assert.equal(unknownModelCalls.length, 3);

      // 4c. POST /prompt timeout after /api/session succeeds -> unconfirmed, zero fallback, zero retry, force blocked
      let promptAttempts = 0;
      const timeoutRes = await executeDispatchTarget(db, cfg, {
        subscription: { id: 'sub:oc:timeout', repo: 'acme/app', unit: 'Worker-B', role: 'worker', routeMode: 'ephemeral', cooldownSec: 0, model: 'openai/p1', fallbackModels: ['openai/p2'] },
        target: { status: 'ready', slot: 'default', routeMode: 'ephemeral', isEphemeral: true, unit: 'Worker-B', model: 'openai/p1', fallbackModels: ['openai/p2'] },
        item,
        eventKey: 'rule:oc:timeout:64',
        trackOccupancy: true,
        execFn: async (_bin, args) => {
          if (args[0] === 'service' && args[1] === 'status') {
            return { stdout: 'http://127.0.0.1:4098\\n', stderr: '' };
          }
          if (args.includes('/api/session')) {
            return { stdout: JSON.stringify({ data: { id: 'ses_timeout_64' } }), stderr: '' };
          }
          promptAttempts++;
          throw Object.assign(new Error('Host CLI timed out / killed (SIGTERM)'), { killed: true, signal: 'SIGTERM' });
        },
      });
      assert.equal(timeoutRes.dispatched, false);
      assert.equal(timeoutRes.status, 'unconfirmed');
      assert.equal(timeoutRes.conversationId, 'ses_timeout_64');
      assert.equal(timeoutRes.retryCount, 0);
      assert.equal(timeoutRes.nextRetryAt, 0);
      assert.equal(promptAttempts, 1, 'POST /prompt timeout must not trigger fallbackModels');
      assert.equal(db.listPendingRetries(Date.now() + 60_000).length, 1); // only toctouRes, never timeoutRes
      assert.equal(
        db.listActiveOccupancy().some((o) => o.subscription_id === 'sub:oc:timeout'),
        false
      );

      const dbRow = db.getDispatchByEventKey('rule:oc:timeout:64');
      assert.equal(dbRow.status, 'unconfirmed');
      assert.equal(dbRow.target_conversation_id, 'ses_timeout_64');
      assert.equal(dbRow.next_retry_at, 0);

      // Even with force=true, unconfirmed event must never resend
      const forcedRes = await executeDispatchTarget(db, cfg, {
        subscription: { id: 'sub:oc:timeout', repo: 'acme/app', unit: 'Worker-B', role: 'worker', routeMode: 'ephemeral', cooldownSec: 0, model: 'openai/p1', fallbackModels: ['openai/p2'] },
        target: { status: 'ready', slot: 'default', routeMode: 'ephemeral', isEphemeral: true, unit: 'Worker-B', model: 'openai/p1', fallbackModels: ['openai/p2'] },
        item,
        eventKey: 'rule:oc:timeout:64',
        force: true,
        execFn: async () => {
          throw new Error('Must never re-invoke CLI for unconfirmed dispatch');
        },
      });
      assert.equal(forcedRes.dispatched, false);
      assert.equal(forcedRes.status, 'already_processed');
      assert.equal(forcedRes.previousStatus, 'unconfirmed');

      // 4d. POST /prompt returning HTTP 500 Internal Server Error: backend unavailable -> unconfirmed (no fallbackModels, no retry)
      let err500Attempts = 0;
      const err500Res = await executeDispatchTarget(db, cfg, {
        subscription: { id: 'sub:oc:500', repo: 'acme/app', unit: 'Control', role: 'control', routeMode: 'per-role', conversationId: 'ses_role_500', cooldownSec: 0, model: 'openai/p1', fallbackModels: ['openai/p2'] },
        target: { status: 'ready', slot: 'default', routeMode: 'per-role', unit: 'Control', conversationId: 'ses_role_500', model: 'openai/p1', fallbackModels: ['openai/p2'] },
        item,
        eventKey: 'rule:oc:500:64',
        execFn: async (_bin, args) => {
          if (args[0] === 'service' && args[1] === 'status') {
            return { stdout: 'http://127.0.0.1:4098\\n', stderr: '' };
          }
          if (args.some((a) => String(a).endsWith('/prompt'))) {
            err500Attempts++;
            const err = new Error('HTTP 500 Internal Server Error: backend unavailable');
            err.stderr = 'HTTP 500 Internal Server Error: backend unavailable';
            throw err;
          }
          return { stdout: JSON.stringify({ data: { ok: true } }), stderr: '' };
        },
      });
      assert.equal(err500Res.dispatched, false);
      assert.equal(err500Res.status, 'unconfirmed');
      assert.equal(err500Res.retryCount, 0);
      assert.equal(err500Res.nextRetryAt, 0);
      assert.equal(err500Attempts, 1, 'HTTP 500 backend unavailable on POST /prompt must not trigger fallbackModels');
      assert.equal(db.getDispatchByEventKey('rule:oc:500:64').status, 'unconfirmed');

      console.log('OK');
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    `,
    {
      env: {
        GTD_HOST_ID: 'opencode',
        GITHUB_TASK_DISPATCH_OPENCODE_BIN: '/bin/opencode-cli',
      },
    }
  );
  assert.equal(out.trim(), 'OK');
});

// ---------------------------------------------------------------------------
// 6. adapters/opencode/ manifests, install-local.mjs --host opencode & MCP smoke
// ---------------------------------------------------------------------------

test('adapters/opencode manifests are valid and install-local.mjs --host opencode installs isolated bundle passing MCP smoke', async () => {
  const manifestPath = path.join(PROJECT_ROOT, 'adapters', 'opencode', 'adapter.json');
  const mcpTplPath = path.join(PROJECT_ROOT, 'adapters', 'opencode', 'opencode-mcp.template.json');
  const sidecarCtlPath = path.join(PROJECT_ROOT, 'adapters', 'opencode', 'sidecar-ctl.mjs');

  assert.equal(fs.existsSync(manifestPath), true, 'Expected adapters/opencode/adapter.json');
  assert.equal(fs.existsSync(mcpTplPath), true, 'Expected adapters/opencode/opencode-mcp.template.json');
  assert.equal(fs.existsSync(sidecarCtlPath), true, 'Expected adapters/opencode/sidecar-ctl.mjs');

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.id, 'opencode');
  assert.equal(manifest.sidecarHost, 'managed-child');
  assert.match(manifest.defaultInstallDir, /opencode/i);
  assert.equal(manifest.defaultInstallDir.includes('.gemini'), false);
  assert.match(manifest.defaultDataDir, /hosts\/opencode/);
  assert.equal(manifest.defaultDataDir.includes('.gemini'), false);
  assert.ok(manifest.includeItems.includes('adapters/opencode'));
  assert.ok(manifest.includeItems.includes('dist'));
  for (const agyOnly of ['hooks.json', 'mcp_config.json', 'sidecars', 'scripts/workspace-hook.mjs']) {
    assert.equal(manifest.includeItems.includes(agyOnly), false, `Must exclude Antigravity item: ${agyOnly}`);
  }
  assert.ok(manifest.includeItems.includes('rules'));
  assert.ok(manifest.executableItems.includes('bin/dispatch.mjs'));
  assert.ok(manifest.executableItems.includes('adapters/opencode/sidecar-ctl.mjs'));

  // Mcp.LocalConfigEncoded template validation
  const tpl = JSON.parse(fs.readFileSync(mcpTplPath, 'utf8'));
  assert.equal(tpl.type, 'local');
  assert.ok(Array.isArray(tpl.command) && tpl.command.length >= 2 && tpl.command.every((c) => typeof c === 'string'));
  assert.equal(tpl.environment?.GTD_HOST_ID, 'opencode');
  assert.ok(typeof tpl.environment?.GITHUB_TASK_DISPATCH_DATA_DIR === 'string');
  if (tpl.protocol !== undefined) {
    assert.ok(['legacy', 'auto', '2026-07-28'].includes(tpl.protocol));
  }

  // Install into isolated temp dirs with stub npm and mock home sentinels
  const tmpHome = makeTempDir('gtd-oc-install-home-');
  const tmpInstall = makeTempDir('gtd-oc-install-dir-');
  const tmpData = path.join(tmpHome, '.github-task-dispatch', 'hosts', 'opencode');
  const stubBinDir = makeTempDir('gtd-oc-stub-npm-');
  const npmLogPath = path.join(stubBinDir, 'npm-args.log');
  try {
    // Sentinels proving installer never touches user OpenCode config or Antigravity plugin_data
    const userOcCfg = path.join(tmpHome, '.config', 'opencode', 'opencode.json');
    const userOcDb = path.join(tmpHome, '.local', 'share', 'opencode', 'opencode.db');
    const mockAgyDb = path.join(tmpHome, '.gemini', 'antigravity', 'plugin_data', 'github-task-dispatch', 'dispatch.db');
    fs.mkdirSync(path.dirname(userOcCfg), { recursive: true });
    fs.mkdirSync(path.dirname(userOcDb), { recursive: true });
    fs.mkdirSync(path.dirname(mockAgyDb), { recursive: true });
    fs.writeFileSync(userOcCfg, '{"keep":"oc-config"}');
    fs.writeFileSync(userOcDb, 'keep-oc-db');
    fs.writeFileSync(mockAgyDb, 'keep-agy-db');

    writeStubExecutable(
      stubBinDir,
      'npm',
      `#!/bin/sh\nprintf '%s\\n' "$*" > ${JSON.stringify(npmLogPath)}\nexit 0\n`
    );

    const installOut = execFileSync(
      process.execPath,
      [path.join(PROJECT_ROOT, 'scripts', 'install-local.mjs'), '--host', 'opencode'],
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

    assert.match(installOut, /opencode-cli\s+mcp\s+add/i);
    assert.match(installOut, /sidecar-ctl\.mjs/);
    assert.equal(fs.readFileSync(npmLogPath, 'utf8').trim(), 'ci --omit=dev');

    // Bundle contents
    assert.equal(fs.existsSync(path.join(tmpInstall, 'adapters', 'opencode', 'adapter.json')), true);
    assert.equal(fs.existsSync(path.join(tmpInstall, 'adapters', 'opencode', 'opencode-mcp.template.json')), true);
    assert.equal(fs.existsSync(path.join(tmpInstall, 'adapters', 'opencode', 'sidecar-ctl.mjs')), true);
    assert.equal(fs.existsSync(path.join(tmpInstall, 'dist', 'app.html')), true);
    assert.equal(fs.existsSync(path.join(tmpInstall, 'src', 'server', 'mcp-server.mjs')), true);
    for (const agyOnly of ['hooks.json', 'mcp_config.json', 'sidecars', 'scripts/workspace-hook.mjs']) {
      assert.equal(fs.existsSync(path.join(tmpInstall, agyOnly)), false, `Installed bundle must omit ${agyOnly}`);
    }
    assert.equal(fs.existsSync(path.join(tmpInstall, 'rules', 'AGENTS.md')), true);
    assert.equal(
      fs.readFileSync(path.join(tmpInstall, 'rules', 'AGENTS.md'), 'utf8'),
      fs.readFileSync(path.join(PROJECT_ROOT, 'rules', 'AGENTS.md'), 'utf8')
    );
    for (const skillName of ['dispatch-setup', 'dispatch-roles', 'dispatch-tasks', 'dispatch-channel', 'dispatch-diagnostics']) {
      const skillText = fs.readFileSync(path.join(tmpInstall, 'skills', skillName, 'SKILL.md'), 'utf8');
      assert.doesNotMatch(skillText, /\.gemini\/config\/plugins\/github-task-dispatch\/bin\/dispatch\.mjs|\$GTD /);
    }
    assert.ok((fs.statSync(path.join(tmpInstall, 'bin', 'dispatch.mjs')).mode & 0o111) !== 0);
    assert.ok((fs.statSync(path.join(tmpInstall, 'adapters', 'opencode', 'sidecar-ctl.mjs')).mode & 0o111) !== 0);

    // User config / Antigravity untouched
    assert.equal(fs.readFileSync(userOcCfg, 'utf8'), '{"keep":"oc-config"}');
    assert.equal(fs.readFileSync(userOcDb, 'utf8'), 'keep-oc-db');
    assert.equal(fs.readFileSync(mockAgyDb, 'utf8'), 'keep-agy-db');

    // Symlink node_modules for stdio MCP smoke check & installed sidecar-ctl.mjs status check
    fs.symlinkSync(path.join(PROJECT_ROOT, 'node_modules'), path.join(tmpInstall, 'node_modules'));
    const installedCtlStatus = JSON.parse(
      execFileSync(
        process.execPath,
        [path.join(tmpInstall, 'adapters', 'opencode', 'sidecar-ctl.mjs'), 'status', '--data-dir', tmpData],
        {
          cwd: tmpInstall,
          env: { ...process.env, HOME: tmpHome, GTD_HOST_ID: 'opencode' },
          encoding: 'utf8',
        }
      )
    );
    assert.equal(installedCtlStatus.ok, true);
    assert.equal(installedCtlStatus.action, 'status');
    assert.equal(installedCtlStatus.running, false);
    assert.equal(installedCtlStatus.paused, false);
    assert.equal(installedCtlStatus.dataDir, tmpData);

    const ocStubBin = writeStubExecutable(stubBinDir, 'opencode-cli', '#!/bin/sh\necho stopped\n');
    const client = startMcpStdioClient({
      serverPath: path.join(tmpInstall, 'src', 'server', 'mcp-server.mjs'),
      dataDir: tmpData,
      extraEnv: {
        HOME: tmpHome,
        GTD_HOST_ID: 'opencode',
        GITHUB_TASK_DISPATCH_OPENCODE_BIN: ocStubBin,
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
      assert.equal(state?.hostInfo?.id, 'opencode');
      assert.equal(state?.hostInfo?.capabilities?.sidecarHost, 'managed-child');
      assert.equal(state?.toolchain?.hostRuntime?.id, 'opencode');
      assert.deepEqual(state?.toolchain?.agentapi, { bin: '', found: false, source: 'unsupported' });

      const hsNonce = await client.rpc(4, 'tools/call', {
        name: 'window_handshake',
        arguments: { action: 'identify', nonce: 'oc_nonce_1' },
      });
      assert.equal(hsNonce.result?.structuredContent?.ok, true);
      assert.equal(hsNonce.result?.structuredContent?.conversationId, 'session:oc_nonce_1');

      const hsExplicit = await client.rpc(5, 'tools/call', {
        name: 'window_handshake',
        arguments: { action: 'identify', conversationId: 'ses_oc_explicit_1' },
      });
      assert.equal(hsExplicit.result?.structuredContent?.ok, true);
      assert.equal(hsExplicit.result?.structuredContent?.conversationId, 'ses_oc_explicit_1');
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
// 7. sidecar-ctl.mjs lifecycle, --uninstall isolation, and safety guards
// ---------------------------------------------------------------------------

test('sidecar-ctl.mjs and install-local.mjs --uninstall manage OpenCode lifecycle without affecting Antigravity', async () => {
  const sidecarCtl = path.join(PROJECT_ROOT, 'adapters', 'opencode', 'sidecar-ctl.mjs');
  const installScript = path.join(PROJECT_ROOT, 'scripts', 'install-local.mjs');
  assert.equal(fs.existsSync(sidecarCtl), true, 'Expected adapters/opencode/sidecar-ctl.mjs');

  const tmpHome = makeTempDir('gtd-oc-life-home-');
  const ocInstall = makeTempDir('gtd-oc-life-install-');
  const ocData = path.join(tmpHome, '.github-task-dispatch', 'hosts', 'opencode');
  const agyData = path.join(tmpHome, '.gemini', 'antigravity', 'plugin_data', 'github-task-dispatch');
  const stubBinDir = makeTempDir('gtd-oc-life-stub-');
  const mockAgyProc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
    stdio: 'ignore',
  });
  let ocDaemonPid = null;
  try {
    fs.mkdirSync(ocData, { recursive: true, mode: 0o700 });
    fs.mkdirSync(agyData, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(agyData, 'dispatch.db'), 'agy-sqlite-sentinel');
    fs.writeFileSync(
      path.join(agyData, 'sidecar.lock'),
      JSON.stringify({ pid: mockAgyProc.pid, startedAt: Date.now(), dataDir: agyData }),
      { mode: 0o600 }
    );
    fs.writeFileSync(path.join(ocData, 'preserve-sentinel.txt'), 'oc-data-keep');

    const ocStubBin = writeStubExecutable(stubBinDir, 'opencode-cli', '#!/bin/sh\necho stopped\n');
    const ctlEnv = {
      ...process.env,
      HOME: tmpHome,
      GTD_HOST_ID: 'opencode',
      GITHUB_TASK_DISPATCH_OPENCODE_BIN: ocStubBin,
      GITHUB_TASK_DISPATCH_GH_BIN: '/nonexistent/gh',
      GITHUB_TASK_DISPATCH_DISABLE_OSASCRIPT: '1',
    };
    delete ctlEnv.ANTIGRAVITY_LS_ADDRESS;
    delete ctlEnv.ANTIGRAVITY_CSRF_TOKEN;
    delete ctlEnv.PLUGIN_DATA;

    // 7a. start -> wait for lock -> status -> idempotent start -> stop
    execFileSync(process.execPath, [sidecarCtl, 'start', '--data-dir', ocData], {
      cwd: PROJECT_ROOT,
      env: ctlEnv,
      encoding: 'utf8',
    });

    const lockPath = path.join(ocData, 'sidecar.lock');
    const lockMeta = await waitForCondition(
      () => {
        if (!fs.existsSync(lockPath)) return null;
        try {
          const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
          return parsed?.pid && isPidAlive(parsed.pid) ? parsed : null;
        } catch {
          return null;
        }
      },
      { label: 'OpenCode sidecar.lock' }
    );
    ocDaemonPid = lockMeta.pid;
    assert.notEqual(ocDaemonPid, mockAgyProc.pid);

    const statusRunning = execFileSync(process.execPath, [sidecarCtl, 'status', '--data-dir', ocData], {
      cwd: PROJECT_ROOT,
      env: ctlEnv,
      encoding: 'utf8',
    });
    assert.match(statusRunning, new RegExp(String(ocDaemonPid)));

    // Tilde expansion for --data-dir and consistent status fields
    const statusTilde = JSON.parse(
      execFileSync(
        process.execPath,
        [sidecarCtl, 'status', '--data-dir', '~/.github-task-dispatch/hosts/opencode'],
        {
          cwd: PROJECT_ROOT,
          env: ctlEnv,
          encoding: 'utf8',
        }
      )
    );
    assert.equal(statusTilde.ok, true);
    assert.equal(statusTilde.action, 'status');
    assert.equal(statusTilde.dataDir, ocData);
    assert.equal(statusTilde.lockPath, lockPath);
    assert.equal(statusTilde.running, true);
    assert.equal(statusTilde.paused, false);
    assert.equal(statusTilde.lifecyclePaused, false);
    assert.equal(statusTilde.pid, ocDaemonPid);

    // Idempotent second start keeps same PID
    execFileSync(process.execPath, [sidecarCtl, 'start', '--data-dir', ocData], {
      cwd: PROJECT_ROOT,
      env: ctlEnv,
      encoding: 'utf8',
    });
    const lockAfterSecond = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    assert.equal(lockAfterSecond.pid, ocDaemonPid);

    // Set independent lifecycle pause marker to verify stop/start only manage sidecar.paused
    const lifecycleMarker = path.join(ocData, 'sidecar.lifecycle.paused');
    const pausedMarker = path.join(ocData, 'sidecar.paused');
    fs.writeFileSync(lifecycleMarker, '', { mode: 0o600 });

    const stopOut = JSON.parse(
      execFileSync(process.execPath, [sidecarCtl, 'stop', '--data-dir', ocData], {
        cwd: PROJECT_ROOT,
        env: ctlEnv,
        encoding: 'utf8',
      })
    );
    assert.equal(stopOut.ok, true);
    assert.equal(stopOut.action, 'stop');
    await waitForCondition(() => !isPidAlive(ocDaemonPid), { label: 'OpenCode sidecar stop' });
    ocDaemonPid = null;
    assert.equal(fs.existsSync(pausedMarker), true, 'OpenCode stop must write sidecar.paused');
    assert.equal(fs.existsSync(lifecycleMarker), true, 'OpenCode stop must preserve sidecar.lifecycle.paused');

    const statusAfterStop = JSON.parse(
      execFileSync(process.execPath, [sidecarCtl, 'status', '--data-dir', ocData], {
        cwd: PROJECT_ROOT,
        env: ctlEnv,
        encoding: 'utf8',
      })
    );
    assert.equal(statusAfterStop.running, false);
    assert.equal(statusAfterStop.paused, true);
    assert.equal(statusAfterStop.lifecyclePaused, true);

    // Mock Antigravity untouched
    assert.equal(isPidAlive(mockAgyProc.pid), true);
    assert.equal(fs.readFileSync(path.join(agyData, 'dispatch.db'), 'utf8'), 'agy-sqlite-sentinel');

    // 7b. Restart OpenCode daemon, then run install-local.mjs --host opencode --uninstall
    execFileSync(process.execPath, [sidecarCtl, 'start', '--data-dir', ocData], {
      cwd: PROJECT_ROOT,
      env: ctlEnv,
      encoding: 'utf8',
    });
    assert.equal(fs.existsSync(pausedMarker), false, 'OpenCode start must clear sidecar.paused');
    assert.equal(fs.existsSync(lifecycleMarker), true, 'OpenCode start must NOT clear sidecar.lifecycle.paused');
    fs.rmSync(lifecycleMarker, { force: true });
    const lockMeta2 = await waitForCondition(
      () => {
        if (!fs.existsSync(lockPath)) return null;
        try {
          const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
          return parsed?.pid && isPidAlive(parsed.pid) ? parsed : null;
        } catch {
          return null;
        }
      },
      { label: 'OpenCode sidecar.lock restart' }
    );
    ocDaemonPid = lockMeta2.pid;
    fs.writeFileSync(path.join(ocInstall, 'bundle-marker.txt'), 'installed');

    const uninstallOut = execFileSync(
      process.execPath,
      [installScript, '--host', 'opencode', '--uninstall'],
      {
        cwd: PROJECT_ROOT,
        env: {
          ...ctlEnv,
          GITHUB_TASK_DISPATCH_INSTALL_DIR: ocInstall,
          GITHUB_TASK_DISPATCH_DATA_DIR: ocData,
        },
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );
    assert.match(uninstallOut, new RegExp(ocData.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    await waitForCondition(() => !isPidAlive(ocDaemonPid), { label: 'OpenCode sidecar stopped by uninstall' });
    ocDaemonPid = null;

    assert.equal(fs.existsSync(ocInstall), false, 'Install dir must be removed by --uninstall');
    assert.equal(fs.readFileSync(path.join(ocData, 'preserve-sentinel.txt'), 'utf8'), 'oc-data-keep', 'dataDir must be preserved');
    assert.equal(fs.existsSync(path.join(ocData, 'dispatch.db')), true, 'OpenCode SQLite DB must be preserved');
    assert.equal(isPidAlive(mockAgyProc.pid), true, 'Antigravity sidecar must stay alive');
    assert.equal(fs.readFileSync(path.join(agyData, 'dispatch.db'), 'utf8'), 'agy-sqlite-sentinel');

    // Idempotent second uninstall when install dir does not exist
    execFileSync(process.execPath, [installScript, '--host', 'opencode', '--uninstall'], {
      cwd: PROJECT_ROOT,
      env: {
        ...ctlEnv,
        GITHUB_TASK_DISPATCH_INSTALL_DIR: ocInstall,
        GITHUB_TASK_DISPATCH_DATA_DIR: ocData,
      },
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } finally {
    if (ocDaemonPid && isPidAlive(ocDaemonPid)) {
      try {
        process.kill(ocDaemonPid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
    try {
      mockAgyProc.kill('SIGKILL');
    } catch {
      // ignore
    }
    cleanupTempDir(tmpHome);
    cleanupTempDir(ocInstall);
    cleanupTempDir(stubBinDir);
  }

  // 7c. Safety guards: refuse /, fake homedir, fake SRC_ROOT, and ancestor of fake SRC_ROOT
  const sandbox = makeTempDir('gtd-oc-uninstall-guard-');
  try {
    const fakeHome = path.join(sandbox, 'home');
    const fakeParent = path.join(sandbox, 'workspace');
    const fakeRepo = path.join(fakeParent, 'repo');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, 'adapters', 'opencode'), { recursive: true });
    fs.copyFileSync(installScript, path.join(fakeRepo, 'scripts', 'install-local.mjs'));
    fs.copyFileSync(
      path.join(PROJECT_ROOT, 'adapters', 'opencode', 'adapter.json'),
      path.join(fakeRepo, 'adapters', 'opencode', 'adapter.json')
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
          [path.join(fakeRepo, 'scripts', 'install-local.mjs'), '--host', 'opencode', '--uninstall'],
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
// 8. Documentation & static hygiene gates
// ---------------------------------------------------------------------------

test('README documents OpenCode lifecycle and static gates stay clean', () => {
  const readme = fs.readFileSync(path.join(PROJECT_ROOT, 'README.md'), 'utf8');
  assert.match(readme, /opencode/i);
  assert.match(readme, /--uninstall/);
  assert.match(readme, /sidecar-ctl\.mjs/);
  assert.match(readme, /hosts\/opencode/);
  assert.match(readme, /双开|同时开启|勿.*自动派发|do not enable auto.?dispatch/i);

  const adapterPath = path.join(PROJECT_ROOT, 'src', 'shared', 'hosts', 'adapters', 'opencode-adapter.mjs');
  assert.equal(fs.existsSync(adapterPath), true, 'Expected opencode-adapter.mjs');
  const adapterSrc = fs.readFileSync(adapterPath, 'utf8');

  // Zero business module imports & zero service.json access
  const forbiddenImportRe =
    /from\s+['"][^'"]*(paths\.mjs|config\.mjs|db\.mjs|operations\.mjs|dispatcher\.mjs|orchestrator\.mjs|channels\/)/;
  assert.equal(forbiddenImportRe.test(adapterSrc), false, 'opencode-adapter.mjs must not import business modules');
  assert.equal(adapterSrc.includes('service.json'), false, 'opencode-adapter.mjs must never read service.json');

  // Production dependencies strictly 3 & CLI command count strictly 34
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}).sort(), [
    '@modelcontextprotocol/ext-apps',
    '@modelcontextprotocol/sdk',
    'zod',
  ]);
  assert.equal(CLI_COMMANDS.length, 34);

  // Zero U+00B7 and zero real token fixtures across Phase 1 files
  const middleDot = '\u00b7';
  const tokenRe = /(xoxb|xapp|xoxe-1)-[0-9]{6,}/;
  const checkFiles = [
    adapterPath,
    path.join(PROJECT_ROOT, 'src', 'shared', 'hosts', 'index.mjs'),
    path.join(PROJECT_ROOT, 'scripts', 'install-local.mjs'),
    path.join(PROJECT_ROOT, 'README.md'),
    path.join(PROJECT_ROOT, 'test', 'opencode-adapter.test.mjs'),
  ];
  const ocAdaptersDir = path.join(PROJECT_ROOT, 'adapters', 'opencode');
  if (fs.existsSync(ocAdaptersDir)) {
    for (const entry of fs.readdirSync(ocAdaptersDir)) {
      const full = path.join(ocAdaptersDir, entry);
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

test('opencodeAdapter getSessionStatus, archiveSession, and deleteSession call verified /api/session/:id endpoints and guard running/404/offline states', async () => {
  const { opencodeAdapter } = await import('../src/shared/hosts/adapters/opencode-adapter.mjs');
  const env = { OPENCODE_SERVER_URL: 'http://127.0.0.1:4096' };

  // Invalid ID rejected
  const invalidRes = await opencodeAdapter.archiveSession({ sessionId: 'bad-id', env, execFn: async () => ({}) });
  assert.equal(invalidRes.ok, false);
  assert.equal(invalidRes.status, 'error');

  // Offline server -> error
  const offlineRes = await opencodeAdapter.archiveSession({
    sessionId: 'ses_1234',
    env: {},
    execFn: async (_bin, args) => {
      if (args.includes('service')) return { stdout: 'stopped', stderr: '' };
      throw new Error('unexpected');
    },
  });
  assert.equal(offlineRes.ok, false);
  assert.equal(offlineRes.status, 'error');

  const calls = [];
  const makeExec = ({ active = {}, sessionObj = null, patchErr = null, deleteErr = null, getErr = null } = {}) =>
    async (_bin, args) => {
      calls.push(args);
      const apiIdx = args.indexOf('api');
      const method = args[apiIdx + 1];
      const apiPath = args[apiIdx + 2];
      if (method === 'GET' && apiPath === '/api/session/active') {
        return { stdout: JSON.stringify({ data: active }), stderr: '' };
      }
      if (method === 'GET' && apiPath.startsWith('/api/session/ses_')) {
        if (getErr) throw getErr;
        return { stdout: JSON.stringify({ data: sessionObj }), stderr: '' };
      }
      if (method === 'PATCH' && apiPath.startsWith('/api/session/ses_')) {
        if (patchErr) throw patchErr;
        return { stdout: '', stderr: '' };
      }
      if (method === 'DELETE' && apiPath.startsWith('/api/session/ses_')) {
        if (deleteErr) throw deleteErr;
        return { stdout: '', stderr: '' };
      }
      throw new Error(`Unexpected call: ${args.join(' ')}`);
    };

  // Normal archive & delete
  assert.deepEqual(
    await opencodeAdapter.archiveSession({ sessionId: 'ses_idle_1', env, execFn: makeExec() }),
    { ok: true, status: 'archived' }
  );
  const patchCall = calls.find((a) => a.includes('PATCH'));
  assert.ok(patchCall);
  assert.equal(patchCall[patchCall.indexOf('--data') + 1], JSON.stringify({ archived: true }));

  assert.deepEqual(
    await opencodeAdapter.deleteSession({ sessionId: 'ses_idle_1', env, execFn: makeExec() }),
    { ok: true, status: 'deleted' }
  );

  // Running session refuses archive & delete without calling PATCH/DELETE
  calls.length = 0;
  const runningExec = makeExec({ active: { ses_run_1: { type: 'running' } } });
  const busyArch = await opencodeAdapter.archiveSession({ sessionId: 'ses_run_1', env, execFn: runningExec });
  assert.equal(busyArch.ok, false);
  assert.equal(busyArch.status, 'busy');
  const busyDel = await opencodeAdapter.deleteSession({ sessionId: 'ses_run_1', env, execFn: runningExec });
  assert.equal(busyDel.ok, false);
  assert.equal(busyDel.status, 'busy');
  assert.equal(calls.some((a) => a.includes('PATCH') || a.includes('DELETE')), false);

  // 404 -> idempotent not_found
  const err404 = Object.assign(new Error('404 Not Found'), { stderr: '404 Not Found: session not found' });
  assert.deepEqual(
    await opencodeAdapter.archiveSession({ sessionId: 'ses_gone', env, execFn: makeExec({ patchErr: err404 }) }),
    { ok: true, status: 'not_found' }
  );
  assert.deepEqual(
    await opencodeAdapter.deleteSession({ sessionId: 'ses_gone', env, execFn: makeExec({ deleteErr: err404 }) }),
    { ok: true, status: 'not_found' }
  );
  assert.deepEqual(
    await opencodeAdapter.getSessionStatus({ sessionId: 'ses_gone', env, execFn: makeExec({ getErr: err404 }) }),
    { ok: true, status: 'not_found' }
  );
  const tagNotFound = Object.assign(new Error('failed'), { stderr: '{"_tag":"SessionNotFoundError"}' });
  assert.deepEqual(
    await opencodeAdapter.deleteSession({ sessionId: 'ses_gone', env, execFn: makeExec({ deleteErr: tagNotFound }) }),
    { ok: true, status: 'not_found' }
  );
  const tagBusy = Object.assign(new Error('failed'), { stderr: '{"_tag":"SessionBusyError"}' });
  const tagBusyRes = await opencodeAdapter.archiveSession({ sessionId: 'ses_busy', env, execFn: makeExec({ patchErr: tagBusy }) });
  assert.equal(tagBusyRes.ok, false);
  assert.equal(tagBusyRes.status, 'busy');

  // getSessionStatus states
  assert.deepEqual(
    await opencodeAdapter.getSessionStatus({
      sessionId: 'ses_arch_1',
      env,
      execFn: makeExec({ sessionObj: { id: 'ses_arch_1', time: { archived: 1700000000 } } }),
    }),
    { ok: true, status: 'archived', runState: 'IDLE', archived: true }
  );
  assert.deepEqual(
    await opencodeAdapter.getSessionStatus({
      sessionId: 'ses_run_2',
      env,
      execFn: makeExec({
        active: { ses_run_2: { type: 'running' } },
        sessionObj: { id: 'ses_run_2', time: { created: 1700000000 } },
      }),
    }),
    { ok: true, status: 'busy', runState: 'RUNNING', archived: false }
  );

  // Fail-closed when /api/session/active fails with timeout / 5xx, while 404/501 degrades cleanly
  calls.length = 0;
  const active500Exec = async (_bin, args) => {
    calls.push(args);
    const apiIdx = args.indexOf('api');
    const apiPath = args[apiIdx + 2];
    if (apiPath === '/api/session/active') {
      throw Object.assign(new Error('500 Internal Server Error'), { stderr: '500 Internal Server Error' });
    }
    return { stdout: JSON.stringify({ data: { id: 'ses_idle_2' } }), stderr: '' };
  };
  const failClosedArchive = await opencodeAdapter.archiveSession({ sessionId: 'ses_idle_2', env, execFn: active500Exec });
  assert.equal(failClosedArchive.ok, false);
  assert.equal(failClosedArchive.status, 'error');
  const failClosedDelete = await opencodeAdapter.deleteSession({ sessionId: 'ses_idle_2', env, execFn: active500Exec });
  assert.equal(failClosedDelete.ok, false);
  assert.equal(failClosedDelete.status, 'error');
  assert.equal(calls.some((a) => a.includes('PATCH') || a.includes('DELETE')), false);

  const active404Exec = async (_bin, args) => {
    const apiIdx = args.indexOf('api');
    const method = args[apiIdx + 1];
    const apiPath = args[apiIdx + 2];
    if (method === 'GET' && apiPath === '/api/session/active') {
      throw Object.assign(new Error('404 Not Found'), { stderr: '404 Not Found' });
    }
    return { stdout: '', stderr: '' };
  };
  assert.deepEqual(
    await opencodeAdapter.archiveSession({ sessionId: 'ses_idle_2', env, execFn: active404Exec }),
    { ok: true, status: 'archived' }
  );

  const active501Exec = async (_bin, args) => {
    const apiIdx = args.indexOf('api');
    const method = args[apiIdx + 1];
    const apiPath = args[apiIdx + 2];
    if (method === 'GET' && apiPath === '/api/session/active') {
      throw Object.assign(new Error('501 Not Implemented'), { stderr: '501 Not Implemented' });
    }
    return { stdout: '', stderr: '' };
  };
  assert.deepEqual(
    await opencodeAdapter.archiveSession({ sessionId: 'ses_idle_2', env, execFn: active501Exec }),
    { ok: true, status: 'archived' }
  );

  // Generic "command not found" / "host not found" on /api/session/active must fail closed (not treated as 404)
  calls.length = 0;
  for (const errText of ['command not found: opencode-cli', 'host not found']) {
    const nonRouteErrExec = async (_bin, args) => {
      calls.push(args);
      const apiIdx = args.indexOf('api');
      const apiPath = args[apiIdx + 2];
      if (apiPath === '/api/session/active') {
        throw Object.assign(new Error(errText), { stderr: errText });
      }
      return { stdout: '', stderr: '' };
    };
    const res = await opencodeAdapter.deleteSession({ sessionId: 'ses_idle_2', env, execFn: nonRouteErrExec });
    assert.equal(res.ok, false);
    assert.equal(res.status, 'error');
  }
  assert.equal(calls.some((a) => a.includes('DELETE')), false);
});
