import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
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

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const CLEAN_ENV_KEYS = [
  'GTD_HOST_ID',
  'GTD_HOST',
  'PLUGIN_DATA',
  'GITHUB_TASK_DISPATCH_DATA_DIR',
  'GITHUB_TASK_DISPATCH_INSTALL_DIR',
  'GITHUB_TASK_DISPATCH_CODEX_BIN',
  'GITHUB_TASK_DISPATCH_OPENCODE_BIN',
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

function encodeWsFrame(payloadBuf, opcode = 0x01) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function parseWsFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const b0 = buffer[offset];
    const b1 = buffer[offset + 1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let headerLen = 2;

    if (payloadLen === 126) {
      if (offset + 4 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(offset + 2);
      headerLen = 4;
    } else if (payloadLen === 127) {
      if (offset + 10 > buffer.length) break;
      payloadLen = Number(buffer.readBigUInt64BE(offset + 2));
      headerLen = 10;
    }

    const maskLen = masked ? 4 : 0;
    const totalLen = headerLen + maskLen + payloadLen;
    if (offset + totalLen > buffer.length) break;

    let payload = buffer.subarray(offset + headerLen + maskLen, offset + totalLen);
    if (masked) {
      const mask = buffer.subarray(offset + headerLen, offset + headerLen + 4);
      const unmasked = Buffer.alloc(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        unmasked[i] = payload[i] ^ mask[i % 4];
      }
      payload = unmasked;
    }

    frames.push({ opcode, payload });
    offset += totalLen;
  }
  return { frames, remaining: buffer.subarray(offset) };
}

/**
 * Minimal RFC 6455 loopback mock WebSocket server using node:http + node:crypto.
 * Tracks every socket and destroys them on close() so node --test never hangs.
 */
async function createMockWsServer({
  rejectStatus = 0,
  onConnection = null,
  onMessage = null,
} = {}) {
  const sockets = new Set();
  const requests = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/readyz' || req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  server.on('upgrade', (req, socket) => {
    const reqInfo = {
      url: req.url || '/',
      headers: { ...req.headers },
    };
    requests.push(reqInfo);

    if (rejectStatus > 0) {
      socket.write(
        `HTTP/1.1 ${rejectStatus} ${rejectStatus === 401 ? 'Unauthorized' : 'Error'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`
      );
      socket.destroy();
      return;
    }

    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = crypto
      .createHash('sha1')
      .update(`${key}${WS_MAGIC_GUID}`)
      .digest('base64');

    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        'x-codex-websocket-max-unfragmented-message-bytes: 16777216',
        '',
        '',
      ].join('\r\n')
    );

    sockets.add(socket);
    let rxBuf = Buffer.alloc(0);

    const ctx = {
      headers: reqInfo.headers,
      sendJson(obj) {
        if (socket.destroyed || !socket.writable) return;
        socket.write(encodeWsFrame(Buffer.from(JSON.stringify(obj), 'utf8'), 0x01));
      },
      closeSocket() {
        sockets.delete(socket);
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      },
    };

    socket.on('close', () => {
      sockets.delete(socket);
    });
    socket.on('error', () => {
      sockets.delete(socket);
    });

    if (typeof onConnection === 'function') {
      onConnection(ctx);
    }

    socket.on('data', (chunk) => {
      rxBuf = Buffer.concat([rxBuf, chunk]);
      const { frames, remaining } = parseWsFrames(rxBuf);
      rxBuf = remaining;
      for (const frame of frames) {
        if (frame.opcode === 0x08) {
          try {
            socket.write(encodeWsFrame(Buffer.alloc(0), 0x08));
          } catch {
            // ignore
          }
          ctx.closeSocket();
          return;
        }
        if (frame.opcode === 0x09) {
          if (!socket.destroyed && socket.writable) {
            socket.write(encodeWsFrame(frame.payload, 0x0a));
          }
          continue;
        }
        if (frame.opcode !== 0x01) continue;
        let msg;
        try {
          msg = JSON.parse(frame.payload.toString('utf8'));
        } catch {
          continue;
        }
        if (typeof onMessage === 'function') {
          onMessage(msg, ctx);
        }
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const addr = server.address();
  const url = `ws://127.0.0.1:${addr.port}`;

  return {
    url,
    port: addr.port,
    requests,
    async close() {
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
      sockets.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * Spawn an isolated Node child asynchronously so parent loopback mock servers stay responsive.
 */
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
  assert.equal(typeof mod.validateAppServerWsUrl, 'function', 'Expected named export validateAppServerWsUrl');
  assert.equal(typeof mod.normalizeCodexModel, 'function', 'Expected named export normalizeCodexModel');
  assertHostAdapterContract(mod.codexAdapter);

  assert.equal(mod.codexAdapter.id, 'codex');
  assert.equal(mod.codexAdapter.name, 'ChatGPT / Codex');
  assert.deepEqual(mod.codexAdapter.capabilities, {
    dispatchTransport: 'cli-session',
    livenessProbe: 'api',
    uiSurface: 'external-or-none',
    lifecycleHooks: 'none',
    sidecarHost: 'managed-child',
  });

  // Static registration in src/shared/hosts/index.mjs
  assert.equal(hosts.codexAdapter?.id, 'codex');
  assert.equal(hosts.getHostAdapter('codex')?.id, 'codex');
  const listed = hosts.listHostAdapters();
  assert.ok(listed.some((h) => h.id === 'antigravity'), 'listHostAdapters must keep antigravity');
  assert.ok(listed.some((h) => h.id === 'opencode'), 'listHostAdapters must keep opencode');
  assert.ok(listed.some((h) => h.id === 'codex'), 'listHostAdapters must include codex');
  assert.equal(hosts.resolveActiveHostAdapter({}).id, 'antigravity');
  assert.equal(hosts.resolveActiveHostAdapter({ GTD_HOST_ID: 'codex' }).id, 'codex');
});

// ---------------------------------------------------------------------------
// 2. URL/model validation, path isolation, runtime status, honest stubs
// ---------------------------------------------------------------------------

test('codexAdapter validates ws URLs and model slugs, isolates dataDir from .gemini/.codex/opencode, and detects CODEX_THREAD_ID', async () => {
  const { codexAdapter, validateAppServerWsUrl, normalizeCodexModel } = await import(
    '../src/shared/hosts/adapters/codex-adapter.mjs'
  );
  const { antigravityAdapter } = await import(
    '../src/shared/hosts/adapters/antigravity-adapter.mjs'
  );
  const { opencodeAdapter } = await import(
    '../src/shared/hosts/adapters/opencode-adapter.mjs'
  );

  // validateAppServerWsUrl positive cases
  for (const goodUrl of [
    'ws://127.0.0.1:49321',
    'ws://127.0.0.1:49321/',
    'wss://example.com:8443/rpc',
    'ws://[::1]:9000',
  ]) {
    const out = validateAppServerWsUrl(goodUrl);
    assert.equal(typeof out, 'string');
    assert.match(out, /^wss?:\/\//, `Expected valid normalized ws/wss URL for ${goodUrl}`);
  }

  // validateAppServerWsUrl negative cases
  for (const badUrl of [
    '',
    '   ',
    null,
    undefined,
    'http://127.0.0.1:49321',
    'https://127.0.0.1:49321',
    'unix:///tmp/codex.sock',
    'file:///etc/passwd',
    'ws://user:pass@127.0.0.1:49321',
    'wss://token@example.com',
    'ws://127.0.0.1:49321/a\\b',
    'ws://127.0.0.1:49321/\nfoo',
    'ws://127.0.0.1:49321/\x00',
    'ws://',
    `ws://${'a'.repeat(33_000)}`,
  ]) {
    assert.equal(validateAppServerWsUrl(badUrl), '', `Must reject invalid app-server URL: ${String(badUrl).slice(0, 60)}`);
  }

  // normalizeCodexModel positive & ignored aliases
  assert.equal(normalizeCodexModel('gpt-6.3-astra'), 'gpt-6.3-astra');
  assert.equal(normalizeCodexModel('  gpt-6.2-sol  '), 'gpt-6.2-sol');
  assert.equal(normalizeCodexModel('o4-mini'), 'o4-mini');
  for (const ignored of ['', '   ', null, undefined, 'inherit', 'INHERIT', 'pro', 'Pro', 'flash', 'flash_lite', 'FLASH_LITE', 'codex', 'CODEX']) {
    assert.equal(normalizeCodexModel(ignored), '', `Must ignore alias or empty model: ${String(ignored)}`);
  }

  // dataDir isolation from Antigravity, OpenCode, and ~/.codex
  const home = makeTempDir('gtd-cx-home-');
  const binDir = makeTempDir('gtd-cx-bin-');
  const prevBinLeak = process.env.GITHUB_TASK_DISPATCH_CODEX_BIN;
  try {
    const expectedDir = path.join(home, '.github-task-dispatch', 'hosts', 'codex');
    const resolvedDir = codexAdapter.resolveDataDir({ homeDir: home });
    assert.equal(resolvedDir, expectedDir);
    assert.notEqual(resolvedDir, antigravityAdapter.resolveDataDir({ homeDir: home }));
    assert.notEqual(resolvedDir, opencodeAdapter.resolveDataDir({ homeDir: home }));
    assert.notEqual(resolvedDir, path.join(home, '.codex'));

    // isOwnPluginDataDir positive & negative guards against .gemini, .codex, and hosts/opencode
    assert.equal(codexAdapter.isOwnPluginDataDir(expectedDir), true);
    assert.equal(codexAdapter.isOwnPluginDataDir(`${expectedDir}${path.sep}`), true);
    assert.equal(codexAdapter.isOwnPluginDataDir(path.join(home, 'github-task-dispatch-codex')), true);
    for (const foreign of [
      '',
      null,
      path.join(home, '.gemini', 'antigravity', 'plugin_data', 'github-task-dispatch'),
      path.join(home, '.gemini', 'config', 'plugin-data', 'github-task-dispatch'),
      path.join(home, '.gemini', 'hosts', 'codex'),
      path.join(home, '.codex'),
      path.join(home, '.codex', 'sessions'),
      path.join(home, '.codex', 'hosts', 'codex'),
      path.join(home, '.github-task-dispatch', 'hosts', 'opencode'),
      path.join(home, 'github-task-dispatch-opencode'),
      path.join(home, 'other-plugin'),
    ]) {
      assert.equal(codexAdapter.isOwnPluginDataDir(foreign), false, `Must reject foreign path: ${foreign}`);
    }

    // paths.mjs ignores foreign PLUGIN_DATA when GTD_HOST_ID=codex
    for (const foreignPluginData of [
      path.join(home, '.gemini', 'antigravity', 'plugin_data', 'github-task-dispatch'),
      path.join(home, '.codex', 'hosts', 'codex'),
      path.join(home, '.github-task-dispatch', 'hosts', 'opencode'),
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
    assert.equal(codexAdapter.isActiveInEnv({ GTD_CODEX_APP_SERVER_URL: 'ws://127.0.0.1:49321' }), true);
    assert.equal(codexAdapter.isActiveInEnv({}), false);
    assert.equal(
      codexAdapter.isActiveInEnv({ ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:4096', ANTIGRAVITY_CSRF_TOKEN: 'tok' }),
      false
    );
    assert.equal(codexAdapter.isActiveInEnv({ OPENCODE_SERVER_URL: 'http://127.0.0.1:4096' }), false);

    // Session detection & honest UI/hook stubs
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
    assert.deepEqual(codexAdapter.getUiToolMeta(), {});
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
// 3. createSession / sendMessage WS JSON-RPC 2.0 contract & negative guards
// ---------------------------------------------------------------------------

test('codexAdapter createSession and sendMessage speak app-server WS JSON-RPC, ignore notifications, preserve policy, and guard secrets/IDs', async () => {
  const { codexAdapter } = await import('../src/shared/hosts/adapters/codex-adapter.mjs');

  const createdUuid = '01a28cfe-aaaa-7bbb-8ccc-111122223333';
  const resumeUuid = '01a28cfe-dddd-7eee-8fff-444455556666';
  const tokenCanary = 'tok-canary-never-leak-999';
  let mode = 'normal';
  let receivedMessages = [];

  const mockServer = await createMockWsServer({
    onConnection(ctx) {
      // Unsolicited notification before any RPC response
      ctx.sendJson({
        jsonrpc: '2.0',
        method: 'remoteControl/status/changed',
        params: { connected: false },
      });
    },
    onMessage(msg, ctx) {
      receivedMessages.push(msg);
      if (msg.method === 'initialized') return;

      if (msg.method === 'initialize') {
        ctx.sendJson({ jsonrpc: '2.0', method: 'mcpServer/startupStatus/updated', params: { name: 'gtd', status: 'starting' } });
        ctx.sendJson({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-test' } });
        return;
      }
      if (msg.method === 'thread/start') {
        if (mode === 'bad_thread_id') {
          ctx.sendJson({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'not-a-uuid' } } });
          return;
        }
        ctx.sendJson({ jsonrpc: '2.0', method: 'thread/started', params: { thread: { id: createdUuid } } });
        ctx.sendJson({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: createdUuid }, model: msg.params?.model || 'default' } });
        return;
      }
      if (msg.method === 'thread/name/set') {
        if (mode === 'name_fail_and_turn_quota') {
          ctx.sendJson({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'name set failed' } });
          return;
        }
        if (mode === 'name_fail_best_effort') {
          ctx.sendJson({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'name set unsupported' } });
          return;
        }
        ctx.sendJson({ jsonrpc: '2.0', id: msg.id, result: {} });
        return;
      }
      if (msg.method === 'thread/resume') {
        ctx.sendJson({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: msg.params?.threadId } } });
        return;
      }
      if (msg.method === 'turn/start') {
        if (mode === 'name_fail_and_turn_quota') {
          ctx.sendJson({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: '429 rate limit exceeded' } });
          return;
        }
        if (mode === 'abrupt_close') {
          ctx.closeSocket();
          return;
        }
        ctx.sendJson({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn_1', status: 'inProgress' } } });
        return;
      }
      ctx.sendJson({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Unknown method: ${msg.method}` } });
    },
  });

  const authRejectServer = await createMockWsServer({ rejectStatus: 401 });

  try {
    // 3a. createSession full sequence with single-arg WebSocket when token is absent
    const wsCalls = [];
    const trackingWsFactory = (...args) => {
      wsCalls.push(args);
      return new globalThis.WebSocket(...args);
    };
    const created = await codexAdapter.createSession({
      prompt: 'Implement phase 2',
      model: 'gpt-6.3-astra',
      title: '[Worker-A] acme/app#44',
      cwd: '/tmp/acme-app',
      env: { GTD_CODEX_APP_SERVER_URL: mockServer.url },
      wsFactory: trackingWsFactory,
    });
    assert.equal(created.sessionId, createdUuid);
    assert.equal(created.stderr, '');
    assert.ok(typeof created.stdout === 'string' && created.stdout.trim().length > 0);
    assert.equal(wsCalls.length, 1);
    assert.equal(wsCalls[0].length, 1, 'Must pass only (url) to WebSocket when token is empty');
    assert.equal(mockServer.requests[0].headers.authorization, undefined);

    const methods = receivedMessages.map((m) => m.method);
    assert.deepEqual(methods, ['initialize', 'initialized', 'thread/start', 'thread/name/set', 'turn/start']);
    assert.equal(receivedMessages[1].id, undefined, 'initialized must be a notification without id');
    assert.ok(receivedMessages[0].params?.clientInfo?.name);
    assert.ok(receivedMessages[0].params?.clientInfo?.version);

    const startParams = receivedMessages[2].params || {};
    assert.equal(startParams.cwd, '/tmp/acme-app');
    assert.equal(startParams.model, 'gpt-6.3-astra');
    assert.equal(startParams.approvalPolicy, undefined, 'Must preserve user approvalPolicy');
    assert.equal(startParams.approvalsReviewer, undefined, 'Must preserve user approvalsReviewer');
    assert.equal(startParams.sandbox, undefined, 'Must preserve user sandbox');

    assert.deepEqual(receivedMessages[3].params, {
      threadId: createdUuid,
      name: '[Worker-A] acme/app#44',
    });
    assert.deepEqual(receivedMessages[4].params, {
      threadId: createdUuid,
      input: [{ type: 'text', text: 'Implement phase 2' }],
      model: 'gpt-6.3-astra',
    });

    // 3b. Real globalThis.WebSocket with Bearer token, best-effort thread/name/set failure, and ignored aliases
    receivedMessages = [];
    mode = 'name_fail_best_effort';
    const reqIdxBeforeToken = mockServer.requests.length;
    const createdWithToken = await codexAdapter.createSession({
      prompt: 'Alias and token check',
      model: 'pro',
      title: '[Worker-B] acme/app#44',
      env: {
        GTD_CODEX_APP_SERVER_URL: mockServer.url,
        GTD_CODEX_APP_SERVER_TOKEN: tokenCanary,
      },
    });
    assert.equal(createdWithToken.sessionId, createdUuid);
    assert.equal(mockServer.requests[reqIdxBeforeToken].headers.authorization, `Bearer ${tokenCanary}`);
    assert.equal(createdWithToken.stdout.includes(tokenCanary), false, 'Must not leak token in stdout');
    assert.equal(createdWithToken.stderr.includes(tokenCanary), false, 'Must not leak token in stderr');
    const startWithAlias = receivedMessages.find((m) => m.method === 'thread/start');
    const turnWithAlias = receivedMessages.find((m) => m.method === 'turn/start');
    assert.equal(startWithAlias?.params?.model, undefined, 'Must omit Antigravity alias "pro" on thread/start');
    assert.equal(turnWithAlias?.params?.model, undefined, 'Must omit Antigravity alias "pro" on turn/start');

    // 3c. sendMessage full sequence with model slug and with ignored alias
    receivedMessages = [];
    mode = 'normal';
    const sent = await codexAdapter.sendMessage({
      conversationId: resumeUuid,
      prompt: 'Follow up task',
      model: 'gpt-6.2-sol',
      env: { GTD_CODEX_APP_SERVER_URL: mockServer.url },
    });
    assert.equal(sent.stderr, '');
    assert.deepEqual(
      receivedMessages.map((m) => m.method),
      ['initialize', 'initialized', 'thread/resume', 'turn/start']
    );
    assert.deepEqual(receivedMessages[2].params, { threadId: resumeUuid, model: 'gpt-6.2-sol' });
    assert.deepEqual(receivedMessages[3].params, {
      threadId: resumeUuid,
      input: [{ type: 'text', text: 'Follow up task' }],
      model: 'gpt-6.2-sol',
    });

    receivedMessages = [];
    await codexAdapter.sendMessage({
      conversationId: resumeUuid,
      prompt: 'Keep model',
      model: 'flash',
      env: { GTD_CODEX_APP_SERVER_URL: mockServer.url },
    });
    assert.equal(receivedMessages.find((m) => m.method === 'thread/resume')?.params?.model, undefined);
    assert.equal(receivedMessages.find((m) => m.method === 'turn/start')?.params?.model, undefined);

    // 3d. Negative guards: missing/invalid URL, non-UUID IDs, turn/start error preserved, abrupt close, HTTP 401 token safety
    for (const badEnv of [
      {},
      { GTD_CODEX_APP_SERVER_URL: 'http://127.0.0.1:49321', GTD_CODEX_APP_SERVER_TOKEN: tokenCanary },
      { GTD_CODEX_APP_SERVER_URL: 'ws://user:secret@127.0.0.1:49321', GTD_CODEX_APP_SERVER_TOKEN: tokenCanary },
    ]) {
      await assert.rejects(
        () => codexAdapter.createSession({ prompt: 'Offline', env: badEnv }),
        (err) => {
          const msg = String(err?.message || err);
          assert.match(msg, /GTD_CODEX_APP_SERVER_URL|app-server|ws:\/\//i);
          assert.equal(msg.includes(tokenCanary), false, 'Error must not leak token');
          assert.equal(msg.includes('secret'), false, 'Error must not leak URL credentials');
          return true;
        }
      );
      await assert.rejects(
        () => codexAdapter.sendMessage({ conversationId: resumeUuid, prompt: 'Offline', env: badEnv }),
        (err) => {
          const msg = String(err?.message || err);
          assert.match(msg, /GTD_CODEX_APP_SERVER_URL|app-server|ws:\/\//i);
          assert.equal(msg.includes(tokenCanary), false, 'Error must not leak token');
          return true;
        }
      );
    }

    const reqCountBeforeBadIds = mockServer.requests.length;
    for (const badId of ['', '   ', '../mcp', 'ses_0123456789', 'not-a-uuid']) {
      await assert.rejects(
        () =>
          codexAdapter.sendMessage({
            conversationId: badId,
            prompt: 'Blocked',
            env: { GTD_CODEX_APP_SERVER_URL: mockServer.url },
          }),
        /(uuid|thread|conversation|id|invalid)/i
      );
    }
    assert.equal(mockServer.requests.length, reqCountBeforeBadIds, 'Invalid conversationId must not open WebSocket');

    // Non-UUID thread.id returned by server aborts before turn/start
    receivedMessages = [];
    mode = 'bad_thread_id';
    await assert.rejects(
      () =>
        codexAdapter.createSession({
          prompt: 'Bad returned ID',
          env: { GTD_CODEX_APP_SERVER_URL: mockServer.url },
        }),
      /(uuid|thread|session|id|invalid)/i
    );
    assert.equal(receivedMessages.some((m) => m.method === 'turn/start'), false, 'Must abort before turn/start');

    // turn/start error must NOT be masked by earlier thread/name/set failure
    mode = 'name_fail_and_turn_quota';
    await assert.rejects(
      () =>
        codexAdapter.createSession({
          prompt: 'Quota hit',
          title: 'Trigger name fail',
          env: { GTD_CODEX_APP_SERVER_URL: mockServer.url, GTD_CODEX_APP_SERVER_TOKEN: tokenCanary },
        }),
      (err) => {
        const msg = String(err?.message || err);
        assert.match(msg, /429|rate limit/i);
        assert.equal(msg.includes(tokenCanary), false);
        return true;
      }
    );

    // Abrupt WebSocket close rejects promptly without waiting for full timeout
    mode = 'abrupt_close';
    const closeStart = Date.now();
    await assert.rejects(
      () =>
        codexAdapter.createSession({
          prompt: 'Disconnect mid-rpc',
          timeoutMs: 10_000,
          env: { GTD_CODEX_APP_SERVER_URL: mockServer.url, GTD_CODEX_APP_SERVER_TOKEN: tokenCanary },
        }),
      (err) => {
        assert.equal(String(err?.message || err).includes(tokenCanary), false);
        return true;
      }
    );
    assert.ok(Date.now() - closeStart < 4000, 'Abrupt disconnect must reject promptly');

    // HTTP 401 upgrade rejection must not leak token
    await assert.rejects(
      () =>
        codexAdapter.createSession({
          prompt: 'Unauthorized',
          timeoutMs: 5000,
          env: { GTD_CODEX_APP_SERVER_URL: authRejectServer.url, GTD_CODEX_APP_SERVER_TOKEN: tokenCanary },
        }),
      (err) => {
        assert.equal(String(err?.message || err).includes(tokenCanary), false, 'HTTP 401 error must not leak token');
        return true;
      }
    );
  } finally {
    await mockServer.close();
    await authRejectServer.close();
  }
});

// ---------------------------------------------------------------------------
// 4. listSessions merging, status mapping, ISO updateTime, daemon degradation
// ---------------------------------------------------------------------------

test('codexAdapter listSessions maps thread states and Unix seconds to ISO, degrades cleanly, and daemon skips session_dead', async () => {
  const { codexAdapter } = await import('../src/shared/hosts/adapters/codex-adapter.mjs');

  const idActive = '01a28cfe-0001-7000-8000-000000000001';
  const idError = '01a28cfe-0002-7000-8000-000000000002';
  const idIdle = '01a28cfe-0003-7000-8000-000000000003';
  const idNotLoaded = '01a28cfe-0004-7000-8000-000000000004';
  const idArchived = '01a28cfe-0005-7000-8000-000000000005';
  const idFallbackTitle = '01a28cfe-0006-7000-8000-000000000006';
  const sampleSec = 1797661000;

  let listMode = 'normal';
  let lastListParams = null;

  const mockServer = await createMockWsServer({
    onMessage(msg, ctx) {
      if (msg.method === 'initialized') return;
      if (msg.method === 'initialize') {
        ctx.sendJson({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-test' } });
        return;
      }
      if (msg.method === 'thread/list') {
        lastListParams = msg.params;
        if (listMode === 'list_error') {
          ctx.sendJson({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'db locked' } });
          return;
        }
        ctx.sendJson({ jsonrpc: '2.0', method: 'remoteControl/status/changed', params: {} });
        ctx.sendJson({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            data: [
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
            ],
            nextCursor: null,
          },
        });
        return;
      }
      if (msg.method === 'thread/loaded/list') {
        if (listMode === 'loaded_error') {
          ctx.sendJson({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'loaded unsupported' } });
          return;
        }
        ctx.sendJson({ jsonrpc: '2.0', id: msg.id, result: { data: [idActive, idIdle], nextCursor: null } });
        return;
      }
      ctx.sendJson({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Unknown method: ${msg.method}` } });
    },
  });

  const cfgDir = makeTempDir('gtd-cx-daemon-');
  const dbPath = path.join(cfgDir, 'dispatch.db');
  const cfgPath = path.join(cfgDir, 'config.json');
  const db = new DispatchDb(dbPath);
  const prevAppUrl = process.env.GTD_CODEX_APP_SERVER_URL;
  try {
    // 4a. Normal merge & state mapping + limit clamping
    const res = await codexAdapter.listSessions({
      pageSize: 999,
      env: { GTD_CODEX_APP_SERVER_URL: mockServer.url },
    });
    assert.equal(res.available, true);
    assert.equal(lastListParams?.archived, false);
    assert.equal(lastListParams?.limit, 200);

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
      env: { GTD_CODEX_APP_SERVER_URL: mockServer.url },
    });
    assert.ok(lastListParams?.limit >= 1 && lastListParams?.limit <= 200);

    // thread/loaded/list failure degrades gracefully
    listMode = 'loaded_error';
    const partialRes = await codexAdapter.listSessions({
      env: { GTD_CODEX_APP_SERVER_URL: mockServer.url },
    });
    assert.equal(partialRes.available, true);
    assert.ok(partialRes.sessions.length >= 4);

    // thread/list failure degrades to unavailable
    listMode = 'list_error';
    const errRes = await codexAdapter.listSessions({
      env: { GTD_CODEX_APP_SERVER_URL: mockServer.url },
    });
    assert.deepEqual(errRes, { available: false, sessions: [] });

    // 4b. Missing / invalid URL returns immediately with zero WebSocket connections
    let wsFactoryCalls = 0;
    const t0 = Date.now();
    for (const badEnv of [{}, { GTD_CODEX_APP_SERVER_URL: 'http://127.0.0.1:49321' }]) {
      const offlineRes = await codexAdapter.listSessions({
        env: badEnv,
        wsFactory: () => {
          wsFactoryCalls++;
          throw new Error('should not connect');
        },
      });
      assert.deepEqual(offlineRes, { available: false, sessions: [] });
    }
    assert.equal(wsFactoryCalls, 0);
    assert.ok(Date.now() - t0 < 200, 'Missing/invalid URL listSessions must return immediately');

    // 4c. daemon.mjs createSidecarRunner degrades to [] when GTD_CODEX_APP_SERVER_URL is unset
    delete process.env.GTD_CODEX_APP_SERVER_URL;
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
  } finally {
    if (prevAppUrl === undefined) delete process.env.GTD_CODEX_APP_SERVER_URL;
    else process.env.GTD_CODEX_APP_SERVER_URL = prevAppUrl;
    db.close();
    cleanupTempDir(cfgDir);
    await mockServer.close();
  }
});

// ---------------------------------------------------------------------------
// 5. dispatcher.mjs end-to-end with GTD_HOST_ID=codex (zero dispatcher edits)
// ---------------------------------------------------------------------------

test('dispatcher.mjs routes ephemeral, per-role, quota fallback, and offline failure through codexAdapter', async () => {
  let seq = 0;
  const seenTurnModels = [];
  const mockServer = await createMockWsServer({
    onMessage(msg, ctx) {
      if (msg.method === 'initialized') return;
      if (msg.method === 'initialize') {
        ctx.sendJson({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-disp-test' } });
        return;
      }
      if (msg.method === 'thread/start') {
        seq++;
        const id = `01a28cfe-0000-7000-8000-${String(seq).padStart(12, '0')}`;
        ctx.sendJson({ jsonrpc: '2.0', id: msg.id, result: { thread: { id } } });
        return;
      }
      if (msg.method === 'thread/name/set') {
        ctx.sendJson({ jsonrpc: '2.0', id: msg.id, result: {} });
        return;
      }
      if (msg.method === 'thread/resume') {
        ctx.sendJson({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: msg.params?.threadId } } });
        return;
      }
      if (msg.method === 'turn/start') {
        seenTurnModels.push(msg.params?.model ?? '<omitted>');
        if (msg.params?.model === 'gpt-bad') {
          ctx.sendJson({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: '429 RESOURCE_EXHAUSTED' } });
          return;
        }
        ctx.sendJson({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn_ok', status: 'inProgress' } } });
        return;
      }
      ctx.sendJson({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Unknown method: ${msg.method}` } });
    },
  });

  try {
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
          GTD_CODEX_APP_SERVER_URL: mockServer.url,
        },
      }
    );
    assert.equal(res.stdout.trim(), 'OK');
    assert.deepEqual(seenTurnModels, ['gpt-bad', 'gpt-6.2-sol', '<omitted>']);

    // Offline (no GTD_CODEX_APP_SERVER_URL) fails honestly instead of returning fake sent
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
        assert.match(offRes.detail, /GTD_CODEX_APP_SERVER_URL|app-server|ws:\\/\\//i);
        console.log('OK');
      } finally {
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
      `,
      { env: { GTD_HOST_ID: 'codex' } }
    );
    assert.equal(offline.stdout.trim(), 'OK');
  } finally {
    await mockServer.close();
  }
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
  for (const agyOnly of ['hooks.json', 'mcp_config.json', 'rules', 'sidecars', 'scripts/workspace-hook.mjs']) {
    assert.equal(manifest.includeItems.includes(agyOnly), false, `Must exclude Antigravity item: ${agyOnly}`);
  }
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
    const userOcCfg = path.join(tmpHome, '.config', 'opencode', 'opencode.json');
    const mockAgyDb = path.join(tmpHome, '.gemini', 'antigravity', 'plugin_data', 'github-task-dispatch', 'dispatch.db');
    for (const [p, data] of [
      [userCodexCfg, 'model = "gpt-6.3-astra"\n'],
      [userCodexDb, 'keep-codex-db'],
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
    assert.match(installOut, /GTD_CODEX_APP_SERVER_URL/);
    assert.match(installOut, /sidecar-ctl\.mjs/);
    assert.equal(fs.readFileSync(npmLogPath, 'utf8').trim(), 'ci --omit=dev');

    // Bundle contents
    assert.equal(fs.existsSync(path.join(tmpInstall, 'adapters', 'codex', 'adapter.json')), true);
    assert.equal(fs.existsSync(path.join(tmpInstall, 'adapters', 'codex', 'codex-mcp.template.toml')), true);
    assert.equal(fs.existsSync(path.join(tmpInstall, 'adapters', 'codex', 'sidecar-ctl.mjs')), true);
    assert.equal(fs.existsSync(path.join(tmpInstall, 'adapters', 'opencode')), false);
    assert.equal(fs.existsSync(path.join(tmpInstall, 'dist', 'app.html')), true);
    assert.equal(fs.existsSync(path.join(tmpInstall, 'src', 'server', 'mcp-server.mjs')), true);
    for (const agyOnly of ['hooks.json', 'mcp_config.json', 'rules', 'sidecars', 'scripts/workspace-hook.mjs']) {
      assert.equal(fs.existsSync(path.join(tmpInstall, agyOnly)), false, `Installed bundle must omit ${agyOnly}`);
    }
    assert.ok((fs.statSync(path.join(tmpInstall, 'bin', 'dispatch.mjs')).mode & 0o111) !== 0);
    assert.ok((fs.statSync(path.join(tmpInstall, 'adapters', 'codex', 'sidecar-ctl.mjs')).mode & 0o111) !== 0);

    // User Codex / OpenCode / Antigravity sentinels untouched
    assert.equal(fs.readFileSync(userCodexCfg, 'utf8'), 'model = "gpt-6.3-astra"\n');
    assert.equal(fs.readFileSync(userCodexDb, 'utf8'), 'keep-codex-db');
    assert.equal(fs.readFileSync(userOcCfg, 'utf8'), '{"keep":"oc-config"}');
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

test('sidecar-ctl.mjs and install-local.mjs --uninstall manage Codex lifecycle without affecting Antigravity or OpenCode', async () => {
  const sidecarCtl = path.join(PROJECT_ROOT, 'adapters', 'codex', 'sidecar-ctl.mjs');
  const installScript = path.join(PROJECT_ROOT, 'scripts', 'install-local.mjs');
  assert.equal(fs.existsSync(sidecarCtl), true, 'Expected adapters/codex/sidecar-ctl.mjs');

  const tmpHome = makeTempDir('gtd-cx-life-home-');
  const cxInstall = makeTempDir('gtd-cx-life-install-');
  const cxData = path.join(tmpHome, '.github-task-dispatch', 'hosts', 'codex');
  const ocData = path.join(tmpHome, '.github-task-dispatch', 'hosts', 'opencode');
  const agyData = path.join(tmpHome, '.gemini', 'antigravity', 'plugin_data', 'github-task-dispatch');
  const userCodexDir = path.join(tmpHome, '.codex');
  const stubBinDir = makeTempDir('gtd-cx-life-stub-');
  const mockAgyProc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  const mockOcProc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  let cxDaemonPid = null;
  try {
    for (const d of [cxData, ocData, agyData, userCodexDir]) {
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    }
    fs.writeFileSync(path.join(agyData, 'dispatch.db'), 'agy-sqlite-sentinel');
    fs.writeFileSync(path.join(ocData, 'dispatch.db'), 'oc-sqlite-sentinel');
    fs.writeFileSync(path.join(userCodexDir, 'config.toml'), 'codex-user-sentinel');
    fs.writeFileSync(
      path.join(agyData, 'sidecar.lock'),
      JSON.stringify({ pid: mockAgyProc.pid, startedAt: Date.now(), dataDir: agyData }),
      { mode: 0o600 }
    );
    fs.writeFileSync(
      path.join(ocData, 'sidecar.lock'),
      JSON.stringify({ pid: mockOcProc.pid, startedAt: Date.now(), dataDir: ocData }),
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
    assert.notEqual(cxDaemonPid, mockOcProc.pid);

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
    assert.equal(isPidAlive(mockOcProc.pid), true);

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
    assert.equal(isPidAlive(mockOcProc.pid), true, 'OpenCode sidecar must stay alive');
    assert.equal(fs.readFileSync(path.join(agyData, 'dispatch.db'), 'utf8'), 'agy-sqlite-sentinel');
    assert.equal(fs.readFileSync(path.join(ocData, 'dispatch.db'), 'utf8'), 'oc-sqlite-sentinel');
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
    for (const proc of [mockAgyProc, mockOcProc]) {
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
  assert.match(readme, /GTD_CODEX_APP_SERVER_URL/);
  assert.match(readme, /app-server\s+--listen\s+ws:\/\//);
  assert.match(readme, /wss:\/\/|SSH/i);
  assert.match(readme, /sidecar-ctl\.mjs/);
  assert.match(readme, /--uninstall/);
  assert.match(readme, /双开|同时开启|勿.*自动派发|do not enable auto.?dispatch/i);

  const adapterPath = path.join(PROJECT_ROOT, 'src', 'shared', 'hosts', 'adapters', 'codex-adapter.mjs');
  assert.equal(fs.existsSync(adapterPath), true, 'Expected codex-adapter.mjs');
  const adapterSrc = fs.readFileSync(adapterPath, 'utf8');

  // Zero business module imports & zero private auth/IPC file access
  const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\/|(^|\s)\/\/.*$/gm, '$1');
  const adapterCode = stripComments(adapterSrc);
  const forbiddenImportRe =
    /from\s+['"][^'"]*(paths\.mjs|config\.mjs|db\.mjs|operations\.mjs|dispatcher\.mjs|orchestrator\.mjs|channels\/)/;
  assert.equal(forbiddenImportRe.test(adapterCode), false, 'codex-adapter.mjs must not import business modules');
  for (const forbiddenRef of ['auth.json', 'service.json', 'ipc.sock']) {
    assert.equal(adapterCode.includes(forbiddenRef), false, `codex-adapter.mjs must never reference ${forbiddenRef}`);
  }

  const sidecarCtlPath = path.join(PROJECT_ROOT, 'adapters', 'codex', 'sidecar-ctl.mjs');
  assert.equal(fs.existsSync(sidecarCtlPath), true, 'Expected adapters/codex/sidecar-ctl.mjs');
  const sidecarCtlCode = stripComments(fs.readFileSync(sidecarCtlPath, 'utf8'));
  for (const forbiddenDir of ['.codex', '.gemini', 'hosts/opencode']) {
    assert.equal(sidecarCtlCode.includes(forbiddenDir), false, `sidecar-ctl.mjs must never reference ${forbiddenDir}`);
  }

  // Production dependencies strictly 3 & CLI command count strictly 26
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}).sort(), [
    '@modelcontextprotocol/ext-apps',
    '@modelcontextprotocol/sdk',
    'zod',
  ]);
  assert.equal(CLI_COMMANDS.length, 26);

  // Zero U+00B7 and zero real token fixtures across Phase 2 files
  const middleDot = '\u00b7';
  const tokenRe = /(xoxb|xapp|xoxe-1)-[0-9]{6,}/;
  const checkFiles = [
    adapterPath,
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
