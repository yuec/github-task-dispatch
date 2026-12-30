import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { antigravityAdapter } from '../../src/shared/hosts/adapters/antigravity-adapter.mjs';

export const HOST_ENV_ISOLATION_KEYS = Object.freeze([
  'GTD_HOST_ID',
  'GTD_HOST',
  'CODEX_HOME',
  'CODEX_THREAD_ID',
  'CODEX_SESSION_ID',
  'GITHUB_TASK_DISPATCH_CODEX_BIN',
  'GTD_CODEX_APP_SERVER_URL',
  'GTD_CODEX_APP_SERVER_TOKEN',
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_ROOT_CONVERSATION_ID',
  'ANTIGRAVITY_SOURCE_METADATA',
  'ANTIGRAVITY_TRAJECTORY_ID',
  'ANTIGRAVITY_PROJECT_ID',
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_CSRF_TOKEN',
  'CLAUDE_CODE_SESSION_ID',
  'GTD_CONVERSATION_ID',
  'MCP_CONVERSATION_ID',
  'DSH_HOME',
  'DSH_SESSION_ID',
  'DSH_WEB_URL',
  'GITHUB_TASK_DISPATCH_DSH_BIN',
]);

/**
 * Build a sanitized child-process environment with host/session leak variables stripped
 * unless explicitly supplied in `overrides`.
 */
export function buildIsolatedEnv(
  overrides = {},
  { baseEnv = process.env, homeDir = '', codexHome = '', codexBin = '' } = {}
) {
  const clean = { ...(baseEnv && typeof baseEnv === 'object' ? baseEnv : {}) };
  for (const key of HOST_ENV_ISOLATION_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(overrides, key)) {
      delete clean[key];
    }
  }
  if (homeDir && !Object.prototype.hasOwnProperty.call(overrides, 'HOME')) {
    clean.HOME = homeDir;
  }
  if (codexHome && !Object.prototype.hasOwnProperty.call(overrides, 'CODEX_HOME')) {
    clean.CODEX_HOME = codexHome;
  }
  if (!Object.prototype.hasOwnProperty.call(overrides, 'GITHUB_TASK_DISPATCH_CODEX_BIN') && codexBin !== null) {
    clean.GITHUB_TASK_DISPATCH_CODEX_BIN = codexBin || '/nonexistent/codex';
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) {
      delete clean[k];
    } else {
      clean[k] = v;
    }
  }
  return clean;
}

/**
 * Isolate ambient host/Codex environment variables on `process.env` into a temp directory
 * so unit/integration tests never spawn real `codex app-server` or touch `~/.codex/sessions`.
 */
export function isolateProcessHostEnv({
  hostId = '',
  codexBin = '',
  prefix = 'gtd-host-iso-',
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const homeDir = path.join(root, 'home');
  const codexHome = path.join(root, 'codex');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });

  const keysToSave = ['HOME', ...HOST_ENV_ISOLATION_KEYS];
  const saved = new Map();
  for (const key of keysToSave) {
    saved.set(key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined);
  }

  for (const key of HOST_ENV_ISOLATION_KEYS) {
    delete process.env[key];
  }
  process.env.HOME = homeDir;
  process.env.CODEX_HOME = codexHome;
  process.env.GITHUB_TASK_DISPATCH_CODEX_BIN = codexBin || path.join(root, 'nonexistent-codex');
  if (hostId) {
    process.env.GTD_HOST_ID = hostId;
  }

  const envSnapshot = { ...process.env };
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    for (const [key, prevVal] of saved.entries()) {
      if (prevVal === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prevVal;
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  };

  return { root, homeDir, codexHome, env: envSnapshot, restore };
}

/**
 * Register per-test `beforeEach` / `afterEach` hooks on `node:test` so every test in a file
 * runs under isolated `HOME`, `CODEX_HOME`, and stripped host/session environment variables.
 */
export function installHostEnvIsolationHooks(testRunner, options = {}) {
  let activeIsolation = null;
  testRunner.beforeEach(() => {
    activeIsolation = isolateProcessHostEnv(options);
  });
  testRunner.afterEach(() => {
    const current = activeIsolation;
    activeIsolation = null;
    current?.restore();
  });
}

/**
 * Create a deterministic mock HostAdapter for orchestrator/dispatcher tests that
 * never invokes real host binaries or reads real `~/.codex`.
 */
export function createMockHostAdapter({
  id = 'antigravity',
  name = 'Mock Antigravity',
  execFn = null,
  listSessions = null,
  capabilities = null,
} = {}) {
  const defaultExec =
    typeof execFn === 'function'
      ? execFn
      : async (_bin, args) => {
          if (Array.isArray(args) && args[0] === 'new-conversation') {
            return { stdout: JSON.stringify({ conversationId: 'mock-conv-new' }), stderr: '' };
          }
          return { stdout: 'mock-sent', stderr: '' };
        };
  const resolvedListSessions =
    typeof listSessions === 'function'
      ? listSessions
      : async () => ({ available: false, sessions: [] });
  return Object.freeze({
    ...antigravityAdapter,
    id,
    name,
    ...(capabilities ? { capabilities: Object.freeze({ ...antigravityAdapter.capabilities, ...capabilities }) } : {}),
    isActiveInEnv: () => true,
    getRuntimeStatus: () => ({ id, label: 'mock-cli', bin: '/mock/host-cli', found: true, source: 'mock' }),
    listSessions: resolvedListSessions,
    createSession: (opts = {}) =>
      antigravityAdapter.createSession({
        ...opts,
        execFn: opts.execFn || defaultExec,
      }),
    sendMessage: (opts = {}) =>
      antigravityAdapter.sendMessage({
        ...opts,
        execFn: opts.execFn || defaultExec,
      }),
  });
}
