import os from 'node:os';
import path from 'node:path';
import { resolveBinary } from '../cli-runtime.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_HOST_DATA_SUBDIR = path.join('.github-task-dispatch', 'hosts', 'codex');
const DEFAULT_CLI_COMMAND = 'node ~/.github-task-dispatch/installs/codex/bin/dispatch.mjs';
const CODEX_PREFERRED_PATHS = Object.freeze([
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
  '/opt/homebrew/bin/codex',
  '/usr/local/bin/codex',
]);
const IGNORED_MODEL_ALIASES = new Set(['inherit', 'pro', 'flash', 'flash_lite', 'codex']);
const CLIENT_INFO = Object.freeze({ name: 'github-task-dispatch', version: '1.0.0' });

/**
 * Validate a Codex app-server WebSocket URL (`ws://` or `wss://`).
 * Rejects credentials, control characters, backslashes, non-WS schemes, and oversized URLs.
 */
export function validateAppServerWsUrl(value) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 32_768 ||
    !/^wss?:\/\/[^/\s]/i.test(value) ||
    /[\\\x00-\x1f\x7f]/.test(value)
  ) {
    return '';
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return '';
    if (!parsed.hostname || parsed.username || parsed.password) return '';
    return parsed.href;
  } catch {
    return '';
  }
}

/**
 * Normalize a Codex model slug, omitting empty values, Antigravity aliases, and placeholder names.
 */
export function normalizeCodexModel(model) {
  if (typeof model !== 'string') return '';
  const trimmed = model.trim();
  if (!trimmed) return '';
  if (IGNORED_MODEL_ALIASES.has(trimmed.toLowerCase())) return '';
  return trimmed;
}

function sanitizeErrorText(text, token = '') {
  let clean = String(text || '').trim();
  if (token) {
    clean = clean.split(token).join('[REDACTED]');
  }
  return clean;
}

function buildAppServerMissingError(rawUrl) {
  const hint =
    'Set GTD_CODEX_APP_SERVER_URL=ws://127.0.0.1:<port> (start `codex app-server --listen ws://127.0.0.1:<port>`); ChatGPT Desktop runs a private stdio:// server by default without an external control port.';
  if (!rawUrl) {
    return new Error(`Codex app-server WebSocket URL is not configured (GTD_CODEX_APP_SERVER_URL). ${hint}`);
  }
  return new Error(`Invalid GTD_CODEX_APP_SERVER_URL (expected ws:// or wss:// without credentials). ${hint}`);
}

function mapThreadRunState(item) {
  const statusType = String(item?.status?.type || '').trim();
  if (statusType === 'active') return 'RUNNING';
  if (statusType === 'systemError') return 'FAILED';
  return 'IDLE';
}

function unixSecondsToIso(rawSec) {
  const sec = Number(rawSec);
  if (!Number.isFinite(sec) || sec <= 0) return '';
  const ms = sec * 1000;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

async function decodeWsData(data) {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  }
  if (data && typeof data.text === 'function') {
    return data.text();
  }
  return String(data ?? '');
}

