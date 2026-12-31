import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mockCodex } from './helpers/codex-stdio.mjs';
import fs from 'node:fs';
import { codexAdapter } from '../src/shared/hosts/adapters/codex-adapter.mjs';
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
  'GITHUB_TASK_DISPATCH_CODEX_BIN',
  'GTD_CODEX_APP_SERVER_URL',
  'GTD_CODEX_APP_SERVER_TOKEN',
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_CSRF_TOKEN',
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_THREAD_ID',
  'GTD_CONVERSATION_ID',
  'MCP_CONVERSATION_ID',
];

function makeTempDir(prefix = 'gtd-codex-test-') {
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

function runIsolatedNodeAsync(code, { env = {}, cwd = PROJECT_ROOT, timeoutMs = 20_000 } = {}) {
  const cleanEnv = { ...process.env };
  for (const key of CLEAN_ENV_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(env, key)) {
      delete cleanEnv[key];
    }
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      cwd,
      env: { ...cleanEnv, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(new Error(`Isolated node timed out after ${timeoutMs}ms (stderr: ${stderr})`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (codeVal, signal) => {
      clearTimeout(timer);
      if (codeVal === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(`Isolated node exited code=${codeVal} signal=${signal}\nstderr: ${stderr}\nstdout: ${stdout}`));
      }
    });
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
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk;
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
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
        clientInfo: { name: 'codex-adapter-test', version: '1.0.0' },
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

function parseMinimalTomlSections(text) {
  const sections = {};
  let current = '';
  let pendingKey = '';
  let pendingVal = '';
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (pendingKey) {
      pendingVal += ` ${line}`;
      if (line.includes(']')) {
        sections[current][pendingKey] = pendingVal.trim();
        pendingKey = '';
        pendingVal = '';
      }
      continue;
    }
    const secMatch = line.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      current = secMatch[1].trim();
      sections[current] = sections[current] || {};
      continue;
    }
    const eqIdx = line.indexOf('=');
    assert.ok(eqIdx > 0 && current, `Invalid TOML line: ${rawLine}`);
    const key = line.slice(0, eqIdx).trim();
    const rawVal = line.slice(eqIdx + 1).trim();
    if (rawVal.startsWith('[') && !rawVal.includes(']')) {
      pendingKey = key;
      pendingVal = rawVal;
    } else {
      sections[current][key] = rawVal;
    }
  }
  assert.equal(pendingKey, '', `Unterminated TOML array for key "${pendingKey}"`);
  return sections;
}

// ---------------------------------------------------------------------------
// 1. Contract, registration, and orthogonal capability declarations
// ---------------------------------------------------------------------------

test('codexAdapter satisfies host contract and is statically registered in hosts registry', async () => {
  const mod = await import('../src/shared/hosts/adapters/codex-adapter.mjs');
  const hosts = await import('../src/shared/hosts/index.mjs');

  assert.ok(mod.codexAdapter, 'Expected named export codexAdapter');
  assert.equal(typeof mod.codexAdapter.checkDeliveries, 'function');
  assert.equal(mod.validateAppServerWsUrl, undefined);
  assert.equal(typeof mod.normalizeCodexModel, 'function', 'Expected named export normalizeCodexModel');
  assertHostAdapterContract(mod.codexAdapter);

  assert.equal(mod.codexAdapter.id, 'codex');
  assert.equal(mod.codexAdapter.name, 'ChatGPT / Codex');
  assert.deepEqual(mod.codexAdapter.capabilities, {
    dispatchTransport: 'cli-session',
    livenessProbe: 'api',
    uiSurface: 'mcp-apps-sidebar',
    lifecycleHooks: 'none',
    sidecarHost: 'managed-child',
    sidecarControl: 'panel-managed',
    receiptProbe: 'api',
    replyRelay: 'none',
    sessionCleanup: 'archive-and-delete',
  });

  // Static registration in src/shared/hosts/index.mjs
  assert.equal(hosts.codexAdapter?.id, 'codex');
  assert.equal(hosts.getHostAdapter('codex')?.id, 'codex');
  const listed = hosts.listHostAdapters();
  assert.ok(listed.some((h) => h.id === 'antigravity'), 'listHostAdapters must keep antigravity');
  assert.equal(listed.some((h) => h.id === 'opencode'), false, 'listHostAdapters must omit opencode');
  assert.ok(listed.some((h) => h.id === 'deepseek-harness'), 'listHostAdapters must keep deepseek-harness');
  assert.ok(listed.some((h) => h.id === 'codex'), 'listHostAdapters must include codex');
  assert.equal(hosts.resolveActiveHostAdapter({}).id, 'antigravity');
  assert.equal(hosts.resolveActiveHostAdapter({ GTD_HOST_ID: 'codex' }).id, 'codex');
});

// ---------------------------------------------------------------------------
// 2. CLI/model validation, path isolation, runtime status, honest stubs
// ---------------------------------------------------------------------------

test('codexAdapter validates model slugs, isolates dataDir from .gemini/.codex/other-hosts, and detects CODEX_THREAD_ID', async () => {
  const { codexAdapter, normalizeCodexModel } = await import(
    '../src/shared/hosts/adapters/codex-adapter.mjs'
  );
  const { antigravityAdapter } = await import(
    '../src/shared/hosts/adapters/antigravity-adapter.mjs'
  );
  const { deepseekHarnessAdapter } = await import(
    '../src/shared/hosts/adapters/deepseek-harness-adapter.mjs'
  );

  // normalizeCodexModel positive & ignored aliases
  assert.equal(normalizeCodexModel('gpt-6.3-astra'), 'gpt-6.3-astra');
  assert.equal(normalizeCodexModel('  gpt-6.2-sol  '), 'gpt-6.2-sol');
  assert.equal(normalizeCodexModel('o4-mini'), 'o4-mini');
  for (const ignored of ['', '   ', null, undefined, 'inherit', 'INHERIT', 'pro', 'Pro', 'flash', 'flash_lite', 'FLASH_LITE', 'codex', 'CODEX']) {
    assert.equal(normalizeCodexModel(ignored), '', `Must ignore alias or empty model: ${String(ignored)}`);
  }

  // dataDir isolation from Antigravity, DeepSeek Harness, and ~/.codex
  const home = makeTempDir('gtd-cx-home-');
  const binDir = makeTempDir('gtd-cx-bin-');
  const prevBinLeak = process.env.GITHUB_TASK_DISPATCH_CODEX_BIN;
  try {
    const expectedDir = path.join(home, '.github-task-dispatch', 'hosts', 'codex');
    const resolvedDir = codexAdapter.resolveDataDir({ homeDir: home });
    assert.equal(resolvedDir, expectedDir);
    assert.notEqual(resolvedDir, antigravityAdapter.resolveDataDir({ homeDir: home }));
    assert.notEqual(resolvedDir, deepseekHarnessAdapter.resolveDataDir({ homeDir: home }));
    assert.notEqual(resolvedDir, path.join(home, '.codex'));

    // isOwnPluginDataDir positive & negative guards against .gemini, .codex, legacy suffixes, and other hosts
    assert.equal(codexAdapter.isOwnPluginDataDir(expectedDir), true);
    assert.equal(codexAdapter.isOwnPluginDataDir(`${expectedDir}${path.sep}`), true);
    assert.equal(codexAdapter.isOwnPluginDataDir(path.join(home, 'github-task-dispatch-codex')), false);
    for (const foreign of [
      '',
      null,
      path.join(home, '.gemini', 'antigravity', 'plugin_data', 'github-task-dispatch'),
      path.join(home, '.gemini', 'config', 'plugin-data', 'github-task-dispatch'),
      path.join(home, '.gemini', 'hosts', 'codex'),
      path.join(home, '.codex'),
      path.join(home, '.codex', 'sessions'),
      path.join(home, '.codex', 'hosts', 'codex'),
      path.join(home, '.github-task-dispatch', 'hosts', 'deepseek-harness'),
      path.join(home, 'github-task-dispatch-deepseek-harness'),
      path.join(home, 'other-plugin'),
    ]) {
      assert.equal(codexAdapter.isOwnPluginDataDir(foreign), false, `Must reject foreign path: ${foreign}`);
    }

    // paths.mjs ignores foreign PLUGIN_DATA when GTD_HOST_ID=codex
    for (const foreignPluginData of [
      path.join(home, '.gemini', 'antigravity', 'plugin_data', 'github-task-dispatch'),
      path.join(home, '.codex', 'hosts', 'codex'),
      path.join(home, '.github-task-dispatch', 'hosts', 'deepseek-harness'),
    ]) {
      assert.equal(
        getDataDir({
          homeDir: home,
          env: { GTD_HOST_ID: 'codex', PLUGIN_DATA: foreignPluginData },
        }),
        expectedDir
      );
    }

    // Explicit GITHUB_TASK_DISPATCH_DATA_DIR override still works
    const explicitDir = path.join(home, 'explicit-cx-data');
    assert.equal(
      getDataDir({
        homeDir: home,
        env: { GTD_HOST_ID: 'codex', GITHUB_TASK_DISPATCH_DATA_DIR: explicitDir },
      }),
      explicitDir
    );

    // getRuntimeStatus honors explicit env without leaking process.env
    const stubBin = writeStubExecutable(binDir, 'codex', '#!/bin/sh\necho codex-cli 0.179.0-alpha.5.1\n');
    process.env.GITHUB_TASK_DISPATCH_CODEX_BIN = stubBin;

    const fromExplicit = codexAdapter.getRuntimeStatus({
      homeDir: home,
      env: { GITHUB_TASK_DISPATCH_CODEX_BIN: stubBin },
    });
    assert.equal(fromExplicit.id, 'codex');
    assert.equal(fromExplicit.label, 'codex-cli');
    assert.equal(fromExplicit.bin, stubBin);
    assert.equal(fromExplicit.found, true);
    assert.equal(fromExplicit.source, 'env');

    const tc = getToolchainStatus({
      homeDir: home,
      env: { GTD_HOST_ID: 'codex', GITHUB_TASK_DISPATCH_CODEX_BIN: stubBin },
    });
    assert.equal(tc.hostRuntime?.id, 'codex');
    assert.equal(tc.hostRuntime?.label, 'codex-cli');
    assert.equal(tc.hostRuntime?.found, true);
    assert.deepEqual(tc.agentapi, { bin: '', found: false, source: 'unsupported' });

    const withoutEnvVar = codexAdapter.getRuntimeStatus({
      homeDir: home,
      env: { PATH: '' },
    });
    assert.notEqual(withoutEnvVar.source, 'env');
    assert.notEqual(withoutEnvVar.bin, stubBin);

    // getCliCommand default and override
    const defaultCli = codexAdapter.getCliCommand({ env: {} });
    assert.match(defaultCli, /\.github-task-dispatch\/installs\/codex\/bin\/dispatch\.mjs/);
    assert.equal(defaultCli.includes('.gemini'), false);
    assert.equal(defaultCli.includes('.codex'), false);
    assert.match(
      codexAdapter.getCliCommand({ env: { GITHUB_TASK_DISPATCH_INSTALL_DIR: '/opt/codex-install' } }),
      /\/opt\/codex-install\/bin\/dispatch\.mjs/
    );

    // isActiveInEnv
    assert.equal(codexAdapter.isActiveInEnv({ GTD_HOST_ID: 'codex' }), true);
    assert.equal(codexAdapter.isActiveInEnv({ CODEX_THREAD_ID: '01a28cfe-1111-7222-8333-444455556666' }), true);
    assert.equal(codexAdapter.isActiveInEnv({ GTD_CODEX_APP_SERVER_URL: 'ws://127.0.0.1:49321' }), false);
    assert.equal(codexAdapter.isActiveInEnv({}), false);
    assert.equal(
      codexAdapter.isActiveInEnv({ ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:4096', ANTIGRAVITY_CSRF_TOKEN: 'tok' }),
      false
    );
    assert.equal(codexAdapter.isActiveInEnv({ DSH_WEB_URL: 'http://127.0.0.1:3080' }), false);

    // Session detection and the Codex conversation panel entrypoint
    assert.equal(
      codexAdapter.detectSessionId({ CODEX_THREAD_ID: '  01a28cfe-1111-7222-8333-444455556666  ' }),
      '01a28cfe-1111-7222-8333-444455556666'
    );
    assert.equal(
      codexAdapter.detectSessionId({ ANTIGRAVITY_CONVERSATION_ID: 'agy-1', CLAUDE_CODE_SESSION_ID: 'cl-1' }),
      ''
    );
    assert.equal(
      codexAdapter.extractMetaConversationId({ 'com.google.antigravity/conversationId': 'agy-1' }),
      ''
    );
    assert.deepEqual(codexAdapter.getUiToolMeta(), {
      'openai/ui': { entrypoints: [{ type: 'thread' }] },
    });
    const hint = codexAdapter.getHandshakeFallbackHint();
    assert.equal(typeof hint, 'string');
    assert.ok(hint.trim().length > 0);
    assert.equal(hint.includes('\u00b7'), false);
    assert.match(hint, /CODEX_THREAD_ID|nonce/i);
  } finally {
    if (prevBinLeak === undefined) delete process.env.GITHUB_TASK_DISPATCH_CODEX_BIN;
    else process.env.GITHUB_TASK_DISPATCH_CODEX_BIN = prevBinLeak;
    cleanupTempDir(home);
    cleanupTempDir(binDir);
  }
});

// ---------------------------------------------------------------------------
// 3. On-demand stdio, correlated receipts and submission safety.
const resumeId = '01a28cfe-dddd-7eee-8fff-444455556666';

test('codexAdapter starts one stdio CLI, preserves policies, filters notifications and guards credentials', async (t) => {
  const cli = mockCodex(t);
  const env = {
    ...cli.env, GTD_CODEX_APP_SERVER_URL: 'ws://user:secret@127.0.0.1:49321',
    GTD_CODEX_APP_SERVER_TOKEN: 'secret-canary', CODEX_THREAD_ID: 'inherited-thread',
  };
  const prompt = 'prompt must stay out of argv';
  const created = await codexAdapter.createSession({
    prompt, title: '  Work  ', model: 'gpt-6.3-astra', cwd: '/tmp/acme-app', env,
  });
  assert.equal(created.sessionId, cli.id);
  assert.equal(created.status, 'started');
  assert.equal(await created.completion, 'sent');
  assert.equal(created.stderr, '');
  assert.ok(created.stdout.length > 0);
  assert.doesNotMatch(JSON.stringify(created), /secret-canary|prompt must stay/);
  assert.equal(cli.calls.length, 1);
  assert.deepEqual(cli.calls[0].argv, ['app-server', '--listen', 'stdio://']);
  assert.equal(cli.calls[0].legacy, undefined);
  assert.equal(cli.calls[0].thread, undefined);
  assert.equal(env.GTD_CODEX_APP_SERVER_TOKEN, 'secret-canary');
  const msgs = cli.messages;
  assert.deepEqual(msgs.map(m => m.method), ['initialize', 'initialized', 'thread/start', 'thread/name/set', 'turn/start']);
  assert.ok(msgs[0].params.clientInfo.name && msgs[0].params.clientInfo.version);
  assert.equal(msgs[0].params.capabilities.experimentalApi, true);
  assert.equal(msgs[1].id, undefined);
  assert.deepEqual(msgs[2].params, { cwd: '/tmp/acme-app', model: 'gpt-6.3-astra' });
  assert.deepEqual(msgs[3].params, { threadId: cli.id, name: 'Work' });
  assert.deepEqual(msgs[4].params, {
    threadId: cli.id, model: 'gpt-6.3-astra', clientUserMessageId: created.deliveryId,
    input: [{ type: 'text', text: prompt }],
  });
  cli.configure({ mode: 'nameFailure' });
  const alias = await codexAdapter.createSession({ title: 'Best effort', prompt, model: 'pro', env });
  assert.equal(alias.sessionId, cli.id);
  assert.equal(await alias.completion, 'sent');
  assert.equal(cli.requests('thread/start').at(-1).params.model, undefined);
  assert.equal(cli.requests('turn/start').at(-1).params.model, undefined);

  const viaRepoPath = await codexAdapter.createSession({
    title: 'RepoPath contract',
    prompt,
    repoPath: '/tmp/acme-repopath',
    projectId: 'proj-ignored-by-codex',
    env,
  });
  assert.equal(viaRepoPath.sessionId, cli.id);
  assert.equal(await viaRepoPath.completion, 'sent');
  assert.deepEqual(cli.requests('thread/start').at(-1).params, { cwd: '/tmp/acme-repopath' });

  cli.configure({ mode: 'approval', delay: 30 });
  const sent = await codexAdapter.sendMessage({ conversationId: resumeId, prompt, model: 'gpt-6.2-sol', env });
  assert.equal(sent.stderr, '');
  assert.equal(await sent.completion, 'sent');
  assert.deepEqual(cli.requests('thread/resume')[0].params, {
    threadId: resumeId, model: 'gpt-6.2-sol', excludeTurns: true,
  });
  assert.deepEqual(cli.requests('turn/start').at(-1).params, {
    threadId: resumeId, model: 'gpt-6.2-sol', clientUserMessageId: sent.deliveryId,
    input: [{ type: 'text', text: prompt }],
  });
  assert.ok(cli.messages.find(m => m.id === 501)?.error, 'must not grant unattended approval');
  cli.configure({ terminal: 'failed' });
  const failed = await codexAdapter.sendMessage({ conversationId: resumeId, prompt, model: 'flash', env });
  assert.equal(await failed.completion, 'failed');
  assert.equal(cli.requests('thread/resume').at(-1).params.model, undefined);
  assert.equal(cli.requests('turn/start').at(-1).params.model, undefined);
  assert.equal(cli.requests('thread/queue/add').length, 0);
  await waitForCondition(() => cli.calls.every(c => !isPidAlive(c.pid)), { label: 'short-lived CLI cleanup' });
});

test('codexAdapter validates IDs before submission, sanitizes errors and never retries an ambiguous send', async (t) => {
  const cli = mockCodex(t);
  const opts = { conversationId: resumeId, prompt: 'hello', env: cli.env };
  const missing = { GITHUB_TASK_DISPATCH_CODEX_BIN: '/missing/codex-test', GTD_CODEX_APP_SERVER_TOKEN: 'secret-canary' };
  await assert.rejects(codexAdapter.createSession({ env: missing }), /GITHUB_TASK_DISPATCH_CODEX_BIN/);
  await assert.rejects(codexAdapter.sendMessage({ ...opts, env: missing }), /GITHUB_TASK_DISPATCH_CODEX_BIN/);
  for (const conversationId of ['', '   ', '../mcp', 'ses_0123456789', 'not-a-uuid']) {
    await assert.rejects(codexAdapter.sendMessage({ ...opts, conversationId }), /UUID/i);
  }
  assert.equal(cli.calls.length, 0);
  cli.configure({ mode: 'badId' });
  await assert.rejects(codexAdapter.createSession(opts), /Invalid Codex thread ID/);
  for (const mode of ['wrongId', 'otherBusy', 'auth', 'badJSON', 'exitEarly', 'hang']) {
    cli.configure({ mode });
    const start = Date.now();
    await assert.rejects(codexAdapter.sendMessage({ ...opts, timeoutMs: mode === 'hang' ? 180 : 3000 }), err => {
      assert.doesNotMatch(err.message, /secret-canary/);
      if (mode === 'hang') assert.match(err.message, /超时/);
      if (mode === 'auth') assert.match(err.message, /登录/);
      return true;
    });
    assert.ok(Date.now() - start < 4000);
  }
  assert.equal(cli.requests('turn/start').length, 0);
  cli.configure({});
  await assert.rejects(codexAdapter.sendMessage({ ...opts, model: 'gpt-bad' }), err => {
    assert.match(err.message, /quota/);
    assert.doesNotMatch(err.message, /secret-canary/);
    return true;
  });
  for (const mode of ['badAck', 'exitLate', 'exitAfterStart']) {
    cli.configure({ mode });
    const res = await codexAdapter.sendMessage(opts);
    assert.equal(await (res.completion || res.status), 'unconfirmed');
  }
  assert.equal(cli.requests('turn/start').length, 4);
  assert.equal(cli.requests('thread/queue/add').length, 0);
  await waitForCondition(() => cli.calls.every(c => !isPidAlive(c.pid)), { label: 'timed-out CLI cleanup' });
});

test('codexAdapter queues only a matching active writer and deduplicates pending, drained and recovered messages', async (t) => {
  const cli = mockCodex(t, { mode: 'busy' });
  const opts = { conversationId: resumeId, prompt: 'hello', eventKey: 'evt-a', env: cli.env };
  const first = await codexAdapter.sendMessage(opts);
  assert.equal(first.status, 'queued');
  assert.equal(cli.calls.length, 1);
  assert.equal(first.completion, undefined);
  assert.deepEqual(cli.messages.map(m => m.method), [
    'initialize', 'initialized', 'thread/resume', 'thread/queue/list', 'thread/turns/list', 'thread/queue/add',
  ]);
  const clientId = first.deliveryId;
  assert.deepEqual(cli.requests('thread/queue/add')[0].params, {
    threadId: resumeId, input: [{ type: 'text', text: 'hello' }], clientUserMessageId: clientId,
  });
  cli.configure({ mode: 'busy', pagination: true, queue: [{ clientUserMessageId: clientId }] });
  assert.equal((await codexAdapter.sendMessage(opts)).status, 'queued');
  assert.equal(cli.requests('thread/queue/list').at(-1).params.cursor, 'page2');
  const turns = [{ status: 'completed', items: [{ type: 'userMessage', clientId }] }];
  cli.configure({ mode: 'busy', turns });
  assert.equal((await codexAdapter.sendMessage(opts)).status, 'sent');
  cli.configure({ turns });
  assert.equal((await codexAdapter.sendMessage({ ...opts, recovering: true })).status, 'sent');
  cli.configure({ mode: 'busy', noQueue: true });
  await assert.rejects(codexAdapter.sendMessage(opts), /不支持/);
  assert.equal(cli.requests('thread/queue/add').length, 1);
  for (const flag of ['mismatch', 'queueExit']) {
    cli.configure({ mode: 'busy', [flag]: true });
    const result = await codexAdapter.sendMessage({ ...opts, eventKey: flag });
    assert.notEqual(result.deliveryId, clientId);
    assert.equal(result.status, 'unconfirmed');
  }
  assert.equal(cli.requests('turn/start').length, 0);
  assert.equal(cli.requests('thread/start').length, 0);
  assert.equal(cli.requests('thread/queue/add').length, 3);
});

// 4. Manual conversation picker and passive Sidecar.

test('codexAdapter listSessions maps thread states and Unix seconds to ISO, degrades cleanly, and daemon skips session_dead', async (t) => {
  const { codexAdapter } = await import('../src/shared/hosts/adapters/codex-adapter.mjs');

  const idActive = '01a28cfe-0001-7000-8000-000000000001';
  const idError = '01a28cfe-0002-7000-8000-000000000002';
  const idIdle = '01a28cfe-0003-7000-8000-000000000003';
  const idNotLoaded = '01a28cfe-0004-7000-8000-000000000004';
  const idArchived = '01a28cfe-0005-7000-8000-000000000005';
  const idFallbackTitle = '01a28cfe-0006-7000-8000-000000000006';
  const sampleSec = 1797661000;

  const sessions = [
    {
      id: idActive,
      name: '  Active\n   task  ',
      preview: 'ignored preview',
      status: { type: 'active' },
      archived: false,
      updatedAt: sampleSec,
      projectId: 'proj-1',
    },
    {
      id: idError,
      name: 'Errored task',
      status: { type: 'systemError' },
      archived: false,
      updatedAt: sampleSec - 10,
    },
    {
      id: idIdle,
      name: '',
      preview: `Preview ${'x'.repeat(120)}`,
      status: { type: 'idle' },
      archived: false,
      updatedAt: sampleSec - 20,
    },
    {
      id: idNotLoaded,
      name: 'Cold thread',
      status: { type: 'notLoaded' },
      archived: false,
      updatedAt: sampleSec - 30,
    },
    {
      id: idArchived,
      name: 'Archived thread',
      status: { type: 'idle' },
      archived: true,
      updatedAt: sampleSec - 40,
    },
    {
      id: idFallbackTitle,
      name: '',
      preview: '',
      status: { type: 'idle' },
      archived: false,
      updatedAt: sampleSec - 50,
    },
  ];
  const cli = mockCodex(t, { sessions });
  const lastListParams = () => cli.requests('thread/list').at(-1).params;
  const cfgDir = makeTempDir('gtd-cx-daemon-');
  const dbPath = path.join(cfgDir, 'dispatch.db');
  const cfgPath = path.join(cfgDir, 'config.json');
  const db = new DispatchDb(dbPath);
  const prevBin = process.env.GITHUB_TASK_DISPATCH_CODEX_BIN;
  try {
    // 4a. Normal merge & state mapping + limit clamping
    const res = await codexAdapter.listSessions({
      pageSize: 999,
      env: cli.env,
    });
    assert.equal(res.available, true);
    assert.equal(lastListParams().archived, false);
    assert.equal(lastListParams().limit, 200);

    const byId = Object.fromEntries(res.sessions.map((s) => [s.id, s]));
    assert.equal(byId[idArchived], undefined, 'Archived threads must be filtered out');
    assert.equal(byId[idActive]?.runState, 'RUNNING');
    assert.equal(byId[idActive]?.title, 'Active task');
    assert.equal(byId[idActive]?.projectId, 'proj-1');
    assert.equal(byId[idActive]?.updateTime, new Date(sampleSec * 1000).toISOString());
    assert.equal(Date.parse(byId[idActive]?.updateTime || ''), sampleSec * 1000);
    assert.equal(byId[idError]?.runState, 'FAILED');
    assert.equal(byId[idIdle]?.runState, 'IDLE');
    assert.equal(byId[idIdle]?.title.length, 100, 'Title must be truncated to 100 chars');
    assert.equal(byId[idNotLoaded]?.runState, 'IDLE', 'notLoaded must map to IDLE (never STOPPED/DEAD)');
    assert.equal(byId[idFallbackTitle]?.title, `Thread ${idFallbackTitle.slice(0, 12)}`);

    // pageSize <= 0 clamps to >= 1
    await codexAdapter.listSessions({
      pageSize: 0,
      env: cli.env,
    });
    assert.ok(lastListParams().limit >= 1 && lastListParams().limit <= 200);

    // A separate process cannot report the desktop's list of loaded threads.
    const partialRes = await codexAdapter.listSessions({
      env: cli.env,
    });
    assert.equal(partialRes.available, true);
    assert.ok(partialRes.sessions.length >= 4);

    // thread/list failure degrades to unavailable
    assert.equal(cli.requests('thread/loaded/list').length, 0);
    cli.configure({ mode: 'list_error' });
    const errRes = await codexAdapter.listSessions({
      env: cli.env,
    });
    assert.deepEqual(errRes, { available: false, sessions: [] });

    // Passive polls and missing executables must never launch a process.
    const launches = cli.calls.length;
    const t0 = Date.now();
    assert.deepEqual(await codexAdapter.listSessions({ env: cli.env, background: true }), {
      available: false, sessions: [],
    });
    assert.deepEqual(await codexAdapter.listSessions({ env: { GITHUB_TASK_DISPATCH_CODEX_BIN: '/missing/codex-test' } }), {
      available: false, sessions: [],
    });
    assert.equal(cli.calls.length, launches);
    assert.ok(Date.now() - t0 < 200);
    process.env.GITHUB_TASK_DISPATCH_CODEX_BIN = cli.env.GITHUB_TASK_DISPATCH_CODEX_BIN;
    const cfg = normalizeConfig({ dispatchEnabled: false, pollIntervalSec: 60, repos: [], subscriptions: [] });
    fs.writeFileSync(cfgPath, JSON.stringify(cfg));
    const captured = [];
    const runner = createSidecarRunner({
      configPath: cfgPath,
      loadConfigFn: () => cfg,
      getDbFn: () => db,
      closeDbFn: () => {},
      configWatchIntervalMs: 0,
      sleepWatchIntervalMs: 0,
      hostAdapter: codexAdapter,
      runTickFn: async (_db, _cfg, opts) => {
        captured.push(opts.localConversations);
        return {};
      },
      unrefTimers: true,
    });
    runner.start();
    await new Promise((r) => setTimeout(r, 40));
    await runner.stop();
    assert.deepEqual(captured[0], []);
    assert.equal(cli.calls.length, launches);
  } finally {
    if (prevBin === undefined) delete process.env.GITHUB_TASK_DISPATCH_CODEX_BIN;
    else process.env.GITHUB_TASK_DISPATCH_CODEX_BIN = prevBin;
    db.close();
    cleanupTempDir(cfgDir);
  }
});

// ---------------------------------------------------------------------------
// 5. dispatcher.mjs end-to-end with GTD_HOST_ID=codex
// ---------------------------------------------------------------------------

test('dispatcher.mjs routes ephemeral, per-role, quota fallback, and offline failure through codexAdapter', async (t) => {
  const cli = mockCodex(t, { mode: 'sync' });
  const res = await runIsolatedNodeAsync(
    `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import os from 'node:os';
    import path from 'node:path';
    import { normalizeConfig } from './src/shared/config.mjs';
    import { DispatchDb } from './src/shared/db.mjs';
    import { executeDispatchTarget } from './src/shared/dispatcher.mjs';

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-cx-disp-'));
    const db = new DispatchDb(path.join(dir, 'dispatch.db'));
    try {
      const cfg = normalizeConfig({ dispatchEnabled: true, notifyDesktop: false });
      const item = { repo: 'acme/app', number: 44, kind: 'issue', title: 'Codex dispatch', state: 'open', labels: ['stage:work'] };

      // Ephemeral with 429 quota fallback
      const ephRes = await executeDispatchTarget(db, cfg, {
        subscription: { id: 'sub:cx:eph', repo: 'acme/app', unit: 'Worker-A', role: 'worker', routeMode: 'ephemeral', cooldownSec: 0, model: 'gpt-bad', fallbackModels: ['gpt-6.2-sol'] },
        target: { status: 'ready', slot: 'default', routeMode: 'ephemeral', isEphemeral: true, unit: 'Worker-A', model: 'gpt-bad', fallbackModels: ['gpt-6.2-sol'] },
        item,
        eventKey: 'rule:cx:eph:44',
      });
      assert.equal(ephRes.dispatched, true);
      assert.equal(ephRes.status, 'sent');
      assert.equal(ephRes.modelUsed, 'gpt-6.2-sol');
      assert.equal(ephRes.fallbackAttempts.length, 2);
      assert.match(ephRes.conversationId, /^01a28cfe-0000-7000-8000-/);

      // per-role with Antigravity alias omits model and succeeds
      const roleConvId = '01a28cfe-9999-7000-8000-000000000099';
      const roleRes = await executeDispatchTarget(db, cfg, {
        subscription: { id: 'sub:cx:role', repo: 'acme/app', unit: 'Control', role: 'control', routeMode: 'per-role', conversationId: roleConvId, cooldownSec: 0, model: 'pro', fallbackModels: ['flash'] },
        target: { status: 'ready', slot: 'default', routeMode: 'per-role', unit: 'Control', conversationId: roleConvId, model: 'pro', fallbackModels: ['flash'] },
        item,
        eventKey: 'rule:cx:role:44',
      });
      assert.equal(roleRes.status, 'sent');
      assert.equal(roleRes.modelUsed, 'pro');
      console.log('OK');
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    `,
    {
      env: {
        GTD_HOST_ID: 'codex',
        ...cli.env,
      },
    }
  );
  assert.equal(res.stdout.trim(), 'OK');
  const seenTurnModels = cli.requests('turn/start').map(m => m.params.model ?? '<omitted>');
  assert.deepEqual(seenTurnModels, ['gpt-bad', 'gpt-6.2-sol', '<omitted>']);

  // Offline (no Codex binary) fails honestly instead of returning fake sent
  const offline = await runIsolatedNodeAsync(
    `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import os from 'node:os';
    import path from 'node:path';
    import { normalizeConfig } from './src/shared/config.mjs';
    import { DispatchDb } from './src/shared/db.mjs';
    import { executeDispatchTarget } from './src/shared/dispatcher.mjs';

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-cx-disp-off-'));
    const db = new DispatchDb(path.join(dir, 'dispatch.db'));
    try {
      const cfg = normalizeConfig({ dispatchEnabled: true, notifyDesktop: false });
      const item = { repo: 'acme/app', number: 44, kind: 'issue', title: 'Offline', state: 'open', labels: ['stage:work'] };
      const offRes = await executeDispatchTarget(db, cfg, {
        subscription: { id: 'sub:cx:off', repo: 'acme/app', unit: 'Worker-A', role: 'worker', routeMode: 'ephemeral', cooldownSec: 0, model: 'inherit' },
        target: { status: 'ready', slot: 'default', routeMode: 'ephemeral', isEphemeral: true, unit: 'Worker-A', model: 'inherit' },
        item,
        eventKey: 'rule:cx:off:44',
        scheduleRetry: false,
      });
      assert.equal(offRes.dispatched, false);
      assert.equal(offRes.status, 'failed');
      assert.match(offRes.detail, /GITHUB_TASK_DISPATCH_CODEX_BIN/);
      console.log('OK');
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    `,
    { env: { GTD_HOST_ID: 'codex', GITHUB_TASK_DISPATCH_CODEX_BIN: '/missing/codex-test' } }
  );
  assert.equal(offline.stdout.trim(), 'OK');
});

// ---------------------------------------------------------------------------
// 6. adapters/codex/ manifests, install-local.mjs --host codex & MCP smoke
// ---------------------------------------------------------------------------

test('adapters/codex manifests are valid and install-local.mjs --host codex installs isolated bundle passing MCP smoke', async () => {
  const manifestPath = path.join(PROJECT_ROOT, 'adapters', 'codex', 'adapter.json');
  const mcpTplPath = path.join(PROJECT_ROOT, 'adapters', 'codex', 'codex-mcp.template.toml');
  const sidecarCtlPath = path.join(PROJECT_ROOT, 'adapters', 'codex', 'sidecar-ctl.mjs');

  assert.equal(fs.existsSync(manifestPath), true, 'Expected adapters/codex/adapter.json');
  assert.equal(fs.existsSync(mcpTplPath), true, 'Expected adapters/codex/codex-mcp.template.toml');
  assert.equal(fs.existsSync(sidecarCtlPath), true, 'Expected adapters/codex/sidecar-ctl.mjs');

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.id, 'codex');
  assert.equal(manifest.sidecarHost, 'managed-child');
  assert.match(manifest.defaultInstallDir, /codex/i);
  assert.equal(manifest.defaultInstallDir.includes('.gemini'), false);
  assert.equal(manifest.defaultInstallDir.includes('.codex'), false);
  assert.match(manifest.defaultDataDir, /hosts\/codex/);
  assert.equal(manifest.defaultDataDir.includes('.gemini'), false);
  assert.equal(manifest.defaultDataDir.includes('.codex'), false);
  assert.ok(manifest.includeItems.includes('adapters/codex'));
  assert.ok(manifest.includeItems.includes('dist'));
  assert.equal(manifest.includeItems.includes('adapters/opencode'), false);
  for (const agyOnly of ['hooks.json', 'mcp_config.json', 'sidecars', 'scripts/workspace-hook.mjs']) {
    assert.equal(manifest.includeItems.includes(agyOnly), false, `Must exclude Antigravity item: ${agyOnly}`);
  }
  assert.ok(manifest.includeItems.includes('rules'));
  assert.ok(manifest.executableItems.includes('bin/dispatch.mjs'));
  assert.ok(manifest.executableItems.includes('adapters/codex/sidecar-ctl.mjs'));

  // TOML template validation
  const tomlRaw = fs.readFileSync(mcpTplPath, 'utf8');
  const sections = parseMinimalTomlSections(tomlRaw);
  const srv = sections['mcp_servers.github-task-dispatch'];
  const srvEnv = sections['mcp_servers.github-task-dispatch.env'];
  assert.ok(srv, 'Expected [mcp_servers.github-task-dispatch] section');
  assert.ok(srvEnv, 'Expected [mcp_servers.github-task-dispatch.env] section');
  assert.match(String(srv.command || ''), /node/);
  assert.ok(srv.args, 'Expected args in TOML template');
  assert.match(String(srvEnv.GTD_HOST_ID || ''), /^["']codex["'](?:\s*#.*)?$/);
  assert.ok(srvEnv.GITHUB_TASK_DISPATCH_DATA_DIR, 'Expected GITHUB_TASK_DISPATCH_DATA_DIR in TOML template');
  assert.match(tomlRaw, /\$HOME|absolute/i, 'TOML template should note expanding ~ to absolute $HOME path');

  // Install into isolated temp dirs with stub npm and mock home sentinels
  const tmpHome = makeTempDir('gtd-cx-install-home-');
  const tmpInstall = makeTempDir('gtd-cx-install-dir-');
  const tmpData = path.join(tmpHome, '.github-task-dispatch', 'hosts', 'codex');
  const stubBinDir = makeTempDir('gtd-cx-stub-npm-');
  const npmLogPath = path.join(stubBinDir, 'npm-args.log');
  try {
    const userCodexCfg = path.join(tmpHome, '.codex', 'config.toml');
    const userCodexDb = path.join(tmpHome, '.codex', 'state_5.sqlite');
    const userDshPatch = path.join(tmpHome, '.dsh', 'cordis.patch.yml');
    const mockAgyDb = path.join(tmpHome, '.gemini', 'antigravity', 'plugin_data', 'github-task-dispatch', 'dispatch.db');
    for (const [p, data] of [
      [userCodexCfg, 'model = "gpt-6.3-astra"\n'],
      [userCodexDb, 'keep-codex-db'],
      [userDshPatch, '# keep-dsh-patch\n'],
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
      [path.join(PROJECT_ROOT, 'scripts', 'install-local.mjs'), '--host', 'codex'],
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

    assert.match(installOut, /codex\s+mcp\s+add/i);
    assert.match(installOut, /\/Applications\/ChatGPT\.app\/Contents\/Resources\/codex-cli\/bin\/codex/);
    assert.match(installOut, /app-server --listen stdio:\/\//);
    assert.doesNotMatch(installOut, /GTD_CODEX_APP_SERVER_URL/);
    assert.match(installOut, /sidecar-ctl\.mjs/);
    assert.equal(fs.readFileSync(npmLogPath, 'utf8').trim(), 'ci --omit=dev');

    // Bundle contents
    assert.equal(fs.existsSync(path.join(tmpInstall, 'adapters', 'codex', 'adapter.json')), true);
    assert.equal(fs.existsSync(path.join(tmpInstall, 'adapters', 'codex', 'codex-mcp.template.toml')), true);
    assert.equal(fs.existsSync(path.join(tmpInstall, 'adapters', 'codex', 'sidecar-ctl.mjs')), true);
    assert.equal(fs.existsSync(path.join(tmpInstall, 'adapters', 'opencode')), false);
    assert.equal(fs.existsSync(path.join(tmpInstall, 'dist', 'app.html')), true);
    assert.equal(fs.existsSync(path.join(tmpInstall, 'src', 'server', 'mcp-server.mjs')), true);
    for (const agyOnly of ['hooks.json', 'mcp_config.json', 'sidecars', 'scripts/workspace-hook.mjs']) {
      assert.equal(fs.existsSync(path.join(tmpInstall, agyOnly)), false, `Installed bundle must omit ${agyOnly}`);
    }
    assert.equal(fs.existsSync(path.join(tmpInstall, 'rules', 'AGENTS.md')), true);
    assert.ok((fs.statSync(path.join(tmpInstall, 'bin', 'dispatch.mjs')).mode & 0o111) !== 0);
    assert.ok((fs.statSync(path.join(tmpInstall, 'adapters', 'codex', 'sidecar-ctl.mjs')).mode & 0o111) !== 0);

    // User Codex / DeepSeek Harness / Antigravity sentinels untouched
    assert.equal(fs.readFileSync(userCodexCfg, 'utf8'), 'model = "gpt-6.3-astra"\n');
    assert.equal(fs.readFileSync(userCodexDb, 'utf8'), 'keep-codex-db');
    assert.equal(fs.readFileSync(userDshPatch, 'utf8'), '# keep-dsh-patch\n');
    assert.equal(fs.readFileSync(mockAgyDb, 'utf8'), 'keep-agy-db');

    // Symlink node_modules for stdio MCP smoke check & installed sidecar-ctl.mjs status check
    fs.symlinkSync(path.join(PROJECT_ROOT, 'node_modules'), path.join(tmpInstall, 'node_modules'));
    const installedCtlStatus = JSON.parse(
      execFileSync(
        process.execPath,
        [path.join(tmpInstall, 'adapters', 'codex', 'sidecar-ctl.mjs'), 'status', '--data-dir', tmpData],
        {
          cwd: tmpInstall,
          env: { ...process.env, HOME: tmpHome, GTD_HOST_ID: 'codex' },
          encoding: 'utf8',
        }
      )
    );
    assert.equal(installedCtlStatus.ok, true);
    assert.equal(installedCtlStatus.action, 'status');
    assert.equal(installedCtlStatus.running, false);
    assert.equal(installedCtlStatus.paused, false);
    assert.equal(installedCtlStatus.dataDir, tmpData);

    const cxStubBin = writeStubExecutable(stubBinDir, 'codex', '#!/bin/sh\necho codex-cli 0.179.0\n');
    const client = startMcpStdioClient({
      serverPath: path.join(tmpInstall, 'src', 'server', 'mcp-server.mjs'),
      dataDir: tmpData,
      extraEnv: {
        HOME: tmpHome,
        GTD_HOST_ID: 'codex',
        GITHUB_TASK_DISPATCH_CODEX_BIN: cxStubBin,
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
      assert.equal(openTool.title, 'GitHub Task Dispatch');
      assert.deepEqual(openTool.inputSchema.required ?? [], []);
      assert.deepEqual(
        tools.flatMap((tool) =>
          (tool._meta?.['openai/ui']?.entrypoints ?? []).map((entry) => [tool.name, entry])
        ),
        [['open_task_dispatch', { type: 'thread' }]]
      );

      // New tab invokes the entrypoint with empty arguments, without a model turn.
      const openRes = await client.rpc(6, 'tools/call', { name: openTool.name, arguments: {} });
      assert.ok(openRes.result && !openRes.result.isError);
      assert.equal(openRes.result.structuredContent.initialFocus.view, 'board');
      assert.equal(openRes.result.structuredContent.hostInfo.capabilities.uiSurface, 'mcp-apps-sidebar');
      const uri = openTool._meta.ui.resourceUri;
      assert.equal(uri, 'ui://task-dispatch/app.html');
      const resource = await client.rpc(7, 'resources/read', { uri });
      const [board] = resource.result.contents;
      assert.equal(board.mimeType, 'text/html;profile=mcp-app');
      assert.equal(board.text, fs.readFileSync(path.join(tmpInstall, 'dist', 'app.html'), 'utf8'));
      assert.match(board.text, /<title>GitHub Task Dispatch<\/title>/);
      const explicitView = await client.rpc(8, 'tools/call', {
        name: openTool.name, arguments: { view: 'logs' },
      });
      assert.equal(explicitView.result.structuredContent.initialFocus.view, 'logs');

      const stateRes = await client.rpc(3, 'tools/call', { name: 'ui_get_state', arguments: {} });
      const state = stateRes.result?.structuredContent;
      assert.equal(state?.hostInfo?.id, 'codex');
      assert.equal(state?.hostInfo?.capabilities?.sidecarHost, 'managed-child');
      assert.equal(state?.toolchain?.hostRuntime?.id, 'codex');
      assert.deepEqual(state?.toolchain?.agentapi, { bin: '', found: false, source: 'unsupported' });

      const hsNonce = await client.rpc(4, 'tools/call', {
        name: 'window_handshake',
        arguments: { action: 'identify', nonce: 'cx_nonce_1' },
      });
      assert.equal(hsNonce.result?.structuredContent?.ok, true);
      assert.equal(hsNonce.result?.structuredContent?.conversationId, 'session:cx_nonce_1');

      const hsExplicit = await client.rpc(5, 'tools/call', {
        name: 'window_handshake',
        arguments: { action: 'identify', conversationId: '01a28cfe-aaaa-7bbb-8ccc-999999999999' },
      });
      assert.equal(hsExplicit.result?.structuredContent?.ok, true);
      assert.equal(hsExplicit.result?.structuredContent?.conversationId, '01a28cfe-aaaa-7bbb-8ccc-999999999999');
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
// 7. sidecar-ctl.mjs lifecycle, crash/uninstall isolation, safety guards
// ---------------------------------------------------------------------------

test('Codex auto-dispatch shares one daemon, survives window loss, restarts on crash and honors explicit stop', async () => {
  const home = makeTempDir('gtd-codex-watch-');
  const dataDir = path.join(home, 'data');
  fs.mkdirSync(dataDir);
  const cfg = path.join(dataDir, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ dispatchEnabled: true, notifyDesktop: false }));
  const gh = writeStubExecutable(home, 'gh', '#!/bin/sh\necho \'{"login":"octocat"}\'\n');
  const connect = (off = false) => startMcpStdioClient({
    serverPath: path.join(PROJECT_ROOT, 'src/server/mcp-server.mjs'), dataDir,
    extraEnv: { HOME: home, GTD_HOST_ID: 'codex', GTD_NO_SIDECAR_AUTOSTART: off ? '1' : '0', GITHUB_TASK_DISPATCH_GH_BIN: gh },
  });
  const lock = path.join(dataDir, 'sidecar.lock');
  const pid = () => fs.existsSync(lock) && JSON.parse(fs.readFileSync(lock, 'utf8')).pid;
  const health = async (c, id, params = {}) => {
    const res = await c.rpc(id, 'tools/call', { name: 'ui_action', arguments: { action: 'ui_check_health', params } });
    return res.result.structuredContent.state.sidecar;
  };
  const clients = [connect(true)];
  try {
    await clients[0].init();
    assert.equal((await health(clients[0], 2)).running, false);
    assert.equal(pid(), false);
    const windows = [connect(), connect()];
    clients.push(...windows);
    await Promise.all(windows.map(c => c.init()));
    const first = await waitForCondition(() => isPidAlive(pid()) && pid(), { label: 'automatic cold start' });
    for (const c of windows) {
      const state = await health(c, 2);
      assert.equal(state.running, true);
      assert.equal(state.pid, first);
    }
    const db = new DispatchDb(path.join(dataDir, 'dispatch.db'));
    try {
      assert.equal(db.getKv('codex_sidecar_attempt').failures, 0);
      await windows[0].close();
      assert.equal(pid(), first);
      assert.ok(isPidAlive(first));
      process.kill(first, 'SIGKILL');
      const second = await waitForCondition(() => {
        const next = pid();
        return next && next !== first && isPidAlive(next) && db.getKv('sidecar_heartbeat')?.pid === next && next;
      }, { label: 'automatic recovery without UI polling', timeoutMs: 12_000 });
      assert.equal((await health(windows[1], 3)).pid, second);
      const retry = db.getKv('codex_sidecar_attempt');
      assert.equal(retry.failures, 1);
      assert.equal(retry.retryAt - retry.at, 10_000);
      execFileSync(process.execPath, [path.join(PROJECT_ROOT, 'adapters/codex/sidecar-ctl.mjs'), 'stop', '--data-dir', dataDir]);
      await waitForCondition(() => !isPidAlive(second), { label: 'manual stop' });
      // Remove the backoff window so only the user's pause prevents startup.
      db.setKv('codex_sidecar_attempt', null);
      const reopened = connect();
      clients.push(reopened);
      await reopened.init();
      const pausedSidecar = await health(reopened, 2);
      assert.equal(pausedSidecar.status, 'paused');
      assert.equal(pausedSidecar.pauseReason, 'manual');
      assert.equal(pid(), false);
      const resumed = await health(reopened, 3, { startSidecar: true });
      assert.equal(resumed.running, true);
      assert.equal(resumed.pid, pid());
      assert.equal(JSON.parse(fs.readFileSync(cfg)).dispatchEnabled, true);
    } finally {
      db.close();
    }
  } finally {
    await Promise.all(clients.map(c => c.close()));
    const owner = pid();
    if (isPidAlive(owner)) {
      process.kill(owner, 'SIGTERM');
      await waitForCondition(() => !isPidAlive(owner), { label: 'cleanup' });
    }
    cleanupTempDir(home);
  }
});

test('Codex plugin lifecycle stops the last managed Sidecar and starts a clean process on reload', async () => {
  const home = makeTempDir('gtd-codex-plugin-lifecycle-');
  const dataDir = path.join(home, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ dispatchEnabled: true, notifyDesktop: false }));
  const gh = writeStubExecutable(home, 'gh', '#!/bin/sh\necho \'{"login":"octocat"}\'\n');
  const serverPath = path.join(PROJECT_ROOT, 'src/server/mcp-server.mjs');
  const connect = () => startMcpStdioClient({
    serverPath,
    dataDir,
    extraEnv: {
      HOME: home,
      GTD_HOST_ID: 'codex',
      GTD_NO_SIDECAR_AUTOSTART: '0',
      GITHUB_TASK_DISPATCH_GH_BIN: gh,
    },
  });
  const lock = path.join(dataDir, 'sidecar.lock');
  const lifecycleMarker = path.join(dataDir, 'sidecar.lifecycle.paused');
  const pid = () => fs.existsSync(lock) && JSON.parse(fs.readFileSync(lock, 'utf8')).pid;
  let first = null;
  let second = null;
  try {
    first = connect();
    await first.init();
    const firstPid = await waitForCondition(() => isPidAlive(pid()) && pid(), { label: 'Codex lifecycle sidecar start' });
    assert.equal(fs.readdirSync(path.join(dataDir, 'sidecar.owners')).filter((name) => name.endsWith('.json')).length, 1);

    await first.close();
    await waitForCondition(() => !isPidAlive(firstPid), { label: 'last Codex owner sidecar stop' });
    assert.equal(fs.existsSync(lifecycleMarker), true);

    second = connect();
    await second.init();
    assert.equal(fs.existsSync(lifecycleMarker), false);
    const secondPid = await waitForCondition(() => isPidAlive(pid()) && pid(), { label: 'Codex lifecycle sidecar reload' });
    assert.notEqual(secondPid, firstPid);
  } finally {
    await second?.close();
    await first?.close();
    const owner = pid();
    if (isPidAlive(owner)) {
      process.kill(owner, 'SIGTERM');
      await waitForCondition(() => !isPidAlive(owner), { label: 'Codex lifecycle cleanup' });
    }
    cleanupTempDir(home);
  }
});

test('Codex plugin lifecycle releases startup lock on early exit and reclaims dead-owner startup locks on reload', async () => {
  const home = makeTempDir('gtd-codex-lock-release-');
  const dataDir = path.join(home, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ dispatchEnabled: true, notifyDesktop: false }));
  const gh = writeStubExecutable(home, 'gh', '#!/bin/sh\necho \'{"login":"octocat"}\'\n');
  const serverPath = path.join(PROJECT_ROOT, 'src/server/mcp-server.mjs');
  const connect = () => startMcpStdioClient({
    serverPath,
    dataDir,
    extraEnv: {
      HOME: home,
      GTD_HOST_ID: 'codex',
      GTD_NO_SIDECAR_AUTOSTART: '0',
      GITHUB_TASK_DISPATCH_GH_BIN: gh,
    },
  });
  const lock = path.join(dataDir, 'sidecar.lock');
  const pid = () => fs.existsSync(lock) && JSON.parse(fs.readFileSync(lock, 'utf8')).pid;
  let first = null;
  let second = null;
  try {
    // Close immediately when sidecar.lock appears (while startManagedSidecar may still be polling for heartbeat).
    first = connect();
    await first.init();
    const firstPid = await waitForCondition(() => isPidAlive(pid()) && pid(), { intervalMs: 10, label: 'early-close first sidecar' });
    await first.close();
    await waitForCondition(() => !isPidAlive(firstPid), { label: 'early-close first sidecar stop' });

    const db = new DispatchDb(path.join(dataDir, 'dispatch.db'));
    try {
      const locks = db.conn.prepare("SELECT lock_key FROM distributed_locks WHERE lock_key = 'codex-sidecar-start'").all();
      assert.equal(locks.length, 0, 'SIGTERM shutdown must release codex-sidecar-start lock');
      // Verify releaseDeadOwnerLock guards live PIDs and non-PID owners, and reclaims dead PIDs.
      assert.equal(db.tryAcquireLock('k-live', `${process.pid}:live`, 30_000), true);
      assert.equal(db.releaseDeadOwnerLock('k-live', isPidAlive), false);
      assert.equal(db.tryAcquireLock('k-plain', 'external-holder', 30_000), true);
      assert.equal(db.releaseDeadOwnerLock('k-plain', isPidAlive), false);
      assert.equal(db.tryAcquireLock('codex-sidecar-start', '99999999:dead-owner', 30_000), true);
    } finally {
      db.close();
    }

    second = connect();
    await second.init();
    const secondPid = await waitForCondition(() => isPidAlive(pid()) && pid(), { label: 'reload after early close and dead-owner lock' });
    assert.notEqual(secondPid, firstPid);
  } finally {
    await second?.close();
    await first?.close();
    const owner = pid();
    if (isPidAlive(owner)) {
      process.kill(owner, 'SIGTERM');
      await waitForCondition(() => !isPidAlive(owner), { label: 'Codex lock release cleanup' });
    }
    cleanupTempDir(home);
  }
});

test('Codex supervises only with dispatch enabled and reacts to a live toggle', async () => {
  const home = makeTempDir('gtd-codex-toggle-');
  const dataDir = path.join(home, 'data');
  const gh = writeStubExecutable(home, 'gh', '#!/bin/sh\necho \'{"login":"octocat"}\'\n');
  const client = startMcpStdioClient({
    serverPath: path.join(PROJECT_ROOT, 'src/server/mcp-server.mjs'), dataDir,
    extraEnv: { HOME: home, GTD_HOST_ID: 'codex', GTD_NO_SIDECAR_AUTOSTART: '0', GITHUB_TASK_DISPATCH_GH_BIN: gh },
  });
  const toggle = async (id, dispatchEnabled) => {
    const res = await client.rpc(id, 'tools/call', {
      name: 'ui_action', arguments: { action: 'ui_save_config', params: { dispatchEnabled } },
    });
    assert.equal(res.result.structuredContent.state.config.dispatchEnabled, dispatchEnabled);
  };
  const lock = path.join(dataDir, 'sidecar.lock');
  const owner = () => fs.existsSync(lock) && JSON.parse(fs.readFileSync(lock, 'utf8')).pid;
  try {
    await client.init();
    const snapshot = await client.rpc(2, 'tools/call', { name: 'ui_get_state', arguments: {} });
    assert.equal(snapshot.result.structuredContent.sidecar.running, false);
    assert.equal(owner(), false);
    await toggle(3, true);
    const pid = await waitForCondition(() => isPidAlive(owner()) && owner(), { label: 'toggle on' });
    await toggle(4, false);
    assert.ok(isPidAlive(pid));
    process.kill(pid, 'SIGKILL');
    await waitForCondition(() => !isPidAlive(pid), { label: 'exit with dispatch disabled' });
    const db = new DispatchDb(path.join(dataDir, 'dispatch.db'));
    db.setKv('codex_sidecar_attempt', null);
    db.close();
    await new Promise(resolve => setTimeout(resolve, 3000));
    assert.equal(owner(), pid, 'stale lock should not be reclaimed while disabled');
    assert.ok(!isPidAlive(owner()));
  } finally {
    await client.close();
    if (isPidAlive(owner())) process.kill(owner(), 'SIGTERM');
    cleanupTempDir(home);
  }
});

test('Codex panel health checks stay passive and concurrent explicit starts share one Sidecar', async () => {
  const home = makeTempDir('gtd-codex-panel-');
  const dataDir = path.join(home, 'data');
  const mockGh = writeStubExecutable(home, 'gh', '#!/bin/sh\necho \'{"login":"octocat"}\'\n');
  const startClient = (hostId) => startMcpStdioClient({
    serverPath: path.join(PROJECT_ROOT, 'src/server/mcp-server.mjs'),
    dataDir,
    extraEnv: { HOME: home, GTD_HOST_ID: hostId, GITHUB_TASK_DISPATCH_GH_BIN: mockGh },
  });
  const lock = path.join(dataDir, 'sidecar.lock');
  const clients = [startClient('codex'), startClient('codex'), startClient('antigravity')];
  const check = async (client, id, params = {}) => (await client.rpc(id, 'tools/call', {
    name: 'ui_action', arguments: { action: 'ui_check_health', params },
  })).result;
  try {
    await Promise.all(clients.map((c) => c.init()));
    const before = await check(clients[0], 2);
    assert.equal(before.structuredContent.sidecar.running, false);
    assert.equal(before.structuredContent.auth.ok, true);
    assert.equal((await check(clients[2], 2, { startSidecar: true })).isError, true);
    assert.equal(fs.existsSync(lock), false);

    const together = await Promise.all(clients.slice(0, 2).map((c) => check(c, 3, { startSidecar: true })));
    const { pid } = JSON.parse(fs.readFileSync(lock, 'utf8'));
    assert.ok(isPidAlive(pid));
    for (const response of [...together, await check(clients[0], 4, { startSidecar: true })]) {
      assert.equal(response.structuredContent.sidecar.running, true);
      assert.equal(response.structuredContent.state.sidecar.pid, pid);
      assert.equal(response.structuredContent.state.config.dispatchEnabled, false);
    }
    assert.equal(fs.existsSync(path.join(dataDir, 'config.json')), false);
  } finally {
    await Promise.all(clients.map((c) => c.close()));
    if (fs.existsSync(lock)) {
      const { pid } = JSON.parse(fs.readFileSync(lock, 'utf8'));
      if (isPidAlive(pid)) process.kill(pid, 'SIGTERM');
      await waitForCondition(() => !isPidAlive(pid), { label: 'panel Sidecar stop' });
    }
    cleanupTempDir(home);
  }
});

test('sidecar-ctl.mjs and install-local.mjs --uninstall manage Codex lifecycle without affecting Antigravity or DeepSeek Harness', async () => {
  const sidecarCtl = path.join(PROJECT_ROOT, 'adapters', 'codex', 'sidecar-ctl.mjs');
  const installScript = path.join(PROJECT_ROOT, 'scripts', 'install-local.mjs');
  assert.equal(fs.existsSync(sidecarCtl), true, 'Expected adapters/codex/sidecar-ctl.mjs');

  const tmpHome = makeTempDir('gtd-cx-life-home-');
  const cxInstall = makeTempDir('gtd-cx-life-install-');
  const cxData = path.join(tmpHome, '.github-task-dispatch', 'hosts', 'codex');
  const dshData = path.join(tmpHome, '.github-task-dispatch', 'hosts', 'deepseek-harness');
  const agyData = path.join(tmpHome, '.gemini', 'antigravity', 'plugin_data', 'github-task-dispatch');
  const userCodexDir = path.join(tmpHome, '.codex');
  const stubBinDir = makeTempDir('gtd-cx-life-stub-');
  const mockAgyProc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  const mockDshProc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  let cxDaemonPid = null;
  try {
    for (const d of [cxData, dshData, agyData, userCodexDir]) {
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    }
    fs.writeFileSync(path.join(agyData, 'dispatch.db'), 'agy-sqlite-sentinel');
    fs.writeFileSync(path.join(dshData, 'dispatch.db'), 'dsh-sqlite-sentinel');
    fs.writeFileSync(path.join(userCodexDir, 'config.toml'), 'codex-user-sentinel');
    fs.writeFileSync(
      path.join(agyData, 'sidecar.lock'),
      JSON.stringify({ pid: mockAgyProc.pid, startedAt: Date.now(), dataDir: agyData }),
      { mode: 0o600 }
    );
    fs.writeFileSync(
      path.join(dshData, 'sidecar.lock'),
      JSON.stringify({ pid: mockDshProc.pid, startedAt: Date.now(), dataDir: dshData }),
      { mode: 0o600 }
    );
    fs.writeFileSync(path.join(cxData, 'preserve-sentinel.txt'), 'cx-data-keep');

    const cxStubBin = writeStubExecutable(stubBinDir, 'codex', '#!/bin/sh\necho codex-cli 0.179.0\n');
    const ctlEnv = {
      ...process.env,
      HOME: tmpHome,
      GTD_HOST_ID: 'codex',
      GITHUB_TASK_DISPATCH_CODEX_BIN: cxStubBin,
      GITHUB_TASK_DISPATCH_GH_BIN: '/nonexistent/gh',
      GITHUB_TASK_DISPATCH_DISABLE_OSASCRIPT: '1',
    };
    for (const k of ['ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_CSRF_TOKEN', 'PLUGIN_DATA', 'GTD_CODEX_APP_SERVER_URL']) {
      delete ctlEnv[k];
    }

    // 7a. start -> wait for lock -> status (incl. tilde expansion) -> idempotent start -> stop
    execFileSync(process.execPath, [sidecarCtl, 'start', '--data-dir', cxData], {
      cwd: PROJECT_ROOT,
      env: ctlEnv,
      encoding: 'utf8',
    });
    const lockPath = path.join(cxData, 'sidecar.lock');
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
        { label: 'Codex sidecar.lock' }
      );
    const lockMeta = await waitLock();
    cxDaemonPid = lockMeta.pid;
    assert.notEqual(cxDaemonPid, mockAgyProc.pid);
    assert.notEqual(cxDaemonPid, mockDshProc.pid);

    const statusRunning = execFileSync(process.execPath, [sidecarCtl, 'status', '--data-dir', cxData], {
      cwd: PROJECT_ROOT,
      env: ctlEnv,
      encoding: 'utf8',
    });
    assert.match(statusRunning, new RegExp(String(cxDaemonPid)));

    const statusTilde = JSON.parse(
      execFileSync(
        process.execPath,
        [sidecarCtl, 'status', '--data-dir', '~/.github-task-dispatch/hosts/codex'],
        { cwd: PROJECT_ROOT, env: ctlEnv, encoding: 'utf8' }
      )
    );
    assert.equal(statusTilde.ok, true);
    assert.equal(statusTilde.action, 'status');
    assert.equal(statusTilde.dataDir, cxData);
    assert.equal(statusTilde.lockPath, lockPath);
    assert.equal(statusTilde.running, true);
    assert.equal(statusTilde.paused, false);
    assert.equal(statusTilde.lifecyclePaused, false);
    assert.equal(statusTilde.pid, cxDaemonPid);

    execFileSync(process.execPath, [sidecarCtl, 'start', '--data-dir', cxData], {
      cwd: PROJECT_ROOT,
      env: ctlEnv,
      encoding: 'utf8',
    });
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, cxDaemonPid);

    // Simulate crash (SIGKILL) -> peers untouched
    process.kill(cxDaemonPid, 'SIGKILL');
    await waitForCondition(() => !isPidAlive(cxDaemonPid), { label: 'Codex sidecar crash' });
    cxDaemonPid = null;
    assert.equal(isPidAlive(mockAgyProc.pid), true);
    assert.equal(isPidAlive(mockDshProc.pid), true);

    // 7b. Restart Codex daemon, stop cleanly (verifying sidecar.paused isolation), restart, then --uninstall
    execFileSync(process.execPath, [sidecarCtl, 'start', '--data-dir', cxData], {
      cwd: PROJECT_ROOT,
      env: ctlEnv,
      encoding: 'utf8',
    });
    cxDaemonPid = (await waitLock()).pid;
    const lifecycleMarker = path.join(cxData, 'sidecar.lifecycle.paused');
    const pausedMarker = path.join(cxData, 'sidecar.paused');
    fs.writeFileSync(lifecycleMarker, '', { mode: 0o600 });

    execFileSync(process.execPath, [sidecarCtl, 'stop', '--data-dir', cxData], {
      cwd: PROJECT_ROOT,
      env: ctlEnv,
      encoding: 'utf8',
    });
    await waitForCondition(() => !isPidAlive(cxDaemonPid), { label: 'Codex sidecar stop' });
    cxDaemonPid = null;
    assert.equal(fs.existsSync(pausedMarker), true, 'Codex stop must write sidecar.paused');
    assert.equal(fs.existsSync(lifecycleMarker), true, 'Codex stop must preserve sidecar.lifecycle.paused');

    execFileSync(process.execPath, [sidecarCtl, 'start', '--data-dir', cxData], {
      cwd: PROJECT_ROOT,
      env: ctlEnv,
      encoding: 'utf8',
    });
    assert.equal(fs.existsSync(pausedMarker), false, 'Codex start must clear sidecar.paused');
    assert.equal(fs.existsSync(lifecycleMarker), true, 'Codex start must NOT clear sidecar.lifecycle.paused');
    fs.rmSync(lifecycleMarker, { force: true });
    cxDaemonPid = (await waitLock()).pid;
    fs.writeFileSync(path.join(cxInstall, 'bundle-marker.txt'), 'installed');

    const uninstallOut = execFileSync(
      process.execPath,
      [installScript, '--host', 'codex', '--uninstall'],
      {
        cwd: PROJECT_ROOT,
        env: {
          ...ctlEnv,
          GITHUB_TASK_DISPATCH_INSTALL_DIR: cxInstall,
          GITHUB_TASK_DISPATCH_DATA_DIR: cxData,
        },
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );
    assert.match(uninstallOut, new RegExp(cxData.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    await waitForCondition(() => !isPidAlive(cxDaemonPid), { label: 'Codex sidecar stopped by uninstall' });
    cxDaemonPid = null;

    assert.equal(fs.existsSync(cxInstall), false, 'Install dir must be removed by --uninstall');
    assert.equal(fs.readFileSync(path.join(cxData, 'preserve-sentinel.txt'), 'utf8'), 'cx-data-keep');
    assert.equal(fs.existsSync(path.join(cxData, 'dispatch.db')), true, 'Codex SQLite DB must be preserved');
    assert.equal(isPidAlive(mockAgyProc.pid), true, 'Antigravity sidecar must stay alive');
    assert.equal(isPidAlive(mockDshProc.pid), true, 'DeepSeek Harness sidecar must stay alive');
    assert.equal(fs.readFileSync(path.join(agyData, 'dispatch.db'), 'utf8'), 'agy-sqlite-sentinel');
    assert.equal(fs.readFileSync(path.join(dshData, 'dispatch.db'), 'utf8'), 'dsh-sqlite-sentinel');
    assert.equal(fs.readFileSync(path.join(userCodexDir, 'config.toml'), 'utf8'), 'codex-user-sentinel');

    // Idempotent second uninstall
    execFileSync(process.execPath, [installScript, '--host', 'codex', '--uninstall'], {
      cwd: PROJECT_ROOT,
      env: {
        ...ctlEnv,
        GITHUB_TASK_DISPATCH_INSTALL_DIR: cxInstall,
        GITHUB_TASK_DISPATCH_DATA_DIR: cxData,
      },
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } finally {
    for (const pid of [cxDaemonPid]) {
      if (pid && isPidAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
    }
    for (const proc of [mockAgyProc, mockDshProc]) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    cleanupTempDir(tmpHome);
    cleanupTempDir(cxInstall);
    cleanupTempDir(stubBinDir);
  }

  // 7c. Safety guards: refuse /, fake homedir, fake SRC_ROOT, ancestor, dataDir same/parent
  const sandbox = makeTempDir('gtd-cx-uninstall-guard-');
  try {
    const fakeHome = path.join(sandbox, 'home');
    const fakeParent = path.join(sandbox, 'workspace');
    const fakeRepo = path.join(fakeParent, 'repo');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, 'adapters', 'codex'), { recursive: true });
    fs.copyFileSync(installScript, path.join(fakeRepo, 'scripts', 'install-local.mjs'));
    fs.copyFileSync(
      path.join(PROJECT_ROOT, 'scripts', 'install-preflight.mjs'),
      path.join(fakeRepo, 'scripts', 'install-preflight.mjs')
    );
    fs.copyFileSync(
      path.join(PROJECT_ROOT, 'adapters', 'codex', 'adapter.json'),
      path.join(fakeRepo, 'adapters', 'codex', 'adapter.json')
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
          [path.join(fakeRepo, 'scripts', 'install-local.mjs'), '--host', 'codex', '--uninstall'],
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

test('README documents Codex Desktop lifecycle and static gates stay clean', () => {
  const readme = fs.readFileSync(path.join(PROJECT_ROOT, 'README.md'), 'utf8');
  assert.match(readme, /chatgpt|codex/i);
  assert.match(readme, /CODEX_HOME/);
  assert.match(readme, /hosts\/codex/);
  assert.match(readme, /GITHUB_TASK_DISPATCH_CODEX_BIN/);
  assert.match(readme, /app-server\s+--listen\s+stdio:\/\//);
  assert.match(readme, /thread\/queue\/add/);
  assert.doesNotMatch(readme, /GTD_CODEX_APP_SERVER_URL|app-server\s+--listen\s+wss?:/);
  assert.match(readme, /sidecar-ctl\.mjs/);
  assert.match(readme, /--uninstall/);
  assert.match(readme, /双开|同时开启|勿.*自动派发|do not enable auto.?dispatch/i);

  const adapterPath = path.join(PROJECT_ROOT, 'src', 'shared', 'hosts', 'adapters', 'codex-adapter.mjs');
  assert.equal(fs.existsSync(adapterPath), true, 'Expected codex-adapter.mjs');
  const adapterSrc = fs.readFileSync(adapterPath, 'utf8');

  // Zero business module imports & zero private auth/IPC file access
  const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\/|(^|\s)\/\/.*$/gm, '$1');
  const stdioPath = path.join(path.dirname(adapterPath), 'codex-stdio.mjs');
  const adapterCode = stripComments(adapterSrc + fs.readFileSync(stdioPath, 'utf8'));
  assert.doesNotMatch(adapterCode, /WebSocket|wsFactory|node:net|node:http|GTD_CODEX_APP_SERVER_URL/);
  const forbiddenImportRe =
    /from\s+['"][^'"]*(paths\.mjs|config\.mjs|db\.mjs|operations\.mjs|dispatcher\.mjs|orchestrator\.mjs|channels\/)/;
  assert.equal(forbiddenImportRe.test(adapterCode), false, 'codex-adapter.mjs must not import business modules');
  for (const forbiddenRef of ['auth.json', 'service.json', 'ipc.sock']) {
    assert.equal(adapterCode.includes(forbiddenRef), false, `codex-adapter.mjs must never reference ${forbiddenRef}`);
  }

  const sidecarCtlPath = path.join(PROJECT_ROOT, 'adapters', 'codex', 'sidecar-ctl.mjs');
  assert.equal(fs.existsSync(sidecarCtlPath), true, 'Expected adapters/codex/sidecar-ctl.mjs');
  const sidecarCtlCode = stripComments(fs.readFileSync(sidecarCtlPath, 'utf8'));
  for (const forbiddenDir of ['.codex', '.gemini', 'hosts/deepseek-harness']) {
    assert.equal(sidecarCtlCode.includes(forbiddenDir), false, `sidecar-ctl.mjs must never reference ${forbiddenDir}`);
  }

  // Production dependencies strictly 3 & CLI command count strictly 41
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}).sort(), [
    '@modelcontextprotocol/ext-apps',
    '@modelcontextprotocol/sdk',
    'zod',
  ]);
  assert.equal(CLI_COMMANDS.length, 56);
  assert.equal(CLI_COMMANDS.includes('control init'), true);

  // Zero U+00B7 and zero real token fixtures across Phase 2 files
  const middleDot = '\u00b7';
  const tokenRe = /(xoxb|xapp|xoxe-1)-[0-9]{6,}/;
  const checkFiles = [
    adapterPath,
    stdioPath,
    path.join(PROJECT_ROOT, 'src', 'shared', 'host-delivery.mjs'),
    path.join(PROJECT_ROOT, 'test', 'helpers', 'codex-stdio.mjs'),
    path.join(PROJECT_ROOT, 'src', 'shared', 'hosts', 'index.mjs'),
    path.join(PROJECT_ROOT, 'scripts', 'install-local.mjs'),
    path.join(PROJECT_ROOT, 'README.md'),
    path.join(PROJECT_ROOT, 'test', 'codex-adapter.test.mjs'),
  ];
  const cxAdaptersDir = path.join(PROJECT_ROOT, 'adapters', 'codex');
  if (fs.existsSync(cxAdaptersDir)) {
    for (const entry of fs.readdirSync(cxAdaptersDir)) {
      const full = path.join(cxAdaptersDir, entry);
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

test('codexAdapter getSessionStatus, archiveSession, and deleteSession map thread/read, thread/archive, thread/delete, -32601, -32600, and not_found', async (t) => {
  const { codexAdapter } = await import('../src/shared/hosts/adapters/codex-adapter.mjs');
  const cli = mockCodex(t);
  const threadId = cli.id;

  // Invalid thread ID rejected before spawning CLI
  const invalidRes = await codexAdapter.archiveSession({ sessionId: 'not-a-uuid', env: cli.env });
  assert.equal(invalidRes.ok, false);
  assert.equal(invalidRes.status, 'error');
  assert.equal(cli.calls.length, 0);

  // Normal archive & delete
  assert.deepEqual(await codexAdapter.archiveSession({ sessionId: threadId, env: cli.env }), {
    ok: true,
    status: 'archived',
  });
  assert.deepEqual(await codexAdapter.deleteSession({ sessionId: threadId, env: cli.env }), {
    ok: true,
    status: 'deleted',
  });
  assert.equal(cli.requests('thread/archive')[0]?.params?.threadId, threadId);
  assert.equal(cli.requests('thread/delete')[0]?.params?.threadId, threadId);

  // getSessionStatus variants
  cli.configure({ readThread: { id: threadId, status: { type: 'active', activeFlags: [] } } });
  assert.deepEqual(await codexAdapter.getSessionStatus({ sessionId: threadId, env: cli.env }), {
    ok: true,
    status: 'busy',
    runState: 'RUNNING',
    archived: false,
  });
  cli.configure({ readThread: { id: threadId, status: { type: 'idle' }, archived: true } });
  assert.deepEqual(await codexAdapter.getSessionStatus({ sessionId: threadId, env: cli.env }), {
    ok: true,
    status: 'archived',
    runState: 'IDLE',
    archived: true,
  });
  cli.configure({ readNotFound: true });
  assert.deepEqual(await codexAdapter.getSessionStatus({ sessionId: threadId, env: cli.env }), {
    ok: true,
    status: 'not_found',
  });

  // -32601 -> unsupported (and never leak secret-canary)
  cli.configure({ archiveUnsupported: true, deleteUnsupported: true });
  const unsupArchive = await codexAdapter.archiveSession({ sessionId: threadId, env: cli.env });
  assert.equal(unsupArchive.ok, false);
  assert.equal(unsupArchive.status, 'unsupported');
  assert.equal(unsupArchive.error.includes('secret-canary'), false);

  const unsupDelete = await codexAdapter.deleteSession({ sessionId: threadId, env: cli.env });
  assert.equal(unsupDelete.ok, false);
  assert.equal(unsupDelete.status, 'unsupported');
  assert.equal(unsupDelete.error.includes('secret-canary'), false);

  // -32600 active internal worker -> busy (and never leak secret-canary)
  cli.configure({ archiveBusy: true, deleteBusy: true });
  const busyArchive = await codexAdapter.archiveSession({ sessionId: threadId, env: cli.env });
  assert.equal(busyArchive.ok, false);
  assert.equal(busyArchive.status, 'busy');
  assert.equal(busyArchive.error.includes('secret-canary'), false);

  const busyDelete = await codexAdapter.deleteSession({ sessionId: threadId, env: cli.env });
  assert.equal(busyDelete.ok, false);
  assert.equal(busyDelete.status, 'busy');
  assert.equal(busyDelete.error.includes('secret-canary'), false);

  // not found -> idempotent not_found
  cli.configure({ archiveNotFound: true, deleteNotFound: true });
  assert.deepEqual(await codexAdapter.archiveSession({ sessionId: threadId, env: cli.env }), {
    ok: true,
    status: 'not_found',
  });
  assert.deepEqual(await codexAdapter.deleteSession({ sessionId: threadId, env: cli.env }), {
    ok: true,
    status: 'not_found',
  });

  // Unexpected RPC error -> error (never swallowed)
  cli.configure({ archiveError: true });
  const errRes = await codexAdapter.archiveSession({ sessionId: threadId, env: cli.env });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.status, 'error');
  assert.equal(errRes.error.includes('secret-canary'), false);
});

test('codexAdapter checkDeliveries paginates thread/turns/list with cycle and page caps without calling thread/queue/list (#420)', async (t) => {
  const cli = mockCodex(t, { mode: 'busy' });
  const threadId = cli.id;
  const idPage1Sent = 'gtd-page1-completed';
  const idPage3Sent = 'gtd-page3-completed';
  const idPage3Failed = 'gtd-page3-failed';
  const idInterrupted = 'gtd-interrupted-inprogress';

  // 1. Multi-page hit across nextCursor/cursor, newest-page precedence, interrupted->started, and zero thread/queue/list calls
  cli.configure({
    turnsPages: [
      {
        data: [
          { status: 'completed', items: [{ type: 'userMessage', clientId: idPage1Sent }] },
          { status: 'interrupted', items: [{ type: 'userMessage', clientId: idInterrupted }] },
        ],
        nextCursor: 'p2',
      },
      {
        cursor: 'p2',
        data: [
          { status: 'inProgress', items: [{ type: 'userMessage', clientId: idPage1Sent }] },
        ],
        nextCursor: 'p3',
      },
      {
        cursor: 'p3',
        data: [
          { status: 'completed', items: [{ type: 'userMessage', clientId: idPage3Sent }] },
          { status: 'failed', items: [{ type: 'userMessage', clientId: idPage3Failed }] },
        ],
        nextCursor: null,
      },
    ],
  });

  const receipts = await codexAdapter.checkDeliveries(
    [
      { conversationId: threadId, deliveryId: idPage1Sent },
      { conversationId: threadId, deliveryId: idPage3Sent },
      { conversationId: threadId, deliveryId: idPage3Failed },
      { conversationId: threadId, deliveryId: idInterrupted },
    ],
    { env: cli.env }
  );
  assert.equal(receipts.get(idPage1Sent), 'sent', 'newest page status must take precedence');
  assert.equal(receipts.get(idPage3Sent), 'sent', 'page 3 completed turn must be found');
  assert.equal(receipts.get(idPage3Failed), 'failed', 'page 3 failed turn must be found');
  assert.equal(receipts.get(idInterrupted), 'started', 'cross-process interrupted must remain mapped to started');
  assert.equal(cli.requests('thread/queue/list').length, 0, 'checkDeliveries must not call thread/queue/list');
  const turnReqs = cli.requests('thread/turns/list');
  assert.equal(turnReqs.length, 3, 'expected 3 paginated thread/turns/list calls');
  assert.equal(turnReqs[1].params.cursor, 'p2');
  assert.equal(turnReqs[2].params.cursor, 'p3');

  // lookupDelivery (via recovering sendMessage) shares readTurns pagination
  const recovered = await codexAdapter.sendMessage({
    conversationId: threadId,
    prompt: 'recover',
    eventKey: 'evt-recover-page3',
    recovering: true,
    env: cli.env,
  });
  // Seed a recovering lookup that matches page 3 directly via a fresh mock
  const cliRecover = mockCodex(t, {
    turnsPages: [
      { data: [], nextCursor: 'r2' },
      { cursor: 'r2', data: [], nextCursor: 'r3' },
      { cursor: 'r3', data: [{ status: 'completed', items: [{ type: 'userMessage', clientId: recovered.deliveryId }] }], nextCursor: null },
    ],
  });
  const matched = await codexAdapter.sendMessage({
    conversationId: threadId,
    prompt: 'recover',
    eventKey: 'evt-recover-page3',
    recovering: true,
    env: cliRecover.env,
  });
  assert.equal(matched.status, 'sent', 'sendMessage(recovering) must reuse paginated readTurns');

  // 2. Duplicate/cycle cursor guard stops immediately without spinning
  const cliLoop = mockCodex(t, {
    turnsPages: [
      { data: [], nextCursor: 'loop-cursor' },
      { cursor: 'loop-cursor', data: [], nextCursor: 'loop-cursor' },
    ],
  });
  const loopRes = await codexAdapter.checkDeliveries(
    [{ conversationId: threadId, deliveryId: 'gtd-missing-loop' }],
    { env: cliLoop.env }
  );
  assert.equal(loopRes.size, 0);
  assert.equal(cliLoop.requests('thread/turns/list').length, 2, 'repeating cursor must terminate immediately');

  // 3. Bounded page cap (3-5 pages) on a 10-page chain
  const cliCap = mockCodex(t, {
    turnsPages: Array.from({ length: 10 }, (_, i) => ({
      ...(i > 0 ? { cursor: `cap-${i}` } : {}),
      data: [{ status: 'completed', items: [{ type: 'userMessage', clientId: `gtd-cap-${i}` }] }],
      nextCursor: i < 9 ? `cap-${i + 1}` : null,
    })),
  });
  const capRes = await codexAdapter.checkDeliveries(
    [{ conversationId: threadId, deliveryId: 'gtd-cap-9' }],
    { env: cliCap.env }
  );
  const capCount = cliCap.requests('thread/turns/list').length;
  assert.equal(capRes.size, 0, 'page 10 must remain beyond bounded cap');
  assert.ok(capCount >= 3 && capCount <= 5, `expected bounded page cap in [3, 5], got ${capCount}`);

  // 3b. Early-exit when all target IDs are matched on page 1 even if page 2 is malformed (both checkDeliveries and recovering)
  const hitId = 'gtd-page1-early-hit';
  const cliEarly = mockCodex(t, {
    mode: 'busy',
    turnsPages: [
      {
        data: [{ status: 'completed', items: [{ type: 'userMessage', clientId: hitId }] }],
        nextCursor: 'bad-p2',
      },
      {
        cursor: 'bad-p2',
        data: {},
        nextCursor: null,
      },
    ],
  });
  const earlyReceipts = await codexAdapter.checkDeliveries(
    [{ conversationId: threadId, deliveryId: hitId }],
    { env: cliEarly.env }
  );
  assert.equal(earlyReceipts.get(hitId), 'sent', 'page 1 hit must not be lost to malformed page 2');
  assert.equal(cliEarly.requests('thread/turns/list').length, 1, 'must stop paging once all target IDs are found');

  // Recovering lookup sharing readTurns also stops early on page 1 hit
  const recoverProbe = await codexAdapter.sendMessage({
    conversationId: threadId,
    prompt: 'recover-early',
    eventKey: 'evt-recover-early',
    recovering: true,
    env: cliEarly.env,
  }).catch(() => null);
  assert.equal(recoverProbe, null, 'unfound ID still propagates malformed page 2 error');
  const recoverDeliveryId = matched.deliveryId;
  const cliRecoverEarly = mockCodex(t, {
    turnsPages: [
      {
        data: [{ status: 'completed', items: [{ type: 'userMessage', clientId: recoverDeliveryId }] }],
        nextCursor: 'bad-p2',
      },
      {
        cursor: 'bad-p2',
        data: {},
        nextCursor: null,
      },
    ],
  });
  const recoverEarlyHit = await codexAdapter.sendMessage({
    conversationId: threadId,
    prompt: 'recover',
    eventKey: 'evt-recover-page3',
    recovering: true,
    env: cliRecoverEarly.env,
  });
  assert.equal(recoverEarlyHit.status, 'sent', 'recovering must return page 1 hit when page 2 is malformed');
  assert.equal(cliRecoverEarly.requests('thread/turns/list').length, 1);

  // 3c. Partial batch hits on same thread must survive later-page failure (malformed data or RPC error)
  const partialA = 'gtd-partial-a';
  const partialB = 'gtd-partial-b';
  const partialC = 'gtd-partial-c';

  // Malformed page 2 (data: {})
  const cliPartialMalformed = mockCodex(t, {
    mode: 'busy',
    turnsPages: [
      {
        data: [{ status: 'completed', items: [{ type: 'userMessage', clientId: partialA }] }],
        nextCursor: 'p2',
      },
      {
        cursor: 'p2',
        data: {},
        nextCursor: null,
      },
    ],
  });
  const partialMalformedRes = await codexAdapter.checkDeliveries(
    [
      { conversationId: threadId, deliveryId: partialA },
      { conversationId: threadId, deliveryId: partialB },
    ],
    { env: cliPartialMalformed.env }
  );
  assert.equal(partialMalformedRes.get(partialA), 'sent', 'page 1 hit must survive malformed page 2');
  assert.equal(partialMalformedRes.has(partialB), false, 'unhit item must remain unconfirmed');
  assert.equal(cliPartialMalformed.requests('thread/turns/list').length, 2);

  // RPC error on page 2
  const cliPartialRpcErr = mockCodex(t, {
    mode: 'busy',
    turnsPages: [
      {
        data: [{ status: 'completed', items: [{ type: 'userMessage', clientId: partialA }] }],
        nextCursor: 'p2',
      },
      {
        cursor: 'p2',
        error: 'transient turns rpc error',
      },
    ],
  });
  const partialRpcErrRes = await codexAdapter.checkDeliveries(
    [
      { conversationId: threadId, deliveryId: partialA },
      { conversationId: threadId, deliveryId: partialB },
    ],
    { env: cliPartialRpcErr.env }
  );
  assert.equal(partialRpcErrRes.get(partialA), 'sent', 'page 1 hit must survive page 2 RPC error');
  assert.equal(partialRpcErrRes.has(partialB), false, 'unhit item must remain unconfirmed after RPC error');
  assert.equal(cliPartialRpcErr.requests('thread/turns/list').length, 2);

  // Multi-page mixed hits + newest-page precedence before page 3 RPC error
  const cliPartialMulti = mockCodex(t, {
    mode: 'busy',
    turnsPages: [
      {
        data: [{ status: 'completed', items: [{ type: 'userMessage', clientId: partialA }] }],
        nextCursor: 'p2',
      },
      {
        cursor: 'p2',
        data: [
          { status: 'inProgress', items: [{ type: 'userMessage', clientId: partialA }] },
          { status: 'failed', items: [{ type: 'userMessage', clientId: partialB }] },
        ],
        nextCursor: 'p3',
      },
      {
        cursor: 'p3',
        error: 'page 3 rpc failure',
      },
    ],
  });
  const partialMultiRes = await codexAdapter.checkDeliveries(
    [
      { conversationId: threadId, deliveryId: partialA },
      { conversationId: threadId, deliveryId: partialB },
      { conversationId: threadId, deliveryId: partialC },
    ],
    { env: cliPartialMulti.env }
  );
  assert.equal(partialMultiRes.get(partialA), 'sent', 'newest page status must win across partial pages');
  assert.equal(partialMultiRes.get(partialB), 'failed', 'page 2 hit must survive page 3 RPC error');
  assert.equal(partialMultiRes.has(partialC), false, 'unhit item must stay absent after page 3 RPC error');
  assert.equal(cliPartialMulti.requests('thread/turns/list').length, 3);

  // Recovering single lookup still propagates error when unhit and later page fails via RPC error (no turn/start resubmit)
  const cliRecoverRpcErr = mockCodex(t, {
    turnsPages: [
      { data: [], nextCursor: 'p2' },
      { cursor: 'p2', error: 'transient turns rpc error' },
    ],
  });
  const recoverRpcProbe = await codexAdapter.sendMessage({
    conversationId: threadId,
    prompt: 'recover-rpc-err',
    eventKey: 'evt-recover-rpc-err',
    recovering: true,
    env: cliRecoverRpcErr.env,
  }).catch(() => null);
  assert.equal(recoverRpcProbe, null, 'unfound recovering lookup must still propagate RPC error');
  assert.equal(cliRecoverRpcErr.requests('turn/start').length, 0, 'failed recovering lookup must not resubmit');

  // 4. Preserve catch-allowlist comment in codex-adapter.mjs
  const adapterSrc = fs.readFileSync(
    path.join(PROJECT_ROOT, 'src', 'shared', 'hosts', 'adapters', 'codex-adapter.mjs'),
    'utf8'
  );
  assert.ok(
    adapterSrc.includes('// A missing thread or a transient read failure is not a reason to resubmit.'),
    'must preserve catch-allowlist comment in codex-adapter.mjs'
  );
});