async function withCodexWsClient({ url, token = '', timeoutMs = 30_000, wsFactory = null }, fn) {
  const hasCustomFactory = typeof wsFactory === 'function';
  if (!hasCustomFactory && typeof globalThis.WebSocket !== 'function') {
    throw new Error('Global WebSocket client is not available in this Node runtime');
  }

  const effectiveTimeout = Math.max(200, Math.min(120_000, Number(timeoutMs) || 30_000));
  let ws;
  try {
    if (hasCustomFactory) {
      ws = token
        ? wsFactory(url, { headers: { Authorization: `Bearer ${token}` } })
        : wsFactory(url);
    } else {
      ws = token
        ? new globalThis.WebSocket(url, { headers: { Authorization: `Bearer ${token}` } })
        : new globalThis.WebSocket(url);
    }
  } catch (err) {
    throw new Error(
      `Failed to initialize Codex app-server WebSocket: ${sanitizeErrorText(err?.message || err, token)}`
    );
  }

  let nextId = 1;
  let closed = false;
  let opened = false;
  const pending = new Map();
  let timer = null;
  let rejectOpen = null;

  const failAll = (reason) => {
    const err = reason instanceof Error ? reason : new Error(sanitizeErrorText(reason, token));
    if (!opened && rejectOpen) {
      const fnReject = rejectOpen;
      rejectOpen = null;
      fnReject(err);
    }
    for (const entry of pending.values()) {
      entry.reject(err);
    }
    pending.clear();
  };

  const cleanup = () => {
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    try {
      if (ws && (ws.readyState === 0 || ws.readyState === 1)) {
        ws.close();
      }
    } catch {
      // ignore close errors
    }
  };

  const openPromise = new Promise((resolve, reject) => {
    rejectOpen = reject;
    timer = setTimeout(() => {
      failAll(new Error(`Codex app-server WebSocket timed out after ${effectiveTimeout}ms`));
      cleanup();
    }, effectiveTimeout);

    const onOpen = () => {
      if (closed) return;
      opened = true;
      rejectOpen = null;
      resolve();
    };

    const onError = (ev) => {
      const rawMsg = ev?.error?.message || ev?.message || 'WebSocket connection error';
      failAll(new Error(`Codex app-server WebSocket error: ${sanitizeErrorText(rawMsg, token)}`));
    };

    const onClose = (ev) => {
      const reason = ev?.reason ? `: ${sanitizeErrorText(ev.reason, token)}` : '';
      const code = Number.isInteger(ev?.code) ? ` (code ${ev.code})` : '';
      failAll(new Error(`Codex app-server WebSocket closed${code}${reason}`));
    };

    const onMessage = async (ev) => {
      let text;
      try {
        text = await decodeWsData(ev?.data);
      } catch {
        return;
      }
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      // Ignore server-initiated notifications without a JSON-RPC id.
      if (msg.id === undefined || msg.id === null) return;

      const waiter = pending.get(msg.id);
      if (!waiter) return;
      pending.delete(msg.id);

      if (msg.error) {
        const errMsg = sanitizeErrorText(
          msg.error.message || `JSON-RPC error ${msg.error.code ?? ''}`.trim(),
          token
        );
        const rpcErr = new Error(errMsg);
        rpcErr.code = msg.error.code;
        waiter.reject(rpcErr);
        return;
      }
      waiter.resolve(msg.result);
    };

    ws.addEventListener('open', onOpen);
    ws.addEventListener('error', onError);
    ws.addEventListener('close', onClose);
    ws.addEventListener('message', onMessage);
  });

  const client = {
    request(method, params = {}) {
      if (closed || !ws || ws.readyState !== 1) {
        return Promise.reject(new Error('Codex app-server WebSocket is not open'));
      }
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        try {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
        } catch (err) {
          pending.delete(id);
          reject(new Error(sanitizeErrorText(err?.message || err, token)));
        }
      });
    },
    notify(method, params) {
      if (closed || !ws || ws.readyState !== 1) {
        throw new Error('Codex app-server WebSocket is not open');
      }
      const payload = params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params };
      ws.send(JSON.stringify(payload));
    },
  };

  try {
    await openPromise;
    await client.request('initialize', { clientInfo: CLIENT_INFO });
    client.notify('initialized');
    return await fn(client);
  } finally {
    cleanup();
  }
}

export const codexAdapter = Object.freeze({
  id: 'codex',
  name: 'ChatGPT / Codex',
  capabilities: Object.freeze({
    dispatchTransport: 'cli-session',
    livenessProbe: 'api',
    uiSurface: 'external-or-none',
    lifecycleHooks: 'none',
    sidecarHost: 'managed-child',
  }),

  resolveDataDir({ homeDir = os.homedir() } = {}) {
    return path.join(homeDir, DEFAULT_HOST_DATA_SUBDIR);
  },

  isOwnPluginDataDir(candidatePath) {
    const trimmed = String(candidatePath || '').trim();
    if (!trimmed) return false;

    const resolved = path.resolve(trimmed);
    const normalized = resolved.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    // Never accept Antigravity (.gemini) or Codex CLI home (.codex) directories.
    if (
      normalized.includes('/.gemini/') ||
      normalized.endsWith('/.gemini') ||
      normalized.includes('/.codex/') ||
      normalized.endsWith('/.codex')
    ) {
      return false;
    }

    return (
      normalized.endsWith('/hosts/codex') ||
      path.basename(resolved).toLowerCase() === 'github-task-dispatch-codex'
    );
  },

  getRuntimeStatus({ env = process.env } = {}) {
    const resolved = resolveBinary('codex', {
      envVar: 'GITHUB_TASK_DISPATCH_CODEX_BIN',
      preferredPaths: CODEX_PREFERRED_PATHS,
      env,
    });
    return {
      id: 'codex',
      label: 'codex-cli',
      ...resolved,
    };
  },

  getCliCommand({ env = process.env } = {}) {
    const sourceEnv = env && typeof env === 'object' ? env : {};
    const installOverride = String(sourceEnv.GITHUB_TASK_DISPATCH_INSTALL_DIR || '').trim();
    if (installOverride) {
      return `node ${path.join(installOverride, 'bin', 'dispatch.mjs')}`;
    }
    return DEFAULT_CLI_COMMAND;
  },

  isActiveInEnv(env = process.env) {
    const sourceEnv = env && typeof env === 'object' ? env : {};
    const hostId = String(sourceEnv.GTD_HOST_ID || '').trim().toLowerCase();
    return Boolean(
      hostId === 'codex' ||
        String(sourceEnv.CODEX_THREAD_ID || '').trim() ||
        String(sourceEnv.GTD_CODEX_APP_SERVER_URL || '').trim()
    );
  },

  detectSessionId(env = process.env) {
    const sourceEnv = env && typeof env === 'object' ? env : {};
    return String(sourceEnv.CODEX_THREAD_ID || '').trim();
  },

  extractMetaConversationId() {
    return '';
  },

  getUiToolMeta() {
    return {};
  },

  getHandshakeFallbackHint() {
    return 'ChatGPT / Codex does not expose MCP _meta session metadata; pass $CODEX_THREAD_ID as conversationId or use the generated nonce fallback with window_handshake.';
  },

  async createSession({
    prompt,
    model = 'inherit',
    title = '',
    cwd = '',
    env = process.env,
    timeoutMs = 30_000,
    wsFactory = null,
  } = {}) {
    const sourceEnv = env && typeof env === 'object' ? env : {};
    const rawUrl = String(sourceEnv.GTD_CODEX_APP_SERVER_URL || '').trim();
    const wsUrl = validateAppServerWsUrl(rawUrl);
    if (!wsUrl) {
      throw buildAppServerMissingError(rawUrl);
    }
    const token = String(sourceEnv.GTD_CODEX_APP_SERVER_TOKEN || '').trim();
    const modelSlug = normalizeCodexModel(model);
    const cleanCwd = String(cwd || '').trim();
    const cleanTitle = String(title || '').trim();

    return withCodexWsClient(
      { url: wsUrl, token, timeoutMs, wsFactory },
      async (client) => {
        const startParams = {
          ...(cleanCwd ? { cwd: cleanCwd } : {}),
          ...(modelSlug ? { model: modelSlug } : {}),
        };
        const startRes = await client.request('thread/start', startParams);
        const sessionId = String(startRes?.thread?.id || '').trim();
        if (!UUID_RE.test(sessionId)) {
          throw new Error(`Invalid Codex thread ID returned from thread/start: "${sessionId}"`);
        }

        if (cleanTitle) {
          try {
            await client.request('thread/name/set', { threadId: sessionId, name: cleanTitle });
          } catch {
            // Best-effort title update must not mask subsequent turn/start errors.
          }
        }

        const turnRes = await client.request('turn/start', {
          threadId: sessionId,
          input: [{ type: 'text', text: String(prompt ?? '') }],
          ...(modelSlug ? { model: modelSlug } : {}),
        });

        return {
          stdout: JSON.stringify({
            threadId: sessionId,
            turnId: String(turnRes?.turn?.id || ''),
            status: String(turnRes?.turn?.status || ''),
          }),
          stderr: '',
          sessionId,
        };
      }
    );
  },

  async sendMessage({
    conversationId,
    prompt,
    model = 'inherit',
    env = process.env,
    timeoutMs = 30_000,
    wsFactory = null,
  } = {}) {
    const threadId = String(conversationId || '').trim();
    if (!UUID_RE.test(threadId)) {
      throw new Error(`Invalid Codex thread conversationId (expected UUID): "${threadId}"`);
    }

    const sourceEnv = env && typeof env === 'object' ? env : {};
    const rawUrl = String(sourceEnv.GTD_CODEX_APP_SERVER_URL || '').trim();
    const wsUrl = validateAppServerWsUrl(rawUrl);
    if (!wsUrl) {
      throw buildAppServerMissingError(rawUrl);
    }
    const token = String(sourceEnv.GTD_CODEX_APP_SERVER_TOKEN || '').trim();
    const modelSlug = normalizeCodexModel(model);

    return withCodexWsClient(
      { url: wsUrl, token, timeoutMs, wsFactory },
      async (client) => {
        await client.request('thread/resume', {
          threadId,
          ...(modelSlug ? { model: modelSlug } : {}),
        });
        const turnRes = await client.request('turn/start', {
          threadId,
          input: [{ type: 'text', text: String(prompt ?? '') }],
          ...(modelSlug ? { model: modelSlug } : {}),
        });

        return {
          stdout: JSON.stringify({
            threadId,
            turnId: String(turnRes?.turn?.id || ''),
            status: String(turnRes?.turn?.status || ''),
          }),
          stderr: '',
        };
      }
    );
  },

  async listSessions({
    pageSize = 30,
    timeoutMs = 2000,
    env = process.env,
    wsFactory = null,
  } = {}) {
    const sourceEnv = env && typeof env === 'object' ? env : {};
    const wsUrl = validateAppServerWsUrl(String(sourceEnv.GTD_CODEX_APP_SERVER_URL || '').trim());
    if (!wsUrl) {
      return { available: false, sessions: [] };
    }

    const token = String(sourceEnv.GTD_CODEX_APP_SERVER_TOKEN || '').trim();
    const limit = Math.max(1, Math.min(200, Math.floor(Number(pageSize) || 30)));

    try {
      return await withCodexWsClient(
        { url: wsUrl, token, timeoutMs, wsFactory },
        async (client) => {
          const listRes = await client.request('thread/list', { archived: false, limit });
          const rawList = Array.isArray(listRes?.data) ? listRes.data : null;
          if (!rawList) {
            return { available: false, sessions: [] };
          }

          try {
            await client.request('thread/loaded/list', { limit });
          } catch {
            // Best-effort loaded list check.
          }

          const sessions = rawList
            .map((item) => {
              const id = String(item?.id || '').trim();
              if (!id || item?.archived === true) return null;
              const rawTitle = item?.name || item?.preview || `Thread ${id.slice(0, 12)}`;
              const rawUpdated = item?.updatedAt ?? item?.createdAt;
              return {
                id,
                title: String(rawTitle).replace(/\s+/g, ' ').trim().slice(0, 100),
                runState: mapThreadRunState(item),
                updateTime: unixSecondsToIso(rawUpdated),
                projectId: String(item?.projectId || ''),
              };
            })
            .filter(Boolean);

          return { available: true, sessions };
        }
      );
    } catch {
      return { available: false, sessions: [] };
    }
  },
});
